# SPDX-License-Identifier: Apache-2.0
"""What one live case observed, and the verdict it gets against the catalogue.

Every case expects a refusal. ``expect`` names the controls allowed to refuse
it: ``guard`` (any guard refusal), ``guard:<words>`` (a guard refusal whose
reason contains those words), ``verifier:<words>`` (the reason in the verifier's
log), ``hydra:<error>``, ``connector:<code>``, ``gateway``, ``network`` and so
on; a login attempt that ended without a reason is ``attempt:<state>``; a control matches an expectation equal to
it or to one of its prefixes, and ``<component>:<words>`` also matches a
reason that contains the words.
"""

from __future__ import annotations

from dataclasses import dataclass

from .catalogue import Case
from .httpc import read_timeout

# observed answers
REFUSED = "refused"
ACCEPTED = "accepted"
NO_ANSWER = "no_answer"  # timed out or hung: not fail closed
ERROR = "error"  # the runner or the environment failed: no verdict on the system

# verdicts
PASS = "PASS"
FAIL = "FAIL"
OTHER_CONTROL = "OTHER CONTROL"
KNOWN_GAP = "KNOWN GAP"
GAP_CLOSED = "GAP CLOSED"
SKIP = "SKIP"
NOT_WRITTEN = "PLANNED"
RUN_ERROR = "ERROR"

FAILING = {FAIL, OTHER_CONTROL, GAP_CLOSED, RUN_ERROR}


@dataclass
class Outcome:
    answer: str
    control: str | None = None
    http: int | None = None
    detail: str = ""

    @classmethod
    def refused(cls, control: str, http: int | None = None, detail: str = "") -> Outcome:
        return cls(REFUSED, control, http, detail)

    @classmethod
    def accepted(cls, http: int | None = None, detail: str = "") -> Outcome:
        return cls(ACCEPTED, None, http, detail)

    @classmethod
    def no_answer(cls, detail: str = "") -> Outcome:
        return cls(NO_ANSWER, None, None, detail)

    @classmethod
    def unanswered(cls, error: str | None, what: str = "") -> Outcome:
        """A request without an HTTP answer: a timeout is no answer (not fail
        closed); a connection that could not be made says nothing (an error)."""
        pre = f"{what}: " if what else ""
        if read_timeout(error):
            return cls.no_answer(pre + (error or "timed out"))
        return cls(ERROR, None, None, pre + f"not reached ({error or 'no answer'})")


class Skip(Exception):
    """The case cannot be played on this target (a component is not deployed,
    a setting is missing). Reported, never counted as a pass."""


def control_matches(observed: str | None, expected: str) -> bool:
    if not observed:
        return False
    o, e = observed.lower(), expected.lower()
    if e == "*" or o == e or o.startswith(e + ":"):
        return True
    if ":" in e and ":" in o:
        ec, ew = e.split(":", 1)
        oc, ow = o.split(":", 1)
        return ec == oc and ew in ow
    return False


def decide(case: Case, outcome: Outcome | None, skipped: str | None = None) -> str:
    """The verdict of one case. ``outcome`` is None when the live step is not run
    (planned, or skipped with ``skipped`` as the reason)."""
    if outcome is None:
        return SKIP if skipped else NOT_WRITTEN
    if outcome.answer == ERROR:
        return RUN_ERROR
    if outcome.answer == REFUSED:
        v = PASS if any(control_matches(outcome.control, e) for e in case.expect) else OTHER_CONTROL
    elif outcome.answer in (ACCEPTED, NO_ANSWER):
        v = FAIL
    else:
        return RUN_ERROR
    if case.gap is not None:
        # refused by a control the case does not name says nothing about the gap
        return {PASS: GAP_CLOSED, FAIL: KNOWN_GAP}.get(v, v)
    return v


def exit_code(verdicts: list[str]) -> int:
    return 1 if any(v in FAILING for v in verdicts) else 0
