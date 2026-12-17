# SPDX-License-Identifier: Apache-2.0
"""kubectl for the live cases: read logs, and port-forward to cluster-internal
services (a port-forward reaches the pod through the API server, so it is
not subject to the cluster's network policies: the suite's own helpers are
never mistaken for an allowed caller).

With ``ssh_host`` (the target's KUBE_SSH), kubectl runs on that host over ssh,
and a port-forward is tunnelled: ``ssh -L`` to a ``kubectl port-forward`` there,
which ends when the tunnel closes.
"""

from __future__ import annotations

import contextlib
import json
import re
import shlex
import socket
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterator
from datetime import datetime, timezone

from .verdict import Skip


LOG_WIDER_BY = 300
LOG_CLOCK_MARGIN = 3
FORWARD_TIMEOUT = 30
FORWARD_ATTEMPTS = 3
# ssh never prompts and notices a dead connection within about 30 s
SSH_OPTIONS = [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=3",
]  # fmt: skip
# a tunnel's ssh also opens its own connection (a forward made in a shared master
# connection would outlive this ssh) and fails when it cannot set up the forward
FORWARD_SSH_OPTIONS = [
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ExitOnForwardFailure=yes",
]  # fmt: skip


_STAMP_RE = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$")


def _stamp_ns(stamp: str) -> int | None:
    """kubectl's ``--timestamps`` prefix (RFC 3339 with up to nanoseconds, ``Z`` or an
    offset: the node's time zone) as epoch nanoseconds; None when it is not one.
    Integers, so two lines a few nanoseconds apart stay two instants."""
    m = _STAMP_RE.match(stamp)
    if not m:
        return None
    whole, frac, zone = m.groups()
    t = datetime.fromisoformat(whole + ("+00:00" if zone == "Z" else zone))
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return int(t.timestamp()) * 1_000_000_000 + (int((frac + "00000000")[:9]) if frac else 0)


def _listening(port: int) -> bool:
    with socket.socket() as c:
        c.settimeout(0.5)
        return c.connect_ex(("127.0.0.1", port)) == 0


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _tied_to_stdin(argv: list[str]) -> str:
    """A POSIX shell command that runs ``argv`` until it ends or the shell's stdin
    closes, whichever comes first, and exits with its status. A port-forward runs this
    way with a pipe as stdin, which closes when the runner closes it or ends, even when
    killed; over ssh the remote command's stdin closes when the session ends. Without
    it, a forward over ssh outlives the ssh that started it: with no terminal, ssh
    sends the remote command no hangup.

    A watcher stops the command when stdin closes; the shell waits for the command
    itself (no polling, so it does not depend on when a shell reaps a finished
    child), then stops the watcher before it can act on a stale process id. The
    watcher writes nowhere, so a ``cat`` it leaves holds no output of the session
    open: the session ends with the command."""
    return (
        "exec 3<&0; "
        f"{shlex.join(argv)} </dev/null & a=$!; "
        '{ cat <&3 >/dev/null 2>&1; kill "$a" 2>/dev/null; } >/dev/null 2>&1 & w=$!; '
        'wait "$a"; s=$?; kill "$w" 2>/dev/null; exit "$s"'
    )


class _Forward:
    """One running ``kubectl port-forward`` (over ssh: with its tunnel)."""

    def __init__(self, cmd: list[str]):
        # stderr to a file: a pipe nobody reads fills up over a long run and stalls the forward
        self.err = tempfile.TemporaryFile(mode="w+")
        self.ready = threading.Event()
        try:
            self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.err, text=True)
        except BaseException:
            self.err.close()
            raise
        # kubectl says "Forwarding from 127.0.0.1:<port>" once it listens, then a line per
        # connection: read them all, or the pipe fills up and stalls the forward
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.p.stdout:
            if line.startswith("Forwarding from 127.0.0.1:"):
                self.ready.set()

    def error(self) -> str:
        self.err.seek(0)
        return " ".join(self.err.read().split())[:300]

    def stop(self) -> None:
        try:
            self.p.stdin.close()  # ends kubectl (see _tied_to_stdin), then ssh
        except OSError:
            pass
        try:
            # kubectl ends within about a second; ssh can stay longer while a client still
            # holds a connection through the tunnel, and is then terminated
            self.p.wait(3)
        except subprocess.TimeoutExpired:
            self.p.terminate()
            try:
                self.p.wait(5)
            except subprocess.TimeoutExpired:
                self.p.kill()
                self.p.wait()
        self.err.close()


