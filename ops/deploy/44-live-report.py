# SPDX-License-Identifier: Apache-2.0
"""The hub's report from the two result files of the live suite (44-live-suite.sh publish)."""
import json
import sys
from collections import Counter
from pathlib import Path

import yaml

base, cluster = Path(sys.argv[1]), sys.argv[2]
STATUS = {"PASS": "pass", "FAIL": "fail", "OTHER CONTROL": "other", "KNOWN GAP": "gap", "GAP CLOSED": "pass", "SKIP": "skip", "ERROR": "error"}
results, meta = {}, {}
# a case played again (reports/rerun-*, optional) replaces its first result
for part in ("guard", "dsp", "rerun-guard", "rerun-dsp", "rerun-exposure", "rerun-guard-limit", "rerun-guard-limit2"):
    f = base / "reports" / part / "results.json"
    if part.startswith("rerun") and not f.exists():
        continue
    rep = json.loads(f.read_text())
    if not part.startswith("rerun"):
        meta = rep["meta"]
    # a case skipped in a replay keeps the verdict it had
    results.update({r["id"]: r for r in rep["results"] if r["verdict"] != "SKIP" or r["id"] not in results})
cat = yaml.safe_load((base / "src/ops/negative/cases.yaml").read_text())
notes = base / "notes.json"  # wording for the page, by case id: the raw details stay in reports/
notes = json.loads(notes.read_text()) if notes.exists() else {}
cases = []
for c in cat["cases"]:
    r = results.get(c["id"])
    if not r and not c.get("live"):
        continue
    status = STATUS[r["verdict"]] if r else "planned"
    cases.append({"id": c["id"], "requirements": ", ".join(c.get("requirements") or []), "title": c["title"], "status": status, "note": notes.get(c["id"], "")})
order = ["fail", "error", "other", "gap", "pass", "skip", "planned"]
cases.sort(key=lambda x: (order.index(x["status"]), x["id"]))
n = Counter(x["status"] for x in cases)
print(json.dumps({"finishedAt": meta["Date (UTC)"] + " UTC", "cluster": cluster, "commit": meta["Repository head"].removesuffix("-dirty").rsplit("-g", 1)[-1], "counts": {k: n[k] for k in order}, "notes": notes.get("_page", []), "cases": cases}, indent=1))
