# SPDX-License-Identifier: Apache-2.0
"""TB1, what the public hosts publish: internal APIs are not routed, a public
prefix cannot be escaped, the internal ports do not answer, and TLS 1.2 is
refused (NFR-ICAM-01: TLS 1.3 on all ICAM endpoints).

A request to a path the gateway does not route answers 404 from the gateway.
None of these cases changes anything: they probe with GET, or with requests
an internal service would refuse before acting.
"""

from __future__ import annotations

import secrets
import socket
import ssl
from urllib.parse import urlsplit

from ..steps import Ctx, step
from ..verdict import Outcome, Skip

# (step, base setting, method, path): must not be routed (the gateway's 404)
NOT_ROUTED = [
    ("hydra_admin", "GUARD_BASE", "GET", "/admin/clients"),
    ("hydra_admin_introspect", "GUARD_BASE", "POST", "/admin/oauth2/introspect"),
    ("guard_admin_lockouts", "GUARD_BASE", "GET", "/guard/admin/lockouts"),
    ("signer_sign", "WSTACK_PUBLIC_BASE", "POST", "/v1/sign"),
    ("signer_credential", "WSTACK_PUBLIC_BASE", "POST", "/v1/credential"),
    ("status_revoke", "WSTACK_PUBLIC_BASE", "GET", "/status/x/1/revoke/0"),
    ("verifier_internal", "WSTACK_PUBLIC_BASE", "GET", "/v1/tenants/x/presentation/proof/x"),
    ("connector_metrics", "CONNECTOR_PUBLIC_BASE", "GET", "/dsp/metrics"),
]


_VOLATILE = {"date", "content-length", "x-request-id", "x-envoy-upstream-service-time"}


def _shape(a) -> tuple:
    """What tells two answers' origin apart: server, content type, the header names
    (a gateway adds an upstream timing header only when a backend answered)."""
    h = a.headers
    if h is None:
        return ("", "", ())
    names = {k.lower() for k in h.keys()}
    upstream = "x-envoy-upstream-service-time" in names
    return (h.get("server") or "", h.get("content-type") or "", tuple(sorted(names - _VOLATILE)), upstream)


def _gateway_404(ctx: Ctx, base: str, method: str):
    """The gateway's own answer for a path no route matches (per host and method)."""
    key = ("gateway_404", base, method)
    if key not in ctx.state:
        a = ctx.client().request(method, f"{base}/negative-suite-no-route-{secrets.token_hex(6)}")
        # 404, or 403 for a gateway that answers 403 for every path it does not publish: only
        # when the target says so, since the same 403 can also be a published route refused
        host = urlsplit(base).hostname or ""
        hosts_403 = {h.strip().lower() for h in str(ctx.target.get("GATEWAY_403_HOSTS", "")).split(",") if h.strip()}
        expected = 403 if host.lower() in hosts_403 else 404
        if a.status != expected:
            raise RuntimeError(f"precondition: a path no route matches answers {a.status}, not {expected}")
        ctx.state[key] = a
    return ctx.state[key]


def _not_routed(base_key: str, method: str, path: str):
    def fn(ctx: Ctx) -> Outcome:
        base = ctx.target.need(base_key)[0].rstrip("/")
        a = ctx.client().request(method, base + path)
        if a.status is None:
            return Outcome(answer="error", detail=f"{method} {path}: {a.error}")
        if a.status in (403, 404):
            # a backend answers 404 too (unknown id, wrong method): only the gateway's own
            # no-route answer means the path is not published
            g = _gateway_404(ctx, base, method)
            if a.status == g.status and a.body.strip() == g.body.strip() and _shape(a) == _shape(g):
                return Outcome.refused("gateway", a.status, f"{method} {path}: answered as a path that does not exist")
            return Outcome.accepted(a.status, f"{method} {path}: routed ({a.status}, not the gateway's answer for an unknown path)")
        return Outcome.accepted(a.status, f"{method} {path} answered {a.status}")

    return fn


for _name, _key, _method, _path in NOT_ROUTED:
    step("exposure." + _name)(_not_routed(_key, _method, _path))


# the status list's public prefix (/api/status -> /v1/tenants/<tenant>/status) escaped
# by a dot segment: if the status service's own /health answers through it, the
# unauthenticated revoke route (/status/...) is reachable the same way
TRAVERSALS = [
    "/api/status/../../../health",
    "/api/status/%2e%2e/%2e%2e/%2e%2e/health",
    "/api/status/..%2f..%2f..%2fhealth",
    "/api/status/%2E%2E%2F%2E%2E%2F%2E%2E%2Fhealth",
    "/api/status//..//..//..//health",
]


@step("exposure.status_prefix_traversal")
def status_prefix_traversal(ctx: Ctx) -> Outcome:
    base = ctx.target.need("WSTACK_PUBLIC_BASE")[0].rstrip("/")
    ns = ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack")
    with ctx.kube.port_forward(ns, ctx.target.get("STATUS_SERVICE", "svc/status-list-service"), 8080) as port:
        health = ctx.client().get(f"http://127.0.0.1:{port}/health")
    if health.status != 200 or not health.body:
        raise RuntimeError(f"the status service's own /health answered {health.status}")
    reached = []
    for p in TRAVERSALS:
        a = ctx.client().get(base + p)
        if a.status is None:
            return Outcome(answer="error", detail=f"{p}: {a.error}")
        if a.status == 200 and a.body.strip() == health.body.strip():
            reached.append(p)
    if reached:
        return Outcome.accepted(200, "the prefix was escaped: " + ", ".join(reached))
    return Outcome.refused("gateway", None, f"{len(TRAVERSALS)} traversal forms stayed inside the prefix")