class Kube:
    def __init__(self, context: str | None, ssh_host: str | None = None):
        self.context = context
        self.ssh_host = ssh_host
        self._held: dict[tuple[str, str, int], tuple[contextlib.ExitStack, int]] = {}
        # per pod and container of a workload, the newest log time already read (epoch ns,
        # that node's clock): a later read never returns those lines again, so an earlier
        # case's event can't pass for a later case's
        self._read_to: dict[tuple[str, str, str], int] = {}
        # per workload, its pods' and containers' newest log time when ``mark`` was called
        self._marks: dict[tuple[str, str], dict[str, int]] = {}
        self._all_pods = True  # kubectl logs --all-pods (kubectl 1.31+)
        self._skipped: dict[tuple[str, str], str] = {}

    def forward(self, namespace: str, resource: str, remote_port: int) -> int:
        """A port-forward kept open until ``close``: the local port. Opening one
        over ssh takes seconds, so steps that call a service after every case
        share it."""
        key = (namespace, resource, remote_port)
        if key in self._held and not _listening(self._held[key][1]):
            self.drop(namespace, resource, remote_port)  # the tunnel or the remote forward ended: open it again
        if key not in self._held:
            stack = contextlib.ExitStack()
            port = stack.enter_context(self.port_forward(namespace, resource, remote_port))
            self._held[key] = (stack, port)
        return self._held[key][1]

    def drop(self, namespace: str, resource: str, remote_port: int) -> None:
        held = self._held.pop((namespace, resource, remote_port), None)
        if held:
            held[0].close()

    def close(self) -> None:
        """Stop every held forward, also when stopping one of them fails."""
        held, self._held = list(self._held.values()), {}
        with contextlib.ExitStack() as all_of_them:
            for stack, _ in held:
                all_of_them.push(stack)

    def _kubectl(self, args: list[str]) -> list[str]:
        if not (self.context or self.ssh_host):
            # never the context that happens to be current: it may be another cluster
            raise Skip("neither KUBE_CONTEXT nor KUBE_SSH is set: the cases that use kubectl are skipped")
        return ["kubectl"] + (["--context", self.context] if self.context else []) + args

    def _cmd(self, args: list[str]) -> list[str]:
        k = self._kubectl(args)
        if self.ssh_host:
            return ["ssh", *SSH_OPTIONS, self.ssh_host, shlex.join(k)]
        return k

    def run(self, *args: str, timeout: float = 60, check: bool = True, stdin: str | None = None) -> str:
        """kubectl's output, decoded as UTF-8 with undecodable bytes replaced and line
        ends kept as they are. Without ``stdin``, kubectl (and ssh) read nothing: an ssh
        that inherited the runner's terminal would take its keystrokes, or stop when the
        runner runs in the background."""
        io = {"input": stdin.encode()} if stdin is not None else {"stdin": subprocess.DEVNULL}
        p = subprocess.run(self._cmd(list(args)), capture_output=True, timeout=timeout, **io)
        if check and p.returncode != 0:
            err = p.stderr.decode("utf-8", "replace").strip()
            raise RuntimeError(f"kubectl {' '.join(args[:3])}: {err[:300]}")
        return p.stdout.decode("utf-8", "replace")

    def _logs(self, namespace: str, workload: str, extra: list[str], timeout: float = 60) -> str:
        args = ["-n", namespace, "logs", workload, "--all-containers", "--timestamps", *extra]
        if self._all_pods:
            try:
                # --ignore-errors: a pod that is not running does not stop the others' logs
                return self.run(*args, "--all-pods=true", "--ignore-errors", timeout=timeout)
            except RuntimeError as e:
                if "all-pods" not in str(e):
                    raise
                self._all_pods = False  # an older kubectl: one pod of the workload, as kubectl picks it
        return self.run(*args, timeout=timeout)

    def _read(self, namespace: str, workload: str, extra: list[str], timeout: float = 60) -> list[tuple[str, int, str]]:
        """(pod/container, time, text) of each log line; the source is empty without
        --all-pods. A pod --ignore-errors skipped is an ``error:`` line on stdout, with
        exit 0: when no pod was read that is a failed read, else ``skipped`` says it."""
        out, errors = [], []
        text = self._logs(namespace, workload, extra, timeout)
        for line in text.split("\n"):  # not splitlines(): a log line may hold U+2028 and other breaks
            source = ""
            if line.startswith("[pod/"):
                head, sep, line = line.partition("] ")  # --all-pods puts [pod/<name>/<container>] in front
                if not sep:
                    continue
                source = head[1:]
            stamp, _, rest = line.partition(" ")
            at = _stamp_ns(stamp)
            if at is not None:  # with --timestamps every log line has one; kubectl's own errors have none
                out.append((source, at, rest.removesuffix("\r")))
            elif not source and line.startswith("error: "):
                errors.append(line.strip())
        if errors and not out:
            raise RuntimeError(f"kubectl logs {workload}: {errors[0][:300]}")
        if errors:
            self._skipped[(namespace, workload)] = f"{len(errors)} pod or container log(s) not read: {errors[0][:120]}"
        else:
            self._skipped.pop((namespace, workload), None)
        return out

    def skipped(self, namespace: str, workload: str) -> str:
        """What the last read or mark of the workload could not read; empty when nothing."""
        return self._skipped.get((namespace, workload), "")

    def logs_since(self, namespace: str, workload: str, since_s: int) -> str:
        """The log lines of every pod and container of the workload, oldest first, from
        its ``mark`` on, or else of the last ``since_s`` seconds. kubectl's own ``--since``
        with a window of seconds leaves out a recent line now and then (seen on kind,
        kubectl 1.3x), so a wider window is read with timestamps and cut here, with a
        margin of LOG_CLOCK_MARGIN seconds for the clocks of this machine and the
        cluster. Lines an earlier read returned are never returned again."""
        since_s = max(1, since_s)
        by_time = int((time.time() - since_s - LOG_CLOCK_MARGIN) * 1e9)
        marks = self._marks.get((namespace, workload), {})
        lines = self._read(namespace, workload, [f"--since={since_s + LOG_WIDER_BY}s", "--tail=-1"])
        out, before = [], dict(self._read_to)
        for source, at, rest in lines:
            key = (namespace, workload, source)
            self._read_to[key] = max(self._read_to.get(key, 0), at)
            # a mark is in the pod's own clock; without one, this machine's clock decides
            if at > max(marks.get(source, by_time), before.get(key, 0)):
                out.append((at, rest))
        out.sort(key=lambda x: x[0])  # several pods and containers come one after the other
        return "\n".join(rest for _, rest in out)

    def mark(self, namespace: str, workload: str) -> None:
        """Until ``forget_marks``, reads of the workload return only lines logged after
        this call, in each pod's and container's own clock (its newest line now). A mark
        that fails leaves the workload unmarked: read by time."""
        self._marks.pop((namespace, workload), None)
        marks: dict[str, int] = {}
        for source, at, _ in self._read(namespace, workload, ["--tail=1"], timeout=20):
            marks[source] = max(marks.get(source, 0), at)  # without --all-pods every container's source is ""
        self._marks[(namespace, workload)] = marks

    def forget_marks(self) -> None:
        self._marks.clear()

    def json_events(self, namespace: str, workload: str, since_s: int, prefix: str) -> list[dict]:
        """JSON log lines whose ``event`` starts with ``prefix`` (the services'
        audit events), oldest first."""
        out = []
        for line in self.logs_since(namespace, workload, since_s).split("\n"):
            i = line.find("{")
            if i < 0:
                continue
            try:
                ev = json.loads(line[i:])
            except ValueError:
                continue
            if isinstance(ev, dict) and str(ev.get("event", "")).startswith(prefix):
                out.append(ev)
        return out

    def _forward_cmd(self, namespace: str, resource: str, port: int, remote_port: int) -> list[str]:
        # --address 127.0.0.1: a port another process holds on 127.0.0.1 fails the forward,
        # instead of kubectl listening on ::1 only while the tunnel reaches that process
        k = self._kubectl(["-n", namespace, "port-forward", "--address", "127.0.0.1", resource, f"{port}:{remote_port}"])
        script = ["sh", "-c", _tied_to_stdin(k)]  # sh: whatever the remote user's login shell is
        if not self.ssh_host:
            return script
        # the local end on 127.0.0.1 only: a port someone else took there fails the tunnel,
        # instead of ssh listening on ::1 alone while requests reach the other process
        tunnel = ["-L", f"127.0.0.1:{port}:127.0.0.1:{port}"]
        return ["ssh", *SSH_OPTIONS, *FORWARD_SSH_OPTIONS, *tunnel, self.ssh_host, shlex.join(script)]

    @contextlib.contextmanager
    def port_forward(self, namespace: str, resource: str, remote_port: int) -> Iterator[int]:
        """A port on 127.0.0.1 forwarded to ``resource``, open once kubectl listens and
        the tunnel is up. A port that turns out to be taken (here or on the ssh host) is
        replaced by another one, up to FORWARD_ATTEMPTS times; any other failure raises
        with kubectl's or ssh's message."""
        why = ""
        for _ in range(FORWARD_ATTEMPTS):
            port = _free_port()
            fwd = None
            try:
                fwd = _Forward(self._forward_cmd(namespace, resource, port, remote_port))
                deadline = time.monotonic() + FORWARD_TIMEOUT
                while not (fwd.ready.is_set() and _listening(port)):
                    if fwd.p.poll() is not None:
                        break
                    if time.monotonic() > deadline:
                        said = fwd.error()
                        raise RuntimeError(
                            f"port-forward to {resource} did not open in {FORWARD_TIMEOUT} s" + (f": {said}" if said else "")
                        )
                    time.sleep(0.1)
                else:
                    break  # open
                why = fwd.error() or f"exited with {fwd.p.returncode}"
            except BaseException:
                if fwd:
                    fwd.stop()
                raise
            fwd.stop()
            if not re.search(r"already in use|unable to listen", why, re.IGNORECASE):
                raise RuntimeError(f"port-forward to {resource}: {why}")
        else:
            raise RuntimeError(f"port-forward to {resource}: {why}")
        try:
            yield port
        finally:
            fwd.stop()
