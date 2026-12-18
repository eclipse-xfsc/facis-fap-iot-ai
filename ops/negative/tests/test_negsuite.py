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

    def test_a_rego_known_gap_is_a_marked_test(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            rego = repo / "infrastructure/opa/bundle/x/x_negative_test.rego"
            rego.parent.mkdir(parents=True)
            ref = [{"file": "infrastructure/opa/bundle/x/x_negative_test.rego", "test": "test_neg_open"}]
            gap = {"reason": "r", "owner": "o"}

            def errors(text, *cs):
                rego.write_text(text)
                parsed, _ = catalogue.parse({"cases": list(cs)})
                return catalogue.check(parsed, repo)

            marked = "package x\n\n# known gap NEG-T-001: open\n# asserts today's answer\ntest_neg_open if {\n\ttrue\n}\n"
            self.assertEqual(errors(marked, case(unit=ref, gap=gap)), [])
            self.assertTrue(any("not a known gap" in e for e in errors(marked, case(unit=ref))))
            unmarked = "package x\n\ntest_neg_open if {\n\ttrue\n}\n"
            self.assertTrue(any("none of its tests" in e for e in errors(unmarked, case(unit=ref, gap=gap))))
            # the marker counts only right above a test rule
            stray = "package x\n\n# known gap NEG-T-001: open\n\ntest_neg_open if {\n\ttrue\n}\n"
            self.assertTrue(any("none of its tests" in e for e in errors(stray, case(unit=ref, gap=gap))))
            other = "package x\n\n# known gap NEG-T-001: open\ntest_neg_other if {\n\ttrue\n}\n\ntest_neg_open if {\n\ttrue\n}\n"
            self.assertTrue(
                any("not on a test the case references" in e for e in errors(other, case(unit=ref, gap=gap))),
                "a marker on another test than the case's",
            )

    def test_a_todo_on_a_title_built_in_a_loop_covers_its_tests(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            spec = repo / "services/guard/orce/tests/flows/x.spec.js"
            spec.parent.mkdir(parents=True)
            spec.write_text(
                "for (const f of ['a.json', 'b.json']) {\n"
                "    test('refused — ' + f, { todo: 'NEG-T-001: open' }, () => {});\n}\n"
                "test('refused two', () => {});\n"
            )
            file = "services/guard/orce/tests/flows/x.spec.js"
            gap = {"reason": "r", "owner": "o"}

            def errors(test):
                parsed, _ = catalogue.parse({"cases": [case(unit=[{"file": file, "test": test}], gap=gap)]})
                return [e for e in catalogue.check(parsed, repo) if "not found in" not in e]

            self.assertEqual(errors("refused — a.json"), [], "one of the loop's tests")
            self.assertEqual(errors("refused"), [], "the loop's tests by their common start")
            self.assertTrue(any("none of its tests" in e for e in errors("refused two")))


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
        hosts, names = t.hosts_to_redact(), t.names_to_redact()
        for h in ("issuer.private.example", "db.private.example"):
            self.assertIn(h, hosts)
        for n in ("kind-secret-cluster", "my-test-box"):
            self.assertIn(n, names)
        self.assertFalse(any(h.endswith(".cluster.local") for h in hosts))
        red = report.redactor(hosts, names)
        out = red("ssh my-test-box kind-secret-cluster did:web:issuer.private.example from 2001:db8::7 at 12:30:45")
        for leaked in ("my-test-box", "kind-secret-cluster", "issuer.private.example", "2001:db8::7"):
            self.assertNotIn(leaked, out)
        self.assertIn("12:30:45", out, "a clock time is no IPv6 address")

    def test_the_ssh_user_and_host_and_other_hosts_of_the_domain_are_redacted(self):
        from unittest import mock

        t = target.parse("KUBE_SSH=deploy@vps1.example.org\nGUARD_BASE=https://login.example.org\n", "t")
        with mock.patch.object(target, "_ssh_hostname", return_value="203.0.113.50"):
            red = report.redactor(t.hosts_to_redact(), t.names_to_redact())
        out = red(
            "ssh: connect to host vps1.example.org port 22 as deploy@vps1.example.org (203.0.113.50); "
            "https://example.org/x, https://api.example.org, https://login.example.org"
        )
        for leaked in ("deploy", "vps1", "example.org", "203.0.113.50"):
            self.assertNotIn(leaked, out)
        self.assertIn("login.<target>", out)
        self.assertIn("api.<target>", out, "another host of the domain keeps its first label")

    def test_ip_hosts_go_to_the_address_rule_and_the_ssh_user_stays_with_its_host(self):
        from unittest import mock

        t = target.parse("KUBE_SSH=admin@203.0.113.9\nGUARD_BASE=https://198.51.100.4:8443\n", "t")
        with mock.patch.object(target, "_ssh_hostname", return_value="203.0.113.9"):
            hosts, names = t.hosts_to_redact(), t.names_to_redact()
        self.assertEqual(hosts, [])
        self.assertEqual(names, ["admin@203.0.113.9"])
        out = report.redactor(hosts, names)("admin@203.0.113.9 ran the admin check on https://198.51.100.4:8443/x")
        self.assertEqual(out, "<target> ran the admin check on https://<ip>:8443/x")

    def test_a_url_host_that_is_also_the_ssh_host_keeps_no_ssh_user(self):
        from unittest import mock

        t = target.parse("KUBE_SSH=deploy@vps1.example.org\nGUARD_BASE=https://vps1.example.org\n", "t")
        with mock.patch.object(target, "_ssh_hostname", return_value=""):
            red = report.redactor(t.hosts_to_redact(), t.names_to_redact())
        out = red("ssh deploy@vps1.example.org, then https://vps1.example.org/x")
        for leaked in ("deploy", "vps1", "example.org"):
            self.assertNotIn(leaked, out)

    def test_an_ssh_alias_is_resolved_as_written(self):
        from unittest import mock

        t = target.parse("KUBE_SSH=MyBox\n", "t")
        with mock.patch.object(target, "_ssh_hostname", return_value="real.example.net") as resolve:
            names = t.names_to_redact()
        resolve.assert_called_once_with("MyBox")
        self.assertIn("real.example.net", names)

    def test_an_empty_setting_is_unset(self):
        t = target.parse("INTERNAL_PORTS=\nHTTP_TIMEOUT= \n", "t")
        self.assertEqual(t.get("INTERNAL_PORTS", "22"), "22")
        self.assertIsNone(t.get("HTTP_TIMEOUT"))
        with self.assertRaises(verdict.Skip):
            t.need("INTERNAL_PORTS")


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
        from negsuite.kube import _stamp_ns

        z = _stamp_ns("2026-12-14T10:00:00.123456789Z")
        self.assertEqual(_stamp_ns("2026-12-14T11:00:00.123456789+01:00"), z)
        self.assertEqual(_stamp_ns("2026-12-14T05:00:00-05:00"), z - 123456789)
        self.assertEqual(_stamp_ns("2026-12-14T10:00:00.1Z"), z - 23456789)
        self.assertIsNone(_stamp_ns("Detailed"))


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
                seen: dict = {}
                self.addCleanup(self._kill, p, seen)
                deadline = time.monotonic() + 10
                while not (pidfile.exists() and pidfile.read_text().strip()) and time.monotonic() < deadline:
                    time.sleep(0.05)
                pid = seen["pid"] = int(pidfile.read_text())
                os.kill(pid, 0)  # running while the session is open
                time.sleep(1.5)
                self.assertIsNone(p.poll(), "it waits while stdin stays open")
                p.stdin.close()  # what ssh's end does to the remote command
                p.wait(10)
                with self.assertRaises(ProcessLookupError, msg="no process left behind"):
                    os.kill(pid, 0)
                seen.pop("pid")  # gone: its number may belong to another process by now

    @staticmethod
    def _kill(p, seen: dict) -> None:
        """Whatever the test found, leave no process behind."""
        import os
        import signal

        if "pid" in seen:
            try:
                os.kill(seen["pid"], signal.SIGKILL)
            except OSError:
                pass
        if p.poll() is None:
            p.kill()
            p.wait()

    def test_the_status_of_a_command_that_ends_first(self):
        for shell in self.SHELLS:
            with self.subTest(shell=shell):
                p = self.start(shell, ["sh", "-c", "exit 3"])
                self.assertEqual(p.wait(10), 3, "a failed forward is reported while the session is still open")
                p.stdin.close()


class _FakeForward:
    """Stands in for the forward's process (ssh -L + kubectl port-forward): ``ok`` listens
    on the tunnel's port and says "Forwarding from" until its stdin is closed; a string
    is an error that ends it at once."""

    script: list = []
    made: list = []

    def __init__(self, cmd, stdin=None, stdout=None, stderr=None, text=None):
        import io
        import socket
        import subprocess

        # the forward ends when its stdin closes: a pipe, never the runner's own stdin
        assert stdin is subprocess.PIPE, stdin
        self.cmd, self.events, self.returncode = cmd, [], None
        self.port = int(cmd[cmd.index("-L") + 1].split(":")[1])
        behaviour = _FakeForward.script.pop(0)
        _FakeForward.made.append(self)
        self.listener = None
        if behaviour == "ok":
            self.listener = socket.socket()
            self.listener.bind(("127.0.0.1", self.port))
            self.listener.listen()
            self.stdout = io.StringIO(f"Forwarding from 127.0.0.1:{self.port} -> 8080\n")
        else:
            stderr.write(behaviour + "\n")
            stderr.flush()
            self.stdout = io.StringIO("")
            self.returncode = 1
        fake = self

        class Stdin:
            def close(self):
                fake.events.append("stdin closed")
                fake._end(0)

        self.stdin = Stdin()

    def _end(self, rc):
        if self.returncode is None:
            self.returncode = rc
        if self.listener:
            self.listener.close()
            self.listener = None

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        import subprocess

        if self.returncode is None:
            raise subprocess.TimeoutExpired(self.cmd, timeout)
        return self.returncode

    def terminate(self):
        self.events.append("terminate")
        self._end(-15)

    def kill(self):
        self.events.append("kill")
        self._end(-9)


class ForwardTest(unittest.TestCase):
    """Opening and closing a port-forward over ssh, with a fake ssh."""

    def setUp(self):
        from negsuite import kube

        self.kube = kube
        self.real = kube.subprocess.Popen
        kube.subprocess.Popen = _FakeForward
        _FakeForward.script, _FakeForward.made = [], []

    def tearDown(self):
        self.kube.subprocess.Popen = self.real
        for f in _FakeForward.made:
            f._end(0)

    def k(self):
        return self.kube.Kube("ctx", ssh_host="test-host")

    def test_open_once_kubectl_listens_and_closed_by_stdin(self):
        from negsuite.kube import _listening

        _FakeForward.script = ["ok"]
        with self.k().port_forward("ns", "svc/x", 8080) as port:
            self.assertTrue(_listening(port))
        f = _FakeForward.made[0]
        self.assertEqual(f.events, ["stdin closed"], "stdin first; terminate only if that does not end it")
        remote = f.cmd[-1]
        self.assertTrue(remote.startswith("sh -c "), "the remote login shell only has to start sh")
        self.assertIn("kubectl --context ctx -n ns port-forward --address 127.0.0.1 svc/x", remote)
        self.assertIn("exec 3<&0", remote)
        for opt in ("ExitOnForwardFailure=yes", "ControlMaster=no", "ControlPath=none", "ServerAliveInterval=10"):
            self.assertIn(opt, f.cmd)
        self.assertIn(f"127.0.0.1:{f.port}:127.0.0.1:{f.port}", f.cmd, "the local end on 127.0.0.1 only")

    def test_other_kubectl_calls_keep_the_users_ssh_connection_sharing(self):
        cmd = self.k()._cmd(["get", "pods"])
        self.assertIn("BatchMode=yes", cmd)
        self.assertNotIn("ControlMaster=no", cmd)

    def test_a_taken_port_is_replaced(self):
        _FakeForward.script = ["bind [127.0.0.1]:1: Address already in use", "ok"]
        with self.k().port_forward("ns", "svc/x", 8080) as port:
            self.assertEqual(port, _FakeForward.made[1].port)
        self.assertEqual(len(_FakeForward.made), 2)

    def test_another_failure_raises_with_kubectls_message(self):
        _FakeForward.script = ['Error from server (NotFound): services "x" not found']
        with self.assertRaisesRegex(RuntimeError, 'services "x" not found'):
            with self.k().port_forward("ns", "svc/x", 8080):
                self.fail("a failed forward is not handed out")
        self.assertEqual(len(_FakeForward.made), 1)

    def test_close_stops_every_forward_even_when_one_fails(self):
        import contextlib

        k = self.k()
        closed = []

        def failing():
            raise RuntimeError("stop failed")

        for i, cb in enumerate([lambda: closed.append(0), failing, lambda: closed.append(2)]):
            stack = contextlib.ExitStack()
            stack.callback(cb)
            k._held[("ns", f"svc/{i}", 80)] = (stack, 1000 + i)
        with self.assertRaisesRegex(RuntimeError, "stop failed"):
            k.close()
        self.assertEqual(sorted(closed), [0, 2])
        self.assertEqual(k._held, {})

    def test_run_gives_kubectl_no_stdin_unless_asked(self):
        import subprocess

        calls = []

        class Done:
            returncode, stdout, stderr = 0, "ok\r\né".encode() + b"\xff", b""

        def run(cmd, **kw):
            calls.append(kw)
            return Done()

        real = self.kube.subprocess.run
        self.kube.subprocess.run = run
        try:
            out = self.k().run("get", "pods")
            self.k().run("apply", "-f", "-", stdin="x: 1")
        finally:
            self.kube.subprocess.run = real
        self.assertEqual(calls[0]["stdin"], subprocess.DEVNULL)
        self.assertEqual(calls[1]["input"], b"x: 1")
        self.assertEqual(out, "ok\r\né�", "line ends kept, a bad byte replaced")


class KubeLogsMoreTest(unittest.TestCase):
    def setUp(self):
        import time
        from datetime import datetime, timezone

        from negsuite import kube

        now = time.time()
        base = datetime.fromtimestamp(int(now) - 1, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
        self.at = lambda ns: f"{base}.{ns:09d}Z"
        self.k = kube.Kube("ctx")
        self.logs = ""
        self.calls = []

        def run(*args, **kw):
            self.calls.append(args)
            return self.logs

        self.k.run = run

    def test_lines_of_several_pods_come_oldest_first_to_the_nanosecond(self):
        # as kubectl 1.37 prints them with --all-pods
        self.logs = (
            f"[pod/v-1/c] {self.at(300)} third\n[pod/v-1/c] {self.at(101)} second\n[pod/v-2/c] {self.at(100)} first\n"
        )
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30).split("\n"), ["first", "second", "third"])
        self.assertIn("--all-pods=true", self.calls[0])

    def test_a_line_with_a_unicode_line_break_stays_one_line(self):
        self.logs = f'{self.at(1)} {{"event":"guard.login.refused","reason":"a b"}}\n'
        ev = self.k.json_events("ns", "deploy/g", 30, "guard.login")
        self.assertEqual([e["reason"] for e in ev], ["a b"])

    def test_mark_shuts_out_lines_logged_before_it(self):
        self.logs = f"{self.at(1)} an earlier case's reason, never read\n"
        self.k.mark("ns", "deploy/v")
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "")
        self.logs += f"{self.at(2)} this case's reason\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "this case's reason")

    def test_a_mark_is_in_each_pods_own_clock(self):
        # pod a's node is ahead, pod b's is far behind this machine: the mark, not the local
        # clock, decides; a pod kubectl could not read is said, not taken for a quiet one
        far_behind = "2020-01-01T00:00:00.000000000Z"
        self.logs = (
            f"[pod/v-a/c] {self.at(500)} a before the mark\n[pod/v-b/c] {far_behind} b before the mark\n"
            "error: container c in pod v-c is waiting to start\n"
        )
        self.k.mark("ns", "deploy/v")
        self.assertIn("--tail=1", self.calls[-1])
        self.assertIn("--ignore-errors", self.calls[-1])
        self.assertIn("v-c is waiting to start", self.k.skipped("ns", "deploy/v"))
        b_after = far_behind.replace(".000000000Z", ".000000001Z")
        self.logs += f"[pod/v-b/c] {b_after} b after the mark\n[pod/v-a/c] {self.at(400)} a, old line seen late\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "b after the mark")
        self.k.forget_marks()
        self.logs += f"[pod/v-b/c] {b_after.replace('001Z', '002Z')} b, a later case without a mark\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "", "without a mark, this machine's clock decides")

    def test_a_read_where_kubectl_skipped_every_pod_fails(self):
        # --ignore-errors: kubectl exits 0 and prints its error on stdout
        self.logs = "error: container c in pod v-1 is waiting to start: ContainerCreating\n"
        with self.assertRaisesRegex(RuntimeError, "waiting to start"):
            self.k.logs_since("ns", "deploy/v", 30)
        with self.assertRaisesRegex(RuntimeError, "waiting to start"):
            self.k.mark("ns", "deploy/v")
        self.logs = f"[pod/v-2/c] {self.at(1)} line\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "line")
        self.assertEqual(self.k.skipped("ns", "deploy/v"), "", "a full read clears the note")

    def test_a_failed_mark_leaves_the_workload_read_by_time(self):
        self.logs = f"{self.at(500)} the mark\n"
        self.k.mark("ns", "deploy/v")
        self.k.run = lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("timed out"))
        with self.assertRaises(RuntimeError):
            self.k.mark("ns", "deploy/v")
        self.k.run = lambda *a, **kw: f"{self.at(400)} before the old mark, within the time window\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "before the old mark, within the time window")

    def test_without_all_pods_the_mark_is_the_newest_container_line(self):
        # an older kubectl: no [pod/..] prefix, one line per container, in no set order
        def run(*args, **kw):
            if "--all-pods=true" in args:
                raise RuntimeError("kubectl -n ns logs: error: unknown flag: --all-pods")
            return self.logs

        self.k.run = run
        self.logs = f"{self.at(500)} container a\n{self.at(100)} container b\n"
        self.k.mark("ns", "deploy/v")
        self.logs += f"{self.at(300)} b, before the mark\n{self.at(600)} after the mark\n"
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "after the mark")

    def test_an_older_kubectl_reads_without_all_pods(self):
        def run(*args, **kw):
            self.calls.append(args)
            if "--all-pods=true" in args:
                raise RuntimeError("kubectl -n ns logs: error: unknown flag: --all-pods")
            return f"{self.at(5)} line\n"

        self.k.run = run
        self.assertEqual(self.k.logs_since("ns", "deploy/v", 30), "line")
        self.k.logs_since("ns", "deploy/v", 30)
        self.assertEqual([("--all-pods=true" in c) for c in self.calls], [True, False, False])


