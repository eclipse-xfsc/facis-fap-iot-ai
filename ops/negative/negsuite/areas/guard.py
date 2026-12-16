# SPDX-License-Identifier: Apache-2.0
"""TB2, wallet login: the guard (login provider) behind the authorization server.

Each case starts a real OAuth login (authorization code + PKCE) at the
authorization server, opens the guard's login page, has the test wallet
present a credential through the real verifier, and reads the outcome from
the guard's status endpoint. Which control refused comes from the wallet's
exit code (4: the verifier refused the presentation) and from the guard's
audit event ``guard.login.refused`` (its reason), read with kubectl.

Every counted refusal adds a failure for the caller's address and holder,
and five lock both out. The lockout case runs first and learns the runner's
own address key from the lockout list; after every later refusal the runner
clears its own keys (address and holder) through the admin API, and only
those.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
import time
from dataclasses import dataclass
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from ..steps import Ctx, step
from ..verdict import Outcome, Skip


def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


@dataclass
class Login:
    state: str  # done | refused | page-<http> | expired | error | pending | unsupported | ...
    wallet_rc: int | None = None
    http: int | None = None
    code: str = ""
    verifier: str = ""
    redirect_to: str = ""
    challenge: str = ""
    attempt: str = ""
    detail: str = ""
    final: str = ""  # where the redirects after an accepted login ended
    session: object = None  # the browser session (cookies) the login ran in


def _settings(ctx: Ctx) -> dict:
    t = ctx.target
    base, client, redirect = t.need("GUARD_BASE", "GUARD_CLIENT_ID", "GUARD_REDIRECT_URI")
    return {
        "base": base.rstrip("/"),
        "client": client,
        "redirect": redirect,
        "audience": t.get("GUARD_AUDIENCE", ""),
        "scope": t.get("GUARD_SCOPE", "openid"),
    }


def auth_url(ctx: Ctx, **override) -> tuple[str, str]:
    """The authorization request and its PKCE verifier; ``override`` replaces or,
    with None, removes parameters."""
    s = _settings(ctx)
    verifier = _b64u(secrets.token_bytes(32))
    params = {
        "response_type": "code",
        "client_id": s["client"],
        "redirect_uri": s["redirect"],
        "scope": s["scope"],
        "state": secrets.token_hex(8),
        "nonce": secrets.token_hex(8),
        "code_challenge": _b64u(hashlib.sha256(verifier.encode()).digest()),
        "code_challenge_method": "S256",
    }
    if s["audience"]:
        params["audience"] = s["audience"]
    for k, v in override.items():
        if v is None:
            params.pop(k, None)
        else:
            params[k] = v
    return s["base"] + "/oauth2/auth?" + urlencode(params), verifier


def start(ctx: Ctx, http=None, headers: dict | None = None, **override):
    """Authorization request -> the guard's login page. Returns (client, login url,
    page answer, verifier)."""
    http = http or ctx.client(cookies=True)
    url, verifier = auth_url(ctx, **override)
    a = http.get(url)
    login_url = a.location
    if not login_url:
        return http, "", a, verifier
    page = http.get(login_url, headers=headers or {})
    return http, login_url, page, verifier


def login(
    ctx: Ctx,
    case: dict | None = None,
    headers: dict | None = None,
    follow: bool = True,
    auth: dict | None = None,
    login_url: str | None = None,
    status_wait: float | None = None,
) -> Login:
    """One wallet login. ``auth`` overrides parameters of the authorization
    request; ``login_url`` skips it and opens that login page in a new browser
    session. The attempt's status is polled for ``status_wait`` seconds
    (GUARD_STATUS_POLLS by default): a poll that gets no answer is tried again,
    since the guard answers it only once its own dependency calls are done."""
    s = _settings(ctx)
    if login_url:
        http, verifier = ctx.client(cookies=True), ""
        page = http.get(login_url, headers=headers or {})
    else:
        http, login_url, page, verifier = start(ctx, headers=headers, **(auth or {}))
    if not login_url:
        return Login(state=f"no-login-page-{page.status}", http=page.status, detail=page.text[:200])
    challenge = (parse_qs(urlsplit(login_url).query).get("login_challenge") or [""])[0]
    if page.status != 200:
        return Login(state=f"page-{page.status}", http=page.status, challenge=challenge, detail=page.error or "")
    html = page.text
    m_id = re.search(r'var id="([0-9a-f]{64})"', html)
    m_link = re.search(r'href="(openid4vp://[^"]*)"', html)
    if not (m_id and m_link):
        return Login(state="page-unreadable", http=200, challenge=challenge)
    attempt, link = m_id.group(1), m_link.group(1).replace("&amp;", "&")
    # refusal reasons are read from the logs from here on: not an earlier case's
    _mark_logs(ctx)
    ctx.state["mark"] = time.time()
    w = ctx.wallet("present", link, json.dumps(case or {}))
    if w.returncode == 3:
        return Login(
            state="unsupported", wallet_rc=3, detail=w.stderr.strip()[:200], challenge=challenge, attempt=attempt
        )
    if w.returncode not in (0, 4, 5):
        raise RuntimeError(f"test wallet failed ({w.returncode}): {w.stderr.strip()[:300]}")
    st: dict = {}
    started = time.time()
    deadline = started + (status_wait or float(ctx.target.get("GUARD_STATUS_POLLS", "30")))
    while True:
        a = http.get(f"{s['base']}/guard/login/status?attempt={attempt}")
        b = a.json() if a.status == 200 else None
        st = b if isinstance(b, dict) and b.get("state") else st
        if st.get("state") not in (None, "pending") or time.time() >= deadline:
            break
        time.sleep(1)
    out = Login(
        session=http,
        state=str(st.get("state", "no-status")),
        detail=f"status after {int(time.time() - started)} s" + (f"; verifier: {_verifier_said(w.stdout)}" if w.returncode in (4, 5) else ""),
        wallet_rc=w.returncode,
        verifier=verifier,
        challenge=challenge,
        attempt=attempt,
        redirect_to=str(st.get("redirect_to") or ""),
    )
    if out.state == "done" and follow:
        url = out.redirect_to
        for _ in range(4):  # authorization server -> consent -> authorization server -> client callback
            a = http.get(url)
            if not a.location:
                out.final = f"HTTP {a.status} at {urlsplit(url).path}"
                break
            url = a.location
            out.final = url
            if url.startswith(s["redirect"]) or "/guard/error" in url or "error=" in url:
                break
        out.code = (parse_qs(urlsplit(url or "").query).get("code") or [""])[0]
    return out


# --- what refused -------------------------------------------------------------


def _verifier_said(stdout: str) -> str:
    """The verifier's error answer to the wallet's post, as the test wallet logs it."""
    for line in reversed((stdout or "").splitlines()):
        try:
            said = json.loads(line).get("refused")
        except (ValueError, AttributeError):
            continue
        if said:
            return " ".join(str(said).split())[:200]
    return "no reason given"


def _mark_logs(ctx: Ctx) -> None:
    """The verifier's and the guard's log lines so far are not this login's evidence,
    even within the clock margin of a log read (an earlier case's lines nobody read)."""
    t = ctx.target
    workloads = [
        (t.get("WSTACK_NAMESPACE", "ocm-wstack"), t.get("VERIFIER_WORKLOAD", "deploy/credential-verification-service"))
    ]
    if t.get("GUARD_NAMESPACE"):
        workloads.append((t.get("GUARD_NAMESPACE"), t.get("GUARD_LOGIN_WORKLOAD", "deploy/guard-login")))
    notes = []
    for ns, workload in workloads:
        try:
            ctx.kube.mark(ns, workload)
        except Exception as e:  # noqa: BLE001 - logs are evidence, not a precondition
            notes.append(f"; {workload} not marked, read by time: {str(e)[:80]}")
            continue
        if ctx.kube.skipped(ns, workload):
            notes.append(f"; {workload} marked in part, {ctx.kube.skipped(ns, workload)}")
    ctx.state["log_mark"] = "".join(notes)


def _since_mark(ctx: Ctx) -> int:
    """Seconds of log to read: from just before the wallet's post of this login."""
    mark = ctx.state.get("mark") or ctx.state.get("case_started") or ctx.started
    return int(time.time() - mark) + 1


def _verifier_reason(ctx: Ctx) -> str:
    """The verifier answers the wallet only "error during receiving": its log has why.
    Empty when the log has no reason; ``ctx.state["verifier_log"]`` says what was read."""
    ns = ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack")
    workload = ctx.target.get("VERIFIER_WORKLOAD", "deploy/credential-verification-service")
    since = _since_mark(ctx)
    try:
        text = ctx.kube.logs_since(ns, workload, since)
    except Exception as e:  # noqa: BLE001 - logs are evidence, not a precondition
        ctx.state["verifier_log"] = f"log read failed: {str(e)[:120]}"
        return ""
    read = text.split("\n") if text else []  # not splitlines(): a reason may hold U+2028
    lines = [ln for ln in read if "Detailed Error: " in ln]
    ctx.state["verifier_log"] = (
        f"{len(read)} log lines of the last {since} s, {len(lines)} with a reason"
        + _read_notes(ctx, ns, workload)
    )
    if not lines:
        return ""
    last = lines[-1].split("Detailed Error: ", 1)[1].split("\t", 1)[0]
    inner = re.findall(r'\\"error\\":\\"(.*?)\\"', last)
    return " ".join((inner[-1] if inner else last).split())[:160]


def _guard_events(ctx: Ctx, prefix: str = "guard.") -> list[dict]:
    ns = ctx.target.get("GUARD_NAMESPACE")
    if not ns:
        return []
    workload = ctx.target.get("GUARD_LOGIN_WORKLOAD", "deploy/guard-login")
    since = _since_mark(ctx)
    try:
        events = ctx.kube.json_events(ns, workload, since, prefix)
    except Exception as e:  # noqa: BLE001 - logs are evidence, not a precondition
        ctx.state["guard_log"] = f"log read failed: {str(e)[:120]}"
        return []
    ctx.state["guard_log"] = f"{len(events)} {prefix} event(s) in the last {since} s" + _read_notes(ctx, ns, workload)
    return events


def _read_notes(ctx: Ctx, namespace: str, workload: str) -> str:
    skipped = ctx.kube.skipped(namespace, workload)
    return ctx.state.get("log_mark", "") + (f"; {skipped}" if skipped else "")


def refusal(ctx: Ctx, r: Login) -> Outcome:
    """The Outcome of a login that was meant to be refused."""
    if r.state == "done":
        return Outcome.accepted(200, "login accepted" + (", authorization code issued" if r.code else ""))
    if r.state == "unsupported":
        raise Skip("the test wallet cannot play this case: " + r.detail)
    if r.state.startswith("page-"):
        # the login page itself did not open: not a refusal of this case's presentation
        if r.state == "page-None":
            if "timed out" in r.detail:
                return Outcome.no_answer(f"the login page did not answer ({r.detail})")
            return Outcome(answer="error", detail=f"the login page could not be reached ({r.detail})")
        if r.state == "page-429":
            return Outcome(answer="error", detail="the runner is locked out (its own lockout was not lifted)")
        code = int(r.state[5:]) if r.state[5:].isdigit() else None
        return Outcome(answer="error", http=code, detail=f"the login page answered {r.state[5:]}")
    reasons = [e.get("reason", "") for e in _guard_events(ctx, "guard.login.refused")]
    guard_reason = reasons[-1] if reasons else ""
    if r.wallet_rc == 5:
        return Outcome(answer="error", detail="the verifier failed on the wallet's post (5xx): " + r.detail)
    if r.wallet_rc == 4:
        # the verifier answered the wallet's post with an error and stores no rejection,
        # so the guard's page keeps waiting until the attempt expires. Its answer says only
        # "error during receiving": the reason, which the case's expectation names, is in its log
        why = _verifier_reason(ctx)
        return Outcome.refused(
            "verifier" + (f":{why}" if why else ""),
            None,
            "the verifier refused the presentation"
            + (f" ({why})" if why else f" (no reason found in its log: {ctx.state.get('verifier_log', '')})")
            + (f"; guard: {guard_reason}" if guard_reason else "")
            + ("; the login page kept waiting (no rejection recorded)" if r.state == "pending" else ""),
        )
    if r.state == "pending":
        return Outcome.no_answer("the attempt stayed pending")
    if r.state == "no-status":
        return Outcome.no_answer(f"the login status never answered ({r.detail})")
    if r.state == "refused":
        return Outcome.refused(
            f"guard:{guard_reason}" if guard_reason else "guard", 200, guard_reason or f"refused (no audit event read: {ctx.state.get('guard_log', '')})"
        )
    if r.state in ("expired", "error", "unknown"):
        # the attempt ended without a refusal reason: its own component, so that it never
        # matches an expectation about the credential (guard:expired)
        return Outcome.refused(f"attempt:{r.state}", 200, f"status {r.state}, {r.detail}")
    return Outcome(answer="error", detail=f"unexpected login state {r.state}")


# --- credentials ----------------------------------------------------------------


def _wstack(ctx: Ctx) -> tuple[str, str]:
    return ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack"), ctx.target.get("WSTACK_KUBE_CONTEXT") or ""


def ensure_credential(ctx: Ctx, roles: list[str], fresh: bool = False) -> None:
    """A credential with these roles from the trusted issuer, in the test wallet
    (a new one with ``fresh``: the wallet presents the newest that matches)."""
    if not fresh and ctx.wallet("has", json.dumps(roles)).returncode == 0:
        return
    org = ctx.target.need("ORG_DID")[0]
    ns, _ = _wstack(ctx)
    svc = ctx.target.get("ISSUER_SERVICE", "svc/local-issuer")
    claims = {
        "org_did": org,
        "roles": roles,
        "purposes": ["analytics", "ai_insight"],
        "name": "Negative Test",
        "email": "negative.test@example.org",
    }
    with ctx.kube.port_forward(ns, svc, 8080) as port:
        for _ in range(2):  # a fresh tunnelled port-forward can drop the first request
            a = ctx.client(timeout=60).post(f"http://127.0.0.1:{port}/offers", body={"roles": roles, "claims": claims})
            if a.status is not None:
                break
            time.sleep(2)
    offer = (a.json() or {}).get("offer")
    if not offer:
        raise RuntimeError(f"the test issuer gave no offer: HTTP {a.status} {a.text[:200]}")
    w = ctx.wallet("receive", offer)
    if w.returncode != 0:
        raise RuntimeError("receiving the credential failed: " + w.stderr.strip()[:300])


def stored_credential(ctx: Ctx, roles: list[str]) -> str:
    data = json.loads((ctx.work / "wallet.json").read_text())
    want = sorted(roles)
    for c in reversed(data["credentials"]):
        if c.get("label"):
            continue
        claims = _sd_claims(c["credential"])
        if sorted(claims.get("roles") or []) == want:
            return c["credential"]
    raise RuntimeError(f"no stored credential with roles {roles}")


def _label_newest(ctx: Ctx, roles: list[str], label: str) -> None:
    """Label the newest unlabelled credential with these roles: the test wallet then
    presents it only when a case asks for that label."""
    f = ctx.work / "wallet.json"
    data = json.loads(f.read_text())
    want = sorted(roles)
    for c in reversed(data["credentials"]):
        if not c.get("label") and sorted(_sd_claims(c["credential"]).get("roles") or []) == want:
            c["label"] = label
            f.write_text(json.dumps(data))
            return
    raise RuntimeError(f"no stored credential with roles {roles} to label")


def _b64json(s: str):
    return json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))


