#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Checks the negative test catalogue (cases.yaml): ids, required fields, every
unit reference names a test that exists, every live step is defined by the
runner, every gap has a reason and an owner. Prints the coverage counts.
Exit 1 on any error. Run by CI (.github/workflows/negative-suite.yml)."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import yaml  # noqa: E402

from negsuite import areas  # noqa: E402,F401
from negsuite import catalogue  # noqa: E402
from negsuite.steps import REPO, STEPS  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--catalogue", type=Path, default=HERE / "cases.yaml")
    a = ap.parse_args(argv)
    try:
        cases = catalogue.load(a.catalogue)
    except (OSError, catalogue.CatalogueError, yaml.YAMLError) as e:
        print(f"catalogue: {e}", file=sys.stderr)
        return 1
    errors = catalogue.check(cases, REPO, set(STEPS))
    used = {c.live_step for c in cases if c.live_step}
    for s in sorted(set(STEPS) - used):
        errors.append(f"live step '{s}' is not used by any case")
    for e in errors:
        print(f"error: {e}", file=sys.stderr)
    cov = catalogue.coverage(cases)
    print(
        "cases {cases}, known gaps {gaps}; unit {unit_written} written / {unit_planned} planned; "
        "wiring {wiring_written} / {wiring_planned}; live {live_written} / {live_planned}".format(**cov)
    )
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
