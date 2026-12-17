# SPDX-License-Identifier: Apache-2.0
"""The results of a live run: results.json and results.md.

Host names of the target are written as ``<first label>.<target>``, their
domains and the target's other names (the ssh host, its user, the kubectl
contexts) as ``<target>``, and IP addresses as ``<ip>``, so the markdown can be
committed as evidence; the raw output (the console too) stays with whoever ran
the suite.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, asdict
from pathlib import Path

from .catalogue import Case
from .verdict import FAILING, KNOWN_GAP, NOT_WRITTEN, SKIP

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


def redactor(hosts: list[str], names: list[str] = ()):
    """Each host becomes ``<first label>.<target>`` (``login.<target>``), so the
    hosts stay apart without their domain, and the domain itself (another host of
    it too) ``<target>``; each of ``names`` becomes ``<target>``. IP addresses
    become ``<ip>``."""
    def word(n: str):
        return re.compile(r"(?<![\w-])" + re.escape(n) + r"(?![\w-])", re.IGNORECASE)

    # the names first: one may hold a host (user@host), which must go whole
    pats = [(word(n), "<target>") for n in sorted(set(names), key=len, reverse=True) if n]
    pats += [
        (re.compile(re.escape(h), re.IGNORECASE), (h.split(".")[0] + ".<target>") if h.count(".") >= 2 else "<target>")
        for h in hosts
    ]
    domains = {h.split(".", 1)[1] for h in hosts if h.count(".") >= 2}
    pats += [(word(d), "<target>") for d in sorted(domains, key=len, reverse=True)]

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
    played = [r for r in clean if r.verdict not in (SKIP, NOT_WRITTEN)]
    gaps = sum(1 for r in clean if r.verdict == KNOWN_GAP)
    if failing:
        end = f"{len(failing)} case(s) need attention."
    elif not played:
        end = "Nothing was played: every case was skipped or planned."
    else:
        open_gaps = f" {gaps} known gap(s) are still open (the request was not refused: accepted, or no answer)."
        end = "No case failed." + (open_gaps if gaps else "")
    lines += ["", end, ""]
    m = out / "results.md"
    m.write_text("\n".join(lines), encoding="utf-8")
    return j, m
