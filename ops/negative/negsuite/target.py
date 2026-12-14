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
_NAMES = ("KUBE_SSH", "KUBE_CONTEXT", "NETWORK_CONTEXT", "WSTACK_KUBE_CONTEXT")
# settings holding host:port lists
_HOST_PORT_LISTS = ("DATASTORES",)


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

    def flag(self, key: str) -> bool:
        return str(self.get(key, "")).lower() in ("1", "true", "yes")

    def hosts_to_redact(self) -> list[str]:
        """What identifies the target, longest first: host names from its URLs, its
        *_HOST settings, its did:web identifiers and its host:port lists, plus the ssh
        host and the kubectl context names. Cluster-internal names and localhost stay
        readable."""
        out: set[str] = set()
        for k, v in self.items():
            if k in _NAMES and v:
                out.add(str(v).lower())
                continue
            for part in re.split(r"[\s,]+", str(v)):
                if "://" in part:
                    host = urlsplit(part).hostname
                elif part.startswith("did:web:"):
                    host = part[len("did:web:"):].split(":")[0].split("#")[0].replace("%3A", ":").split(":")[0]
                elif k.endswith(("_HOST", "_HOSTS")) or (k in _HOST_PORT_LISTS and ":" in part):
                    host = part.rsplit(":", 1)[0] if k in _HOST_PORT_LISTS else part
                else:
                    host = None
                if host and host not in ("localhost", "127.0.0.1") and not _internal(host):
                    out.add(host.lower())
        return sorted(out, key=len, reverse=True)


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
    return parse(path.read_text(encoding="utf-8"), name=path.stem)
