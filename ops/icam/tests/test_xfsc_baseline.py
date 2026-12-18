# SPDX-License-Identifier: Apache-2.0
"""Tests for ops/icam/xfsc-baseline.py. No network: the registry is stubbed.

Run: python3 -m unittest discover -s ops/icam/tests
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "xfsc-baseline.py"
spec = importlib.util.spec_from_file_location("xfsc_baseline", SCRIPT)
gen = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(gen)

XFSC = "node-654e3bca7fbeeed18f81d7c7.ps-xaas.io"


class StubHarbor(gen.Harbor):
    """Records lookups instead of calling the registry."""

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[tuple[str, str, str, str, str]] = []

    def artifact(self, host, project, repo, reference, kind):
        self.calls.append((host, project, repo, reference, kind))
        return {"digest": "sha256:" + "a" * 64, "pushed": "2026-01-01", "status": "ok"}


def wrapper(root: Path, chart: str, values: str) -> None:
    folder = root / "OCM W-Stack" / "Demo"
    folder.mkdir(parents=True)
    (folder / "Chart.yaml").write_text(chart, encoding="utf-8")
    (folder / "values.yaml").write_text(values, encoding="utf-8")


def collect(chart: str, values: str):
    with tempfile.TemporaryDirectory() as tmp:
        wrapper(Path(tmp), chart, values)
        harbor = StubHarbor()
        rows, _ = gen.collect_components(Path(tmp), harbor)
        return rows, harbor


CHART = f"""
name: demo
version: 1.0.0
dependencies:
  - name: dep
    version: 1.2.3-helm
    repository: oci://{XFSC}/ocm-wstack
    condition: dep.enabled
