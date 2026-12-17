# SPDX-License-Identifier: Apache-2.0
"""The environment a live run plays against: a KEY=VALUE file (targets/*.env).

Everything host- or cluster-specific comes from it, so another environment
needs only another file. What names the target (hosts, DIDs, the ssh host,
kubectl contexts) is redacted in the committed report.
"""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import urlsplit

from .verdict import Skip

# settings whose whole value names the target: the ssh host and the kubectl contexts
_NAMES = ("KUBE_SSH", "KUBE_CONTEXT", "NETWORK_CONTEXT")
# settings holding host:port lists
_HOST_PORT_LISTS = ("DATASTORES",)


def _ip(host: str) -> bool:
    """An IP address: the report's address rule writes it as <ip>, not as a host."""
    import ipaddress

    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def _internal(host: str) -> bool:
    """A cluster-internal name (service.namespace[.svc[.cluster.local]])."""
    return host.endswith((".cluster.local", ".svc")) or ".svc." in host


_LINE = re.compile(r"^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$")


class Target(dict):
    """The target's settings. ``need`` raises Skip when a setting is missing, so a
    case that needs a component the target lacks is reported as skipped."""

    name: str = "target"

    def need(self, *keys: str) -> tuple[str, ...]:
        missing = [k for k in keys if not self.get(k)]
        if missing:
            raise Skip("not set in the target file: " + ", ".join(missing))
        return tuple(self[k] for k in keys)

    def get(self, key, default=None):
        """An empty value is unset (``KEY=`` in the file): the default applies."""
        v = super().get(key)
        return default if v is None or not str(v).strip() else v

    def flag(self, key: str) -> bool:
        return str(self.get(key, "")).lower() in ("1", "true", "yes")

    def hosts_to_redact(self) -> list[str]:
        """The target's host names, longest first: from its URLs, its *_HOST settings,
        its did:web identifiers and its host:port lists (the ssh host and the kubectl
        contexts are ``names_to_redact``). Cluster-internal names and localhost stay
        readable."""
        out: set[str] = set()
        for k, v in self.items():
            if k in _NAMES:
                continue  # names_to_redact
            for part in re.split(r"[\s,]+", str(v)):
                if "://" in part:
                    host = urlsplit(part).hostname
                elif part.startswith("did:web:"):
                    host = part[len("did:web:"):].split(":")[0].split("#")[0].replace("%3A", ":").split(":")[0]
                elif k.endswith(("_HOST", "_HOSTS")) or (k in _HOST_PORT_LISTS and ":" in part):
                    host = part.rsplit(":", 1)[0] if k in _HOST_PORT_LISTS else part
                else:
                    host = None
                if host and host not in ("localhost", "127.0.0.1") and not _internal(host) and not _ip(host):
                    out.add(host.lower())
        return sorted(out, key=len, reverse=True)


    def names_to_redact(self) -> list[str]:
        """Names of the target that are not URLs: the ssh host (its user and host
        parts too, and the host name an ssh config alias stands for) and the
        kubectl contexts."""
        out: set[str] = set()
        for k in _NAMES:
            raw = str(self.get(k) or "").strip()
            v = raw.lower()
            if not v:
                continue
            out.add(v)
            if k == "KUBE_SSH":
                # its host, and the host name an ssh alias stands for (ssh matches Host
                # aliases case-sensitively: ask with the value as written). The user goes
                # with the whole value: alone it may be a common word.
                out.update(x for x in (v.rpartition("@")[2], _ssh_hostname(raw).lower()) if x and not _ip(x))
        return sorted(out, key=len, reverse=True)


def _ssh_hostname(dest: str) -> str:
    """The host name ssh connects to for ``dest`` (an alias of ~/.ssh/config), as
    ``ssh -G`` resolves it from the configuration alone; empty when unknown."""
    import subprocess

    try:
        out = subprocess.run(["ssh", "-G", dest], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    for line in out.splitlines():
        k, _, v = line.partition(" ")
        if k == "hostname":
            return v.strip().lower()
    return ""


def parse(text: str, name: str = "target") -> Target:
    t = Target()
    t.name = name
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = _LINE.match(line)
        if not m:
            raise ValueError(f"line {n}: not KEY=VALUE")
        k, v = m.group(1), m.group(2)
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
            v = v[1:-1]
        t[k] = v
    return t


def load(path: Path) -> Target:
    return parse(path.read_text(encoding="utf-8-sig"), name=path.stem)
