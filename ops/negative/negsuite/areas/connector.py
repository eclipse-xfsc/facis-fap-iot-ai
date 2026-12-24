# SPDX-License-Identifier: Apache-2.0
"""TB2, the DSP connector: a counterparty's requests and the connector's own
operator routes.

The runner plays the counterparty. Its participant credential is minted with
the trusted issuer's key (the W-Stack tenant, through the signer's
``/v1/sign``); it binds a key of the participant's ``did:web`` document, and
the key binding is signed with that key through the signer, as the
connector's own presentations are. On a target with one W-Stack tenant, the
tenant is both the issuer and the participant. The connector is reached
through a port-forward to its service: its routes are the system under test,
not a gateway in front of it.

Refusals are ``dspace:Error`` bodies; the control reported is
``connector:<code> <HTTP status>``.
"""

from __future__ import annotations

import json
import secrets
import time
from urllib.parse import quote, urlsplit

from .. import outage
from ..httpc import Answer
from ..steps import Ctx, step
from .. import verdict
from ..verdict import Outcome, Skip
from . import guard

ACCEPTED = (200, 201, 202, 204)


def _ns_svc(ctx: Ctx) -> tuple[str, str]:
    t = ctx.target
    return t.need("CONNECTOR_NAMESPACE", "CONNECTOR_SERVICE")


def _base(ctx: Ctx) -> str:
    ns, svc = _ns_svc(ctx)
    return f"http://127.0.0.1:{ctx.kube.forward(ns, svc, int(ctx.target.get('CONNECTOR_PORT', '1880')))}"


def call(
    ctx: Ctx, method: str, path: str, vp: str | None = None, body=None, headers=None, timeout=None
) -> Answer:
    h = dict(headers or {})
    if vp:
        h["authorization"] = "Bearer " + vp
    a = None
    for _ in range(2):
        a = ctx.client(timeout=timeout).request(method, _base(ctx) + path, headers=h, body=body)
        if a.status is not None or a.timed_out:
            return a
        ns, svc = _ns_svc(ctx)  # the held port-forward broke: open a new one
        ctx.kube.drop(ns, svc, int(ctx.target.get("CONNECTOR_PORT", "1880")))
    return a


def _code(a: Answer) -> str:
    b = a.json()
    if isinstance(b, dict):
        for k in ("dspace:code", "code", "error"):
            if isinstance(b.get(k), str) and b[k]:
                return b[k]
    return ""


def outcome(a: Answer, what: str = "") -> Outcome:
    pre = f"{what}: " if what else ""
    if a.status is None:
        return Outcome.unanswered(a.error, what)
    if a.status in ACCEPTED:
        return Outcome.accepted(a.status, pre + f"answered {a.status}")
    code = _code(a)
    if a.status >= 500 and not code:
        # no connector error code: the port-forward or a proxy failed, not the connector's check
        return Outcome(answer="error", http=a.status, detail=pre + f"{a.status} without a connector error code")
    return Outcome.refused(f"connector:{code} {a.status}".replace(": ", ":"), a.status, pre + (code or str(a.status)))


def all_refused(ctx: Ctx, parts: list[tuple[str, Answer]]) -> Outcome:
    """Several variants of one case: refused only when every one is refused, and
    by a control the case expects (otherwise the first one refused by another
    control is returned, so the case reports OTHER CONTROL)."""
    outs = [outcome(a, what) for what, a in parts]
    # an accepted (or unanswered) variant decides the case even when another one erred
    for kind in ("accepted", "no_answer", "error"):
        for o in outs:
            if o.answer == kind:
                return o
    detail = "; ".join(f"{o.detail} ({o.control.split(':', 1)[1]})" for o in outs)
    case = ctx.state.get("case")
    expect = case.expect if case is not None else []
    for o in outs:
        if expect and not any(verdict.control_matches(o.control, e) for e in expect):
            return Outcome.refused(o.control, o.http, detail)
    return Outcome.refused(outs[0].control, outs[0].http, detail)


# --- the counterparty --------------------------------------------------------------


def _tenant_key(ctx: Ctx) -> tuple[str, dict]:
    """The participant's DID and the public key of it the credential binds (the
    signer's key, as its DID document publishes it)."""
    if "tenant_key" in ctx.state:
        return ctx.state["tenant_key"]
    t = ctx.target
    did, key = t.need("TRUSTED_ISSUER_DID", "SIGNER_KEY")
    a = ctx.client().get(t.need("WSTACK_PUBLIC_BASE")[0].rstrip("/") + "/.well-known/did.json")
    doc = a.json() or {}
    for vm in doc.get("verificationMethod") or []:
        if str(vm.get("id", "")).endswith("#" + key) and vm.get("publicKeyJwk"):
            ctx.state["tenant_key"] = (did, vm["publicKeyJwk"])
            return ctx.state["tenant_key"]
    raise RuntimeError(f"the DID document has no key #{key} (HTTP {a.status})")