class RunSelectionTest(unittest.TestCase):
    def test_unknown_areas_cases_and_empty_selections_are_refused(self):
        import contextlib
        import io

        import run

        for argv in (
            ["--list", "--only", "nosuch"],
            ["--list", "--case", "NEG-NOPE-001"],
            ["--list", "--only", "exposure", "--case", "NEG-GUARD-001"],  # an empty selection
        ):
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

        ctx = _ctx("KUBE_CONTEXT=kind-test\nTEST_TARGET=yes\n", kube=object())
        exposure = SimpleNamespace(live_step="exposure.x")
        network = SimpleNamespace(live_step="network.x")
        with mock.patch.object(run.outage, "sweep", return_value=[]) as sweep:
            run._sweep(ctx, [exposure], "before the run")
            sweep.assert_not_called()
            run._sweep(ctx, [exposure, network], "before the run")
            sweep.assert_called_once()

    def test_a_target_that_is_not_a_test_target_is_not_swept(self):
        from types import SimpleNamespace
        from unittest import mock

        import run

        ctx = _ctx("KUBE_CONTEXT=kind-test\n", kube=object())
        with mock.patch.object(run.outage, "sweep", return_value=[]) as sweep:
            run._sweep(ctx, [SimpleNamespace(live_step="network.x")], "before the run")
            sweep.assert_not_called()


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