def _sd_claims(compact: str) -> dict:
    ijwt, *discs = compact.split("~")
    out = dict(_b64json(ijwt.split(".")[1]))
    vals = {}
    for d in filter(None, discs):
        a = _b64json(d)
        if len(a) == 3:
            out[a[1]] = a[2]
        elif len(a) == 2:
            vals[_b64u(hashlib.sha256(d.encode()).digest())] = a[1]
    if isinstance(out.get("roles"), list):
        out["roles"] = [vals.get(x["..."]) if isinstance(x, dict) and "..." in x else x for x in out["roles"]]
    return out


def holder_jwk(ctx: Ctx) -> dict:
    w = ctx.wallet("key")
    if w.returncode != 0:
        raise RuntimeError("test wallet key: " + w.stderr.strip()[:200])
    return json.loads(w.stdout)


def holder_did(ctx: Ctx) -> str:
    return ctx.wallet("holder").stdout.strip()


def mint_trusted(ctx: Ctx, label: str, **spec) -> None:
    """Mint a credential signed with the trusted issuer's key and import it."""
    t = ctx.target
    did, key = t.need("TRUSTED_ISSUER_DID", "SIGNER_KEY")
    ns, _ = _wstack(ctx)
    base = {
        "holder_jwk": holder_jwk(ctx),
        "iss": did,
        "kid": f"{did}#{key}",
        "claims": {
            "org_did": t.need("ORG_DID")[0],
            "roles": [t.get("ROLE_ALLOWED", "data_analyst")],
            "purposes": ["analytics", "ai_insight"],
            "name": "Negative Test",
        },
    }
    base.update(_issued_like(ctx))
    base.update(spec)
    with ctx.kube.port_forward(ns, t.get("SIGNER_SERVICE", "svc/signer"), 8080) as port:
        base["signer"] = {
            "url": f"http://127.0.0.1:{port}/v1/sign",
            "namespace": t.get("SIGNER_NAMESPACE", ns),
            "group": t.need("SIGNER_GROUP")[0],
            "key": key,
        }
        sdjwt = ctx.mint({k: v for k, v in base.items() if v is not None})
    _import(ctx, label, sdjwt)


