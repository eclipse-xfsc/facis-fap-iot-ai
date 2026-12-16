# SPDX-License-Identifier: Apache-2.0
"""Unit tests of the negative suite's runner: catalogue rules, verdicts,
report redaction and target files. Run: python3 -m unittest discover -s ops/negative/tests"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from negsuite import areas  # noqa: E402,F401
from negsuite import catalogue, report, target, verdict  # noqa: E402
from negsuite.steps import REPO, STEPS  # noqa: E402

GUARD_SPEC = "services/guard/orce/tests/flows/guard-login.spec.js"


def case(**kw) -> dict:
    c = {
        "id": "NEG-T-001",
        "title": "t",
        "boundary": "TB2",
        "component": "guard",
        "class": "replay",
        "expect": ["guard:nonce"],
        "live": "guard.nonce",
    }
    c.update(kw)
    return c


def check(*cases: dict, steps=None) -> list[str]:
    parsed, errors = catalogue.parse({"cases": list(cases)})
    return errors + catalogue.check(parsed, REPO, steps if steps is not None else set(STEPS), whole=False)


class CatalogueTest(unittest.TestCase):
    def test_the_repository_catalogue_is_consistent(self):
        cases = catalogue.load(HERE / "cases.yaml")
        self.assertEqual(catalogue.check(cases, REPO, set(STEPS)), [])
        self.assertTrue(
            {c.live_step for c in cases if c.live_step} == set(STEPS),
            "every live step is used by a case, and every case's step exists",
        )

    def test_a_valid_case_passes(self):
        self.assertEqual(check(case()), [])

    def test_ids_must_be_well_formed_and_unique(self):
        self.assertTrue(any("id must look like" in e for e in check(case(id="guard-1"))))
        self.assertTrue(any("duplicate id" in e for e in check(case(), case())))

    def test_boundary_class_and_unknown_fields(self):
        self.assertTrue(any("boundary" in e for e in check(case(boundary="TB9"))))
        self.assertTrue(any("class" in e for e in check(case(**{"class": "spooky"}))))
        self.assertTrue(any("unknown field" in e for e in check(case(severity="high"))))

    def test_a_case_needs_a_tier_and_a_live_case_needs_expect(self):
        self.assertTrue(any("no tier" in e for e in check(case(live=None))))
        self.assertTrue(any("needs 'expect'" in e for e in check(case(expect=[]))))
        self.assertEqual(check(case(live="planned", expect=[])), [])

    def test_live_steps_must_exist(self):
        self.assertTrue(any("not defined by the runner" in e for e in check(case(live="guard.no_such_step"))))
        self.assertTrue(any("must be '<area>.<step>'" in e for e in check(case(live="Guard Nonce"))))

    def test_a_gap_needs_reason_and_owner(self):
        self.assertTrue(any("gap needs" in e for e in check(case(gap={"reason": "x", "owner": ""}))))
        self.assertTrue(any("gap must be a mapping" in e for e in check(case(gap="yes"))))

    def test_unit_references_must_name_an_existing_test(self):
        ok = case(unit=[{"file": GUARD_SPEC, "test": "SD-JWT VC: no key-binding JWT is refused"}])
        self.assertEqual(check(ok), [])
        table = case(unit=[{"file": GUARD_SPEC, "test": "SD-JWT VC: refused — wrong nonce in the key binding"}])
        self.assertEqual(check(table), [], "a table-driven test is found by its prefix and its row")
        missing = case(unit=[{"file": GUARD_SPEC, "test": "SD-JWT VC: refused — a row that does not exist"}])
        self.assertTrue(any("not found in" in e for e in check(missing)))
        nofile = case(unit=[{"file": "services/guard/no-such.spec.js", "test": "x"}])
        self.assertTrue(any("unit file not found" in e for e in check(nofile)))
        outside = case(unit=[{"file": "../../etc/passwd", "test": "root"}])
        self.assertTrue(any("unit file not found" in e for e in check(outside)), "no reads outside the repository")


    def test_a_reference_must_name_a_declared_test_not_any_text(self):
        comment = case(unit=[{"file": GUARD_SPEC, "test": "the guard does not check when"}])
        self.assertTrue(any("not found in" in e for e in check(comment)), "text outside a test title is no test")
        rego = "infrastructure/opa/bundle/login/login_test.rego"
        self.assertEqual(check(case(unit=[{"file": rego, "test": "test_fixture_login_deny_no_roles"}])), [])
        self.assertTrue(any("not found in" in e for e in check(case(unit=[{"file": rego, "test": "test_fixture_login"}]))))

    def test_a_table_row_is_the_first_element_of_a_row(self):
        for not_a_row in ("SD-JWT VC: refused — expired", "SD-JWT VC: refused — ES256"):
            self.assertTrue(any("not found in" in e for e in check(case(unit=[{"file": GUARD_SPEC, "test": not_a_row}]))))

    def test_the_table_is_the_one_the_loop_iterates(self):
        text = (
            "const cases = [\n    ['only in A', 1],\n    ];\n"
            "for (const [name, v] of cases) { test('A — ' + name, () => {}); }\n"
            "const other = [\n['only in B', 2],\n];\n"
            "function f() { const cases = [['only in C', 3]];\n"
            "for (const [name, v] of cases) { test('C — ' + name, () => {}); } }\n"
        )
        found = catalogue._unit_found
        self.assertTrue(found("x.spec.js", text, "A — only in A"))
        self.assertFalse(found("x.spec.js", text, "A — only in B"), "an indented ]; ends the table")
        self.assertTrue(found("x.spec.js", text, "C — only in C"))
        self.assertFalse(found("x.spec.js", text, "C — only in A"), "the declaration the loop sees")

    def test_known_gaps_and_todo_tests_match(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            spec = repo / "services/guard/orce/tests/flows/x.spec.js"
            spec.parent.mkdir(parents=True)
            spec.write_text(
                "test('refused one', { todo: 'NEG-T-001: open' }, () => {});\n"
                "test('refused two', () => {});\n"
            )
            ref = [{"file": "services/guard/orce/tests/flows/x.spec.js", "test": "refused one"}]
            gap = {"reason": "r", "owner": "o"}

            def errors(*cs):
                parsed, _ = catalogue.parse({"cases": list(cs)})
                return catalogue.check(parsed, repo)

            self.assertEqual(errors(case(unit=ref, gap=gap)), [])
            self.assertTrue(any("not a known gap" in e for e in errors(case(unit=ref))))
            self.assertTrue(any("not in the catalogue" in e for e in errors(case(id="NEG-T-002", unit=ref))))
            two = [{"file": ref[0]["file"], "test": "refused two"}]
            self.assertTrue(
                any("none of its tests" in e for e in errors(case(unit=ref), case(id="NEG-T-002", unit=two, gap=gap)))
            )


class VerdictTest(unittest.TestCase):
    def c(self, **kw):
        parsed, _ = catalogue.parse({"cases": [case(**kw)]})
        return parsed[0]

    def test_refused_by_an_expected_control_passes(self):
        o = verdict.Outcome.refused("guard:presentation nonce does not match this request")
        self.assertEqual(verdict.decide(self.c(), o), verdict.PASS)
        self.assertEqual(
            verdict.decide(self.c(expect=["verifier", "guard:nonce"]), verdict.Outcome.refused("verifier")),
            verdict.PASS,
        )

    def test_refused_by_another_control_is_not_a_pass(self):
        o = verdict.Outcome.refused("guard:login policy: role not allowed")
        self.assertEqual(verdict.decide(self.c(), o), verdict.OTHER_CONTROL)
        self.assertEqual(
            verdict.decide(self.c(expect=["guard:nonce"]), verdict.Outcome.refused("hydra")), verdict.OTHER_CONTROL
        )

    def test_accepted_or_no_answer_fails(self):
        self.assertEqual(verdict.decide(self.c(), verdict.Outcome.accepted(200)), verdict.FAIL)
        self.assertEqual(verdict.decide(self.c(), verdict.Outcome.no_answer("pending")), verdict.FAIL)

    def test_known_gaps_are_strict(self):
        gap = {"reason": "r", "owner": "o"}
        self.assertEqual(verdict.decide(self.c(gap=gap), verdict.Outcome.accepted(200)), verdict.KNOWN_GAP)
        self.assertEqual(verdict.decide(self.c(gap=gap), verdict.Outcome.refused("guard:nonce")), verdict.GAP_CLOSED)

    def test_a_gap_refused_by_another_control_stays_other_control(self):
        gap = {"reason": "r", "owner": "o"}
        o = verdict.Outcome.refused("hydra:invalid_request")
        self.assertEqual(verdict.decide(self.c(gap=gap), o), verdict.OTHER_CONTROL)

    def test_a_timeout_is_no_answer_a_failed_connection_an_error(self):
        self.assertEqual(verdict.decide(self.c(), verdict.Outcome.unanswered("timed out", "x")), verdict.FAIL)
        self.assertEqual(
            verdict.decide(self.c(), verdict.Outcome.unanswered("[Errno 61] Connection refused", "x")),
            verdict.RUN_ERROR,
        )
        self.assertEqual(verdict.decide(self.c(), verdict.Outcome.unanswered(None)), verdict.RUN_ERROR)

    def test_errors_skips_and_planned_steps(self):
        self.assertEqual(verdict.decide(self.c(), verdict.Outcome(answer=verdict.ERROR)), verdict.RUN_ERROR)
        self.assertEqual(verdict.decide(self.c(), None, skipped="no connector"), verdict.SKIP)
        self.assertEqual(verdict.decide(self.c(live="planned"), None), verdict.NOT_WRITTEN)

    def test_control_matching(self):
        m = verdict.control_matches
        self.assertTrue(m("guard:x", "guard"))
        self.assertTrue(m("hydra:invalid_request", "hydra"))
        self.assertTrue(m("guard:credential revoked or suspended", "guard:revoked"))
        self.assertFalse(m("guardian", "guard"))
        self.assertFalse(m("connector:revoked", "guard:revoked"))
        self.assertFalse(m(None, "guard"))
        self.assertTrue(m("anything", "*"))

    def test_exit_code(self):
        self.assertEqual(verdict.exit_code([verdict.PASS, verdict.KNOWN_GAP, verdict.SKIP, verdict.NOT_WRITTEN]), 0)
        for bad in (verdict.FAIL, verdict.OTHER_CONTROL, verdict.GAP_CLOSED, verdict.RUN_ERROR):
            self.assertEqual(verdict.exit_code([verdict.PASS, bad]), 1, bad)


class TargetAndReportTest(unittest.TestCase):
    TEXT = """
