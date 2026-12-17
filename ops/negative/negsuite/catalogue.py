# SPDX-License-Identifier: Apache-2.0
"""The negative test catalogue (cases.yaml): loading and consistency checks.

Each case is one invalid request that must be refused, with where it is
tested: ``unit`` (a node:test / rego / unittest test by file and name),
``wiring`` (the real ORCE image with stub dependencies) and ``live`` (a step
of the live runner, ``<area>.<step>``). A tier may be ``planned`` while its
test is not written yet. ``gap`` marks a case the system does not refuse
today: its tests are expected to fail until the gap is fixed.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

ID_RE = re.compile(r"^NEG-[A-Z0-9]+-\d{3}$")
LIVE_RE = re.compile(r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$")
BOUNDARIES = {"TB1", "TB2", "TB3"}
CLASSES = {
    "expired",
    "not_yet_valid",
    "revoked",
    "foreign_issuer",
    "replay",
    "wrong_audience",
    "holder_mismatch",
    "unmet_policy",
    "malformed",
    "missing_auth",
    "dependency_down",
    "lockout",
    "exposure",
    "network",
    "configuration",
}
PLANNED = "planned"


@dataclass(frozen=True)
class UnitRef:
    file: str
    test: str


@dataclass(frozen=True)
class Gap:
    reason: str
    owner: str


@dataclass(frozen=True)
class Case:
    id: str
    title: str
    boundary: str
    component: str
    cls: str
    requirements: tuple[str, ...]
    expect: tuple[str, ...]
    unit: tuple[UnitRef, ...] | str | None
    wiring: str | None
    live: str | None
    gap: Gap | None
    note: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def live_step(self) -> str | None:
        # a value that is no step name (a list, a number) is check()'s error, not a step
        return self.live if isinstance(self.live, str) and self.live and self.live != PLANNED else None


class CatalogueError(ValueError):
    pass


def _tuple(v: Any) -> tuple:
    if v is None:
        return ()
    if isinstance(v, (list, tuple)):
        return tuple(v)
    return (v,)


def parse(doc: Any) -> tuple[list[Case], list[str]]:
    """Build the cases from the parsed YAML; return them and the shape errors."""
    errors: list[str] = []
    cases: list[Case] = []
    if not isinstance(doc, dict) or not isinstance(doc.get("cases"), list):
        return [], ["the catalogue must be a mapping with a 'cases' list"]
    for i, raw in enumerate(doc["cases"]):
        where = f"case #{i + 1}"
        if not isinstance(raw, dict):
            errors.append(f"{where}: not a mapping")
            continue
        cid = raw.get("id")
        if isinstance(cid, str):
            where = cid
        known = {
            "id",
            "title",
            "boundary",
            "component",
            "class",
            "requirements",
            "expect",
            "unit",
            "wiring",
            "live",
            "gap",
            "note",
        }
        for k in raw:
            if k not in known:
                errors.append(f"{where}: unknown field '{k}'")
        unit = raw.get("unit")
        unit_refs: tuple[UnitRef, ...] | str | None
        if unit is None or unit == PLANNED:
            unit_refs = unit
        elif isinstance(unit, list) and all(isinstance(u, dict) for u in unit):
            unit_refs = tuple(UnitRef(str(u.get("file", "")), str(u.get("test", ""))) for u in unit)
        else:
            errors.append(f"{where}: unit must be a list of {{file, test}} or 'planned'")
            unit_refs = None
        gap_raw = raw.get("gap")
        gap = None
        if gap_raw is not None:
            if isinstance(gap_raw, dict):
                gap = Gap(str(gap_raw.get("reason") or ""), str(gap_raw.get("owner") or ""))
            else:
                errors.append(f"{where}: gap must be a mapping with reason and owner")
        cases.append(
            Case(
                id=str(cid or ""),
                title=str(raw.get("title") or ""),
                boundary=str(raw.get("boundary") or ""),
                component=str(raw.get("component") or ""),
                cls=str(raw.get("class") or ""),
                requirements=tuple(str(r) for r in _tuple(raw.get("requirements"))),
                expect=tuple(str(e) for e in _tuple(raw.get("expect"))),
                unit=unit_refs,
                wiring=raw.get("wiring"),
                live=raw.get("live"),
                gap=gap,
                note=raw.get("note"),
            )
        )
    return cases, errors


def load(path: Path) -> list[Case]:
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    cases, errors = parse(doc)
    if errors:
        raise CatalogueError("\n".join(errors))
    return cases


JS_TEST_RE = re.compile(r"""\b(?:test|it|describe)\(\s*(['"`])((?:\\.|(?!\1).)*)\1""")
REGO_TEST_RE = re.compile(r"^(test_[A-Za-z0-9_]+)\b", re.M)


_LINE_COMMENT_RE = re.compile(r"^[ \t]*//.*$", re.M)
_BLOCK_COMMENT_RE = re.compile(r"^[ \t]*/\*.*?\*/", re.M | re.S)


def code(path: str, text: str) -> str:
    """The file without its comment lines (a commented-out test is not a test). Only
    comments that start a line: a ``//`` or ``/*`` inside a string stays code."""
    if not path.endswith(".js"):
        return text
    return _LINE_COMMENT_RE.sub("", _BLOCK_COMMENT_RE.sub("", text))


def test_names(path: str, text: str) -> list[str]:
    """The test names a file declares: node:test/mocha titles, or Rego test rules."""
    if path.endswith(".rego"):
        return REGO_TEST_RE.findall(text)
    return [re.sub(r"\\(.)", r"\1", m.group(2)) for m in JS_TEST_RE.finditer(code(path, text))]


def _unit_found(path: str, text: str, name: str) -> bool:
    """A reference names a test when it is part of one test title (a title may cover
    several refusals, and a reference names the one the case is about), or, for a
    table-driven test titled ``'<prefix> — ' + row``, when the title starts with the
    prefix and the row is a string of the file. A Rego reference is a whole rule name."""
    names = test_names(path, text)
    if path.endswith(".rego"):
        return name in names
    if any(name in n for n in names):
        return True
    text = code(path, text)
    for sep in (" — ", " - "):
        if sep in name:
            prefix, row = name.split(sep, 1)
            # the row is the first element of a row of the table the test's loop iterates
            if any(re.search(r"\[\s*(['\"`])" + re.escape(row) + r"\1\s*,", t) for t in _tables(text, prefix + sep)):
                return True
    return False


def _bracketed(text: str, start: int) -> str:
    """The text from ``start`` (just after a ``[``) to its matching ``]``, skipping strings."""
    depth, i, quote = 1, start, ""
    while i < len(text):
        ch = text[i]
        if quote:
            if ch == "\\":
                i += 1
            elif ch == quote:
                quote = ""
        elif ch in "'\"`":
            quote = ch
        elif ch in "[({":
            depth += 1
        elif ch in "])}":
            depth -= 1
            if depth == 0:
                return text[start:i]
        i += 1
    return text[start:]


_LOOP_RE = re.compile(r"for\s*\(\s*const\s*\[\s*(\w+)[^\]]*\]\s*of\s*")


def _tables(text: str, prefix: str) -> list[str]:
    """The source of each table a ``for (const [name, ...] of <table>)`` loop iterates
    when the loop's test is titled ``'<prefix>' + name``."""
    out = []
    for m in _LOOP_RE.finditer(text):
        var, rest = m.group(1), text[m.end() :]
        if rest.startswith("["):
            table = _bracketed(rest, 1)
            body = rest[len(table) + 1 : len(table) + 301]
        else:
            name = re.match(r"\w+", rest)
            if not name:
                continue
            body = rest[name.end() : name.end() + 300]
            # the declaration the loop sees: the last one before it
            decls = list(re.finditer(r"(?:const|let)\s+" + name.group(0) + r"\s*=\s*\[", text[: m.start()]))
            if not decls:
                decls = list(re.finditer(r"(?:const|let)\s+" + name.group(0) + r"\s*=\s*\[", text))
            if not decls:
                continue
            table = _bracketed(text, decls[-1].end())
        title = re.search(r"\b(?:test|it)\(\s*(['\"`])((?:\\.|(?!\1).)*)\1\s*\+\s*" + var + r"\b", body)
        if title and title.group(2) == prefix:
            out.append(table)
    return out


# a known gap's todo test: its todo reason starts with the case id, one id per test
# (closed-gaps.sh reads the same rule from the TAP output: "# TODO NEG-...")
TODO_RE = re.compile(r"""todo:\s*['"`](NEG-[A-Z0-9]+-\d{3}):""")
# a test call with its options object: test('<title>', { todo: '...', ... }, ...)
# (a title may go on with " + ..." after its first string: that string is the title here)
_CALL_OPTS_RE = re.compile(
    r"""\b(test|it|describe)\(\s*(['"`])((?:\\.|(?!\2).)*)\2(\s*\+[^,{}]*)?\s*,\s*\{([^{}]*)\}""", re.S
)
# the wiring specs wiring/run.sh plays (its "all"), whose TAP output closed-gaps.sh checks
WIRING_SPECS = ("guard", "connector")
# the specs whose TAP output closed-gaps.sh checks (CI job unit-gaps, wiring/run.sh): a todo
# elsewhere would satisfy the parity check without ever being checked for closing
SPEC_GLOBS = (
    "services/guard/orce/tests/flows/*.spec.js",
    "services/dsp-connector/orce/tests/flows/*.spec.js",
    "services/ai-insight-service/orce/tests/flows/*.spec.js",
    "services/ai-insight-ui/orce/tests/flows/*.spec.js",
    *(f"ops/negative/wiring/{s}.spec.js" for s in WIRING_SPECS),
)
# Rego has no todo tests: a known gap's policy test asserts today's answer under a
# comment "# known gap NEG-...: ..." right above it, and fails in `opa test` (policy
# bundle workflow) when the gap closes, so it is inverted in the same change
REGO_GAP_RE = re.compile(r"^#\s*known gap (NEG-[A-Z0-9]+-\d{3}):[^\n]*\n(?:#[^\n]*\n)*(test_[A-Za-z0-9_]+)", re.M)
REGO_GLOBS = ("infrastructure/opa/bundle/**/*_test.rego",)


@dataclass(frozen=True)
class Todo:
    file: str
    id: str
    kind: str  # test | it | describe | rego
    title: str
    options: str
    prefix: bool = False  # the title goes on with " + ...": only its start is known


def todo_tests(repo: Path) -> tuple[list[Todo], list[str]]:
    """Every todo test of a known gap in the checked specs, and errors for a todo
    that is not in a test's own options (it would not be reported as that test's)."""
    out, errors = [], []
    for g in SPEC_GLOBS:
        for f in sorted(repo.glob(g)):
            if "node_modules" in f.parts:
                continue
            rel = str(f.relative_to(repo))
            text = code(rel, f.read_text(encoding="utf-8"))
            found = 0
            for m in _CALL_OPTS_RE.finditer(text):
                for i in TODO_RE.findall(m.group(5)):
                    out.append(Todo(rel, i, m.group(1), re.sub(r"\\(.)", r"\1", m.group(3)), m.group(5), bool(m.group(4))))
                    found += 1
            for t in _table_todos(rel, text):
                out.append(t)
                found += 1
            if found != len(TODO_RE.findall(text)):
                errors.append(f"{rel}: a NEG todo outside a test's options object")
    return out, errors


def _table_todos(rel: str, text: str) -> list[Todo]:
    """Todos in the rows of a test table: ``for (const [name, ..., opts] of rows)
    test('<prefix>' + name, opts, ...)``, a row ``['<name>', ..., { todo: '...' }]``
    is the test titled ``<prefix><name>`` with that todo."""
    out = []
    for m in _LOOP_RE.finditer(text):
        var, rest = m.group(1), text[m.end() :]
        if rest.startswith("["):
            table, body = _bracketed(rest, 1), ""
            body = rest[len(table) + 1 : len(table) + 301]
        else:
            name = re.match(r"\w+", rest)
            decls = list(re.finditer(r"(?:const|let)\s+" + re.escape(name.group(0)) + r"\s*=\s*\[", text[: m.start()])) if name else []
            if not decls:
                continue
            table = _bracketed(text, decls[-1].end())
            body = rest[name.end() : name.end() + 300]
        call = re.search(r"\b(test|it|describe)\(\s*(['\"`])((?:\\.|(?!\2).)*)\2\s*\+\s*" + var + r"\b\s*,\s*\w+", body)
        if not call:
            continue
        i = 0
        while i < len(table):
            if table[i] in "'\"`":  # a string between rows
                q, i = table[i], i + 1
                while i < len(table) and table[i] != q:
                    i += 2 if table[i] == "\\" else 1
            elif table[i] == "[":
                row = _bracketed(table, i + 1)
                first = re.match(r"\s*(['\"`])((?:\\.|(?!\1).)*)\1", row)
                for opts in re.findall(r"\{([^{}]*)\}", row):
                    for tid in TODO_RE.findall(opts):
                        title = re.sub(r"\\(.)", r"\1", call.group(3) + (first.group(2) if first else ""))
                        out.append(Todo(rel, tid, call.group(1), title, opts))
                i += len(row) + 1
            i += 1
    return out


def rego_gap_tests(repo: Path) -> list[Todo]:
    """Every Rego test marked as a known gap: Rego has no todo, so the test asserts
    today's answer under a ``# known gap NEG-...:`` comment and fails when the gap closes."""
    out = []
    for g in REGO_GLOBS:
        for f in sorted(repo.glob(g)):
            rel = str(f.relative_to(repo))
            out += [Todo(rel, i, "rego", name, "") for i, name in REGO_GAP_RE.findall(f.read_text(encoding="utf-8"))]
    return out


def todo_ids(repo: Path) -> dict[str, set[str]]:
    """The NEG ids of every todo test (a known gap that must still fail), and of every
    Rego test marked as a known gap, by file."""
    out: dict[str, set[str]] = {}
    for t in todo_tests(repo)[0] + rego_gap_tests(repo):
        out.setdefault(t.file, set()).add(t.id)
    return out


def check(cases: list[Case], repo: Path, live_steps: set[str] | None = None, whole: bool = True) -> list[str]:
    """Consistency errors: ids, required fields, tiers, gaps, unit references and,
    when given, live steps the runner does not define. ``whole``: the cases are the
    whole catalogue, so every todo test of the repository must be one of its gaps."""
    errors: list[str] = []
    seen: set[str] = set()
    file_cache: dict[str, str | None] = {}
    for c in cases:
        w = c.id or "(no id)"
        if not ID_RE.match(c.id):
            errors.append(f"{w}: id must look like NEG-<AREA>-<nnn>")
        if c.id in seen:
            errors.append(f"{w}: duplicate id")
        seen.add(c.id)
        if not c.title:
            errors.append(f"{w}: no title")
        if c.boundary not in BOUNDARIES:
            errors.append(f"{w}: boundary must be one of {sorted(BOUNDARIES)}")
        if not c.component:
            errors.append(f"{w}: no component")
        if c.cls not in CLASSES:
            errors.append(f"{w}: class '{c.cls}' is not one of {sorted(CLASSES)}")
        if not (c.unit or c.wiring or c.live):
            errors.append(f"{w}: no tier (unit, wiring or live)")
        for tier, v in (("wiring", c.wiring), ("live", c.live)):
            if v is not None and v != PLANNED and not (isinstance(v, str) and LIVE_RE.match(v)):
                errors.append(f"{w}: {tier} must be '<area>.<step>' or 'planned'")
        if c.live_step and not c.expect:
            errors.append(f"{w}: a live case needs 'expect' (the controls that may refuse it)")
        if c.live_step and live_steps is not None and c.live_step not in live_steps:
            errors.append(f"{w}: live step '{c.live_step}' is not defined by the runner")
        if c.gap is not None and (not c.gap.reason.strip() or not c.gap.owner.strip()):
            errors.append(f"{w}: a gap needs a reason and an owner")
        if c.wiring and c.wiring != PLANNED and isinstance(c.wiring, str) and LIVE_RE.match(c.wiring):
            spec = c.wiring.split(".")[0]
            wf = f"ops/negative/wiring/{spec}.spec.js"
            if wf not in file_cache:
                try:
                    file_cache[wf] = code(wf, (repo / wf).read_text(encoding="utf-8"))
                except OSError:
                    file_cache[wf] = None
            text = file_cache[wf]
            if spec not in WIRING_SPECS:
                errors.append(f"{w}: wiring/run.sh plays only {', '.join(WIRING_SPECS)}, not {wf}")
            elif text is None:
                errors.append(f"{w}: wiring file not found: {wf}")
            elif not any(q + c.id + ":" in text for q in ("'", '"', "`")):
                errors.append(f"{w}: no wiring test named '{c.id}: ...' in {wf}")
        if isinstance(c.unit, tuple):
            for ref in c.unit:
                if not ref.file or not ref.test:
                    errors.append(f"{w}: unit reference needs file and test")
                    continue
                if ref.file not in file_cache:
                    p = (repo / ref.file).resolve()
                    try:
                        p.relative_to(repo.resolve())
                        file_cache[ref.file] = p.read_text(encoding="utf-8")
                    except (OSError, ValueError):
                        file_cache[ref.file] = None
                text = file_cache[ref.file]
                if text is None:
                    errors.append(f"{w}: unit file not found: {ref.file}")
                elif not _unit_found(ref.file, text, ref.test):
                    errors.append(f"{w}: test '{ref.test}' not found in {ref.file}")
    errors += _gap_parity(cases, repo, whole)
    return errors


def _gap_parity(cases: list[Case], repo: Path, whole: bool) -> list[str]:
    """A known gap with unit or wiring tests has a todo (in Rego: a marked test), named
    with its id, on one of the tests the case references (it fails while the gap is
    open); every todo is a
    known gap's, on a test (not a suite: node 20 and 22 report those differently)
    that is not skipped, and on a test its case references."""
    todos, errors = todo_tests(repo)
    todos += rego_gap_tests(repo)
    by_id = {c.id: c for c in cases}
    for t in todos:
        c = by_id.get(t.id)
        if c is None and not whole:
            continue
        if c is None:
            errors.append(f"{t.file}: todo for {t.id}, which is not in the catalogue")
            continue
        if c.gap is None:
            errors.append(f"{t.id}: a todo test in {t.file}, but the case is not a known gap")
        if t.kind == "describe":
            errors.append(f"{t.id}: the todo in {t.file} is on a describe(), not on a test")
        if re.search(r"\b(skip|only)\s*:", t.options):
            errors.append(f"{t.id}: the todo test '{t.title}' in {t.file} is skipped or exclusive")
        if not _references(c, t):
            errors.append(f"{t.id}: the todo in {t.file} is on '{t.title}', not on a test the case references")
    for c in cases:
        if c.gap is None:
            continue
        files = {r.file for r in c.unit} if isinstance(c.unit, tuple) else set()
        if isinstance(c.wiring, str) and LIVE_RE.match(c.wiring):
            files.add(f"ops/negative/wiring/{c.wiring.split('.')[0]}.spec.js")
        if files and not any(t.id == c.id and t.file in files and _references(c, t) for t in todos):
            errors.append(f"{c.id}: a known gap, but none of its tests ({', '.join(sorted(files))}) is a todo (or marked Rego test) named with its id")
    return errors


def _references(c: Case, t: Todo) -> bool:
    """The todo test is one the case references: a unit test it names, or its wiring
    test (titled with the case id)."""
    if t.file.startswith("ops/negative/wiring/"):
        return t.title.startswith(c.id + ":")
    if not isinstance(c.unit, tuple):
        return False
    if t.kind == "rego":
        return any(r.file == t.file and r.test == t.title for r in c.unit)
    return any(r.file == t.file and r.test and (r.test in t.title or (t.prefix and r.test.startswith(t.title))) for r in c.unit)


def coverage(cases: list[Case]) -> dict[str, int]:
    """Counts per tier state, for the check's summary line."""
    out = {"cases": len(cases), "gaps": sum(1 for c in cases if c.gap)}
    for tier in ("unit", "wiring", "live"):
        vals = [getattr(c, tier) for c in cases]
        out[f"{tier}_written"] = sum(1 for v in vals if v and v != PLANNED)
        out[f"{tier}_planned"] = sum(1 for v in vals if v == PLANNED)
    return out