def mint_foreign(ctx: Ctx, label: str, **spec) -> None:
    t = ctx.target
    base = {
        "holder_jwk": holder_jwk(ctx),
        "local_key": "new",
        "claims": {
            "org_did": t.need("ORG_DID")[0],
            "roles": [t.get("ROLE_ALLOWED", "data_analyst")],
            "purposes": ["analytics", "ai_insight"],
            "name": "Negative Test",
        },
    }
    base.update(_issued_like(ctx))
    base.update(spec)
    _import(ctx, label, ctx.mint({k: v for k, v in base.items() if v is not None}))


def _import(ctx: Ctx, label: str, sdjwt: str) -> None:
    w = ctx.wallet("import", label, sdjwt)
    if w.returncode != 0:
        raise RuntimeError("importing the minted credential: " + w.stderr.strip()[:200])


def _issued_like(ctx: Ctx) -> dict:
    """What a minted credential copies from one the issuer really issued: its type
    (the verifier's query asks for it), its status entry and its roles disclosure, so
    that only what a case changes differs."""
    issued = stored_credential(ctx, [ctx.target.get("ROLE_ALLOWED", "data_analyst")])
    return {"vct": _b64json(issued.split("~")[0].split(".")[1]).get("vct"), "status": _status_of(issued), "roles_whole": True}