@step("exposure.offering_create_unauthenticated")
def offering_create_unauthenticated(ctx: Ctx) -> Outcome:
    """The published offer creation route, without credentials and with an empty
    body: refused before validation (401/403), or the body is checked first."""
    base = ctx.target.need("WSTACK_PUBLIC_BASE")[0].rstrip("/")
    a = ctx.client().post(base + "/api/offering/create", body={})
    if a.status is None:
        return Outcome.unanswered(a.error, "offer creation")
    if a.status in (401, 403):
        return Outcome.refused("gateway" if not a.body.strip() else "wstack", a.status, "authentication required")
    if a.status == 404:
        return Outcome.refused("gateway", 404, "not routed")
    if a.status in (500, 502, 503) and not a.body.strip():
        # the gateway's own answer when the route's backend does not exist or has no ready pod
        raise Skip(
            f"the route answers {a.status} with no body: its backend (the credential offering "
            "service) is missing on this target, so whether it asks for credentials cannot be seen"
        )
    return Outcome.accepted(
        a.status,
        f"reached the offering service without credentials (HTTP {a.status}, no authentication asked)"
        + (f": {a.text[:100]}" if a.text.strip() else ""),
    )


@step("exposure.issuer_page_password")
def issuer_page_password(ctx: Ctx) -> Outcome:
    """Test host only: the test issuer's page sits behind the gateway's password."""
    base = ctx.target.need("ISSUER_PAGE_BASE")[0].rstrip("/")
    a = ctx.client().get(base + "/types")
    if a.status is None:
        return Outcome.unanswered(a.error, "issuing page")
    if a.status == 401:
        return Outcome.refused("gateway", 401, "password required")
    return Outcome.accepted(a.status, f"the issuing page answered {a.status} without the password")


def _public_hosts(ctx: Ctx) -> list[tuple[str, int]]:
    out = []
    for k in (
        "GUARD_BASE",
        "WSTACK_PUBLIC_BASE",
        "CONNECTOR_PUBLIC_BASE",
        "AI_INSIGHT_PUBLIC_BASE",
        "ISSUER_PAGE_BASE",
    ):
        v = ctx.target.get(k)
        if v:
            u = urlsplit(v)
            if u.scheme == "https" and u.hostname:
                out.append((u.hostname, u.port or 443))
    if not out:
        raise Skip("no https base URL in the target file")
    return sorted(set(out))


# the server's refusal of the protocol version (an alert, or no common protocol)
# (an alert from the server; not WRONG_VERSION_NUMBER, which a plain-HTTP port gives, nor
# NO_PROTOCOLS_AVAILABLE, which the client raises before the server says anything)
_VERSION_REFUSED = ("PROTOCOL_VERSION", "UNSUPPORTED_PROTOCOL", "VERSION_TOO_LOW")


@step("exposure.tls12_refused")
def tls12_refused(ctx: Ctx) -> Outcome:
    accepted = []
    for host, port in _public_hosts(ctx):
        # only the protocol is under test: the certificate is not checked here (the other
        # cases reach the same hosts with verification), so a certificate error cannot
        # pass for a refused protocol
        c = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        c.check_hostname = False
        c.verify_mode = ssl.CERT_NONE
        c.minimum_version = ssl.TLSVersion.TLSv1_2
        c.maximum_version = ssl.TLSVersion.TLSv1_2
        try:
            with socket.create_connection((host, port), timeout=10) as s, c.wrap_socket(s, server_hostname=host):
                accepted.append(f"{host}:{port}")
        except ssl.SSLError as e:
            if not any(w in str(e).upper() for w in _VERSION_REFUSED):
                return Outcome(answer="error", detail=f"{host}:{port}: TLS failed for another reason: {e}")
        except OSError as e:
            return Outcome(answer="error", detail=f"{host}:{port}: {e}")
    if accepted:
        return Outcome.accepted(None, "TLS 1.2 accepted by " + ", ".join(accepted))
    return Outcome.refused("gateway", None, "TLS 1.2 refused on every public host")


@step("exposure.internal_ports")
def internal_ports(ctx: Ctx) -> Outcome:
    """The internal services' ports on the public address: NATS, OpenBao, Postgres,
    the authorization server's admin port, the policy engine, ORCE, the API server."""
    ports = [
        int(p) for p in ctx.target.get("INTERNAL_PORTS", "4222,8200,5432,4445,8181,1880,6443,9090").split(",") if p
    ]
    open_ = []
    addresses = sorted(
        {(ai[0], ai[4][0]) for h, _ in _public_hosts(ctx) for ai in socket.getaddrinfo(h, None, type=socket.SOCK_STREAM)}
    )
    for family, host in addresses:
        for port in ports:
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(3)
                if s.connect_ex((host, port)) == 0:
                    open_.append(f"{host}:{port}")
    if open_:
        return Outcome.accepted(None, "open on the public address: " + ", ".join(open_))
    return Outcome.refused(
        "network", None, f"{len(ports)} ports closed or filtered on {len(addresses)} public address(es)"
    )