def _ctx(text: str = "", kube=None):
    from negsuite.steps import Ctx

    return Ctx(target=target.parse(text, "t"), work=Path(tempfile.mkdtemp()), kube=kube)


class AnswerClassTest(unittest.TestCase):
    """A request that got no answer says nothing, unless it was sent and not answered."""

    def test_a_connect_timeout_is_an_error_a_read_timeout_no_answer(self):
        from negsuite.httpc import Answer

        conn = Answer(None, None, b"", "no connection (connect timeout): timed out")
        read = Answer(None, None, b"", "timed out: The read operation timed out")
        self.assertFalse(conn.timed_out)
        self.assertTrue(read.timed_out)
        c = catalogue.parse({"cases": [case()]})[0][0]
        self.assertEqual(verdict.decide(c, verdict.Outcome.unanswered(conn.error)), verdict.RUN_ERROR)
        self.assertEqual(verdict.decide(c, verdict.Outcome.unanswered(read.error)), verdict.FAIL)

    def test_a_lockout_or_a_failure_is_no_acceptance(self):
        from unittest import mock

        from negsuite.areas import guard
        from negsuite.httpc import Answer

        ctx = _ctx("GUARD_BASE=https://login.example.org\nGUARD_CLIENT_ID=c\nGUARD_REDIRECT_URI=https://app/cb\n")
        for status, answer in ((429, verdict.ERROR), (503, verdict.ERROR), (200, verdict.ACCEPTED), (403, verdict.REFUSED)):
            fake = mock.Mock()
            fake.get.return_value = Answer(status, None, b"")
            with mock.patch.object(type(ctx), "client", return_value=fake):
                self.assertEqual(guard.malformed_challenge(ctx).answer, answer, status)

    def test_the_guards_error_page_is_not_any_error_status(self):
        from contextlib import contextmanager
        from unittest import mock

        from negsuite.areas import guard
        from negsuite.httpc import Answer

        @contextmanager
        def cut(*a, **k):
            yield "p"

        ctx = _ctx("VERIFIER_POD_LABELS={\"a\": \"b\"}\n")
        for page, control in (
            (Answer(502, None, b"<h1>Login unavailable</h1>"), "guard:error page"),
            (Answer(504, None, b"Gateway Timeout"), "gateway:504"),
        ):
            with mock.patch.object(guard, "_ready"), mock.patch.object(guard, "_cut", cut), \
                    mock.patch.object(guard.time, "sleep"), mock.patch.object(guard, "start", return_value=(None, "u", page, None)):
                self.assertEqual(STEPS["guard.verifier_down_create"].fn(ctx).control, control)