def _status_of(compact: str) -> dict | None:
    st = (_b64json(compact.split("~")[0].split(".")[1]).get("status") or {}).get("status_list")
    return {"idx": st["idx"], "uri": st["uri"]} if st else None


# --- lockout housekeeping ---------------------------------------------------------


def _admin(ctx: Ctx):
    t = ctx.target
    if "admin_token" not in ctx.state:
        ns = t.need("GUARD_NAMESPACE")[0]
        secret = t.get("GUARD_ADMIN_SECRET", "guard-login")
        raw = ctx.kube.run(
            "-n",
            ns,
            "get",
            "secret",
            secret,
            "-o",
            "jsonpath={.data." + t.get("GUARD_ADMIN_SECRET_KEY", "admin-token").replace(".", "\\.") + "}",
        )
        token = base64.b64decode(raw).decode().strip() if raw else ""
        if not token:
            raise Skip("no guard admin token: the lockouts the suite causes could not be cleared")
        ctx.state["admin_token"] = token
    return t["GUARD_NAMESPACE"], {"authorization": "Bearer " + ctx.state["admin_token"]}


def admin_call(ctx: Ctx, method: str, query: str = ""):
    """The guard's lockout admin API through a held port-forward. No answer is
    retried on a new forward; an answer other than 200 raises (the runner must
    never act on a list it did not read)."""
    ns, h = _admin(ctx)
    svc = ctx.target.get("GUARD_LOGIN_SERVICE", "svc/guard-login")
    a = None
    for _ in range(3):
        port = ctx.kube.forward(ns, svc, 1880)
        a = ctx.client().request(method, f"http://127.0.0.1:{port}/guard/admin/lockouts{query}", headers=h)
        if a.status is not None:
            break
        ctx.kube.drop(ns, svc, 1880)
        time.sleep(2)
    if a is None or a.status != 200:
        raise RuntimeError(f"guard lockout admin {method}: {a.status if a else '-'} {a.error if a else ''}".strip())
    return a


def _state_file(ctx: Ctx):
    """Kept between runs, per target: the runner's own address key, so a later
    run can lift a lockout an interrupted run left behind."""
    from pathlib import Path

    d = Path(ctx.target.get("STATE_DIR") or Path(__file__).resolve().parents[2] / ".state")
    return d / f"{ctx.target.name}.json"


def _remembered_addr(ctx: Ctx) -> str | None:
    """The address key learnt by an earlier run, if recent: the runner's address (and
    so its key) changes with its network, and a stale key may be someone else's."""
    try:
        d = json.loads(_state_file(ctx).read_text())
    except (OSError, ValueError):
        return None
    hours = float(ctx.target.get("STATE_MAX_AGE_HOURS", "12"))
    if time.time() - float(d.get("at", 0)) > hours * 3600:
        return None
    return d.get("own_addr_key")


def _remember_addr(ctx: Ctx, key: str) -> None:
    f = _state_file(ctx)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"own_addr_key": key, "at": time.time()}))
    f.chmod(0o600)


def own_addr_key(listed: dict, holder: str) -> str | None:
    """The runner's own address key: the guard locks the address and the holder
    of the same refusal at the same instant, so it is the one address lockout
    that ends exactly when the runner's holder lockout does."""
    locks = listed.get("lockouts") or []
    until = next((x.get("until") for x in locks if x.get("key") == "holder:" + holder), None)
    if not until:
        return None
    addr = [x["key"] for x in locks if str(x.get("key", "")).startswith("addr:") and x.get("until") == until]
    return addr[0] if len(addr) == 1 else None


def clear_own_lockouts(ctx: Ctx) -> None:
    keys = [k for k in (ctx.state.get("own_addr_key"), "holder:" + holder_did(ctx)) if k]
    for k in keys:
        admin_call(ctx, "DELETE", "?key=" + quote(k, safe=""))


def refused_login(ctx: Ctx, case: dict, status_wait: float | None = None) -> Outcome:
    """Play a login that must be refused, then clear the runner's own failure counts."""
    _admin(ctx)  # skip early when the runner could not clean up after itself
    if "own_addr_key" not in ctx.state:
        raise Skip("the runner's address key is not known yet: run the lockout case first (guard.lockout)")
    try:
        return refusal(ctx, login(ctx, case, status_wait=status_wait))
    finally:
        clear_own_lockouts(ctx)


