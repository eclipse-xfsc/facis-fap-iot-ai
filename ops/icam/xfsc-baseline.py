#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""ICAM integration: regenerate the XFSC component baseline.

Reads the wrapper Helm charts of ``eclipse-xfsc/deployment`` at a given git
ref, resolves each upstream chart version and image tag to its digest in the
XFSC Harbor registries (anonymous pull access), and reads the ESB builder node
versions, registered node types and upstream lock from
``eclipse-xfsc/smartdeployment``. Emits a Markdown table and a JSON record set
that ``docs/architecture/icam-xfsc-components.md`` refers to.

Dependencies: Python 3.9+, PyYAML, git 2.35 or newer (sparse-checkout
--no-cone), network access to github.com and the registries. No credentials
are needed.

Example:
    python3 ops/icam/xfsc-baseline.py \\
        --deployment-ref 55e28aa6a314ad11a1700cb382fdd2a14bc4259f \\
        --esb-ref 581486269e173724dc8618e3a1ce846fe288601a \\
        --out-md docs/architecture/icam-xfsc-baseline.md \\
        --out-json docs/architecture/icam-xfsc-baseline.json

Exit codes:
    0  complete output.
    1  cannot run: git, work-directory or output-path problem, or no wrapper
       charts found.
    2  usage error (argparse).
    3  output written but incomplete: a registry lookup was unavailable or
       forbidden, a chart, package or lock file was unreadable or malformed,
       or a scanned folder produced no rows. "not found" is a result, not an
       error. The Markdown "Problems" section names every cause.

The work directory (``--workdir``) must be empty or hold only clones this
script made (partial, promisor-enabled clones of the two repos with a clean
worktree); anything else makes the script stop before touching it.

Dependencies gated off by a Helm ``condition`` that the wrapper's values set
to false are listed with status ``disabled`` and are not looked up.

Tests: ``python3 -m unittest discover -s ops/icam/tests``.
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.client
import json
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

try:
    import yaml
except ImportError:  # pragma: no cover
    sys.exit("PyYAML is required: pip install pyyaml")

DEPLOYMENT_REPO = "https://github.com/eclipse-xfsc/deployment"
ESB_REPO = "https://github.com/eclipse-xfsc/smartdeployment"
# Hosts that run Harbor and allow anonymous reads. The second one serves the
# XFSC Kubernetes operator.
HARBOR_HOST_SUFFIXES = (".ps-xaas.io", ".xaas.plus.cloud")

# Top-level folders of the deployment repo that are scanned for wrapper
# charts. Everything else (PCI/, TRAIN/, OCM/, TSA/, scripts) is not scanned;
# the generated header says so. Inside the scanned roots, Tools/ and
# web-ui_image_build/ hold dev-only charts.
CHART_ROOTS = ("OCM W-Stack", "PCM Cloud", "INFRA", "XFSC")
SKIP_PARTS = {"Tools", "web-ui_image_build", "node_modules"}
ESB_ROOT = "Easy Stack Builder (ESB)"
MIN_GIT = (2, 35)
HARBOR_DEFAULT_PROJECT = "library"

HTTP_TIMEOUT = 30
HTTP_RETRIES = 2
GIT_FETCH_RETRIES = 1
EXIT_CANNOT_RUN = 1
EXIT_INCOMPLETE = 3

NULL_SCALARS = {"", "~", "null", "Null", "NULL", "None"}
REGISTER_TYPE_RE = re.compile(r"registerType\(\s*['\"`]([^'\"`]+)['\"`]")
PROBLEM_PREFIXES = ("unreadable", "malformed", "forbidden", "unavailable")
# A registry host as it may appear in upstream values: DNS labels and an
# optional port. Anything else (a path, "#", "?", "@") is not a host and must
# never reach a request URL.
HOST_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$")
NOT_OVERRIDDEN = "set by upstream chart (not overridden)"
WRAPPER_IMAGE = "wrapper image (not an upstream chart)"


class ToolError(Exception):
    """A problem that stops the run before any output (exit 1)."""


def is_problem(status: Optional[str]) -> bool:
    return str(status or "").startswith(PROBLEM_PREFIXES)


def is_not_found(record: dict[str, Any]) -> bool:
    return "not found" in (record.get("chart_status"), record.get("image_status"))


def first_line(err: BaseException) -> str:
    text = str(err).strip()
    return text.splitlines()[0] if text else type(err).__name__


# --------------------------------------------------------------------------- git

def run(cmd: list[str], cwd: Optional[Path] = None) -> str:
    try:
        return subprocess.run(cmd, cwd=cwd, check=True, text=True,
                              capture_output=True, encoding="utf-8").stdout.strip()
    except FileNotFoundError as err:
        raise ToolError(f"{cmd[0]} is not installed or not on PATH") from err
    except subprocess.CalledProcessError as err:
        raise ToolError(f"{' '.join(cmd)} failed: {err.stderr.strip() or err}") from err


def same_repo(a: str, b: str) -> bool:
    def norm(url: str) -> str:
        return url.strip().rstrip("/").removesuffix(".git").lower()

    return norm(a) == norm(b)


def check_git_version() -> None:
    out = run(["git", "--version"])
    m = re.search(r"(\d+)\.(\d+)", out)
    if not m or (int(m.group(1)), int(m.group(2))) < MIN_GIT:
        raise ToolError(f"git {'.'.join(map(str, MIN_GIT))} or newer is required for sparse-checkout --no-cone; found: {out}")


def check_workdir(workdir: Path) -> None:
    """The work directory may hold only this script's two clones."""
    if workdir.is_file():
        raise ToolError(f"{workdir} is a file, not a directory")
    if workdir.is_dir():
        extra = sorted(p.name for p in workdir.iterdir() if p.name not in ("deployment", "smartdeployment", ".DS_Store"))
        if extra:
            raise ToolError(f"{workdir} is not empty and not a work directory of this script "
                            f"(unexpected entries: {', '.join(extra[:5])}); refusing to use it")