class LockoutCleanupTest(unittest.TestCase):
    def setUp(self):
        from unittest import mock

        from negsuite.areas import guard

        self.guard = guard
        self.deleted = []
        self.listed = {"lockouts": []}
        self.patches = [
            mock.patch.object(guard, "_admin"),
            mock.patch.object(guard, "_ready"),
            mock.patch.object(guard, "ensure_credential"),
            mock.patch.object(guard, "holder_did", return_value="did:x"),
            mock.patch.object(guard, "admin_call", side_effect=self.admin_call),
            mock.patch.object(guard, "_remember_addr"),
        ]
        for p in self.patches:
            p.start()
        self.addCleanup(lambda: [p.stop() for p in self.patches])
        self.ctx = _ctx()

    def admin_call(self, ctx, method, query=""):
        if method == "DELETE":
            self.deleted.append(query)
            return None
        if isinstance(self.listed, Exception):
            raise self.listed
        return mock_answer(self.listed)

    def logins(self, states):
        from unittest import mock

        it = iter(states)
        return mock.patch.object(self.guard, "login", side_effect=lambda *a, **k: self.guard.Login(state=next(it), http=429))

    def test_a_failure_after_the_lockout_still_lifts_it(self):
        self.listed = RuntimeError("guard lockout admin GET: None reset")
        with self.logins(["refused"] * 5 + ["page-429", "page-429"]), self.assertRaises(RuntimeError):
            self.guard.lockout(self.ctx)
        self.assertIn("?key=holder%3Adid%3Ax", self.deleted)

    def test_a_remembered_key_is_not_lifted_when_this_run_finds_none(self):
        self.ctx.state["own_addr_key"] = "addr:OLD"  # loaded from .state/ by _ready
        self.listed = {"lockouts": [{"key": "holder:did:x", "until": 1}, {"key": "addr:A", "until": 1}, {"key": "addr:B", "until": 1}]}
        with self.logins(["refused"] * 5 + ["page-429", "page-429"]):
            o = self.guard.lockout(self.ctx)
        self.assertNotIn("?key=addr%3AOLD", self.deleted)
        self.assertNotIn("own_addr_key", self.ctx.state, "later counted refusals are skipped")
        self.assertIn("none lifted", o.detail)

    def test_a_failed_cleanup_keeps_the_cases_verdict(self):
        from unittest import mock

        self.ctx.state["own_addr_key"] = "addr:A"
        with mock.patch.object(self.guard, "login", return_value=self.guard.Login(state="done")), \
                mock.patch.object(self.guard, "clear_own_lockouts", side_effect=RuntimeError("admin down")):
            o = self.guard.refused_login(self.ctx, {"roles": ["x"]})
        self.assertEqual(o.answer, verdict.ACCEPTED)
        self.assertIn("not lifted", o.detail)