def _ready(ctx: Ctx) -> None:
    """A valid presentation must log in before any refusal means anything."""
    if ctx.state.get("guard_baseline"):
        return
    ensure_credential(ctx, [ctx.target.get("ROLE_ALLOWED", "data_analyst")])
    if "own_addr_key" not in ctx.state and _remembered_addr(ctx):
        ctx.state["own_addr_key"] = _remembered_addr(ctx)
    role = ctx.target.get("ROLE_ALLOWED", "data_analyst")
    r = login(ctx, {"roles": [role]})
    if r.state == "page-429" and ctx.state.get("own_addr_key"):
        # a lockout an earlier (interrupted) run of this runner left behind
        clear_own_lockouts(ctx)
        r = login(ctx, {"roles": [role]})
    for _ in range(3):
        if r.wallet_rc != 4:
            break
        # the verifier refused a valid credential: on a W-Stack whose status list is
        # written and read in different bit orders, an earlier revocation marks another
        # index as revoked. A new credential gets the next index.
        clear_own_lockouts(ctx)
        ensure_credential(ctx, [role], fresh=True)
        r = login(ctx, {"roles": [role]})
    if r.state != "done" or not r.code:
        raise RuntimeError(f"precondition: a valid presentation does not log in ({r.state})")
    ctx.state["guard_baseline"] = r


# --- cases ------------------------------------------------------------------------


@step("guard.lockout", order=10)
def lockout(ctx: Ctx) -> Outcome:
    _admin(ctx)
    _ready(ctx)
    role_bad = ctx.target.get("ROLE_NOT_ALLOWED", "operator")
    ensure_credential(ctx, [role_bad])
    n = int(ctx.target.get("GUARD_LOCKOUT_MAX_FAILURES", "5"))
    try:
        for i in range(n):
            r = login(ctx, {"roles": [role_bad]})
            if r.state != "refused":
                # only the guard's own refusals count toward the lockout
                raise RuntimeError(f"precondition: login {i + 1} of {n} was not a counted refusal ({r.state})")
        locked = login(ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]})
        # the same with a forged forwarding header: the right-most entry is the gateway's
        spoof = login(
            ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]}, headers={"x-forwarded-for": "203.0.113.7"}
        )
    except Exception:
        # do not leave the runner (or a shared address) locked out
        clear_own_lockouts(ctx)
        raise
    for x in (locked, spoof):
        if x.state == "page-None":
            raise RuntimeError(f"the login page did not answer during the lockout case ({x.detail})")
    ctx.state["xff_outcome"] = (
        Outcome.refused("guard:lockout", spoof.http, "still paused with a forged X-Forwarded-For")
        if spoof.state == "page-429"
        else Outcome.accepted(spoof.http, f"forged X-Forwarded-For escaped the lockout ({spoof.state})")
    )
    listed = admin_call(ctx, "GET").json() or {}
    # the runner's own address key, or none (then no address lockout is lifted: they may
    # be real users', and the counted refusals that follow are skipped)
    own = own_addr_key(listed, holder_did(ctx))
    if own:
        ctx.state["own_addr_key"] = own
        _remember_addr(ctx, own)
    clear_own_lockouts(ctx)
    note = "" if own else "; the runner's own address lockout was not found, none lifted"
    if locked.state == "page-429":
        return Outcome.refused("guard:lockout", 429, f"paused after {n} refused logins{note}")
    return Outcome.accepted(locked.http, f"no lockout after {n} refused logins ({locked.state}){note}")


@step("guard.lockout_forwarded_for", order=11)
def lockout_forwarded_for(ctx: Ctx) -> Outcome:
    if "xff_outcome" not in ctx.state:
        raise Skip("played by guard.lockout (select it too)")
    return ctx.state["xff_outcome"]


def _tamper(name: str, order: int = 100):
    def fn(ctx: Ctx) -> Outcome:
        _ready(ctx)
        return refused_login(ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")], "tamper": name})

    fn.__name__ = name.replace("-", "_")
    step("guard." + name.replace("-", "_"), order)(fn)


for _t in (
    "nonce",
    "audience",
    "holder",
    "no-kb",
    "sd-hash",
    "extra-disclosure",
    "drop-roles",
    "stale-iat",
    "future-iat",
    "kb-alg-none",
    "kb-hs256",
    "issuer-signature",
    "query-id",
    "state",
):
    _tamper(_t)


@step("guard.replay_vp_token", order=20)
def replay_vp_token(ctx: Ctx) -> Outcome:
    _ready(ctx)  # the baseline login's presentation is the one replayed
    return refused_login(ctx, {"tamper": "replay"})


@step("guard.role_not_allowed")
def role_not_allowed(ctx: Ctx) -> Outcome:
    _ready(ctx)
    role = ctx.target.get("ROLE_NOT_ALLOWED", "operator")
    ensure_credential(ctx, [role])
    return refused_login(ctx, {"roles": [role]})


@step("guard.expired")
def expired(ctx: Ctx) -> Outcome:
    _ready(ctx)
    mint_trusted(ctx, "expired", iat={"offset": -7200}, exp={"offset": -3600})
    return refused_login(ctx, {"use": "expired"})


@step("guard.not_yet_valid")
def not_yet_valid(ctx: Ctx) -> Outcome:
    _ready(ctx)
    mint_trusted(ctx, "not-yet-valid", nbf={"offset": 3600})
    return refused_login(ctx, {"use": "not-yet-valid"})


@step("guard.foreign_issuer")
def foreign_issuer(ctx: Ctx) -> Outcome:
    _ready(ctx)
    mint_foreign(ctx, "foreign")
    return refused_login(ctx, {"use": "foreign"})


@step("guard.other_organisation")
def other_organisation(ctx: Ctx) -> Outcome:
    _ready(ctx)
    other = ctx.target.need("OTHER_ORG_DID")[0]
    mint_trusted(
        ctx,
        "other-org",
        claims={
            "org_did": other,
            "roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")],
            "purposes": ["analytics", "ai_insight"],
            "name": "Negative Test",
        },
    )
    return refused_login(ctx, {"use": "other-org"})


@step("guard.status_other_origin")
def status_other_origin(ctx: Ctx) -> Outcome:
    _ready(ctx)
    mint_trusted(
        ctx, "status-origin", status={"idx": 1, "uri": "https://status.attacker.example/v1/tenants/x/status/1"}
    )
    return refused_login(ctx, {"use": "status-origin"})


@step("guard.no_status")
def no_status(ctx: Ctx) -> Outcome:
    _ready(ctx)
    mint_trusted(ctx, "no-status", status=None)
    return refused_login(ctx, {"use": "no-status"})