def is_own_clone(dest: Path) -> bool:
    """True when ``dest`` was created by this script (partial promisor clone)."""
    try:
        return run(["git", "config", "--get", "remote.origin.promisor"], cwd=dest) == "true" \
            and run(["git", "config", "--get", "core.sparseCheckout"], cwd=dest) == "true"
    except ToolError:
        return False


def checkout(repo: str, ref: str, dest: Path, patterns: list[str]) -> dict[str, str]:
    """Materialise only ``patterns`` of ``ref`` (branch, tag or commit SHA) in ``dest``.

    Depth-1 fetch without blobs, then a sparse checkout of the few files the
    script reads. Both repos are large (smartdeployment vendors thousands of
    files) and GitHub drops long HTTP/2 transfers, so the transfer is kept to
    kilobytes and forced to HTTP/1.1. GitHub allows fetching a reachable commit
    SHA directly.

    An existing ``dest`` is reused only when it is a clone of ``repo`` with a
    clean worktree; the checkout below is forced and would discard local edits.
    """
    if dest.is_file():
        raise ToolError(f"{dest} is a file, not a directory")
    if (dest / ".git").exists():
        origin = run(["git", "remote", "get-url", "origin"], cwd=dest)
        if not same_repo(origin, repo):
            raise ToolError(f"{dest} is a clone of {origin}, not of {repo}; refusing to touch it")
        if not is_own_clone(dest):
            raise ToolError(f"{dest} is an ordinary clone, not one made by this script; refusing to "
                            "convert it into a sparse partial clone")
        # Untracked files survive a forced checkout, so only changes to tracked
        # files matter here.
        if run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=dest):
            raise ToolError(f"{dest} has uncommitted changes; refusing to force-checkout over them")
    elif dest.is_dir() and any(p.name != ".DS_Store" for p in dest.iterdir()):
        raise ToolError(f"{dest} exists and is not a git clone; refusing to use it")
    else:
        try:
            dest.mkdir(parents=True, exist_ok=True)
        except OSError as err:
            raise ToolError(f"cannot create {dest}: {err}") from err
        run(["git", "init", "--quiet"], cwd=dest)
        run(["git", "remote", "add", "origin", repo], cwd=dest)
        # Persist the partial-clone settings so that every later command
        # (sparse-checkout, checkout) can fetch missing blobs on demand.
        for key, value in (("http.version", "HTTP/1.1"), ("remote.origin.promisor", "true"),
                           ("remote.origin.partialclonefilter", "blob:none"), ("core.sparseCheckout", "true")):
            run(["git", "config", key, value], cwd=dest)
    fetch = ["git", "fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", ref]
    for attempt in range(GIT_FETCH_RETRIES + 1):
        try:
            run(fetch, cwd=dest)
            break
        except ToolError as err:
            # GitHub resets long-running transfers now and then; one retry
            # usually succeeds. A bad ref fails the same way twice.
            if attempt == GIT_FETCH_RETRIES:
                raise
            print(f"warning: fetch of {repo} failed ({first_line(err)}); retrying", file=sys.stderr)
            time.sleep(5)
    run(["git", "sparse-checkout", "set", "--no-cone", *patterns], cwd=dest)
    run(["git", "checkout", "--quiet", "--force", "FETCH_HEAD"], cwd=dest)
    return {
        "repo": repo,
        "ref": ref,
        "commit": run(["git", "rev-parse", "HEAD"], cwd=dest),
        "commit_date": run(["git", "log", "-1", "--format=%cI"], cwd=dest),
    }


def sparse_add(dest: Path, patterns: list[str]) -> None:
    """Add files to an existing sparse checkout made by ``checkout``."""
    if not patterns:
        return
    run(["git", "sparse-checkout", "add", *patterns], cwd=dest)
    run(["git", "checkout", "--quiet", "--force", "FETCH_HEAD"], cwd=dest)


def utc_date(iso: str) -> str:
    """ISO-8601 timestamp with offset -> UTC calendar date (YYYY-MM-DD)."""
    try:
        return dt.datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(dt.timezone.utc).strftime("%Y-%m-%d")
    except ValueError:
        return iso[:10]


# ------------------------------------------------------------------------ registry

def normalise_host(host: str) -> str:
    """A registry host as written in values: no scheme, no trailing slash, lower-cased."""
    return re.sub(r"^[a-z][a-z0-9+.-]*://", "", host.strip().lower()).rstrip("/")


def registry_host(host: str) -> str:
    """Host name without port, for classification."""
    host = normalise_host(host)
    return host.rsplit(":", 1)[0] if re.search(r":\d+$", host) else host


def oci_chart_tag(version: str) -> str:
    """Helm replaces '+' with '_' when it pushes a chart version as an OCI tag."""
    return version.replace("+", "_")