def mock_answer(body):
    from negsuite.httpc import Answer

    return Answer(200, None, json.dumps(body).encode())


class RevocationControlTest(unittest.TestCase):
    def test_a_credential_read_as_revoked_before_its_revocation_is_replaced(self):
        from unittest import mock

        from negsuite.areas import guard

        ctx = _ctx()
        states = iter([guard.Login(state="pending", wallet_rc=4), guard.Login(state="done", wallet_rc=0)])
        issued = []
        with mock.patch.object(guard, "ensure_credential", side_effect=lambda *a, **k: issued.append(1)), \
                mock.patch.object(guard, "stored_credential", return_value="c"), \
                mock.patch.object(guard, "_status_of", side_effect=lambda c: {"idx": len(issued), "uri": "u/1"}), \
                mock.patch.object(guard, "_label_newest"), mock.patch.object(guard, "clear_own_lockouts"), \
                mock.patch.object(guard, "login", side_effect=lambda *a, **k: next(states)):
            st = guard._fresh_accepted(ctx, "data_analyst", "revoked")
        self.assertEqual(st["idx"], 2, "the second credential, which logged in")

    def test_a_pull_after_termination_needs_a_served_pull_and_a_verdict(self):
        from unittest import mock

        from negsuite.areas import connector
        from negsuite.httpc import Answer

        def play(before, after):
            pulls = iter([Answer(before, None, b"{}"), Answer(after, None, b"{}")])
            with mock.patch.object(connector, "_ready"), mock.patch.object(connector, "present", return_value="vp"), \
                    mock.patch.object(connector, "transfer", return_value={"_id": "t1", "access": {"url": "https://x/pull/1"}}), \
                    mock.patch.object(connector, "call", return_value=Answer(200, None, b"{}")), \
                    mock.patch.object(connector, "_pull", side_effect=lambda *a: next(pulls)):
                return connector.pull_after_terminated(_ctx())

        with self.assertRaises(RuntimeError):
            play(410, 410)  # refused before the termination: nothing to compare with
        self.assertEqual(play(200, 429).answer, "error")
        self.assertEqual(play(200, 403).answer, "refused")
        self.assertEqual(play(200, 200).answer, "accepted")

    def test_the_oauth_pkce_cases_retry_with_a_new_credential(self):
        from unittest import mock

        from negsuite.areas import guard, oauth

        ctx = _ctx()
        states = iter([guard.Login(state="pending", wallet_rc=4), guard.Login(state="done", wallet_rc=0, final="https://app/cb?error=invalid_request")])
        with mock.patch.object(oauth, "_authorize", return_value=verdict.Outcome.accepted(302)), \
                mock.patch.object(guard, "_ready"), mock.patch.object(guard, "clear_own_lockouts"), \
                mock.patch.object(guard, "ensure_credential"), mock.patch.object(guard, "login", side_effect=lambda *a, **k: next(states)):
            o = oauth.pkce_missing(ctx)
        self.assertEqual(o.control, "hydra:invalid_request")


    def _revocation(self, fn, verdicts, state=None, revoked=None):
        from unittest import mock

        from negsuite.areas import guard

        ctx = _ctx("REVOCATION_BUDGET_SECONDS=300\n")
        ctx.state.update(state if state is not None else {"own_addr_key": "addr:x"})
        logins = iter(verdicts)
        revoked = [] if revoked is None else revoked
        with mock.patch.object(guard, "_admin"), mock.patch.object(guard, "_ready"), \
                mock.patch.object(guard, "_fresh_accepted", return_value={"idx": 11, "uri": "u/1"}), \
                mock.patch.object(guard, "revoke", side_effect=lambda *a: revoked.append(1)), \
                mock.patch.object(guard, "clear_own_lockouts"), mock.patch.object(guard.time, "sleep"), \
                mock.patch.object(guard, "login", side_effect=lambda *a, **k: next(logins)):
            return fn(ctx), revoked

    def test_the_verifier_is_asked_again_until_it_refuses(self):
        from negsuite.areas import guard

        o, _ = self._revocation(guard.verifier_revocation, [guard.Login(state="refused", wallet_rc=0),
                                                             guard.Login(state="refused", wallet_rc=4)])
        self.assertEqual(o.answer, "refused")
        self.assertEqual(o.control, "verifier")

    def test_the_last_poll_goes_out_at_the_budget_and_a_later_refusal_is_no_pass(self):
        from unittest import mock

        from negsuite.areas import guard

        clock = [1000.0]
        sent = []

        def sleep(n):
            clock[0] += n

        def answer(*a, **k):
            sent.append(clock[0] - 1000.0)
            clock[0] += 15  # each login takes a while: polled every 20 s after it, the 9th would go out at 315 s
            return verdict.Outcome.accepted(None, "accepted")

        ctx = _ctx("REVOCATION_BUDGET_SECONDS=300\n")
        ctx.state["own_addr_key"] = "addr:x"
        with mock.patch.object(guard, "_admin"), mock.patch.object(guard, "_ready"), \
                mock.patch.object(guard, "_fresh_accepted", return_value={"idx": 11, "uri": "u/1"}), \
                mock.patch.object(guard, "revoke"), mock.patch.object(guard.time, "time", side_effect=lambda: clock[0]), \
                mock.patch.object(guard.time, "sleep", side_effect=sleep), \
                mock.patch.object(guard, "refused_login", side_effect=answer):
            o = guard.revoked(ctx)
        self.assertEqual(o.answer, "accepted")
        self.assertEqual(max(sent), 300, "no login after the budget; the last one goes out at it")
        self.assertIn("300 s after the revocation", o.detail)

    def test_revocation_cases_need_the_runners_address_key_before_revoking(self):
        from negsuite.areas import guard

        for fn in (guard.revoked, guard.verifier_revocation):
            revoked = []
            with self.assertRaises(verdict.Skip):
                self._revocation(fn, [], state={}, revoked=revoked)
            self.assertEqual(revoked, [], fn.__name__)

    def test_the_verifier_revocation_detail_reads_the_status_list_both_ways(self):
        from unittest import mock

        from negsuite.areas import guard

        bitstring = bytearray(16)
        bitstring[1] |= 0x10  # index 11, written most significant first
        with mock.patch.object(guard, "fetch_status_list", return_value=(bytes(bitstring), 1)):
            o, _ = self._revocation(
                guard.verifier_revocation,
                [guard.Login(state="done", wallet_rc=0), guard.Login(state="refused", wallet_rc=4)],
            )
        self.assertEqual(o.answer, "refused")
        self.assertIn("read both ways", o.detail)
        self.assertIn("index 11 is revoked most significant first", o.detail)
        self.assertIn("marks index 12", o.detail)


