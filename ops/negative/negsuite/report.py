# SPDX-License-Identifier: Apache-2.0
"""The results of a live run: results.json and results.md.

Host names of the target are written as ``<first label>.<target>`` (other
names of it, such as the ssh host, as ``<target>``) and IP addresses as
``<ip>``, so the markdown can be committed as evidence; the raw output stays
with whoever ran the suite.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, asdict
from pathlib import Path

from .catalogue import Case
from .verdict import FAILING

_IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
# an IPv6 address: eight groups, or a "::" compression (clock times have neither)
_IPV6 = re.compile(
    r"(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?)(?![\w:])",
    re.IGNORECASE,
)


@dataclass
class Row:
    id: str
    title: str
    cls: str
    boundary: str
    component: str
    expected: str
    observed: str
    http: str
    verdict: str
    detail: str
    gap: str


def redactor(hosts: list[str]):
    """Each host becomes ``<first label>.<target>`` (``login.<target>``), so the
    hosts stay apart without their domain; IPv4 addresses become ``<ip>``."""
    pats = [
        (re.compile(re.escape(h), re.IGNORECASE), (h.split(".")[0] + ".<target>") if h.count(".") >= 2 else "<target>")
        for h in hosts
    ]

    def redact(s: str) -> str:
        for p, repl in pats:
            s = p.sub(repl, s)
        s = _IPV4.sub("<ip>", s)
        return _IPV6.sub(lambda m: "<ip>" if m.group(0) != "::" else m.group(0), s)

    return redact


def row(case: Case, verdict: str, observed: str, http: int | None, detail: str) -> Row:
    return Row(
        id=case.id,
        title=case.title,
        cls=case.cls,
        boundary=case.boundary,
        component=case.component,
        expected=", ".join(case.expect) or "-",
        observed=observed or "-",
        http=str(http) if http is not None else "-",
        verdict=verdict,
        detail=detail,
        gap=case.gap.reason if case.gap else "",
    )


def _cell(s: str) -> str:
    return s.replace("|", "\\|").replace("\n", " ").strip()


def write(rows: list[Row], out: Path, meta: dict, redact) -> tuple[Path, Path]:
    out.mkdir(parents=True, exist_ok=True)
    clean = [Row(**{k: redact(v) if isinstance(v, str) else v for k, v in asdict(r).items()}) for r in rows]
    meta = {k: redact(str(v)) for k, v in meta.items()}
    counts = Counter(r.verdict for r in clean)
    j = out / "results.json"
    j.write_text(
        json.dumps({"meta": meta, "counts": dict(counts), "results": [asdict(r) for r in clean]}, indent=2) + "\n",
        encoding="utf-8",
    )
    lines = [
        "# Negative test suite: live results",
        "",
        "| Item | Value |",
        "|---|---|",
    ]
    lines += [f"| {_cell(k)} | {_cell(v)} |" for k, v in meta.items()]
    lines += [
        "",
        "**Verdicts:** " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())),
        "",
        "| Case | Class | Boundary | Expected control | Observed | HTTP | Verdict | Detail |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for r in clean:
        detail = r.detail + (f" (known gap: {r.gap})" if r.gap else "")
        lines.append(
            f"| {r.id} {_cell(r.title)} | {r.cls} | {r.boundary} | {_cell(r.expected)} | "
            f"{_cell(r.observed)} | {r.http} | **{r.verdict}** | {_cell(detail)} |"
        )
    failing = [r for r in clean if r.verdict in FAILING]
    lines += ["", f"{len(failing)} case(s) need attention." if failing else "No case failed.", ""]
    m = out / "results.md"
    m.write_text("\n".join(lines), encoding="utf-8")
    return j, m