"""


class RegistryHost(unittest.TestCase):
    def test_known_hosts_are_accepted(self):
        self.assertTrue(gen.Harbor.is_harbor(XFSC))
        self.assertTrue(gen.Harbor.is_harbor(f"https://{XFSC}:443/"))
        self.assertTrue(gen.Harbor.is_harbor("node-1.de-west-1.xaas.plus.cloud"))

    def test_a_host_that_only_ends_like_one_is_refused(self):
        for host in ("attacker.example#.ps-xaas.io", "attacker.example?x=.ps-xaas.io",
                     "attacker.example/x.ps-xaas.io", "user@attacker.example/.ps-xaas.io",
                     "evil.ps-xaas.io.attacker.example", "xps-xaas.io", "a..ps-xaas.io",
                     f"{XFSC}:\u0664\u0664\u0663", ""):
            self.assertFalse(gen.Harbor.is_harbor(host), host)

    def test_no_request_is_built_for_another_host(self):
        with mock.patch.object(gen.urllib.request, "urlopen") as urlopen:
            with self.assertRaises(ValueError):
                gen.Harbor().artifact("attacker.example#.ps-xaas.io", "p", "r", "1", "IMAGE")
            urlopen.assert_not_called()


    def test_one_spelling_of_a_host_reaches_the_url_and_the_cache(self):
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"digest": "sha256:" + "c" * 64}).encode()
        harbor = gen.Harbor()
        with mock.patch.object(gen.urllib.request, "urlopen", return_value=response) as urlopen:
            harbor.artifact(XFSC.upper(), "p", "r", "1", "IMAGE")
            harbor.artifact(XFSC, "p", "r", "1", "IMAGE")
        self.assertEqual(urlopen.call_count, 1)
        self.assertTrue(urlopen.call_args.args[0].startswith(f"https://{XFSC}/api/v2.0/"))


class ArtifactKind(unittest.TestCase):
    def lookup(self, body: dict, kind: str) -> dict:
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(body).encode()
        with mock.patch.object(gen.urllib.request, "urlopen", return_value=response):
            return gen.Harbor().artifact(XFSC, "ocm-wstack", "x", "0.1.0", kind)

    def test_a_chart_tag_is_not_an_image(self):
        body = {"digest": "sha256:" + "b" * 64, "push_time": "2026-01-01T00:00:00Z", "type": "CHART"}
        self.assertEqual(self.lookup(body, "IMAGE"), {"digest": None, "pushed": None, "status": "not found"})
        self.assertEqual(self.lookup(body, "CHART")["status"], "ok")

    def test_a_response_without_a_type_is_accepted(self):
        body = {"digest": "sha256:" + "b" * 64, "push_time": "2026-01-01T00:00:00Z"}
        self.assertEqual(self.lookup(body, "IMAGE")["status"], "ok")


class Components(unittest.TestCase):
    def test_a_disabled_dependency_is_listed_once_and_not_looked_up(self):
        rows, harbor = collect(CHART, f"dep:\n  enabled: false\n  image:\n    repository: {XFSC}/ocm-wstack/dep\n    tag: 9\n")
        self.assertEqual([r["image_status"] for r in rows], ["disabled"])
        self.assertEqual(harbor.calls, [])

    def test_the_dependency_own_block_defaults_to_the_chart_image(self):
        rows, harbor = collect(CHART, "dep:\n  enabled: true\n  image:\n    tag: 9\n")
        self.assertIn((XFSC, "ocm-wstack", "dep", "9", "IMAGE"), harbor.calls)
        self.assertEqual(rows[0]["image"], f"{XFSC}/ocm-wstack/dep")

    def test_a_nested_block_without_a_repository_is_not_guessed(self):
        rows, harbor = collect(CHART, "dep:\n  image:\n    tag: 9\n  init:\n    image:\n      tag: '3.20'\n")
        nested = [r for r in rows if r["values_path"] == "dep/init"]
        self.assertEqual(len(nested), 1)
        self.assertIsNone(nested[0]["image"])
        self.assertEqual(nested[0]["image_status"], "no repository in wrapper values")
        self.assertNotIn("3.20", [c[3] for c in harbor.calls])

    def test_a_non_xfsc_oci_chart_does_not_get_a_guessed_image(self):
        chart = CHART.replace(f"oci://{XFSC}/ocm-wstack", "oci://registry-1.docker.io/bitnamicharts")
        rows, harbor = collect(chart, "dep:\n  image:\n    tag: 9\n")
        self.assertIsNone(rows[0]["image"])
        self.assertEqual(harbor.calls, [])

    def test_a_nested_name_only_block_is_not_placed_in_the_chart_project(self):
        rows, harbor = collect(CHART, "dep:\n  image:\n    tag: 9\n  init:\n    image:\n      name: busybox\n      tag: '1.36'\n")
        self.assertNotIn("busybox", [c[2] for c in harbor.calls])
        nested = [r for r in rows if r["values_path"] == "dep/init"][0]
        self.assertEqual((nested["image"], nested["image_status"]), ("docker.io/library/busybox", "external registry"))

    def test_a_name_only_block_of_a_non_xfsc_chart_is_not_placed_in_its_chart_repository(self):
        chart = CHART.replace(f"oci://{XFSC}/ocm-wstack", "oci://registry-1.docker.io/bitnamicharts")
        rows, _ = collect(chart, "dep:\n  image:\n    name: redis\n    tag: 7\n")
        self.assertEqual(rows[0]["image"], "docker.io/library/redis")

    def test_an_empty_image_string_is_not_an_image(self):
        rows, harbor = collect(CHART, "dep:\n  imageName: ''\n  tag: 5\n")
        self.assertEqual(harbor.calls, [(XFSC, "ocm-wstack", "dep", "1.2.3-helm", "CHART")])
        self.assertEqual(rows[0]["image_status"], gen.NOT_OVERRIDDEN)

    def test_an_image_name_string_is_listed(self):
        chart = "name: postgres\nversion: 1.0.0\n"
        rows, _ = collect(chart, "cluster:\n  imageName: ghcr.io/cloudnative-pg/postgresql:17.10\n")
        self.assertEqual([(r["image"], r["image_tag"], r["image_status"]) for r in rows],
                         [("ghcr.io/cloudnative-pg/postgresql", "17.10", "external registry")])


class WorkDirectory(unittest.TestCase):
    def test_the_finder_file_does_not_block_a_work_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / ".DS_Store").write_text("")
            gen.check_workdir(Path(tmp))
            (Path(tmp) / "notes.txt").write_text("")
            with self.assertRaises(gen.ToolError):
                gen.check_workdir(Path(tmp))


class EsbLock(unittest.TestCase):
    def table(self, commit, revision) -> str:
        node = {**gen.no_node("ESB/x/package.json"), "package": "x", "version": "1", "pins_deployment_commit": commit,
                "pins_reviewed_at": "2026-10-26", "argo_revision": revision, "lock_status": "ok"}
        meta = {"generated_at": "t", "charts_per_root": {}, "deployment": {"repo": "r", "ref": "a", "commit": "a", "commit_date": "2026-01-01T00:00:00+00:00"},
                "esb": {"repo": "r", "ref": "a", "commit": "a", "commit_date": "2026-01-01T00:00:00+00:00"}}
        return gen.render_markdown(meta, [], [node])

    def test_a_different_argo_cd_revision_is_flagged(self):
        self.assertIn("**Argo CD installs `bbb`**", self.table("aaa", "bbb"))
        self.assertNotIn("Argo CD installs", self.table("aaa", "aaa"))


class CommandLine(unittest.TestCase):
    def run_main(self, *argv: str) -> int:
        err = io.StringIO()
        with mock.patch.object(sys, "argv", ["xfsc-baseline.py", *argv]), contextlib.redirect_stderr(err), \
                mock.patch.object(gen, "check_git_version", side_effect=AssertionError("must stop at the arguments")):
            with self.assertRaises(SystemExit) as stop:
                gen.main()
        return stop.exception.code

    def test_the_deployment_ref_is_required(self):
        self.assertEqual(self.run_main(), 2)

    def test_a_ref_that_git_would_read_as_an_option_is_refused(self):
        self.assertEqual(self.run_main("--deployment-ref=--upload-pack=x"), 2)
        self.assertEqual(self.run_main("--deployment-ref", "main", "--esb-ref=--tags"), 2)

    def test_an_abbreviated_commit_is_refused(self):
        self.assertEqual(self.run_main("--deployment-ref", "55e28aa"), 2)

    def test_both_outputs_in_one_file_are_refused(self):
        self.assertEqual(self.run_main("--deployment-ref", "main", "--out-md", "x.out", "--out-json", "x.out"), 2)


if __name__ == "__main__":
    unittest.main()