class Harbor:
    """Anonymous read access to Harbor's v2.0 API, with a small cache.

    Statuses: ``ok`` · ``not found`` (404) · ``forbidden (HTTP 401/403)`` ·
    ``unavailable (<reason>)``. Only the last two count as incomplete output.
    Once a host has been unreachable (network error or timeout on every
    retry), later lookups on that host are not attempted: one outage must not
    cost minutes per artifact.
    """

    def __init__(self) -> None:
        self._cache: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}
        self._dead_hosts: dict[str, str] = {}
        self.incomplete = 0

    @staticmethod
    def is_harbor(host: str) -> bool:
        host = normalise_host(host)
        return bool(HOST_RE.match(host)) and registry_host(host).endswith(HARBOR_HOST_SUFFIXES)

    def artifact(self, host: str, project: str, repo: str, reference: str, kind: str) -> dict[str, Any]:
        """Return {digest, pushed, status} for one image tag, digest or chart version.

        ``kind`` is ``IMAGE`` or ``CHART``. Charts and images share a
        repository in these registries and differ only by tag, so a tag that
        resolves to the other kind is reported as ``not found``: its digest
        must not be pinned as if it were the kind asked for.
        """
        if not self.is_harbor(host):
            raise ValueError(f"not an XFSC registry host: {host!r}")
        # One spelling per host: the validated one goes into the URL, the cache
        # and the dead-host list.
        host = normalise_host(host)
        key = (host, project, repo, reference, kind)
        if key in self._cache:
            return self._cache[key]
        if host in self._dead_hosts:
            result = {"digest": None, "pushed": None,
                      "status": f"unavailable (host unreachable earlier in this run: {self._dead_hosts[host]})"}
            self.incomplete += 1
            self._cache[key] = result
            return result
        # Harbor wants "/" inside a repository name double-encoded; a digest
        # reference keeps its ":" literal.
        repo_q = urllib.parse.quote(urllib.parse.quote(repo, safe=""), safe="")
        url = (f"https://{host}/api/v2.0/projects/{urllib.parse.quote(project, safe='')}"
               f"/repositories/{repo_q}/artifacts/{urllib.parse.quote(reference, safe=':')}")
        result: Optional[dict[str, Any]] = None
        last_err = ""
        network_failures = 0
        for attempt in range(HTTP_RETRIES + 1):
            try:
                with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("response is not a JSON object")
                digest = data.get("digest")
                if not isinstance(digest, str) or not digest:
                    raise ValueError("no digest in response")
                found_kind = data.get("type")
                if isinstance(found_kind, str) and found_kind.upper() != kind:
                    result = {"digest": None, "pushed": None, "status": "not found"}
                    break
                pushed = data.get("push_time")
                result = {"digest": digest, "pushed": pushed[:10] if isinstance(pushed, str) else None,
                          "status": "ok"}
                break
            except urllib.error.HTTPError as err:
                if err.code == 404:
                    result = {"digest": None, "pushed": None, "status": "not found"}
                    break
                if err.code in (401, 403):
                    result = {"digest": None, "pushed": None, "status": f"forbidden (HTTP {err.code})"}
                    break
                last_err = f"HTTP {err.code}"
            except (ValueError, http.client.InvalidURL) as err:
                # A malformed body or URL is deterministic; retrying only repeats it.
                result = {"digest": None, "pushed": None, "status": f"unavailable (bad response: {first_line(err)})"}
                break
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as err:
                last_err = first_line(err)
                network_failures += 1
            if attempt < HTTP_RETRIES:
                time.sleep(1 + attempt)
        if result is None:
            result = {"digest": None, "pushed": None, "status": f"unavailable ({last_err})"}
            if network_failures == HTTP_RETRIES + 1:
                self._dead_hosts[host] = last_err
        if result["status"] not in ("ok", "not found"):
            self.incomplete += 1
        self._cache[key] = result
        return result


# -------------------------------------------------------------------------- charts

class ChartReadError(Exception):
    pass


def load_yaml(path: Path) -> dict[str, Any]:
    """Load a YAML mapping with every scalar kept as a string.

    BaseLoader avoids YAML implicit typing (``tag: 1.10`` must stay "1.10",
    not become 1.1). A missing file is an empty mapping; anything unreadable or
    not a mapping is a ChartReadError so the row can say so.
    """
    if not path.exists():
        return {}
    try:
        with path.open(encoding="utf-8") as fh:
            data = yaml.load(fh, Loader=yaml.BaseLoader)  # noqa: S506 (BaseLoader builds only str/list/dict)
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as err:
        raise ChartReadError(f"{path.name}: {type(err).__name__}: {first_line(err)}") from err
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ChartReadError(f"{path.name}: top level is {type(data).__name__}, not a mapping")
    return data


def scalar(value: Any) -> Optional[str]:
    """A YAML scalar as a stripped string, or None for empty/null values."""
    if value is None or isinstance(value, (dict, list)):
        return None
    text = str(value).strip()
    return None if text in NULL_SCALARS else text


def walk_charts(root: Path) -> dict[str, list[Path]]:
    """Wrapper Chart.yaml files per scanned root (an empty list means none found)."""
    charts: dict[str, list[Path]] = {}
    for base in CHART_ROOTS:
        base_path = root / base
        found: list[Path] = []
        if base_path.is_dir():
            for chart in sorted(base_path.rglob("Chart.yaml")):
                if set(chart.relative_to(root).parts) & SKIP_PARTS:
                    continue
                # A vendored subchart lives at <parent chart>/charts/<name>/Chart.yaml;
                # a top-level folder that merely happens to be called charts/ is scanned.
                parent = chart.parent.parent
                if parent.name == "charts" and (parent.parent / "Chart.yaml").exists():
                    continue
                found.append(chart)
        charts[base] = found
    return charts


def split_oci(repository: str) -> Optional[tuple[str, str, str]]:
    """'oci://host/project[/sub/path]' -> (host, project, repo prefix).

    Harbor project names cannot contain '/', so anything after the project is
    a repository-name prefix (``oci://h/proj/charts`` + chart ``x`` is the
    repository ``charts/x`` in project ``proj``). None for non-OCI repos.
    """
    if not repository.lower().startswith("oci://"):
        return None
    rest = normalise_host(repository[len("oci://"):])
    host, _, path = rest.partition("/")
    project, _, prefix = path.partition("/")
    return host, project, prefix


def image_blocks(values: Any) -> list[tuple[str, dict[str, Any]]]:
    """All ``image`` entries in a values file as (values path, block).

    Recurses into mappings and lists. A string ``image: repo:tag`` (or
    ``imageName: repo:tag``, the key CloudNativePG clusters use) becomes
    ``{"repository": ..., "tag": <sibling tag if any>}`` so both forms share
    one parser. The root path is ".".
    """
    found: list[tuple[str, dict[str, Any]]] = []

    def visit(node: Any, path: str) -> None:
        if isinstance(node, dict):
            for key, val in node.items():
                here = f"{path}/{key}" if path != "." else key
                if key == "image" and isinstance(val, dict):
                    found.append((path, val))
                elif key in ("image", "imageName") and isinstance(val, str) and scalar(val) is not None:
                    block: dict[str, Any] = {"repository": val}
                    if scalar(node.get("tag")) is not None:
                        block["tag"] = node["tag"]
                    digest = scalar(node.get("digest")) or scalar(node.get("sha"))
                    if digest:
                        block["digest"] = digest
                    found.append((path, block))
                else:
                    visit(val, here)
        elif isinstance(node, list):
            for i, val in enumerate(node):
                visit(val, f"{path}[{i}]")

    visit(values, ".")
    return found