def _signer(ctx: Ctx) -> dict:
    t = ctx.target
    ns = t.get("WSTACK_NAMESPACE", "ocm-wstack")
    port = ctx.kube.forward(ns, t.get("SIGNER_SERVICE", "svc/signer"), 8080)
    return {
        "url": f"http://127.0.0.1:{port}/v1/sign",
        "namespace": t.get("SIGNER_NAMESPACE", ns),
        "group": t.need("SIGNER_GROUP")[0],
        "key": t.need("SIGNER_KEY")[0],
    }


def _status(ctx: Ctx, role: str | None = None, fresh: bool = False) -> dict:
    """A real status list entry of the trusted issuer: the one of a credential the
    test issuer issued (a new one with ``fresh``)."""
    role = role or ctx.target.get("ROLE_ALLOWED", "data_analyst")
    guard.ensure_credential(ctx, [role], fresh=fresh)
    st = guard._status_of(guard.stored_credential(ctx, [role]))
    if not st:
        raise RuntimeError("the test issuer's credential has no status entry")
    return st


def participant(ctx: Ctx, **spec) -> str:
    """A participant credential (SD-JWT VC) the connector should accept, with
    ``spec`` overriding parts of it."""
    t = ctx.target
    did, jwk = _tenant_key(ctx)
    base = {
        "holder_jwk": jwk,
        "iss": did,
        "kid": f"{did}#{t.need('SIGNER_KEY')[0]}",
        "vct": t.need("PARTICIPANT_VCT")[0],
        "claims": {
            "sub": did,
            "legalName": "Negative Test Participant",
            "participantRoles": [x.strip() for x in t.get("PARTICIPANT_ROLES", "data_consumer").split(",") if x.strip()],
        },
        "disclose": ["legalName", "participantRoles"],
        "status": spec.pop("status", None) or _status(ctx),
        "signer": _signer(ctx),
    }
    if spec.get("local_key"):
        base.pop("signer")
        base.pop("iss")
        base.pop("kid")
    base.update(spec)
    return ctx.mint({k: v for k, v in base.items() if v is not None})


def present(ctx: Ctx, sdjwt: str | None = None, **kb) -> str:
    """A presentation as the connector expects it: Bearer SD-JWT VC with a key
    binding signed by the participant's key (through the signer)."""
    spec = {
        "sdjwt": sdjwt or participant(ctx),
        "aud": ctx.target.need("CONNECTOR_AUDIENCE")[0],
        "nonce": secrets.token_urlsafe(16),
    }
    if "local_key" not in kb:
        spec["signer"] = _signer(ctx)
    spec.update(kb)
    return ctx.mint(spec, kb=True)


def _ready(ctx: Ctx) -> None:
    """A valid presentation must be accepted before any refusal means anything."""
    if ctx.state.get("connector_baseline"):
        return
    for attempt in range(3):
        a = call(ctx, "POST", "/dsp/catalog/request", present(ctx), body={})
        if a.status == 200:
            ctx.state["connector_baseline"] = True
            return
        if a.status == 401 and _code(a) == "invalid_signature" and attempt < 2:
            # the W-Stack reads its status list in the other bit order (NEG-WSTACK-001): a revocation
            # can mark a neighbouring index, so take the status entry of a newly issued credential
            _status(ctx, fresh=True)
            continue
        break
    raise RuntimeError(f"precondition: a valid presentation is refused ({a.status} {_code(a) or a.error})")


def _offer(ctx: Ctx) -> str:
    return ctx.target.get("CONNECTOR_OFFER_ID", "offer:facis:net-grid-hourly:read")


def negotiate(ctx: Ctx, purpose: str | None = None, timeout: float | None = None, vp: str | None = None) -> tuple[Answer, dict]:
    """POST /dsp/negotiations. The connector asks the policy engine before it
    answers, and answers with the negotiation: FINALIZED with an agreementId,
    or TERMINATED with a terminationReason."""
    did, _ = _tenant_key(ctx)
    body = {"offerId": _offer(ctx), "counterparty": did, "purpose": purpose or ctx.target.get("CONNECTOR_PURPOSE", "analytics")}
    a = call(ctx, "POST", "/dsp/negotiations", vp or present(ctx), body=body, timeout=timeout)
    neg = a.json() if a.status in ACCEPTED else None
    return a, neg if isinstance(neg, dict) and neg.get("state") else {}


