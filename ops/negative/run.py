#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Live runner of the negative test suite.

Plays every catalogue case that has a live step against one target and writes
the results table (results.md, results.json). Every case expects a refusal;
the verdicts are PASS, FAIL (accepted or no answer: not fail closed), OTHER
CONTROL (refused, but not by a control the case expects), KNOWN GAP, GAP
CLOSED (a known gap now refused: remove its gap marker), SKIP, PLANNED (live
step not written yet) and ERROR (the runner or environment failed).

  run.py --list                                   the cases and their live steps
  run.py --target targets/<name>.env [--only guard,oauth] [--case NEG-GUARD-001]
         [--report <dir>]

The exit status is 1 when any case FAILs, has OTHER CONTROL, GAP CLOSED or
ERROR, or when nothing was played; 2 on a catalogue error or a wrong selection. Needs: Python 3.10+, PyYAML, node 20+ (test wallet, minting), kubectl
(logs, port-forwards) for the cases that use them.
"""

from __future__ import annotations

import argparse
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from negsuite import areas  # noqa: E402,F401  (registers the steps)
from negsuite import catalogue, outage, report, target, verdict  # noqa: E402
from negsuite.kube import Kube  # noqa: E402
from negsuite.steps import STEPS, Ctx, REPO, new_workdir  # noqa: E402


# the areas whose cases change the target: they issue and revoke credentials, log in and
# lift lockouts, register clients, cut dependencies off, start probes. Only exposure reads.
CHANGES_TARGET = outage.SWEEP_AREAS | {"oauth"}


def _select(cases, only: list[str], ids: list[str]):
    out = [c for c in cases if c.live]
    if only:
        out = [c for c in out if c.live_step and c.live_step.split(".")[0] in only]
    if ids:
        out = [c for c in out if c.id in ids]

    def key(c):
        s = STEPS.get(c.live_step or "")
        return (c.live_step.split(".")[0] if c.live_step else "~", s.order if s else 1000, c.id)

    return sorted(out, key=key)


def _git_head() -> str:
    """The commit, marked ``-dirty`` when the working tree has changes (the suite
    that ran is then not exactly that commit)."""
    try:
        return (
            subprocess.run(
                ["git", "-C", str(REPO), "describe", "--always", "--dirty", "--abbrev=7"],
                capture_output=True,
                text=True,
                timeout=10,
            ).stdout.strip()
            or "-"
        )
    except OSError:
        return "-"


def _terminate(signum, _frame):
    # Python's default SIGTERM ends the process without running ``finally``: raise instead,
    # so an outage policy or a probe pod is removed when the run is stopped
    raise SystemExit(128 + signum)


def _play(selected, ctx, rows: list, verdicts: list) -> None:
    for c in selected:
        outcome, skipped = None, None
        if c.live_step:
            ctx.state["case_started"] = time.time()
            for key in ("mark", "log_mark"):  # an earlier case's login is not where this case's log reads start
                ctx.state.pop(key, None)
            ctx.kube.forget_marks()
            ctx.state["case"] = c
            try:
                if c.live_step.split(".")[0] in CHANGES_TARGET and not ctx.target.flag("TEST_TARGET"):
                    raise verdict.Skip(
                        "changes the target (credentials, revocations, lockouts, outages, probes): set "
                        "TEST_TARGET=yes in the target file of a test target"
                    )
                outcome = STEPS[c.live_step].fn(ctx)
                if outcome is None:
                    outcome = verdict.Outcome(answer=verdict.ERROR, detail="the live step returned no outcome")
            except verdict.Skip as e:
                skipped = str(e)
            except Exception as e:  # noqa: BLE001 - reported as ERROR, the run goes on
                outcome = verdict.Outcome(answer=verdict.ERROR, detail=f"{type(e).__name__}: {e}")
        v = verdict.decide(c, outcome, skipped)
        verdicts.append(v)
        detail = skipped or (outcome.detail if outcome else "live step not written yet")
        observed = (outcome.control or outcome.answer) if outcome else ""
        rows.append(report.row(c, v, observed, outcome.http if outcome else None, detail))
        print(f"  {v:13} {c.id:16} {c.title}" + (f"  [{detail}]" if v != verdict.PASS else ""))


def _sweep(ctx, selected, when: str) -> None:
    """Remove what an earlier, interrupted run left on the target (outage policies,
    probe pods and namespaces), and say so loudly when that fails. Only when the
    selection has a case of an area that creates them (``outage.SWEEP_AREAS``)."""
    if not (ctx.target.get("KUBE_CONTEXT") or ctx.target.get("KUBE_SSH")) or not ctx.target.flag("TEST_TARGET"):
        return  # nothing of the suite's can be there, and nothing is deleted on another target
    if not any(c.live_step and c.live_step.split(".")[0] in outage.SWEEP_AREAS for c in selected):
        return
    try:
        left = outage.sweep(ctx.kube)
    except Exception as e:  # noqa: BLE001 - reported (here and in the report), the run goes on
        print(f"WARNING {when}: could not check for leftovers on the target: {e}", file=sys.stderr)
        ctx.state.setdefault("sweep_failed", []).append(f"{when}: {str(e)[:150]}")
        return
    if left:
        print(f"note {when}: removed leftovers of an earlier run: {', '.join(left)}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--catalogue", type=Path, default=HERE / "cases.yaml")
    ap.add_argument("--target", type=Path)
    ap.add_argument("--only", default="", help="areas, comma separated")
    ap.add_argument("--case", default="", help="case ids, comma separated")
    ap.add_argument("--report", type=Path, help="directory for results.md and results.json")
    ap.add_argument("--list", action="store_true")
    ap.add_argument(
        "--keep-work", action="store_true", help="keep the work directory (test wallet, minted credentials)"
    )
    a = ap.parse_args(argv)

    try:
        cases = catalogue.load(a.catalogue)
    except (catalogue.CatalogueError, OSError, yaml.YAMLError) as e:
        print(f"catalogue errors:\n  {e}", file=sys.stderr)
        return 2
    errors = catalogue.check(cases, REPO, set(STEPS))
    if errors:
        print("catalogue errors:\n  " + "\n  ".join(errors), file=sys.stderr)
        return 2
    only, ids = [x for x in a.only.split(",") if x], [x for x in a.case.split(",") if x]
    areas_known = {s.split(".")[0] for s in STEPS}
    unknown = [x for x in only if x not in areas_known] + [x for x in ids if x not in {c.id for c in cases}]
    if unknown:
        ap.error(f"unknown area or case: {', '.join(unknown)} (areas: {', '.join(sorted(areas_known))})")
    selected = _select(cases, only, ids)
    for c in cases:
        if c.id in ids and c not in selected:
            print(f"note: {c.id} is not played: it has no live step in this selection", file=sys.stderr)
    if not selected:
        ap.error("no case with a live step matches the selection")

    if a.list:
        for c in selected:
            print(f"{c.id:16} {c.live:40} {'gap' if c.gap else '   '} {c.title}")
        return 0
    if not a.target:
        ap.error("--target is required (or --list)")

    if a.report and a.report.exists() and not a.report.is_dir():
        ap.error(f"--report {a.report}: not a directory")
    try:
        tgt = target.load(a.target)
    except (OSError, UnicodeError, ValueError) as e:
        print(f"target {a.target}: {e}", file=sys.stderr)
        return 2
    ctx = Ctx(target=tgt, work=new_workdir(), kube=Kube(tgt.get("KUBE_CONTEXT") or None, tgt.get("KUBE_SSH") or None))
    rows, verdicts = [], []
    print(f"target {tgt.name}: {len(selected)} case(s)")
    signal.signal(signal.SIGTERM, _terminate)
    signal.signal(signal.SIGHUP, _terminate)
    interrupted = True
    try:
        _sweep(ctx, selected, "before the run")
        _play(selected, ctx, rows, verdicts)
        interrupted = False
    finally:
        try:
            try:
                ctx.kube.close()
            finally:
                _sweep(ctx, selected, "after the run")
        finally:
            if a.keep_work:
                print(f"work files kept in {ctx.work}")
            else:
                # the test wallet holds the holder's key and credentials the target really issued
                shutil.rmtree(ctx.work, ignore_errors=True)
            if a.report:
                # also when the run was stopped: the cases played so far are evidence
                _write_report(a, tgt, rows, interrupted=interrupted, swept=ctx.state.get("sweep_failed", []))
    return _result(verdicts)


def _write_report(a, tgt, rows, interrupted: bool, swept: list[str]) -> None:
    meta = {
        "Date (UTC)": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M"),
        "Target": tgt.name,
        "Repository head": _git_head(),
        "Areas": a.only or "all",
        **({"Cases": a.case} if a.case else {}),
        **({"Run": "interrupted: only the cases above were played"} if interrupted else {}),
        **({"Leftover check": "FAILED " + "; ".join(swept)} if swept else {}),
    }
    redact = report.redactor(tgt.hosts_to_redact(), tgt.names_to_redact())
    j, m = report.write(rows, a.report, meta, redact)
    print(f"report: {m} and {j}")


def _result(verdicts: list[str]) -> int:
    rc = verdict.exit_code(verdicts)
    played = sum(1 for v in verdicts if v not in (verdict.SKIP, verdict.NOT_WRITTEN))
    if not played:
        print("result: nothing was played (every case skipped or planned)")
        return 1
    if rc:
        print("result: needs attention")
        return rc
    gaps = verdicts.count(verdict.KNOWN_GAP)
    passed = verdicts.count(verdict.PASS)
    print(f"result: {passed} case(s) fail closed" + (f", {gaps} known gap(s) still open (not refused)" if gaps else ""))
    return 0

if __name__ == "__main__":
    sys.exit(main())