def split_path(path: str) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """'host/project/repo' or 'user/repo' or 'repo' -> (host, project, repo).

    A first segment with a dot, a port or 'localhost' is a registry host;
    otherwise Docker Hub is assumed (``nginx`` -> docker.io/library/nginx).
    Harbor project names cannot contain '/', so everything after the project
    belongs to the repository name.
    """
    parts = [p for p in path.strip("/").split("/") if p]
    if not parts:
        return None, None, None
    first = parts[0]
    if "." in first or ":" in first or first == "localhost":
        host, rest = first, parts[1:]
    else:
        host, rest = "docker.io", parts
        if len(rest) == 1:
            rest = ["library", rest[0]]
    if not rest:
        return host, None, None
    if len(rest) == 1:
        return host, None, rest[0]
    return host, rest[0], "/".join(rest[1:])


def image_ref(block: dict[str, Any], oci: Optional[tuple[str, str, str]], dep_name: Optional[str]) -> dict[str, Any]:
    """Normalise one image block to host/project/repo/tag/digest.

    Layouts seen in the deployment repo (2026-11):
      {tag}                                   -> upstream chart default: <oci host>/<oci project>/<dep name>
                                                 (only for the block at the dependency's own key of an
                                                 XFSC chart; ``dep_name`` is None for nested blocks)
      {name, tag}                             -> <oci host>/<oci project>/<name>
      {repository: host/project, name, tag}   -> explicit
      {repository: host/project/repo, tag}    -> explicit
      {repository: <oci project>/repo, tag}   -> the upstream chart's registry host
      {registry, repository, tag}             -> external (docker.io style)
      {repository: "repo:tag@sha256:..."}     -> from a string image value
    A digest in the reference, or a non-empty ``digest``/``sha`` key, wins over
    the tag for the registry lookup.
    """
    out: dict[str, Any] = {"host": None, "project": None, "repo": None, "tag": None, "digest": None, "note": None}
    repository = scalar(block.get("repository")) or ""
    registry = scalar(block.get("registry"))
    registry = normalise_host(registry) if registry else None
    name = scalar(block.get("name"))
    tag = scalar(block.get("tag"))
    digest = scalar(block.get("digest")) or scalar(block.get("sha"))

    # Peel a digest and a tag off the repository string itself.
    if "@" in repository:
        repository, _, ref_digest = repository.partition("@")
        digest = digest or scalar(ref_digest)
    head, sep, last = repository.rpartition("/")
    if ":" in last:
        before, _, after = last.partition(":")
        is_host_port = not sep and ("." in before or before == "localhost") and after.isdigit()
        if not is_host_port:
            tag = tag or scalar(after)
            repository = f"{head}/{before}" if sep else before
    if registry and repository.lower().startswith(registry.lower() + "/"):
        repository = repository[len(registry) + 1:]

    path = repository
    if name:
        path = f"{repository}/{name}" if repository else name
    if registry:
        _, project, repo = split_path(f"x.invalid/{path}") if path else (None, None, None)
        out.update(host=registry, project=project, repo=repo)
    elif path:
        host, project, repo = split_path(path)
        if (host == "docker.io" and oci and oci[1] and Harbor.is_harbor(oci[0])
                and ((not repository and dep_name) or (repository and path.split("/")[0] == oci[1]))):
            # Name only, or "<project>/<repo>" under an OCI chart: the chart's registry.
            host, project, repo = oci[0], oci[1], (name if not repository else "/".join(path.split("/")[1:]))
        out.update(host=host, project=project, repo=repo)
    elif oci and oci[1] and dep_name and Harbor.is_harbor(oci[0]):
        host, project, _ = oci
        out.update(host=host, project=project, repo=dep_name,
                   note="repository defaulted to the upstream chart")
    if out["host"] and Harbor.is_harbor(out["host"]) and out["repo"] and not out["project"]:
        # Harbor, like Docker Hub, serves host/<repo> from its default project.
        out["project"] = HARBOR_DEFAULT_PROJECT
        out["note"] = (out["note"] + "; " if out["note"] else "") + f"project defaulted to {HARBOR_DEFAULT_PROJECT}"
    out.update(tag=tag, digest=digest)
    return out


def condition_disabled(dep: dict[str, Any], values: dict[str, Any]) -> Optional[str]:
    """The Helm ``condition`` path that the wrapper's values set to false, if any.

    Helm evaluates the first condition path that exists in values; a false value
    disables the dependency. ``tags`` gating is rare upstream and not handled.
    """
    condition = scalar(dep.get("condition"))
    if not condition:
        return None
    for path in (p.strip() for p in condition.split(",") if p.strip()):
        node: Any = values
        for part in path.split("."):
            node = node.get(part) if isinstance(node, dict) else None
            if node is None:
                break
        if node is None:
            continue
        return path if str(node).strip().lower() == "false" else None
    return None


def resolve_image(ref: dict[str, Any], harbor: Harbor) -> dict[str, Any]:
    image = "/".join(p for p in (ref["host"], ref["project"], ref["repo"]) if p) or None
    out = {"image": image, "image_tag": ref["tag"], "image_digest": ref["digest"], "image_pushed": None,
           "image_status": None, "image_note": ref.get("note")}
    reference = ref["digest"] or ref["tag"]
    if not image or not ref["repo"]:
        out["image_status"] = "no repository in wrapper values" if reference else "no image in wrapper values"
    elif not reference:
        out["image_status"] = "no tag in wrapper values"
    elif Harbor.is_harbor(ref["host"]):
        art = harbor.artifact(ref["host"], ref["project"], ref["repo"], reference, "IMAGE")
        out.update(image_digest=art["digest"] or ref["digest"], image_pushed=art["pushed"],
                   image_status=art["status"])
    else:
        out["image_status"] = "external registry"
    out["xfsc_registry"] = bool(ref["host"]) and Harbor.is_harbor(ref["host"])
    return out


def no_image() -> dict[str, Any]:
    return {"image": None, "image_tag": None, "image_digest": None, "image_pushed": None,
            "image_note": None, "image_status": None, "xfsc_registry": False}