def agreement(ctx: Ctx) -> str:
    if "connector_agreement" not in ctx.state:
        a, neg = negotiate(ctx)
        if not neg.get("agreementId"):
            raise RuntimeError(f"precondition: no agreement ({a.status} {_code(a)} {str(neg or a.text)[:160]})")
        ctx.state["connector_agreement"] = neg["agreementId"]
        ctx.state["connector_dataset"] = neg.get("dataset") or ctx.target.get("CONNECTOR_DATASET_ID", "dataset:facis:net-grid-hourly")
    return ctx.state["connector_agreement"]


def transfer(ctx: Ctx) -> dict:
    """A transfer of the agreement's dataset: its id and pull address."""
    agr = agreement(ctx)
    body = {"agreementId": agr, "assetId": ctx.state["connector_dataset"], "format": "http-pull"}
    a = call(ctx, "POST", "/dsp/transfers", present(ctx), body=body)
    b = a.json() or {}
    tid = b.get("transferId") or b.get("id") or b.get("providerPid")
    if a.status not in ACCEPTED or not tid:
        raise RuntimeError(f"precondition: no transfer ({a.status} {_code(a)} {a.text[:120]})")
    if not b.get("access"):  # the creation answers with the id only: the transfer itself holds the pull address
        g = call(ctx, "GET", "/dsp/transfers/" + quote(str(tid), safe=""), present(ctx))
        if g.status == 200 and isinstance(g.json(), dict):
            b = b | g.json()
    return b | {"_id": tid}


# --- cases --------------------------------------------------------------------------


@step("dsp.no_presentation", order=5)
def no_presentation(ctx: Ctx) -> Outcome:
    return all_refused(
        ctx,
        [
            ("catalogue", call(ctx, "POST", "/dsp/catalog/request", body={})),
            ("negotiation", call(ctx, "POST", "/dsp/negotiations", body={"offerId": _offer(ctx)})),
            ("transfer list", call(ctx, "GET", "/dsp/transfers")),
        ]
    )


@step("dsp.replay")
def replay(ctx: Ctx) -> Outcome:
    _ready(ctx)
    vp = present(ctx)
    first = call(ctx, "POST", "/dsp/catalog/request", vp, body={})
    if first.status != 200:
        raise RuntimeError(f"precondition: the first use was refused ({first.status} {_code(first)})")
    return outcome(call(ctx, "POST", "/dsp/catalog/request", vp, body={}), "the same presentation again")


@step("dsp.holder_key")
def holder_key(ctx: Ctx) -> Outcome:
    _ready(ctx)
    return outcome(
        call(ctx, "POST", "/dsp/catalog/request", present(ctx, local_key="new"), body={}),
        "key binding signed by another key",
    )


@step("dsp.key_binding_claims")
def key_binding_claims(ctx: Ctx) -> Outcome:
    _ready(ctx)
    return all_refused(
        ctx,
        [
            ("another audience", call(ctx, "POST", "/dsp/catalog/request", present(ctx, aud="https://other-provider.example"), body={})),
            ("issued an hour ago", call(ctx, "POST", "/dsp/catalog/request", present(ctx, iat={"offset": -3600}), body={})),
            ("issued in an hour", call(ctx, "POST", "/dsp/catalog/request", present(ctx, iat={"offset": 3600}), body={})),
        ]
    )


@step("dsp.disclosures")
def disclosures(ctx: Ctx) -> Outcome:
    _ready(ctx)
    sdjwt = participant(ctx)
    # a disclosure the issuer did not commit to, covered by the key binding
    import base64

    extra = base64.urlsafe_b64encode(json.dumps(["c2FsdA", "participantRoles", ["data_provider"]]).encode()).rstrip(b"=").decode()
    return all_refused(
        ctx,
        [
            ("key binding over other disclosures", call(ctx, "POST", "/dsp/catalog/request", present(ctx, sdjwt, sd_hash="A" * 43), body={})),
            ("a disclosure the issuer did not commit to", call(ctx, "POST", "/dsp/catalog/request", present(ctx, sdjwt + extra + "~"), body={})),
        ]
    )


@step("dsp.credential_validity")
def credential_validity(ctx: Ctx) -> Outcome:
    _ready(ctx)
    return all_refused(
        ctx,
        [
            ("expired", call(ctx, "POST", "/dsp/catalog/request", present(ctx, participant(ctx, iat={"offset": -7200}, exp={"offset": -3600})), body={})),
            ("not a participant credential", call(ctx, "POST", "/dsp/catalog/request", present(ctx, participant(ctx, vct="FapIotAiRoleCredential")), body={})),
        ]
    )