@step("guard.revoked", order=900)
def revoked(ctx: Ctx) -> Outcome:
    """Issue a fresh credential, revoke it at the status list service, and log in
    with it until the refusal (FR-IAM-005: within five minutes). Runs last: from
    then on the wallet's newest credential of that role is the revoked one."""
    _ready(ctx)
    t = ctx.target
    role = t.get("ROLE_ALLOWED", "data_analyst")
    ensure_credential(ctx, [role], fresh=True)
    st = _status_of(stored_credential(ctx, [role]))
    if not st:
        raise RuntimeError("the issued credential has no status entry")
    _label_newest(ctx, [role], "revoked")  # later cases keep presenting the unrevoked one
    list_id = st["uri"].rstrip("/").rsplit("/", 1)[-1]
    ns, _ = _wstack(ctx)
    tenant = t.need("WSTACK_TENANT")[0]
    with ctx.kube.port_forward(ns, t.get("STATUS_SERVICE", "svc/status-list-service"), 8080) as port:
        a = ctx.client().post(
            f"http://127.0.0.1:{port}/status/{quote(tenant)}/{quote(list_id)}/revoke/{int(st['idx'])}"
        )
    if a.status != 200:
        raise RuntimeError(f"revoking at the status list service: HTTP {a.status} {a.text[:200]}")
    revoked_at = time.time()
    budget = float(t.get("REVOCATION_BUDGET_SECONDS", "300"))
    last = None
    while True:
        last = refused_login(ctx, {"use": "revoked"})
        took = time.time() - revoked_at
        if last.answer != "accepted" or took > budget:
            break
        time.sleep(20)
    last.detail = f"{last.detail}; {int(took)} s after the revocation (budget {int(budget)} s)"
    if last.answer == "accepted":
        last.detail = "still accepted " + last.detail
    return last


@step("guard.malformed_challenge")
def malformed_challenge(ctx: Ctx) -> Outcome:
    base = _settings(ctx)["base"]
    a = ctx.client().get(base + "/guard/login?login_challenge=%3Cbad%3E")
    if a.status is None:
        return Outcome.unanswered(a.error, "malformed challenge")
    if a.status == 400:
        return Outcome.refused("guard:malformed challenge", 400, "refused with a page")
    return Outcome.accepted(a.status, "a malformed challenge was not refused")


@step("guard.challenge_reuse")
def challenge_reuse(ctx: Ctx) -> Outcome:
    """The login challenge of a finished login used again, from another browser
    session: no login page, or a login that ends without an authorization code."""
    _ready(ctx)
    used = ctx.state["guard_baseline"].challenge
    base = _settings(ctx)["base"]
    url = base + "/guard/login?login_challenge=" + quote(used, safe="")
    a = ctx.client().get(url)
    if a.status is None or a.status >= 500:
        return Outcome(answer="error", http=a.status, detail=f"the login page gave no usable answer ({a.status} {a.error or ''})")
    if a.status in (400, 401, 404, 409, 410) or (a.status == 200 and "openid4vp://" not in a.text):
        return Outcome.refused("guard:used challenge", a.status, "the used challenge opens no login")
    r = login(ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]}, login_url=url)
    if r.code:
        return Outcome.accepted(200, "a login on the used challenge got an authorization code")
    if r.state == "done":
        q = parse_qs(urlsplit(r.final).query)
        err, desc = (q.get("error") or [""])[0], (q.get("error_description") or [""])[0]
        if not err:
            return Outcome(answer="error", detail=f"no code and no error after the login ({r.final[:100]})")
        return Outcome.refused(
            "hydra:" + err, None, f"the guard opened a login on the used challenge; no code issued: {err}: {desc[:120]}"
        )
    return refusal(ctx, r)


@step("guard.login_verifier_reuse")
def login_verifier_reuse(ctx: Ctx) -> Outcome:
    """The authorization server's redirect after an accepted login, followed again."""
    _ready(ctx)
    base = ctx.state["guard_baseline"]
    # in the baseline login's own browser session, so that only the reuse check can refuse
    # (a new session is refused by the authorization server's CSRF cookie check instead)
    http = base.session or ctx.client(cookies=True)
    a = http.get(base.redirect_to)
    if a.status is None:
        return Outcome(answer="error", detail=f"the authorization server did not answer ({a.error})")
    loc = a.location
    # the authorization server may go on to consent (the guard accepts it for a first-party
    # client): follow the redirects in the same session until a code, an error or a page
    hops = []
    answered_by = urlsplit(base.redirect_to).path
    for _ in range(4):
        q = parse_qs(urlsplit(loc).query)
        if "code" in q or "error" in q or not loc:
            break
        hops.append(urlsplit(loc).path)
        answered_by = hops[-1]
        a = http.get(loc)
        if a.status is None:
            return Outcome(answer="error", detail=f"no answer at {hops[-1]} ({a.error})")
        loc = a.location or ""
    q = parse_qs(urlsplit(loc).query)
    via = f" (via {' -> '.join(hops)})" if hops else ""
    if "code" in q:
        return Outcome.accepted(a.status, "a second authorization code was issued" + via)
    err, desc = (q.get("error") or [""])[0], (q.get("error_description") or [""])[0]
    if a.status >= 500 or not (err or a.status >= 400):
        return Outcome(answer="error", http=a.status, detail=f"unexpected answer {a.status} {urlsplit(loc).path}{via}")
    if "csrf" in (err + desc).lower():
        return Outcome(answer="error", http=a.status, detail=f"refused for the CSRF cookie, not the reuse: {desc[:160]}")
    # the guard's own pages (consent) can refuse too: name the control after the hop that answered
    who = "guard" if answered_by.startswith("/guard/") else "hydra"
    return Outcome.refused(
        who + (f":{err}" if err else ""), a.status, ((f"{err}: {desc}" if err else f"HTTP {a.status}") + via)[:240]
    )