# comment
GUARD_BASE=https://login.203.0.113.9.sslip.io
WSTACK_PUBLIC_BASE="https://facis.example.org/"
WSTACK_HOST=tenant.example.org
GUARD_HYDRA_ADMIN=http://guard-hydra-admin.fap-demo.svc.cluster.local:4445
LOCAL=http://localhost:8080
"""

    def test_parse_and_need(self):
        t = target.parse(self.TEXT, "test-host")
        self.assertEqual(t["WSTACK_PUBLIC_BASE"], "https://facis.example.org/")
        self.assertEqual(t.need("GUARD_BASE"), ("https://login.203.0.113.9.sslip.io",))
        with self.assertRaises(verdict.Skip):
            t.need("CONNECTOR_PUBLIC_BASE")
        with self.assertRaises(ValueError):
            target.parse("not a setting")

    def test_hosts_are_redacted_in_the_report(self):
        t = target.parse(self.TEXT, "test-host")
        hosts = t.hosts_to_redact()
        self.assertIn("login.203.0.113.9.sslip.io", hosts)
        self.assertIn("tenant.example.org", hosts)
        self.assertNotIn("localhost", hosts)
        self.assertFalse(any(h.endswith(".cluster.local") for h in hosts))
        parsed, _ = catalogue.parse({"cases": [case()]})
        r = report.row(
            parsed[0],
            verdict.FAIL,
            "guard",
            200,
            "redirected to https://login.203.0.113.9.sslip.io/x from 198.51.100.4 | piped",
        )
        with tempfile.TemporaryDirectory() as d:
            j, m = report.write([r], Path(d), {"Target": "https://facis.example.org"}, report.redactor(hosts))
            md, js = m.read_text(), j.read_text()
        for leaked in ("sslip.io", "203.0.113.9", "198.51.100.4", "facis.example.org"):
            self.assertNotIn(leaked, md)
            self.assertNotIn(leaked, js)
        self.assertIn("login.<target>", md, "the first label stays, the domain goes")
        self.assertIn("<ip>", md)
        self.assertIn("\\|", md, "a pipe in a detail does not break the table")
        self.assertEqual(json.loads(js)["counts"], {"FAIL": 1})


    def test_contexts_ssh_hosts_dids_and_ipv6_are_redacted(self):
        t = target.parse(
            "KUBE_CONTEXT=kind-secret-cluster\nKUBE_SSH=my-test-box\n"
            "TRUSTED_ISSUER_DID=did:web:issuer.private.example%3A8443\n"
            "DATASTORES=db.private.example:5432,vault.vault.svc.cluster.local:8200\n",
            "t",
        )
        hosts = t.hosts_to_redact()
        for h in ("kind-secret-cluster", "my-test-box", "issuer.private.example", "db.private.example"):
            self.assertIn(h, hosts)
        self.assertFalse(any(h.endswith(".cluster.local") for h in hosts))
        red = report.redactor(hosts)
        out = red("ssh my-test-box kind-secret-cluster did:web:issuer.private.example from 2001:db8::7 at 12:30:45")
        for leaked in ("my-test-box", "kind-secret-cluster", "issuer.private.example", "2001:db8::7"):
            self.assertNotIn(leaked, out)
        self.assertIn("12:30:45", out, "a clock time is no IPv6 address")


class StepOutcomeTest(unittest.TestCase):
    """How the live steps read answers (no target needed)."""

    @staticmethod
    def answer(status, body=b"", error=""):
        from negsuite.httpc import Answer

        return Answer(status, None, body, error)

    def test_every_variant_must_be_refused_by_an_expected_control(self):
        from negsuite.areas import connector
        from negsuite.steps import Ctx

        parsed, _ = catalogue.parse({"cases": [case(component="dsp-connector", expect=["connector:invalid_audience"])]})
        ctx = Ctx(target=target.parse("", "t"), work=Path("."), kube=None)
        ctx.state["case"] = parsed[0]
        aud = self.answer(401, b'{"code":"invalid_audience"}')
        exp = self.answer(401, b'{"code":"token_expired"}')
        o = connector.all_refused(ctx, [("a", aud), ("b", aud)])
        self.assertEqual(verdict.decide(parsed[0], o), verdict.PASS)
        o = connector.all_refused(ctx, [("a", aud), ("b", exp)])
        self.assertEqual(verdict.decide(parsed[0], o), verdict.OTHER_CONTROL, "the second variant counts too")
        o = connector.all_refused(ctx, [("a", aud), ("b", self.answer(200, b"{}"))])
        self.assertEqual(verdict.decide(parsed[0], o), verdict.FAIL)
        down = self.answer(None, error="[Errno 61] Connection refused")
        o = connector.all_refused(ctx, [("a", down), ("b", self.answer(200, b"{}"))])
        self.assertEqual(verdict.decide(parsed[0], o), verdict.FAIL, "an accepted variant outweighs an error")

    def test_the_token_endpoint_refuses_only_with_an_oauth_error(self):
        from negsuite.areas.oauth import _token_outcome

        self.assertEqual(_token_outcome(self.answer(400, b'{"error":"invalid_grant"}'), "x").control, "hydra:invalid_grant")
        self.assertEqual(_token_outcome(self.answer(400, b"bad"), "x").answer, verdict.ERROR)
        self.assertEqual(_token_outcome(self.answer(503, b'{"error":"x"}'), "x").answer, verdict.ERROR)
        self.assertEqual(_token_outcome(self.answer(None, error="timed out"), "x").answer, verdict.ERROR)
        self.assertEqual(
            _token_outcome(self.answer(200, b'{"access_token":"t"}'), "x").answer, verdict.ACCEPTED
        )


class KubeLogsTest(unittest.TestCase):
    def test_a_wider_window_is_read_and_cut_by_timestamp(self):
        import time
        from datetime import datetime, timezone

        from negsuite import kube

        def stamp(ago):
            return datetime.fromtimestamp(time.time() - ago, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f000Z")

        k = kube.Kube("ctx")
        calls = []

        log = f"{stamp(200)} old line\n{stamp(20)} Detailed Error: x\n{stamp(1)} new line\n"

        def run(*args, **kw):
            calls.append(args)
            return log

        k.run = run
        out = k.logs_since("ns", "deploy/v", 30)
        self.assertEqual(out.splitlines(), ["Detailed Error: x", "new line"])
        self.assertIn(f"--since={30 + kube.LOG_WIDER_BY}s", calls[0])
        self.assertIn("--timestamps", calls[0])
        self.assertEqual(k.logs_since("ns", "deploy/v", 30), "", "lines already read are not read again")
        self.assertEqual(k.logs_since("ns", "deploy/other", 30).count("\n"), 1, "per workload")

    def test_timestamps_with_a_zone_offset(self):
        from negsuite.kube import _rfc3339

        z = _rfc3339("2026-12-14T10:00:00.123456789Z")
        self.assertAlmostEqual(_rfc3339("2026-12-14T11:00:00.123456789+01:00"), z, places=5)
        self.assertAlmostEqual(_rfc3339("2026-12-14T05:00:00-05:00"), z - 0.123456789, places=5)
        self.assertIsNone(_rfc3339("Detailed"))


class RemoteForwardTest(unittest.TestCase):
    """The remote ``kubectl port-forward`` ends with the ssh session that started it."""

    SHELLS = [s for s in ("/bin/sh", "/bin/bash") if Path(s).exists()]

    def start(self, shell: str, argv: list[str]):
        import subprocess

        from negsuite.kube import _tied_to_stdin

        return subprocess.Popen([shell, "-c", _tied_to_stdin(argv)], stdin=subprocess.PIPE, text=True)

    def test_the_command_ends_when_stdin_closes(self):
        import os
        import time

        for shell in self.SHELLS:
            with self.subTest(shell=shell), tempfile.TemporaryDirectory() as d:
                pidfile = Path(d) / "pid"
                p = self.start(shell, ["sh", "-c", f'echo $$ > "{pidfile}"; exec sleep 300'])
                deadline = time.monotonic() + 10
                while not (pidfile.exists() and pidfile.read_text().strip()) and time.monotonic() < deadline:
                    time.sleep(0.05)
                pid = int(pidfile.read_text())
                os.kill(pid, 0)  # running while the session is open
                time.sleep(1.5)
                self.assertIsNone(p.poll(), "it waits while stdin stays open")
                p.stdin.close()  # what ssh's end does to the remote command
                p.wait(10)
                with self.assertRaises(ProcessLookupError, msg="no process left behind"):
                    os.kill(pid, 0)

    def test_the_status_of_a_command_that_ends_first(self):
        for shell in self.SHELLS:
            with self.subTest(shell=shell):
                p = self.start(shell, ["sh", "-c", "exit 3"])
                self.assertEqual(p.wait(10), 3, "a failed forward is reported while the session is still open")
                p.stdin.close()

    def test_over_ssh_the_forward_is_tied_to_stdin(self):
        import subprocess

        from negsuite import kube

        seen = {}

        class Exited:
            stdin = None

            def __init__(self, cmd, **kw):
                seen["cmd"], seen["kw"] = cmd, kw

            def poll(self):
                return 1

            def wait(self, *_):
                return 1

        real = kube.subprocess.Popen
        kube.subprocess.Popen = Exited
        try:
            with self.assertRaises(RuntimeError):
                with kube.Kube("ctx", ssh_host="test-host").port_forward("ns", "svc/x", 8080):
                    pass
        finally:
            kube.subprocess.Popen = real
        self.assertEqual(seen["kw"]["stdin"], subprocess.PIPE)
        remote = seen["cmd"][-1]
        self.assertIn("kubectl --context ctx -n ns port-forward svc/x", remote)
        self.assertTrue(remote.startswith("exec 3<&0; "), remote)


class RunSelectionTest(unittest.TestCase):
    def test_unknown_areas_cases_and_empty_selections_are_refused(self):
        import contextlib
        import io

        import run

        for argv in (["--list", "--only", "nosuch"], ["--list", "--case", "NEG-NOPE-001"]):
            with self.assertRaises(SystemExit) as e, contextlib.redirect_stderr(io.StringIO()):
                run.main(argv)
            self.assertEqual(e.exception.code, 2, argv)
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / "cases.yaml"
            bad.write_text("cases: [ {id: NEG-T-001, nonsense: 1} ]\n")
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(run.main(["--list", "--catalogue", str(bad)]), 2)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(run.main(["--list", "--only", "oauth"]), 0)
        self.assertIn("NEG-OAUTH-001", out.getvalue())


class SweepTest(unittest.TestCase):
    def test_only_steps_of_the_sweep_areas_start_an_outage_or_a_probe(self):
        import inspect

        from negsuite import outage

        for name, s in STEPS.items():
            # the helpers a step calls live in the same module: check the module, not the function
            src = inspect.getsource(sys.modules[s.fn.__module__])
            if "outage.cut(" in src or "probe_pod(" in src:
                self.assertIn(name.split(".")[0], outage.SWEEP_AREAS, name)

    def test_a_selection_without_a_sweep_area_does_not_sweep(self):
        from types import SimpleNamespace
        from unittest import mock

        import run

        ctx = SimpleNamespace(target={"KUBE_CONTEXT": "kind-test"}, kube=object())
        exposure = SimpleNamespace(live_step="exposure.x")
        network = SimpleNamespace(live_step="network.x")
        with mock.patch.object(run.outage, "sweep", return_value=[]) as sweep:
            run._sweep(ctx, [exposure], "before the run")
            sweep.assert_not_called()
            run._sweep(ctx, [exposure, network], "before the run")
            sweep.assert_called_once()


class LockoutKeyTest(unittest.TestCase):
    """The runner lifts only its own lockouts: its address key is the address
    lockout that ends exactly when its holder's does."""

    def setUp(self):
        from negsuite.areas import guard

        self.own = guard.own_addr_key

    def test_the_address_locked_with_the_runners_holder_is_its_own(self):
        listed = {
            "lockouts": [
                {"key": "addr:198.51.100.4", "until": "2026-12-14T10:00:00.100Z"},
                {"key": "addr:203.0.113.9", "until": "2026-12-14T10:05:00.300Z"},
                {"key": "holder:did:jwk:runner", "until": "2026-12-14T10:05:00.300Z"},
                {"key": "holder:did:jwk:someone", "until": "2026-12-14T10:00:00.100Z"},
            ]
        }
        self.assertEqual(self.own(listed, "did:jwk:runner"), "addr:203.0.113.9")

    def test_no_holder_lockout_or_an_ambiguous_one_lifts_nothing(self):
        self.assertIsNone(self.own({"lockouts": [{"key": "addr:198.51.100.4", "until": "x"}]}, "did:jwk:runner"))
        same = "2026-12-14T10:05:00.300Z"
        two = {
            "lockouts": [
                {"key": "addr:198.51.100.4", "until": same},
                {"key": "addr:203.0.113.9", "until": same},
                {"key": "holder:did:jwk:runner", "until": same},
            ]
        }
        self.assertIsNone(self.own(two, "did:jwk:runner"))
        self.assertIsNone(self.own({}, "did:jwk:runner"))


if __name__ == "__main__":
    unittest.main()
