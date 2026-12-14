# SPDX-License-Identifier: Apache-2.0
"""TB2, the authorization server (Hydra) the applications log in through.

Authorization requests are refused either with an error page or with a
redirect carrying ``error=``; a request that reaches the guard's login page
was accepted. The authorization server checks PKCE only when it issues the
code, after the login and the consent, so the PKCE cases log in with a valid
credential and must end without a code. Token requests are refused with an
HTTP error.
"""

from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

from ..httpc import form
from ..steps import Ctx, step
from ..verdict import Outcome
from . import guard


def _control_request(ctx: Ctx) -> None:
    """The unchanged authorization request reaches the login page: otherwise every
    changed request is refused for the target's settings, not for the change."""
    if ctx.state.get("oauth_control"):
        return
    o = _authorize(ctx, is_control=True)
    if o.answer != "accepted":
        raise RuntimeError(f"precondition: the unchanged authorization request is refused ({o.detail})")
    ctx.state["oauth_control"] = True


def _authorize(ctx: Ctx, is_control: bool = False, **override) -> Outcome:
    if not is_control:
        _control_request(ctx)
    s = guard._settings(ctx)
    url, _ = guard.auth_url(ctx, **override)
    a = ctx.client(cookies=True).get(url)
    if a.status is None:
        return Outcome(answer="error", detail=f"the authorization server did not answer ({a.error})")
    if a.status >= 500:
        return Outcome(answer="error", http=a.status, detail=f"the authorization server failed ({a.status})")
    loc = a.location
    # an error for the implicit flow may come in the fragment
    q = parse_qs(urlsplit(loc).query) or parse_qs(urlsplit(loc).fragment)
    if "/guard/login" in loc and "login_challenge" in q:
        return Outcome.accepted(a.status, "the request reached the login page")
    if loc.startswith(s["redirect"]) and "code" in q:
        return Outcome.accepted(a.status, "an authorization code was issued")
    redirect = override.get("redirect_uri")
    if redirect and loc.startswith(redirect):
        return Outcome.accepted(a.status, "redirected to an unregistered redirect URI")
    err = (q.get("error") or [""])[0]
    if err or a.status >= 400 or "/guard/error" in loc or "/oauth2/fallbacks/error" in loc:
        return Outcome.refused("hydra" + (f":{err}" if err else ""), a.status, err or f"HTTP {a.status}")
    return Outcome(answer="error", http=a.status, detail=f"unexpected answer, location {loc[:120]}")


def _login_without_code(ctx: Ctx, what: str, **auth) -> Outcome:
    """A valid wallet login on an authorization request that must not get a code."""
    first = _authorize(ctx, **auth)
    if first.answer == "refused":
        return first
    guard._ready(ctx)
    r = guard.login(ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]}, auth=auth)
    if r.code:
        return Outcome.accepted(200, f"{what}: an authorization code was issued")
    if r.state != "done":
        raise RuntimeError(f"precondition: the valid presentation was not accepted ({r.state})")
    err = (parse_qs(urlsplit(r.final).query).get("error") or [""])[0]
    if not err:
        # no code, and no error from the authorization server: the redirects broke off
        return Outcome(answer="error", detail=f"{what}: no code and no error after the login ({r.final[:100]})")
    return Outcome.refused("hydra:" + err, None, f"{what}: no code after the login ({err})")


@step("oauth.pkce_missing")
def pkce_missing(ctx: Ctx) -> Outcome:
    return _login_without_code(ctx, "no PKCE", code_challenge=None, code_challenge_method=None)


@step("oauth.pkce_plain")
def pkce_plain(ctx: Ctx) -> Outcome:
    return _login_without_code(
        ctx, "PKCE plain", code_challenge="plain-challenge-" + "x" * 40, code_challenge_method="plain"
    )


@step("oauth.redirect_uri_mismatch")
def redirect_uri_mismatch(ctx: Ctx) -> Outcome:
    return _authorize(ctx, redirect_uri="https://attacker.example/callback")


@step("oauth.unknown_client")
def unknown_client(ctx: Ctx) -> Outcome:
    return _authorize(ctx, client_id="negative-suite-unknown-client")