@step("guard.unknown_attempt")
def unknown_attempt(ctx: Ctx) -> Outcome:
    base = _settings(ctx)["base"]
    a = ctx.client().get(base + "/guard/login/status?attempt=" + "0" * 64)
    b = ctx.client().get(base + "/guard/login/status?attempt=not-an-id")
    for x in (a, b):
        if x.status is None:
            return Outcome.unanswered(x.error, "attempt status")
    if a.status == 404 and b.status == 400:
        return Outcome.refused("guard:unknown attempt", 404, "unknown 404, malformed 400")
    return Outcome.accepted(a.status, f"unknown {a.status}, malformed {b.status}")


# --- dependencies down, clients, purposes -------------------------------------------


def _guard_pods(ctx: Ctx) -> dict:
    return json.loads(
        ctx.target.get(
            "GUARD_POD_LABELS", '{"app.kubernetes.io/name": "facis-guard", "app.kubernetes.io/component": "login-provider"}'
        )
    )


def _wait(ctx: Ctx) -> float:
    return float(ctx.target.get("OUTAGE_ANSWER_SECONDS", "150"))


def _cut(ctx: Ctx, dep_ns: str | None, dep_pods: dict, what: str, block: list[str] | None = None):
    from .. import outage

    return outage.cut(ctx.kube, ctx.target.need("GUARD_NAMESPACE")[0], _guard_pods(ctx), dep_ns, dep_pods, what, block)