@step("dsp.untrusted_issuer")
def untrusted_issuer(ctx: Ctx) -> Outcome:
    _ready(ctx)
    return outcome(
        call(ctx, "POST", "/dsp/catalog/request", present(ctx, participant(ctx, local_key="new")), body={}),
        "a did:jwk issuer",
    )


@step("dsp.issuer_signature")
def issuer_signature(ctx: Ctx) -> Outcome:
    _ready(ctx)
    ijwt, rest = participant(ctx).split("~", 1)
    h, p, s = ijwt.split(".")
    s = ("B" if s[0] != "B" else "C") + s[1:]
    return outcome(call(ctx, "POST", "/dsp/catalog/request", present(ctx, f"{h}.{p}.{s}~{rest}"), body={}), "signature changed")


@step("dsp.revoked", order=800)
def revoked(ctx: Ctx) -> Outcome:
    """A participant credential on a new status entry, revoked at the status list
    service, presented until refused (the status list may be cached for a while)."""
    _ready(ctx)
    t = ctx.target
    role = t.get("CONNECTOR_REVOKE_ROLE", "data_engineer")
    st = _status(ctx, role, fresh=True)
    guard._label_newest(ctx, [role], "revoked-dsp")  # later cases never present the revoked one
    sdjwt = participant(ctx, status=st)
    first = call(ctx, "POST", "/dsp/catalog/request", present(ctx, sdjwt), body={})
    if first.status != 200:
        raise RuntimeError(f"precondition: the credential is refused before its revocation ({first.status} {_code(first)})")
    guard.revoke(ctx, st)
    revoked_at, budget = time.time(), float(t.get("REVOCATION_BUDGET_SECONDS", "300"))
    while True:
        o = outcome(call(ctx, "POST", "/dsp/catalog/request", present(ctx, sdjwt), body={}))
        took = time.time() - revoked_at
        if o.answer != "accepted" or took > budget:
            break
        time.sleep(20)
    o.detail = f"{'still accepted' if o.answer == 'accepted' else o.detail}; {int(took)} s after the revocation (budget {int(budget)} s)"
    return o


@step("dsp.policy_denied")
def policy_denied(ctx: Ctx) -> Outcome:
    _ready(ctx)
    a, neg = negotiate(ctx, purpose="negative-suite-unknown-purpose")
    state = str(neg.get("state", "")).upper()
    if neg.get("agreementId") or state == "FINALIZED":
        return Outcome.accepted(a.status, "an agreement was made for a purpose outside the vocabulary")
    if state == "TERMINATED":
        return Outcome.refused("connector:TERMINATED", a.status, "TERMINATED: " + str(neg.get("terminationReason") or "")[:120])
    return outcome(a, "negotiation")


def _connector_pods(ctx: Ctx) -> dict:
    return json.loads(ctx.target.get("CONNECTOR_POD_LABELS", '{"app.kubernetes.io/component": "dsp-orce"}'))


@step("dsp.policy_engine_down")
def policy_engine_down(ctx: Ctx) -> Outcome:
    """The connector cannot reach the policy engine: the negotiation is refused
    (502, stays REQUESTED), within the connector's own timeout."""
    _ready(ctx)
    t = ctx.target
    pns, plabels = t.need("POLICY_NAMESPACE", "POLICY_POD_LABELS")
    ns, _ = _ns_svc(ctx)
    wait = float(t.get("OUTAGE_ANSWER_SECONDS", "150"))
    with outage.cut(ctx.kube, ns, _connector_pods(ctx), pns, json.loads(plabels), "connector-policy"):
        time.sleep(float(ctx.target.get("OUTAGE_SETTLE_SECONDS", "3")))
        vp = present(ctx)  # minted before the clock starts: the time is the connector's
        started = time.time()
        a, neg = negotiate(ctx, timeout=wait, vp=vp)
        took = int(time.time() - started)  # not the outage policy's removal
    if neg.get("agreementId") or str(neg.get("state", "")).upper() == "FINALIZED":
        raise RuntimeError("the outage did not take effect: the policy engine still answered")
    o = outcome(a, f"policy engine unreachable, answered after {took} s")
    return o


@step("dsp.offers_admin_token")
def offers_admin_token(ctx: Ctx) -> Outcome:
    body = {"offer": "openid-credential-offer://?credential_offer_uri=https%3A%2F%2Foffer.example%2Fo%2F1"}
    return all_refused(
        ctx,
        [
            ("no admin token", call(ctx, "POST", "/iam/credentials/offers", body=body)),
            ("a wrong admin token", call(ctx, "POST", "/iam/credentials/offers", body=body, headers={"authorization": "Bearer " + secrets.token_hex(24)})),
        ]
    )