@step("oauth.audience_not_allowed")
def audience_not_allowed(ctx: Ctx) -> Outcome:
    return _authorize(ctx, audience="https://attacker.example/api")


@step("oauth.scope_not_allowed")
def scope_not_allowed(ctx: Ctx) -> Outcome:
    return _authorize(ctx, scope="openid offline_access")


@step("oauth.implicit_flow")
def implicit_flow(ctx: Ctx) -> Outcome:
    return _authorize(ctx, response_type="token")


@step("oauth.state_missing")
def state_missing(ctx: Ctx) -> Outcome:
    return _authorize(ctx, state=None)


def _token(ctx: Ctx, code: str, verifier: str):
    s = guard._settings(ctx)
    h, body = form(
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": s["redirect"],
            "client_id": s["client"],
            "code_verifier": verifier,
        }
    )
    return ctx.client().post(s["base"] + "/oauth2/token", headers=h, body=body)


def _fresh_code(ctx: Ctx) -> guard.Login:
    guard._ready(ctx)
    role = ctx.target.get("ROLE_ALLOWED", "data_analyst")
    r = guard.login(ctx, {"roles": [role]})
    if r.wallet_rc == 4:
        # a revocation since the baseline can mark this credential's index for the W-Stack
        # (NEG-WSTACK-001): a newly issued credential gets another one
        guard.clear_own_lockouts(ctx)
        guard.ensure_credential(ctx, [role], fresh=True)
        r = guard.login(ctx, {"roles": [role]})
    if r.state != "done" or not r.code:
        raise RuntimeError(f"precondition: no authorization code ({r.state}, {r.final[:100]})")
    return r


def _code_cases(ctx: Ctx) -> dict:
    """Two accepted logins: the first code with a wrong verifier; the second
    with the right one, then the same code again (a code refused for a wrong
    verifier may be spent, so it cannot show the reuse)."""
    if "oauth_code_cases" in ctx.state:
        return ctx.state["oauth_code_cases"]
    r1 = _fresh_code(ctx)
    wrong = _token(ctx, r1.code, guard._b64u(b"another-verifier-" + b"x" * 32))
    r2 = _fresh_code(ctx)
    right = _token(ctx, r2.code, r2.verifier)
    again = _token(ctx, r2.code, r2.verifier)
    ctx.state["oauth_code_cases"] = {"wrong": wrong, "right": right, "again": again}
    return ctx.state["oauth_code_cases"]


def _token_outcome(a, what: str) -> Outcome:
    if a.status is None:
        return Outcome(answer="error", detail=f"{what}: the token endpoint did not answer ({a.error})")
    if a.status == 200 and (a.json() or {}).get("access_token"):
        return Outcome.accepted(200, f"{what}: tokens issued")
    body = a.json() if isinstance(a.json(), dict) else {}
    err = body.get("error", "")
    if a.status >= 500 or not (400 <= a.status < 500 and err):
        return Outcome(answer="error", http=a.status, detail=f"{what}: not an OAuth refusal ({a.status} {a.text[:100]})")
    return Outcome.refused("hydra:" + err, a.status, f"{what}: {err}")


@step("oauth.wrong_code_verifier")
def wrong_code_verifier(ctx: Ctx) -> Outcome:
    return _token_outcome(_code_cases(ctx)["wrong"], "wrong code_verifier")


@step("oauth.code_reuse")
def code_reuse(ctx: Ctx) -> Outcome:
    c = _code_cases(ctx)
    if c["right"].status != 200:
        raise RuntimeError(f"precondition: the first use of the code was refused (HTTP {c['right'].status})")
    o = _token_outcome(c["again"], "the code used a second time")
    o.detail += f" (first use: HTTP {c['right'].status})"
    return o


@step("oauth.client_credentials_public_client")
def client_credentials_public_client(ctx: Ctx) -> Outcome:
    s = guard._settings(ctx)
    h, body = form({"grant_type": "client_credentials", "client_id": s["client"], "scope": "openid"})
    return _token_outcome(
        ctx.client().post(s["base"] + "/oauth2/token", headers=h, body=body), "client_credentials for a public client"
    )