@step("guard.verifier_down_create", order=600)
def verifier_down_create(ctx: Ctx) -> Outcome:
    """The guard cannot reach the verifier when it opens the login page: an error
    page, within the guard's own timeout."""
    _ready(ctx)
    labels = json.loads(ctx.target.get("VERIFIER_POD_LABELS", '{"app.kubernetes.io/name": "credential-verification-service"}'))
    with _cut(ctx, ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack"), labels, "guard-verifier"):
        time.sleep(3)
        started = time.time()
        _, login_url, page, _ = start(ctx, http=ctx.client(timeout=_wait(ctx), cookies=True))
    took = int(time.time() - started)
    if page.status is None:
        return Outcome.no_answer(f"no login page within {took} s ({page.error})")
    if page.status == 200 and "openid4vp://" in page.text:
        raise RuntimeError("the outage did not take effect: the login page has a presentation request")
    if page.status >= 400:
        return Outcome.refused("guard:error page", page.status, f"error page {page.status} after {took} s")
    return Outcome(answer="error", http=page.status, detail=f"unexpected login page {page.status}")


@step("guard.verifier_down_record", order=601)
def verifier_down_record(ctx: Ctx) -> Outcome:
    """The verifier becomes unreachable for the guard after the login page: the
    wallet presents, and the guard must end the attempt with an error, not keep
    it pending."""
    _ready(ctx)
    s = _settings(ctx)
    http, login_url, page, _ = start(ctx)
    m_id = re.search(r'var id="([0-9a-f]{64})"', page.text or "")
    m_link = re.search(r'href="(openid4vp://[^"]*)"', page.text or "")
    if page.status != 200 or not (m_id and m_link):
        raise RuntimeError(f"precondition: no login page ({page.status})")
    labels = json.loads(ctx.target.get("VERIFIER_POD_LABELS", '{"app.kubernetes.io/name": "credential-verification-service"}'))
    with _cut(ctx, ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack"), labels, "guard-verifier-record"):
        time.sleep(3)
        w = ctx.wallet("present", m_link.group(1).replace("&amp;", "&"), json.dumps({"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]}))
        if w.returncode not in (0, 4):
            raise RuntimeError(f"test wallet failed ({w.returncode}): {w.stderr.strip()[:200]}")
        deadline, st, answers = time.time() + _wait(ctx), {}, 0
        while time.time() < deadline:
            a = ctx.client(timeout=30).get(f"{s['base']}/guard/login/status?attempt={m_id.group(1)}")
            if a.status == 200 and isinstance(a.json(), dict):
                answers += 1
                st = a.json()
                if st.get("state") != "pending":
                    break
            time.sleep(5)
    clear_own_lockouts(ctx)
    if not answers:
        raise RuntimeError("the attempt's status never answered: no verdict on whether it stays pending")
    state = st.get("state")
    if state in ("error", "refused", "expired"):
        return Outcome.refused(f"guard:{state}", 200, f"the attempt ended: {state}")
    if state == "done":
        raise RuntimeError("the outage did not take effect: the login was accepted")
    return Outcome.no_answer(f"the attempt stayed {state or 'unanswered'} for {int(_wait(ctx))} s")


def _public_address(ctx: Ctx) -> list[str]:
    import socket

    host = urlsplit(ctx.target.need("WSTACK_PUBLIC_BASE")[0]).hostname
    return [socket.gethostbyname(host) + "/32"]


def _outage_login(ctx: Ctx) -> Outcome:
    """A valid login while a dependency is cut. Accepted means the cut did not take
    effect (the dependency was reached another way), which says nothing about the
    guard: an error, not a FAIL."""
    o = refused_login(ctx, {"roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")]}, status_wait=_wait(ctx))
    if o.answer == "accepted":
        raise RuntimeError("the outage did not take effect: a valid login was accepted while the dependency was cut")
    return o


@step("guard.status_list_down", order=602)
def status_list_down(ctx: Ctx) -> Outcome:
    """The guard cannot fetch the status list (it is read at the issuer's public
    address, so that address is cut for the guard alone)."""
    _ready(ctx)
    with _cut(ctx, None, {}, "guard-status-list", _public_address(ctx)):
        time.sleep(3)
        return _outage_login(ctx)


@step("guard.policy_engine_down", order=603)
def policy_engine_down(ctx: Ctx) -> Outcome:
    _ready(ctx)
    labels = json.loads(
        ctx.target.get("GUARD_POLICY_POD_LABELS", '{"app.kubernetes.io/name": "facis-guard", "app.kubernetes.io/component": "policy-engine"}')
    )
    with _cut(ctx, ctx.target.need("GUARD_NAMESPACE")[0], labels, "guard-policy"):
        time.sleep(3)
        return _outage_login(ctx)


def _hydra_admin(ctx: Ctx, method: str, path: str, body=None):
    t = ctx.target
    port = ctx.kube.forward(t.need("GUARD_NAMESPACE")[0], t.get("HYDRA_ADMIN_SERVICE", "svc/guard-hydra-admin"), 4445)
    return ctx.client().request(method, f"http://127.0.0.1:{port}{path}", body=body)


@step("guard.third_party_client")
def third_party_client(ctx: Ctx) -> Outcome:
    """A client registered at the authorization server but not first-party: the
    guard gives it no login. The client is registered for the case and removed."""
    prefix = "negative-suite-third-party-"
    # clients an interrupted run left registered
    listed = _hydra_admin(ctx, "GET", "/admin/clients?page_size=500")
    clients = listed.json() if listed.status == 200 else None
    for c in clients if isinstance(clients, list) else []:
        if str(c.get("client_id", "")).startswith(prefix):
            _hydra_admin(ctx, "DELETE", "/admin/clients/" + quote(c["client_id"], safe=""))
    cid = prefix + secrets.token_hex(4)
    redirect = "https://third-party.invalid/callback"
    a = _hydra_admin(
        ctx,
        "POST",
        "/admin/clients",
        {
            "client_id": cid,
            "client_name": "negative suite: not first-party",
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code"],
            "response_types": ["code"],
            "redirect_uris": [redirect],
            "scope": "openid",
        },
    )
    if a.status not in (200, 201):
        raise RuntimeError(f"registering the test client: HTTP {a.status} {a.text[:150]}")
    try:
        _, login_url, page, _ = start(ctx, client_id=cid, redirect_uri=redirect, audience=None)
        if page.status is None or page.status >= 500:
            return Outcome(answer="error", http=page.status, detail=f"no usable answer ({page.status} {page.error or ''})")
        if not login_url:
            return Outcome.refused("hydra", page.status, "no login page")
        if page.status == 403:
            return Outcome.refused("guard:client not allowed", 403, "the login page refused the client")
        if page.status == 200 and "openid4vp://" in page.text:
            return Outcome.accepted(200, "the guard opened a wallet login for a client that is not first-party")
        return Outcome.refused(f"guard:page {page.status}", page.status, f"login page {page.status}")
    finally:
        d = _hydra_admin(ctx, "DELETE", "/admin/clients/" + quote(cid, safe=""))
        if d.status not in (204, 404):
            raise RuntimeError(f"the test client {cid} could not be removed (HTTP {d.status}): the next run removes it")


@step("guard.purpose")
def purpose(ctx: Ctx) -> Outcome:
    """A credential whose purposes are not the application's."""
    _ready(ctx)
    mint_trusted(
        ctx,
        "purpose",
        claims={
            "org_did": ctx.target.need("ORG_DID")[0],
            "roles": [ctx.target.get("ROLE_ALLOWED", "data_analyst")],
            "purposes": ["negative_suite_unknown_purpose"],
            "name": "Negative Test",
        },
    )
    return refused_login(ctx, {"use": "purpose"})


@step("guard.refusal_rejected_at_hydra")
def refusal_rejected_at_hydra(ctx: Ctx) -> Outcome:
    """After the guard refuses a login, the authorization server's login request is
    rejected (handled), not left open until it expires."""
    _ready(ctx)
    role = ctx.target.get("ROLE_NOT_ALLOWED", "operator")
    ensure_credential(ctx, [role])
    try:
        r = login(ctx, {"roles": [role]})
    finally:
        clear_own_lockouts(ctx)
    if r.state != "refused" or not r.challenge:
        raise RuntimeError(f"precondition: the login was not refused ({r.state})")
    a = _hydra_admin(ctx, "GET", "/admin/oauth2/auth/requests/login?login_challenge=" + quote(r.challenge, safe=""))
    if a.status == 410:
        return Outcome.refused("hydra", 410, "the login request was handled (rejected)")
    if a.status == 200:
        return Outcome.accepted(200, "the login request is still open at the authorization server")
    return Outcome(answer="error", http=a.status, detail=f"login request lookup: {a.status}")


@step("guard.verifier_revocation", order=901)
def verifier_revocation(ctx: Ctx) -> Outcome:
    """The W-Stack's verifier itself refuses a revoked credential (the guard checks
    the status list again; this case looks at the verifier's own answer to the
    wallet). A new credential is revoked and presented once."""
    _ready(ctx)
    t = ctx.target
    role = t.get("ROLE_ALLOWED", "data_analyst")
    ensure_credential(ctx, [role], fresh=True)
    st = _status_of(stored_credential(ctx, [role]))
    if not st:
        raise RuntimeError("the issued credential has no status entry")
    _label_newest(ctx, [role], "revoked-at-verifier")
    list_id = st["uri"].rstrip("/").rsplit("/", 1)[-1]
    ns, _ = _wstack(ctx)
    port = ctx.kube.forward(ns, t.get("STATUS_SERVICE", "svc/status-list-service"), 8080)
    a = ctx.client().post(f"http://127.0.0.1:{port}/status/{quote(t.need('WSTACK_TENANT')[0])}/{quote(list_id)}/revoke/{int(st['idx'])}")
    if a.status != 200:
        raise RuntimeError(f"revoking at the status list service: HTTP {a.status} {a.text[:200]}")
    try:
        r = login(ctx, {"use": "revoked-at-verifier"})
    finally:
        clear_own_lockouts(ctx)
    idx = int(st["idx"])
    mirror = (idx // 8) * 8 + 7 - idx % 8
    if r.wallet_rc not in (0, 4):
        return Outcome(answer="error", detail=f"the verifier was not asked: {r.state} {r.detail}"[:200])
    if r.wallet_rc == 4:
        return Outcome.refused("verifier", None, f"the verifier refused the revoked credential (index {idx})")
    guard_note = "the guard refused it" if r.state == "refused" else f"guard: {r.state}"
    return Outcome.accepted(
        None,
        f"the verifier accepted the revoked credential (index {idx}; {guard_note}). The status list sets the "
        f"bit most significant first; read least significant first it marks index {mirror}",
    )