class StatusListBitOrderTest(unittest.TestCase):
    """NEG-WSTACK-001: the published status list, read both ways."""

    @staticmethod
    def _lst_with_msb_index(index, size=32):
        import base64
        import zlib

        bitstring = bytearray(size)
        bitstring[index // 8] |= 0x80 >> (index % 8)  # written most significant first
        return base64.urlsafe_b64encode(zlib.compress(bytes(bitstring))).rstrip(b"=").decode()

    def test_the_lst_claim_round_trips(self):
        from negsuite.areas import guard

        bitstring = guard.status_list_bytes(self._lst_with_msb_index(72))
        self.assertEqual(len(bitstring), 32)
        self.assertEqual(bitstring[9], 0x80)

    def test_read_both_ways_marks_the_mirror_index(self):
        from negsuite.areas import guard

        both = guard.status_list_read_both_ways(guard.status_list_bytes(self._lst_with_msb_index(72)), 72)
        self.assertEqual(both["msb"], 1, "the status service writes most significant first")
        self.assertEqual(both["lsb"], 0, "read least significant first, index 72 itself is valid")
        self.assertEqual(both["mirror"], 79)
        self.assertEqual(both["mirror_lsb"], 1, "the least-significant-first reading marks index 79 revoked")

    def test_a_valid_entry_reads_valid_both_ways(self):
        from negsuite.areas import guard

        both = guard.status_list_read_both_ways(guard.status_list_bytes(self._lst_with_msb_index(72)), 10)
        self.assertEqual((both["msb"], both["lsb"], both["mirror_lsb"]), (0, 0, 0))


class LiveSafetyTest(unittest.TestCase):
    def test_kubectl_needs_an_explicit_context_or_ssh_host(self):
        from negsuite.kube import Kube

        with self.assertRaises(verdict.Skip):
            Kube(None).run("get", "pods")
        self.assertIn("--context", Kube("kind-test")._kubectl(["get", "pods"]))
        self.assertEqual(Kube(None, ssh_host="h")._kubectl(["get"]), ["kubectl", "get"])

    def test_cases_that_change_the_target_need_a_test_target(self):
        import contextlib
        import io

        import run

        c = catalogue.parse({"cases": [case(live="guard.nonce")]})[0][0]
        rows, verdicts = [], []
        with contextlib.redirect_stdout(io.StringIO()):
            run._play([c], _ctx(kube=_NoKube()), rows, verdicts)
        self.assertEqual(verdicts, [verdict.SKIP])
        self.assertIn("TEST_TARGET", rows[0].detail)

    def test_the_status_origin_case_needs_a_fetchable_foreign_list(self):
        with self.assertRaises(verdict.Skip):
            STEPS["guard.status_other_origin"].fn(_ctx())


class _NoKube:
    def forget_marks(self):
        pass

    def close(self):
        pass


class RunResultTest(unittest.TestCase):
    """The play loop, its exit status, its summary and the report, with fake steps."""

    def play(self, fns, argv_extra=(), report_dir=None):
        import contextlib
        import io
        from unittest import mock

        import run
        from negsuite.steps import Step

        cases = [case(id=f"NEG-T-{i:03d}", live=f"fake.s{i}", **({"gap": {"reason": "r", "owner": "o"}} if g else {}))
                 for i, (g, _) in enumerate(fns, 1)]
        steps = {f"fake.s{i}": Step(f"fake.s{i}", fn, 100) for i, (_, fn) in enumerate(fns, 1)}
        with tempfile.TemporaryDirectory() as d:
            cat = Path(d) / "cases.yaml"
            cat.write_text(json.dumps({"cases": cases}))
            tgt = Path(d) / "t.env"
            tgt.write_text("KUBE_CONTEXT=kind-test\n")
            argv = ["--catalogue", str(cat), "--target", str(tgt), *argv_extra]
            if report_dir:
                argv += ["--report", str(Path(d) / "r")]
            out = io.StringIO()
            with mock.patch.dict(run.STEPS, steps), mock.patch.object(run.catalogue, "check", return_value=[]), \
                    mock.patch.object(run, "Kube", return_value=_NoKube()), contextlib.redirect_stdout(out), \
                    contextlib.redirect_stderr(io.StringIO()):
                try:
                    rc = run.main(argv)
                except BaseException as e:  # noqa: BLE001 - what the run let through
                    rc = e
            md = (Path(d) / "r" / "results.md").read_text() if report_dir and (Path(d) / "r" / "results.md").exists() else None
        return rc, out.getvalue(), md

    def test_known_gaps_are_not_called_fail_closed(self):
        rc, out, md = self.play([(False, lambda ctx: verdict.Outcome.refused("guard:nonce")),
                                 (True, lambda ctx: verdict.Outcome.accepted(200))], report_dir=True)
        self.assertEqual(rc, 0)
        self.assertIn("1 case(s) fail closed, 1 known gap(s) still open", out)
        self.assertIn("1 known gap(s) are still open", md)

    def test_nothing_played_says_so_in_the_report(self):
        def skip(ctx):
            raise verdict.Skip("no")

        rc, out, md = self.play([(False, skip)], report_dir=True)
        self.assertEqual(rc, 1)
        self.assertIn("Nothing was played", md)

    def test_a_step_without_an_outcome_is_an_error(self):
        rc, out, _ = self.play([(False, lambda ctx: None)])
        self.assertEqual(rc, 1)
        self.assertIn("ERROR", out)

    def test_an_interrupted_run_still_writes_what_it_played(self):
        def stop(ctx):
            raise KeyboardInterrupt

        rc, _, md = self.play([(False, lambda ctx: verdict.Outcome.refused("guard:nonce")), (False, stop)], report_dir=True)
        self.assertIsInstance(rc, KeyboardInterrupt)
        self.assertIn("NEG-T-001", md)
        self.assertIn("interrupted", md)

    def test_a_missing_target_file_is_a_usage_error(self):
        import contextlib
        import io

        import run

        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(run.main(["--target", "/nonexistent/t.env", "--only", "exposure"]), 2)


class CatalogueProcessTest(unittest.TestCase):
    def test_the_check_runs_as_ci_runs_it(self):
        import subprocess

        r = subprocess.run([sys.executable, str(HERE / "check_catalogue.py")], capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("known gaps", r.stdout)
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / "c.yaml"
            bad.write_text("cases: [ {id: \n")
            r = subprocess.run([sys.executable, str(HERE / "check_catalogue.py"), "--catalogue", str(bad)],
                               capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 1)
        self.assertNotIn("Traceback", r.stderr)

    def test_wiring_specs_are_the_ones_run_sh_plays(self):
        text = (HERE / "wiring" / "run.sh").read_text()
        self.assertIn("all) services=(" + " ".join(catalogue.WIRING_SPECS) + ") ;;", text)


if __name__ == "__main__":
    unittest.main()