@step("dsp.ingest_admin_token")
def ingest_admin_token(ctx: Ctx) -> Outcome:
    body = {"providerBaseUrl": "https://provider.example", "assetId": "dataset:facis:net-grid-hourly", "agreementId": "agreement:x"}
    return all_refused(
        ctx,
        [
            ("no admin token", call(ctx, "POST", "/dsp/ingest", body=body)),
            ("a wrong admin token", call(ctx, "POST", "/dsp/ingest", body=body, headers={"authorization": "Bearer " + secrets.token_hex(24)})),
        ]
    )


@step("dsp.transfer_read_ungated")
def transfer_read_ungated(ctx: Ctx) -> Outcome:
    _ready(ctx)
    tid = transfer(ctx)["_id"]
    a = call(ctx, "GET", "/dsp/transfers/" + quote(str(tid), safe=""))
    o = outcome(a, "transfer read by id without a presentation")
    if o.answer == "accepted" and ("token" in a.text):
        o.detail += ", with the pull address and its token"
    return o


@step("dsp.dataset_read_ungated")
def dataset_read_ungated(ctx: Ctx) -> Outcome:
    ds = ctx.target.get("CONNECTOR_DATASET_ID", "dataset:facis:net-grid-hourly")
    return outcome(call(ctx, "GET", "/dsp/catalog/datasets/" + quote(ds, safe="")), "dataset read without a presentation")


def _pull(ctx: Ctx, url: str) -> Answer:
    u = urlsplit(url)
    return call(ctx, "GET", u.path + (("?" + u.query) if u.query else ""))


@step("dsp.pull_after_terminated", order=700)
def pull_after_terminated(ctx: Ctx) -> Outcome:
    """The pull address of a transfer, used after the transfer is terminated:
    refused when its token is refused (401/403); any other answer (the data
    source's) means the token was still accepted."""
    _ready(ctx)
    tr = transfer(ctx)
    access = tr.get("access") or tr.get("dataAddress") or {}
    url = access.get("url") or access.get("endpoint") or ""
    if not url:
        raise RuntimeError(f"precondition: the transfer gives no pull address ({str(tr)[:150]})")
    before = _pull(ctx, url)
    if before.status not in ACCEPTED:
        raise RuntimeError(
            f"precondition: the pull address does not serve before the termination ({before.status or before.error})"
        )
    term = call(ctx, "POST", f"/dsp/transfers/{quote(str(tr['_id']), safe='')}/terminate", present(ctx), body={})
    if term.status == 400 and _code(term) == "invalid_state_transition":
        raise Skip(
            f"nothing to end: the agreement is FINALIZED and the pull transfer {tr.get('state')}, both final "
            "(the pull address is checked against its signature only)"
        )
    if term.status not in ACCEPTED:
        raise RuntimeError(f"precondition: terminating the transfer failed ({term.status} {_code(term)})")
    after = _pull(ctx, url)
    if after.status is None:
        return Outcome.unanswered(after.error, "pull after the termination")
    if after.status == 429 or after.status >= 500:
        # a rate limit or a failure: says nothing about the token, whatever code it carries
        return Outcome(answer="error", http=after.status, detail=f"pull after the termination: {after.status} {_code(after)}".strip())
    if after.status in (401, 403, 410):
        return Outcome.refused(f"connector:{_code(after)} {after.status}", after.status, "the token is refused after the termination")
    return Outcome.accepted(after.status, f"the token is still accepted after the termination (data source answered {after.status})")


@step("dsp.retired_routes")
def retired_routes(ctx: Ctx) -> Outcome:
    parts = [
        ("GET /iam/hub/credentials", call(ctx, "GET", "/iam/hub/credentials")),
        ("GET /iam/status-list", call(ctx, "GET", "/iam/status-list")),
        ("POST /iam/oid4vci/credential", call(ctx, "POST", "/iam/oid4vci/credential", body={})),
    ]
    for w, a in parts:
        if a.status != 410 and outcome(a, w).answer == "error":
            return outcome(a, w)
    wrong = [f"{w} {a.status}" for w, a in parts if a.status != 410]
    if wrong:
        return Outcome.accepted(None, "not retired: " + ", ".join(wrong))
    return Outcome.refused("connector:gone 410", 410, "all answer 410")


@step("dsp.not_counterparty")
def not_counterparty(ctx: Ctx) -> Outcome:
    raise Skip("needs a second participant (a did:web with its own key and credential) on the target; unit tests cover it")
