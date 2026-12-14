# SPDX-License-Identifier: Apache-2.0
"""Live steps: one function per catalogue case, registered as ``<area>.<name>``.

A step returns an Outcome (what the system answered and which control
refused), raises Skip when the target cannot play it, and raises any other
exception for a failure of the runner or the environment (an ERROR, never a
pass). ``order`` sorts steps inside an area: steps that change state the
others depend on (the lockout) run first.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .httpc import Client
from .kube import Kube
from .target import Target
from .verdict import Outcome, Skip

REPO = Path(__file__).resolve().parents[3]


@dataclass
class Step:
    name: str
    fn: Callable[[Ctx], Outcome]
    order: int = 100


STEPS: dict[str, Step] = {}


def step(name: str, order: int = 100):
    def deco(fn):
        if name in STEPS:
            raise ValueError(f"step {name} defined twice")
        STEPS[name] = Step(name, fn, order)
        return fn

    return deco


@dataclass
class Ctx:
    target: Target
    work: Path
    kube: Kube
    state: dict = field(default_factory=dict)  # shared between steps of one run (credentials, learnt keys)
    started: float = field(default_factory=time.time)

    def client(self, timeout: float | None = None, cookies: bool = False) -> Client:
        return Client(
            timeout=timeout or float(self.target.get("HTTP_TIMEOUT", "20")),
            ca_file=self.target.get("CA_FILE") or None,
            cookies=cookies,
        )

    def since(self) -> int:
        """Seconds since the current case started (for log reads)."""
        return int(time.time() - self.state.get("case_started", self.started)) + 2

    # the test wallet (services/guard/local/test-wallet.js), one file per run
    def wallet(self, *args: str, timeout: float = 90) -> subprocess.CompletedProcess:
        env = dict(os.environ, WALLET_FILE=str(self.work / "wallet.json"))
        if self.target.get("CA_FILE"):
            env["NODE_EXTRA_CA_CERTS"] = self.target["CA_FILE"]
        return subprocess.run(
            ["node", str(REPO / "services/guard/local/test-wallet.js"), *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )

    def mint(self, spec: dict, timeout: float = 60, kb: bool = False) -> str:
        """An SD-JWT VC (mint.js), or with ``kb`` a presentation of one."""
        for attempt in range(2):
            p = subprocess.run(
                ["node", str(REPO / "ops/negative/mint.js"), *(["--kb"] if kb else []), json.dumps(spec)],
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            # a fresh tunnelled port-forward can drop the first request: try once more
            if p.returncode == 0 or "fetch failed" not in p.stderr or attempt:
                break
            time.sleep(2)
        if p.returncode != 0:
            raise RuntimeError("mint: " + p.stderr.strip()[:300])
        return p.stdout.strip()


def new_workdir() -> Path:
    return Path(tempfile.mkdtemp(prefix="negative-"))


def require_tools(*tools: str) -> None:
    from shutil import which

    missing = [t for t in tools if not which(t)]
    if missing:
        raise Skip("missing tools: " + ", ".join(missing))
