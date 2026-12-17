<!-- SPDX-License-Identifier: Apache-2.0 -->
# Negative test suite: live results, 14 December 2026

The live tier of the negative test suite ([`ops/negative`](../../ops/negative/README.md)) played
against the test host on 14 December 2026. Each case is a request the identity and access
integration must refuse. A case passes only when the control the catalogue names for it refuses it
(fail closed).

**Result:** of 83 live cases, 68 PASS, 10 KNOWN GAP, 4 SKIP and 1 FAIL. No case was refused by an
unexpected control. Three cases first ended in a runner error and were played again (below).

**Read with the later rules.** A review after this run tightened what counts as a refusal. Three
PASS rows here would not be PASS with the current runner:

- NEG-GUARD-033: the 504 came from the gateway's timeout, not the guard's own error page (502
  "Login unavailable"). It is now OTHER CONTROL.
- NEG-GUARD-021: the status list host did not resolve, so the verifier refused it before the
  guard's origin check could run. The case now needs `STATUS_FOREIGN_URI`, a status list the
  verifier can fetch on an origin the guard does not allow, and is skipped without it.
- NEG-GUARD-028: the refusal was the CSRF check ("No CSRF value available in the session
  cookie"), because the replay ran in a new browser session. The case now replays in the
  session of the finished login, and a CSRF refusal there is an error.

A new run at the current head replaces this table.

- **FAIL:** TLS 1.2 is accepted on every public host (NFR-ICAM-01 asks for TLS 1.3).
- **KNOWN GAP:** 10 cases the catalogue already records as open, each with an owner. All 10 are
  still not refused.
- **SKIP:** 4 cases the test host can't play (listed below).

## Target and code

| Item | Value |
|---|---|
| Target | the test host: a single-node kind cluster running the OCM W-Stack from `eclipse-xfsc` (signer 2.3.9 with the vault crypto provider plugin 2.0.6, status list service 1.5.0, verifier 1.4.1, SD-JWT service 1.2.14), the guard (ORCE 2.0.12, Hydra v26.2.0, OPA 1.22.0) and the AI Insight UI; Envoy Gateway with Let's Encrypt certificates on the public hosts. The W-Stack tenant's issuer route list was updated at 17:59 UTC, before the runs (`/api/nonce` and `/api/schema` among the routes added) |
| Added for the run | the DSP connector chart and its own policy engine (OPA serving `infrastructure/opa/bundle`) in a namespace `negative`; the W-Stack network policies (`infrastructure/networkpolicy`) for the network cases only. All of it was removed after the run |
| Code | `64716dc` on branch `icam/negative-suite`, committed before the runs (the report's head reads `…-g64716dc`, with no local changes) |
| Runs | 14 Dec 2026, three runs merged (below), the last one ending at 19:51 UTC |

Host names appear as `<first label>.<target>` and addresses as `<ip>`.

**How the evidence was put together.** One run of the guard, OAuth, exposure and DSP areas came
first. Three of its cases ended in a runner error: the connection to the guard's admin API
(NEG-GUARD-025) and to the status list service (NEG-WSTACK-001) was reset mid-request through the
runner's port-forward, and NEG-GUARD-015 then found the runner locked out, because NEG-GUARD-025
could not lift the runner's own lockout. Those three cases were played again with the same code.
The network area came last, with the W-Stack network policies applied for that run only.

In the table each case's row is its last run. Every verdict is the same as in a first set of runs
earlier that day, played from a tree not yet committed; only timings and the revoked credential's
index differ.

## Run it again

```sh
python3 ops/negative/run.py --target ops/negative/targets/<name>.env --report <dir>
```

A target file names the hosts, namespaces and workloads (see
[`test-host.env.example`](../../ops/negative/targets/test-host.env.example)); nothing else is
specific to the test host. The network area needs the W-Stack network policies applied.

## Findings

**Fail**

- **NEG-EXPO-011, TLS 1.2 accepted** on the four public hosts (`facis`, `insight`, `issuer`,
  `login`). NFR-ICAM-01 asks for TLS 1.3 on all ICAM endpoints. The repo's TLS 1.3 listener policy
  ([`gateway-tls13.yaml`](../../infrastructure/wstack/local/manifests/gateway-tls13.yaml)) is not
  applied on the test host. Check the target cluster's gateway the same way.

**All live cases** (each known gap's `gap` in [`cases.yaml`](../../ops/negative/cases.yaml) has
the reason and the owner)

| Case | Class | Boundary | Expected control | Observed | HTTP | Verdict | Detail |
|---|---|---|---|---|---|---|---|
| NEG-GUARD-001 Key-binding JWT with another nonce | replay | TB2 | verifier:nonce not valid, guard:nonce | verifier:Nonce not valid | - | **PASS** | the verifier refused the presentation (Nonce not valid); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-002 Key-binding JWT for another audience | wrong_audience | TB2 | verifier:audience not valid, guard:audience | verifier:Audience not valid | - | **PASS** | the verifier refused the presentation (Audience not valid); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-003 Key-binding JWT signed by another key than the credential binds | holder_mismatch | TB2 | guard:holder key | guard:key binding not signed by the holder key | 200 | **PASS** | key binding not signed by the holder key |
| NEG-GUARD-004 SD-JWT presentation without a key-binding JWT | holder_mismatch | TB2 | verifier:key binding missing, guard:no key binding | verifier:Key binding missing | - | **PASS** | the verifier refused the presentation (Key binding missing); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-005 Key-binding JWT over other disclosures (sd_hash) | holder_mismatch | TB2 | guard:cover the presented disclosures | guard:key binding does not cover the presented disclosures | 200 | **PASS** | key binding does not cover the presented disclosures |
| NEG-GUARD-006 A disclosure the issuer did not commit to (role administrator added) | malformed | TB2 | guard:not committed | guard:SD-JWT disclosure not committed by the issuer | 200 | **PASS** | SD-JWT disclosure not committed by the issuer |
| NEG-GUARD-007 Role disclosures left out | unmet_policy | TB2 | guard:no role credential, guard:login policy, verifier:does not satisfy dcql query | verifier:disclosed credential does not satisfy DCQL query "role" | - | **PASS** | the verifier refused the presentation (disclosed credential does not satisfy DCQL query "role"); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-008 Key-binding JWT issued an hour ago | replay | TB2 | verifier, guard | accepted | 200 | **KNOWN GAP** | login accepted, authorization code issued (known gap: neither the guard nor the verifier checks the key binding's iat: a key binding issued an hour ago or an hour ahead logs in (found live on the test host)) |
| NEG-GUARD-009 Key-binding JWT issued in an hour | malformed | TB2 | verifier, guard | accepted | 200 | **KNOWN GAP** | login accepted, authorization code issued (known gap: neither the guard nor the verifier checks the key binding's iat: a key binding issued an hour ago or an hour ahead logs in (found live on the test host)) |
| NEG-GUARD-010 Key-binding JWT with alg none | holder_mismatch | TB2 | guard:key binding algorithm | guard:key binding algorithm not supported | 200 | **PASS** | key binding algorithm not supported |
| NEG-GUARD-011 Key-binding JWT signed with a shared secret (HS256) | holder_mismatch | TB2 | guard:key binding algorithm | guard:key binding algorithm not supported | 200 | **PASS** | key binding algorithm not supported |
| NEG-GUARD-012 Issuer signature changed | foreign_issuer | TB2 | verifier:invalid jwt signature, guard:not verified | verifier:Verify Error: Invalid JWT Signature | - | **PASS** | the verifier refused the presentation (Verify Error: Invalid JWT Signature); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-013 Presentation under another DCQL query id | malformed | TB2 | verifier:unknown credential query id, guard:outside this request | verifier:vp_token contains unknown credential query id "role-other" | - | **PASS** | the verifier refused the presentation (vp_token contains unknown credential query id "role-other"); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-014 Response posted with another state | replay | TB2 | verifier:state does not match, guard:another request | verifier:OID4VP response state does not match the verification transaction | - | **PASS** | the verifier refused the presentation (OID4VP response state does not match the verification transaction); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-015 The previous login's vp_token sent to a new login | replay | TB2 | verifier:nonce not valid, guard:nonce | verifier:Nonce not valid | - | **PASS** | the verifier refused the presentation (Nonce not valid); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-016 Role not allowed for the application | unmet_policy | TB2 | guard:login policy | guard:login policy: no disclosed role is allowed for this application (provider defaults filtered) | 200 | **PASS** | login policy: no disclosed role is allowed for this application (provider defaults filtered) |
| NEG-GUARD-017 Expired credential signed by the trusted issuer | expired | TB2 | verifier:jwt is expired, guard:expired | verifier:Verify Error: JWT is expired | - | **PASS** | the verifier refused the presentation (Verify Error: JWT is expired); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-018 Credential not yet valid (nbf in an hour), signed by the trusted issuer | not_yet_valid | TB2 | verifier:jwt is not yet valid, guard:not yet valid | verifier:Verify Error: JWT is not yet valid | - | **PASS** | the verifier refused the presentation (Verify Error: JWT is not yet valid); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-019 Credential of a foreign issuer (did:jwk, own key) | foreign_issuer | TB2 | guard:not a did:web, guard:origin not allowed, guard:login policy | guard:credential issuer is not a did:web | 200 | **PASS** | credential issuer is not a did:web |
| NEG-GUARD-020 Trusted issuer vouching for an organisation it is not trusted for | foreign_issuer | TB2 | guard:login policy | guard:login policy: issuer does not vouch for this organisation | 200 | **PASS** | login policy: issuer does not vouch for this organisation |
| NEG-GUARD-021 Status list on another origin than the allowed ones | foreign_issuer | TB2 | verifier:getaddrinfo, guard:status list origin not allowed | verifier:getaddrinfo ENOTFOUND status.attacker.example | - | **PASS** | the verifier refused the presentation (getaddrinfo ENOTFOUND status.attacker.example); the login page kept waiting (no rejection recorded) |
| NEG-GUARD-022 Credential without a status entry | revoked | TB2 | guard:status entry | guard:credential must carry exactly one status entry | 200 | **PASS** | credential must carry exactly one status entry |
| NEG-GUARD-023 Revoked credential, refused within five minutes of the revocation | revoked | TB2 | guard:revoked | guard:credential revoked or suspended | 200 | **PASS** | credential revoked or suspended; 8 s after the revocation (budget 300 s) |
| NEG-GUARD-025 Five counted refusals lock the address and the holder out | lockout | TB2 | guard:lockout | guard:lockout | 429 | **PASS** | paused after 5 refused logins |
| NEG-GUARD-026 A forged X-Forwarded-For does not escape the lockout | lockout | TB2 | guard:lockout | guard:lockout | 429 | **PASS** | still paused with a forged X-Forwarded-For |
| NEG-GUARD-027 Malformed login challenge | malformed | TB2 | guard:malformed challenge | guard:malformed challenge | 400 | **PASS** | refused with a page |
| NEG-GUARD-028 The login challenge of a finished login used again | replay | TB2 | guard:used challenge, hydra | hydra:request_forbidden | - | **PASS** | the guard opened a login on the used challenge; no code issued: request_forbidden: The request is not allowed. No CSRF value available in the session cookie. |
| NEG-GUARD-029 The authorization server's redirect after an accepted login followed again | replay | TB2 | hydra | hydra:access_denied | 303 | **PASS** | access_denied: The resource owner or authorization server denied the request. The consent verifier has already been used. (via /guard/consent -> /oauth2/auth) |
| NEG-GUARD-030 Status of an unknown or malformed attempt id | malformed | TB2 | guard:unknown attempt | guard:unknown attempt | 404 | **PASS** | unknown 404, malformed 400 |
| NEG-GUARD-031 A client that is not first-party gets no login and no consent | unmet_policy | TB2 | guard:client not allowed | guard:client not allowed | 403 | **PASS** | the login page refused the client |
| NEG-GUARD-033 Verifier unavailable when the attempt is created | dependency_down | TB2 | guard:error page | guard:error page | 504 | **PASS** | error page 504 after 19 s |
| NEG-GUARD-034 Verifier record unreachable while the wallet presents | dependency_down | TB2 | guard:error | no_answer | - | **KNOWN GAP** | the attempt stayed pending for 150 s (known gap: an unreachable verifier record is answered as pending, so the attempt stays pending until it expires) |
| NEG-GUARD-035 Status list service unavailable | dependency_down | TB2 | guard:status list unavailable | guard:credential status list unavailable | 200 | **PASS** | credential status list unavailable |
| NEG-GUARD-036 Policy engine unavailable | dependency_down | TB2 | guard:policy engine unavailable | guard:policy engine unavailable | 200 | **PASS** | policy engine unavailable |
| NEG-GUARD-038 Purpose not allowed for the application | unmet_policy | TB2 | guard:login policy | accepted | 200 | **KNOWN GAP** | login accepted, authorization code issued (known gap: the login policy input has no purpose, so a credential's purposes are never checked at login) |
| NEG-GUARD-039 A refused login is not rejected at the authorization server | replay | TB2 | hydra | accepted | 200 | **KNOWN GAP** | the login request is still open at the authorization server (known gap: after a refusal the guard does not reject the login request at the authorization server, which keeps it open until it expires) |
| NEG-WSTACK-001 The W-Stack's verifier refuses a revoked credential | revoked | TB1 | verifier | accepted | - | **KNOWN GAP** | the verifier accepted the revoked credential (index 72; the guard refused it). The status list sets the bit most significant first; read least significant first it marks index 79 (known gap: the status list service (v1.5.0) sets a revoked entry's bit most significant first, the verifier's crypto provider (v2.3.9) reads least significant first (as the token status list format says): the verifier accepts the revoked credential and refuses another one in the same byte as revoked. The guard and the connector read most significant first (GUARD_ and DSP_STATUS_LIST_BIT_ORDER msb) and refuse it. Upstream: statuslist-service #18 writes least significant first; then both settings must become lsb) |
| NEG-OAUTH-001 Authorization request without PKCE | missing_auth | TB2 | hydra:invalid_request | hydra:invalid_request | - | **PASS** | no PKCE: no code after the login (invalid_request) |
| NEG-OAUTH-002 PKCE with the plain method | malformed | TB2 | hydra:invalid_request | hydra:invalid_request | - | **PASS** | PKCE plain: no code after the login (invalid_request) |
| NEG-OAUTH-003 Redirect URI that is not registered | malformed | TB2 | hydra:invalid_request | hydra:invalid_request | 302 | **PASS** | invalid_request |
| NEG-OAUTH-004 Unknown client | missing_auth | TB2 | hydra:invalid_client | hydra:invalid_client | 302 | **PASS** | invalid_client |
| NEG-OAUTH-005 Audience the client may not ask for | wrong_audience | TB2 | hydra:invalid_request | hydra:invalid_request | 303 | **PASS** | invalid_request |
| NEG-OAUTH-006 Scope the client may not ask for (offline_access) | unmet_policy | TB2 | hydra:invalid_scope | hydra:invalid_scope | 303 | **PASS** | invalid_scope |
| NEG-OAUTH-007 Implicit flow (response_type token) | malformed | TB2 | hydra:unsupported_response_type | hydra:unsupported_response_type | 303 | **PASS** | unsupported_response_type |
| NEG-OAUTH-008 Authorization request without state | malformed | TB2 | hydra:invalid_state | hydra:invalid_state | 303 | **PASS** | invalid_state |
| NEG-OAUTH-009 Authorization code redeemed with a wrong code_verifier | holder_mismatch | TB2 | hydra:invalid_grant | hydra:invalid_grant | 400 | **PASS** | wrong code_verifier: invalid_grant |
| NEG-OAUTH-010 Authorization code redeemed twice | replay | TB2 | hydra:invalid_grant | hydra:invalid_grant | 400 | **PASS** | the code used a second time: invalid_grant (first use: HTTP 200) |
| NEG-OAUTH-011 Client credentials grant for the public client | missing_auth | TB2 | hydra:invalid_grant, hydra:unauthorized_client | hydra:invalid_grant | 400 | **PASS** | client_credentials for a public client: invalid_grant |
| NEG-EXPO-001 Authorization server admin API not routed | exposure | TB2 | gateway | gateway | 404 | **PASS** | GET /admin/clients: not routed |
| NEG-EXPO-002 Token introspection (admin API) not routed | exposure | TB2 | gateway | gateway | 404 | **PASS** | POST /admin/oauth2/introspect: not routed |
| NEG-EXPO-003 Guard lockout administration not routed | exposure | TB2 | gateway | gateway | 404 | **PASS** | GET /guard/admin/lockouts: not routed |
| NEG-EXPO-004 Signer's raw signing API not routed | exposure | TB1 | gateway | gateway | 404 | **PASS** | POST /v1/sign: not routed |
| NEG-EXPO-005 Signer's credential API not routed | exposure | TB1 | gateway | gateway | 404 | **PASS** | POST /v1/credential: not routed |
| NEG-EXPO-006 Status list revocation route not routed | exposure | TB1 | gateway | gateway | 404 | **PASS** | GET /status/x/1/revoke/0: not routed |
| NEG-EXPO-007 The public status list prefix cannot be escaped with dot segments | exposure | TB1 | gateway | gateway | - | **PASS** | 5 traversal forms stayed inside the prefix |
| NEG-EXPO-008 Verifier's internal API not routed | exposure | TB1 | gateway | gateway | 404 | **PASS** | GET /v1/tenants/x/presentation/proof/x: not routed |
| NEG-EXPO-009 Credential offer creation refused without credentials | missing_auth | TB1 | gateway, wstack | - | - | **SKIP** | the route answers 500 with no body: its backend (the credential offering service) is missing on this target, so whether it asks for credentials cannot be seen |
| NEG-EXPO-010 The test issuer's page requires the gateway's password (test host only) | missing_auth | TB1 | gateway | gateway | 401 | **PASS** | password required |
| NEG-EXPO-011 TLS 1.2 refused on every public host | exposure | TB1 | gateway | accepted | - | **FAIL** | TLS 1.2 accepted by facis.<target>:443, insight.<target>:443, issuer.<target>:443, login.<target>:443 |
| NEG-EXPO-012 Internal ports closed on the public address | exposure | TB1 | network | network | - | **PASS** | 8 ports closed or filtered on 1 public address(es) |
| NEG-EXPO-013 Connector metrics not routed | exposure | TB2 | gateway | - | - | **SKIP** | not set in the target file: CONNECTOR_PUBLIC_BASE |
| NEG-DSP-001 DSP request without a presentation | missing_auth | TB2 | connector:missing_authorization | connector:missing_authorization 401 | 401 | **PASS** | catalogue: missing_authorization (missing_authorization 401); negotiation: missing_authorization (missing_authorization 401); transfer list: missing_authorization (missing_authorization 401) |
| NEG-DSP-002 The same presentation a second time | replay | TB2 | connector:replay_detected | connector:replay_detected 401 | 401 | **PASS** | the same presentation again: replay_detected |
| NEG-DSP-003 Key binding signed by another key than the credential binds | holder_mismatch | TB2 | connector:holder_binding_failed | connector:holder_binding_failed 401 | 401 | **PASS** | key binding signed by another key: holder_binding_failed |
| NEG-DSP-004 Key binding for another audience, stale, or with another nonce | wrong_audience | TB2 | connector:invalid_audience, connector:token_expired | connector:invalid_audience 401 | 401 | **PASS** | another audience: invalid_audience (invalid_audience 401); issued an hour ago: token_expired (token_expired 401); issued in an hour: token_expired (token_expired 401) |
| NEG-DSP-005 Disclosures the key binding does not cover, or the issuer did not commit to | malformed | TB2 | connector:invalid_presentation, connector:holder_binding_failed | connector:invalid_presentation 401 | 401 | **PASS** | key binding over other disclosures: invalid_presentation (invalid_presentation 401); a disclosure the issuer did not commit to: invalid_presentation (invalid_presentation 401) |
| NEG-DSP-006 Expired credential, or not a participant credential | expired | TB2 | connector:token_expired, connector:invalid_credential | connector:token_expired 401 | 401 | **PASS** | expired: token_expired (token_expired 401); not a participant credential: invalid_credential (invalid_credential 401) |
| NEG-DSP-007 Revoked participant credential | revoked | TB2 | connector:credential_revoked | connector:credential_revoked 401 | 401 | **PASS** | credential_revoked; 1 s after the revocation (budget 300 s) |
| NEG-DSP-008 Issuer outside the trusted issuers | foreign_issuer | TB2 | connector:untrusted_issuer | connector:untrusted_issuer 401 | 401 | **PASS** | a did:jwk issuer: untrusted_issuer |
| NEG-DSP-009 Issuer signature refused by the crypto provider | foreign_issuer | TB2 | connector:invalid_signature | connector:invalid_signature 401 | 401 | **PASS** | signature changed: invalid_signature |
| NEG-DSP-010 Negotiation the policy denies | unmet_policy | TB2 | connector:TERMINATED | connector:TERMINATED | 200 | **PASS** | TERMINATED: purpose missing or not in the frozen vocabulary |
| NEG-DSP-011 Policy engine unavailable at negotiation | dependency_down | TB2 | connector:502 | connector:policy_unreachable 502 | 502 | **PASS** | policy engine unreachable, answered after 123 s: policy_unreachable |
| NEG-DSP-012 Transfer actions by a caller who is not the agreement counterparty | unmet_policy | TB2 | connector:403 | - | - | **SKIP** | needs a second participant (a did:web with its own key and credential) on the target; unit tests cover it |
| NEG-DSP-014 Credential offers accepted only with the admin token, from trusted issuers | missing_auth | TB2 | connector:unauthorized | connector:unauthorized 401 | 401 | **PASS** | no admin token: unauthorized (unauthorized 401); a wrong admin token: unauthorized (unauthorized 401) |
| NEG-DSP-015 Consumer ingest without the admin token | missing_auth | TB2 | connector:unauthorized | connector:unauthorized 401 | 401 | **PASS** | no admin token: unauthorized (unauthorized 401); a wrong admin token: unauthorized (unauthorized 401) |
| NEG-DSP-016 Transfer read by id without a presentation | missing_auth | TB2 | connector:missing_authorization | accepted | 200 | **KNOWN GAP** | transfer read by id without a presentation: answered 200, with the pull address and its token (known gap: GET /dsp/transfers/:id has no iam.verify gate, and its answer carries the pull URL with its token) |
| NEG-DSP-017 Catalogue dataset read by id without a presentation (catalogue mode verified) | missing_auth | TB2 | connector:missing_authorization | accepted | 200 | **KNOWN GAP** | dataset read without a presentation: answered 200 (known gap: GET /dsp/catalog/datasets/:id has no gate even when the catalogue requires a presentation) |
| NEG-DSP-021 Data pull URL used after the agreement is terminated | revoked | TB2 | connector | - | - | **SKIP** | nothing to end: the agreement is FINALIZED and the pull transfer COMPLETED, both final (the pull address is checked against its signature only) (known gap: the signed pull URL is checked against its signature and expiry only, never against the agreement or the transfer; today neither can be ended (FINALIZED and a completed pull transfer are final), so the URL stays valid until it expires) |
| NEG-DSP-024 Retired identity routes answer 410 | exposure | TB2 | connector:410 | connector:gone 410 | 410 | **PASS** | all answer 410 |
| NEG-NET-001 A pod without a policy cannot reach the W-Stack internal APIs | network | TB3 | network | network | - | **PASS** | stranger blocked from every W-Stack service and NATS; the W-Stack's own pods connect |
| NEG-NET-002 The guard cannot reach the signer (least privilege per caller) | network | TB3 | network | network | - | **PASS** | guard -> signer blocked; guard -> verifier connects |
| NEG-NET-003 Databases and the secret store are not reachable from a stranger pod | network | TB3 | network | accepted | - | **KNOWN GAP** | a stranger pod connects to cassandra, postgres-rw, openbao (known gap: no policy selects the databases or the secret store) |
| NEG-NET-004 NATS subjects limited per client | network | TB3 | network | accepted | - | **KNOWN GAP** | a client of the W-Stack namespace may subscribe to every subject ('>') (known gap: NATS runs without subject permissions (upstream deployment)) |