def collect_components(root: Path, harbor: Harbor) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Rows and the number of wrapper charts found per scanned root."""
    records: list[dict[str, Any]] = []
    found = walk_charts(root)
    for group, chart_paths in found.items():
        for chart_path in chart_paths:
            base = {
                "group": group,
                "wrapper_path": str(chart_path.parent.relative_to(root)),
                "wrapper_chart": None, "wrapper_version": None, "values_path": None,
                "upstream_chart": None, "upstream_version": None, "chart_repository": None,
                "chart_digest": None, "chart_pushed": None, "chart_status": None,
            }
            try:
                chart = load_yaml(chart_path)
                values = load_yaml(chart_path.parent / "values.yaml")
            except ChartReadError as err:
                records.append({**base, "chart_status": f"unreadable: {err}", **no_image()})
                continue
            base.update(wrapper_chart=scalar(chart.get("name")), wrapper_version=scalar(chart.get("version")))
            defects: list[str] = []
            if "name" in chart and base["wrapper_chart"] is None:
                defects.append("Chart.yaml name is not a string")
            blocks = image_blocks(values)
            matched: set[str] = set()
            deps = chart.get("dependencies")
            if deps is not None and not isinstance(deps, list):
                defects.append(f"dependencies is {type(deps).__name__}, not a list")
                deps = []
            malformed = f"malformed: {'; '.join(defects)}" if defects else None
            for dep in deps or []:
                name = scalar(dep.get("name")) if isinstance(dep, dict) else None
                if not name:
                    records.append({**base, "chart_status": "malformed: dependency without a name", **no_image()})
                    continue
                version = scalar(dep.get("version"))
                repository = scalar(dep.get("repository")) or ""
                oci = split_oci(repository)
                rec = {**base, "upstream_chart": name, "upstream_version": version, "chart_repository": repository,
                       "xfsc_chart": bool(oci) and Harbor.is_harbor(oci[0])}
                # Helm keys a dependency's values under its alias when one is set.
                key = scalar(dep.get("alias")) or name
                dep_blocks = [(p, b) for p, b in blocks if p == key or p.startswith(f"{key}/")]
                disabled_by = condition_disabled(dep, values)
                if disabled_by:
                    rec["chart_status"] = f"disabled (condition {disabled_by} is false)"
                    records.append({**rec, **no_image(), "image_status": "disabled"})
                    # Its image blocks belong to it: not deployed, not looked up,
                    # and not the wrapper's own images either.
                    matched.update(p for p, _ in dep_blocks)
                    continue
                if rec["xfsc_chart"]:
                    if not oci[1]:
                        rec["chart_status"] = "malformed: OCI repository without a project"
                    elif not version:
                        rec["chart_status"] = "malformed: dependency without a version"
                    else:
                        repo = f"{oci[2]}/{name}" if oci[2] else name
                        art = harbor.artifact(oci[0], oci[1], repo, oci_chart_tag(version), "CHART")
                        rec.update(chart_digest=art["digest"], chart_pushed=art["pushed"], chart_status=art["status"])
                else:
                    rec["chart_status"] = "external chart"
                if not dep_blocks:
                    # No override in the wrapper: the image is whatever the
                    # upstream chart's own values say. Never guess it from the
                    # chart name.
                    records.append({**rec, **no_image(), "image_status": NOT_OVERRIDDEN})
                    continue
                for path, block in dep_blocks:
                    matched.add(path)
                    # Only the block at the dependency's own key is the chart's
                    # main image; a nested one (sidecar, init container) without
                    # a repository is not guessed.
                    own_name = name if path == key else None
                    records.append({**rec, "values_path": path,
                                    **resolve_image(image_ref(block, oci, own_name), harbor)})
            # Images the wrapper sets outside any dependency (its own templates,
            # init containers, sidecars). Never guessed onto an upstream chart.
            own_blocks = [(p, b) for p, b in blocks if p not in matched]
            own_status = malformed or ("local chart" if not deps else WRAPPER_IMAGE)
            if not own_blocks and (not deps or malformed):
                records.append({**base, "chart_status": own_status, **no_image()})
            for path, block in own_blocks:
                records.append({**base, "values_path": path, "chart_status": own_status,
                                **resolve_image(image_ref(block, None, None), harbor)})
    return records, {g: len(p) for g, p in found.items()}


# ----------------------------------------------------------------------------- ESB

def esb_packages(root: Path) -> list[Path]:
    base = root / ESB_ROOT
    if not base.is_dir():
        return []
    return [p for p in sorted(base.rglob("package.json"))
            if not set(p.relative_to(base).parts) & {"node_modules", "charts"}]


def read_package(pkg: Path) -> Optional[dict[str, Any]]:
    """The package.json of a Node-RED node package, or None if it is not one."""
    data = json.loads(pkg.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("name"), str) \
            or not isinstance(data.get("node-red"), dict):
        return None
    return data


def node_files(pkg: Path, data: dict[str, Any]) -> list[tuple[str, Optional[Path]]]:
    """(entry value, path inside the package) for each ``node-red.nodes`` entry.

    Entries are third-party input: anything absolute or escaping the package
    directory is kept in the list with ``None`` so it is reported, never read.
    """
    entries = data["node-red"].get("nodes")
    out: list[tuple[str, Optional[Path]]] = []
    if not isinstance(entries, dict):
        return out
    for rel in entries.values():
        if not isinstance(rel, str) or not rel.strip():
            continue
        candidate = Path(rel)
        if candidate.is_absolute() or ".." in candidate.parts:
            out.append((rel, None))
            continue
        out.append((rel, pkg.parent / candidate))
    return out


def no_node(path: str) -> dict[str, Any]:
    return {"package": None, "version": None, "path": path, "package_json_nodes": [],
            "registered_node_types": [], "pins_deployment_commit": None, "pins_reviewed_at": None,
            "pins_repository": None, "argo_revision": None, "helm_pins": {}, "other_pins": {},
            "argocd_commit": None,
            "lock_status": "no upstream-lock.json", "status": "ok"}


def esb_node_file_patterns(root: Path) -> list[str]:
    """Sparse-checkout patterns for the node JS files named in each package.json.

    The registered node type lives in those files, wherever the package keeps
    them; globbing a fixed depth would miss a package laid out differently.
    """
    patterns: list[str] = []
    for pkg in esb_packages(root):
        try:
            data = read_package(pkg)
        except (json.JSONDecodeError, UnicodeDecodeError, OSError):
            continue
        if not data:
            continue
        for _, js in node_files(pkg, data):
            if js is not None:
                patterns.append("/" + str(js.relative_to(root)))
    return patterns


def collect_esb_nodes(root: Path) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []
    for pkg in esb_packages(root):
        rel_dir = str(pkg.parent.relative_to(root))
        try:
            data = read_package(pkg)
        except (json.JSONDecodeError, UnicodeDecodeError, OSError) as err:
            nodes.append({**no_node(rel_dir), "lock_status": "not read",
                          "status": f"unreadable: package.json: {type(err).__name__}: {first_line(err)}"})
            continue
        if not data:
            continue  # only Node-RED node packages are ESB builders
        entries = data["node-red"].get("nodes")
        entries = entries if isinstance(entries, dict) else {}
        node = {**no_node(rel_dir), "package": data["name"], "version": scalar(data.get("version")),
                "package_json_nodes": sorted(entries.keys())}
        # The type a flow must use is what the node JS registers, not the
        # package.json entry name (upstream has copy-paste mismatches).
        types: set[str] = set()
        missing: list[str] = []
        for rel, js in node_files(pkg, data):
            if js is None or not js.is_file():
                missing.append(rel)
                continue
            try:
                types.update(REGISTER_TYPE_RE.findall(js.read_text(encoding="utf-8", errors="replace")))
            except OSError as err:
                missing.append(f"{rel} ({first_line(err)})")
        node["registered_node_types"] = sorted(types)
        if missing:
            node["status"] = f"malformed: node file(s) not found or not readable: {', '.join(missing)}"
        # Since OCM-WStack 12.6.x the node ships upstream-lock.json: the exact
        # eclipse-xfsc/deployment commit it installs plus Helm pins. That is the
        # installable baseline, as opposed to the moving `main`.
        lock_path = pkg.parent / "upstream-lock.json"
        if lock_path.exists():
            try:
                lock = json.loads(lock_path.read_text(encoding="utf-8"))
                if not isinstance(lock, dict):
                    raise ValueError(f"top level is {type(lock).__name__}")
                pins = lock.get("helmPins")
                # Every other "*Pins" mapping and the operator review are kept
                # as flat key/value pins. Top-level scalars other than the ones
                # read below are not kept.
                other: dict[str, str] = {}
                for key, val in lock.items():
                    if key in ("helmPins", "sha256", "gitBlobs") or not isinstance(val, dict):
                        continue
                    if key.endswith("Pins") or key == "operatorReview":
                        for k2, v2 in val.items():
                            if isinstance(v2, (str, int, float)):
                                other[f"{key}.{k2}"] = str(v2)
                node.update(pins_deployment_commit=scalar(lock.get("commit")),
                            pins_reviewed_at=scalar(lock.get("reviewedAt")),
                            pins_repository=scalar(lock.get("repository")),
                            # The revision Argo CD installs; equal to ``commit`` in
                            # 12.6.4, flagged in the table when it is not.
                            argo_revision=scalar(lock.get("argoRevision")),
                            argocd_commit=scalar(lock.get("argoCdCommit")),
                            helm_pins={str(k): str(v) for k, v in pins.items()} if isinstance(pins, dict) else {},
                            other_pins=other,
                            lock_status="ok" if scalar(lock.get("commit")) else "no commit in upstream-lock.json")
            except (json.JSONDecodeError, UnicodeDecodeError, OSError, ValueError) as err:
                node["lock_status"] = f"unreadable: {type(err).__name__}: {first_line(err)}"
        nodes.append(node)
    return nodes


# -------------------------------------------------------------------------- output

def cell(text: Optional[str]) -> str:
    """One Markdown table cell: pipes escaped, None as a dash."""
    return (text or "—").replace("|", "\\|").replace("\n", " ")


def code(text: Optional[str]) -> str:
    """Inline code cell; pipes escaped and backticks replaced so the row stays intact."""
    if not text:
        return "—"
    safe = text.replace("|", "\\|").replace("`", "'")
    return f"`{safe}`"


def digest_cell(digest: Optional[str], status: Optional[str]) -> str:
    return code(digest) if status == "ok" and digest else cell(status)


def md_table(headers: list[str], rows: list[list[str]]) -> str:
    out = ["| " + " | ".join(headers) + " |", "|" + "---|" * len(headers)]
    out += ["| " + " | ".join(row) + " |" for row in rows]
    return "\n".join(out)


def image_text(r: dict[str, Any]) -> Optional[str]:
    if not r.get("image"):
        return None
    text = r["image"]
    if r.get("image_tag"):
        text += f":{r['image_tag']}"
    elif r.get("image_digest") and r.get("image_status") != "ok":
        text += f"@{r['image_digest']}"
    if r.get("image_note"):
        text += " *"
    return text


def render_markdown(meta: dict[str, Any], components: list[dict[str, Any]],
                    esb: list[dict[str, Any]]) -> str:
    dep, esbm = meta["deployment"], meta["esb"]
    scanned = ", ".join(f"`{g}/` ({n} charts)" for g, n in meta["charts_per_root"].items())
    lines = [
        "# XFSC component baseline (generated)",
        "",
        f"Generated by `ops/icam/xfsc-baseline.py` on {meta['generated_at']}. Do not edit by hand; "
        "re-run the script. Context, endpoints, NATS subjects and findings: [icam-xfsc-components.md](icam-xfsc-components.md).",
        "",
        "| Source | Ref | Commit | Commit date (UTC) |",
        "|---|---|---|---|",
        f"| `{dep['repo']}` | `{dep['ref']}` | `{dep['commit']}` | {utc_date(dep['commit_date'])} |",
        f"| `{esbm['repo']}` | `{esbm['ref']}` | `{esbm['commit']}` | {utc_date(esbm['commit_date'])} |",
        "",
        f"**Scanned** in the deployment repo: {scanned}. Skipped inside them: "
        + ", ".join(f"`{s}/`" for s in sorted(SKIP_PARTS)) + ". Top-level folders not listed above "
        "(for example `PCI/`, `TRAIN/`, `OCM/`, `TSA/`) are **not scanned**; an absent row there means "
        "unscanned, not absent.",
        "",
        "Digests are OCI manifest digests as returned by the Harbor API of the XFSC registries. "
        "Pin images in Helm values as `repository@sha256:…`. Statuses: `ok` · `not found` (the chart or "
        "image referenced by the wrapper does not exist in the registry) · `forbidden` / `unavailable` "
        "(lookup failed; the run is marked incomplete) · `external chart` / `external registry` (not an "
        "XFSC registry; version shown as declared) · `set by upstream chart` (the wrapper does not override "
        "the image) · `wrapper image` (an image the wrapper sets itself, such as an init container, not an "
        "upstream chart) · `disabled` (a dependency whose Helm `condition` the wrapper's values set to "
        "false; not deployed, not looked up).",
        "",
    ]
    headers = ["Wrapper (deployment repo)", "Values path", "Wrapper chart", "Upstream chart", "Chart digest",
               "Chart pushed", "Image", "Image digest", "Image pushed"]
    any_note = False
    for group in CHART_ROOTS:
        rows_xfsc, rows_ext = [], []
        for r in (c for c in components if c["group"] == group):
            any_note = any_note or bool(r.get("image_note"))
            wrapper = " ".join(p for p in (r.get("wrapper_chart"), r.get("wrapper_version")) if p) or None
            upstream = (f"{cell(r['upstream_chart'])} {code(r['upstream_version'])}"
                        if r.get("upstream_chart") and r.get("upstream_version") else cell(r.get("upstream_chart")))
            row = [cell(r["wrapper_path"]), code(r.get("values_path")), cell(wrapper), upstream,
                   digest_cell(r.get("chart_digest"), r.get("chart_status")), cell(r.get("chart_pushed")),
                   cell(image_text(r)), digest_cell(r.get("image_digest"), r.get("image_status")),
                   cell(r.get("image_pushed"))]
            # An XFSC row is one whose chart or image lives in an XFSC registry,
            # whatever the lookup result was.
            (rows_xfsc if r.get("xfsc_chart") or r.get("xfsc_registry") else rows_ext).append(row)
        lines += [f"## `{group}/`", ""]
        if not rows_xfsc and not rows_ext:
            lines += ["*No wrapper charts found under this folder at this commit.*", ""]
        if rows_xfsc:
            lines += ["### XFSC registry artifacts", "", md_table(headers, rows_xfsc), ""]
        if rows_ext:
            lines += ["### External or local charts and images", "", md_table(headers, rows_ext), ""]
    if any_note:
        lines += ["`*` image repository not set in the wrapper values; defaulted to the upstream chart's own "
                  "repository (same project, same name).", ""]
    lines += ["## ESB builder nodes (`smartdeployment`)", ""]
    packages = [n for n in esb if n.get("package")]
    if not packages:
        lines += ["*No Node-RED packages found under `Easy Stack Builder (ESB)/` at this commit.*", ""]
    else:
        lines += [md_table(["Package", "Version", "Registered node types", "`node-red.nodes` keys",
                            "Pins `eclipse-xfsc/deployment` at", "Path"],
                           [[code(n["package"]), code(n["version"]), cell(", ".join(n["registered_node_types"])),
                             cell(", ".join(n["package_json_nodes"])),
                             (f"{code(n['pins_deployment_commit'])} (reviewed {cell(n['pins_reviewed_at'])})"
                              + (f" **Argo CD installs {code(n['argo_revision'])}**"
                                 if n.get("argo_revision") and n["argo_revision"] != n["pins_deployment_commit"] else "")
                              if n.get("pins_deployment_commit") else cell(n["lock_status"])),
                             cell(n["path"])] for n in packages]), ""]
        lines += ["Node types come from `RED.nodes.registerType(...)` in the files named by `node-red.nodes`; "
                  "the `node-red.nodes` keys are package.json entry names and are not the types a flow must use.", ""]
    pinned = [n for n in packages if n.get("helm_pins") or n.get("argocd_commit") or n.get("other_pins")]
    if pinned:
        lines += ["### Versions pinned by the ESB lock files", ""]
        for n in pinned:
            repo_note = ""
            if n.get("pins_repository") and not same_repo(n["pins_repository"], DEPLOYMENT_REPO):
                repo_note = f" **Note: the lock pins `{n['pins_repository']}`, not `{DEPLOYMENT_REPO}`.**"
            lines += [f"{code(n['package'])} {n['version'] or ''}: Argo CD manifest commit {code(n.get('argocd_commit'))}.{repo_note}", ""]
            pins = [[code(k), code(v)] for k, v in sorted(n["helm_pins"].items())]
            pins += [[code(k), code(v)] for k, v in sorted(n["other_pins"].items())]
            if pins:
                lines += [md_table(["Pin (Helm chart, or lock section.key)", "Pinned value"], pins), ""]
    not_found = [r for r in components if is_not_found(r)]
    if not_found:
        lines += ["## Referenced but not found in the registry", ""]
        for r in not_found:
            what = []
            if r.get("chart_status") == "not found":
                what.append(f"chart `{r['upstream_chart']}:{r['upstream_version']}` ({r['chart_repository']})")
            if r.get("image_status") == "not found":
                what.append(f"image `{image_text(r)}`")
            lines.append(f"- {' and '.join(what)} — wrapper `{r['wrapper_path']}`")
        lines.append("")
    problems: list[str] = []
    for r in components:
        parts = [s for s in (r.get("chart_status"), r.get("image_status")) if is_problem(s)]
        if parts:
            where = f"`{r['wrapper_path']}`" + (f" (`{r['values_path']}`)" if r.get("values_path") else "")
            problems.append(f"- {where}: {'; '.join(parts)}")
    for n in esb:
        for s in (n.get("status"), n.get("lock_status")):
            if is_problem(s):
                problems.append(f"- `{n['path']}`: {s}" + (" (upstream-lock.json)" if s == n.get("lock_status") else ""))
    if problems:
        lines += ["## Problems (output incomplete)", "", *problems, ""]
    return "\n".join(lines)


# ----------------------------------------------------------------------------- main

def non_empty(label: str):
    def check(value: str) -> str:
        if not value or not value.strip():
            raise argparse.ArgumentTypeError(f"{label} must not be empty")
        return value.strip()
    return check


def git_ref(label: str):
    """A branch, tag or full commit SHA; never something git would read as an option."""
    def check(value: str) -> str:
        value = non_empty(label)(value)
        if value.startswith("-") or any(c.isspace() for c in value):
            raise argparse.ArgumentTypeError(f"{label} is not a git ref: {value!r}")
        if re.fullmatch(r"[0-9a-fA-F]{7,39}", value):
            raise argparse.ArgumentTypeError(
                f"{label} looks like an abbreviated commit ({value}); give the full 40-character SHA")
        return value
    return check


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    # Required on purpose: the default outputs are the pinned platform baseline,
    # which must not be overwritten with an inventory of a moving branch.
    ap.add_argument("--deployment-ref", required=True, type=git_ref("--deployment-ref"),
                    help="branch, tag or full commit SHA of eclipse-xfsc/deployment; for the platform baseline, "
                         "the commit in the header of infrastructure/wstack/wstack-images.lock.tsv")
    ap.add_argument("--esb-ref", default="main", type=git_ref("--esb-ref"),
                    help="branch, tag or full commit SHA of eclipse-xfsc/smartdeployment (default: main)")
    ap.add_argument("--out-md", default="docs/architecture/icam-xfsc-baseline.md", type=non_empty("--out-md"))
    ap.add_argument("--out-json", default="docs/architecture/icam-xfsc-baseline.json", type=non_empty("--out-json"))
    ap.add_argument("--workdir", type=non_empty("--workdir"),
                    help="directory for the clones (kept between runs; must be empty or a clone made by "
                         "this script); default: a temporary directory")
    args = ap.parse_args()
    out_md, out_json = Path(args.out_md), Path(args.out_json)
    for p in (out_md, out_json):
        if p.is_dir():
            ap.error(f"{p} is a directory")
    if out_md.resolve() == out_json.resolve():
        ap.error("--out-md and --out-json name the same file")

    try:
        check_git_version()
        with tempfile.TemporaryDirectory(prefix="xfsc-baseline-") as tmp:
            workdir = Path(args.workdir) if args.workdir else Path(tmp)
            check_workdir(workdir)
            try:
                workdir.mkdir(parents=True, exist_ok=True)
            except OSError as err:
                raise ToolError(f"cannot create {workdir}: {err}") from err
            chart_patterns = [p for root in CHART_ROOTS for p in (f"/{root}/**/Chart.yaml", f"/{root}/**/values.yaml")]
            dep_meta = checkout(DEPLOYMENT_REPO, args.deployment_ref, workdir / "deployment", chart_patterns)
            esb_meta = checkout(ESB_REPO, args.esb_ref, workdir / "smartdeployment",
                                [f"/{ESB_ROOT}/**/package.json", f"/{ESB_ROOT}/**/upstream-lock.json",
                                 "!**/node_modules/**"])
            # Second pass: fetch exactly the node JS files the packages name.
            sparse_add(workdir / "smartdeployment", esb_node_file_patterns(workdir / "smartdeployment"))

            harbor = Harbor()
            components, charts_per_root = collect_components(workdir / "deployment", harbor)
            esb_nodes = collect_esb_nodes(workdir / "smartdeployment")
    except ToolError as err:
        print(f"error: {err}", file=sys.stderr)
        return EXIT_CANNOT_RUN

    if not components:
        print("error: no wrapper charts found; check --deployment-ref and CHART_ROOTS", file=sys.stderr)
        return EXIT_CANNOT_RUN

    warnings: list[str] = []
    for group, count in charts_per_root.items():
        if count == 0:
            warnings.append(f"no wrapper charts under '{group}/' (renamed upstream?)")
    if not any(n.get("package") for n in esb_nodes):
        warnings.append(f"no Node-RED packages under '{ESB_ROOT}/' (renamed upstream?)")
    if harbor.incomplete:
        warnings.append(f"{harbor.incomplete} registry lookup(s) forbidden or unavailable")
    def bad_input(status: Optional[str]) -> bool:
        return str(status or "").startswith(("unreadable", "malformed"))

    problem_rows = sum(bad_input(r.get("chart_status")) or bad_input(r.get("image_status")) for r in components)
    problem_rows += sum(bad_input(n.get("status")) or bad_input(n.get("lock_status")) for n in esb_nodes)
    if problem_rows:
        warnings.append(f"{problem_rows} row(s) with unreadable or malformed input (see the Problems section)")

    meta = {
        "generated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "generator": "ops/icam/xfsc-baseline.py",
        "deployment": dep_meta,
        "esb": esb_meta,
        "charts_per_root": charts_per_root,
        "complete": not warnings,
        "warnings": warnings,
    }
    try:
        out_md.parent.mkdir(parents=True, exist_ok=True)
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_md.write_text(render_markdown(meta, components, esb_nodes) + "\n", encoding="utf-8")
        out_json.write_text(json.dumps({"meta": meta, "components": components, "esb_nodes": esb_nodes},
                                       indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError as err:
        print(f"error: cannot write output: {err}", file=sys.stderr)
        return EXIT_CANNOT_RUN
    not_found = sum(is_not_found(r) for r in components)
    print(f"{len(components)} artifact rows, {len(esb_nodes)} ESB packages, {not_found} not found "
          f"-> {out_md}, {out_json}")
    for w in warnings:
        print(f"warning: {w}", file=sys.stderr)
    return EXIT_INCOMPLETE if warnings else 0


if __name__ == "__main__":
    sys.exit(main())
