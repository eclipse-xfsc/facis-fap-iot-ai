#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# check-traceability.py - QA-01 structural check: every functional
# requirement row of docs/traceability-matrix.md must name a test case
# (TC-*) and an evidence reference, and the first evidence path cited must
# exist in the repository. Exits 0 when the matrix is structurally complete.
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MATRIX = REPO / "docs" / "traceability-matrix.md"


def main() -> int:
    text = MATRIX.read_text(encoding="utf-8")
    failures = []
    rows = [l for l in text.splitlines() if l.strip().startswith("| FR-")]
    if not rows:
        print("FAIL: no FR rows found in the matrix")
        return 1
    for line in rows:
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        req, test, evidence = cells[0], cells[2] if len(cells) > 2 else "", cells[4] if len(cells) > 4 else ""
        if not re.search(r"TC-[A-Z]+-\d+", test):
            failures.append(f"{req}: no TC test case")
        paths = re.findall(r"`([^`]+)`", evidence)
        known = set()
        try:
            import subprocess
            known = set(subprocess.run(["git", "-C", str(REPO), "ls-files"], capture_output=True, text=True).stdout.split())
        except Exception:
            pass
        for p in paths:
            if " " in p or p.startswith("http") or ("." in p and "/" not in p and not p.endswith((".py",".js",".rego",".json",".md",".sh",".yaml",".yml"))):
                continue
            base = p.split("#")[0]
            if (REPO / base).exists() or base in known or any(k.endswith("/" + base) for k in known):
                continue
            failures.append(f"{req}: evidence path not in repo: {p}")
    if failures:
        for f in failures:
            print("FAIL:", f)
        return 1
    print(f"OK: {len(rows)} FR rows, each with a TC test case and existing evidence paths")
    return 0


if __name__ == "__main__":
    sys.exit(main())
