<!-- SPDX-License-Identifier: Apache-2.0 -->
# Service identity (FR-IAM-008)

How a service of the FAP logs in to the lakehouse: no password, no client secret, no key
in the service.

| Step | What happens |
|---|---|
| 1 | The pod's Kubernetes identity (a token of ten minutes, audience `openbao`) opens an OpenBao session that allows one signature with the service's own key |
| 2 | OpenBao signs a one-time presentation of the service's `FapServiceCredential`, addressed to the guard |
| 3 | The guard (`POST /guard/service/token`) checks it and the policy `facis.service`, and answers a token of five minutes, issued by Keycloak from the service's own account: `azp` = service DID, `aud` = `facis-lakehouse` |
| 4 | Trino checks the token with the realm's published keys |

- `service-token.js`: the code. `embed.py` copies it into the ORCE flows; edit it here only
  (`embed.py --check` runs in CI).
- `trino-login-proxy.js`: a sidecar for clients that cannot fetch a token themselves (NiFi,
  Superset). It listens on the pod's loopback address and adds the token.
- `infrastructure/lakehouse/setup_lakehouse.py` does the same in Python for the jobs.

## The dashboard reads as the person who asks

What a person sees in AI Insight is not read with the service's token but with their own
([`person-token.js`](person-token.js), embedded in the dashboard's flows): Trino's policy then
applies their organisation, role, rows and columns. Their token needs the audience
`facis-lakehouse` and the claim `lakehouse_user`; without them the dashboard has no lakehouse
data. **Switch Trino's authorization on before giving people that audience**
([`infrastructure/opa`](../../infrastructure/opa/README.md)). A price or cost column that a role
may not read is NULL in the dashboard's fixed queries.
The KPI broadcast is read by the service and sent only to people who may read the whole table.

## Settings

| Setting | Meaning |
|---|---|
| `FACIS_SERVICE_TOKEN_URL` | `https://<guard>/guard/service/token` |
| `FACIS_SERVICE_BAO_ADDR`, `FACIS_SERVICE_BAO_AUTH` | OpenBao; its Kubernetes login (default `kubernetes`) |
| `FACIS_SERVICE_BAO_ROLE` | the service's login role |
| `FACIS_SERVICE_KEY` | `<transit mount>/<key>` |
| `FACIS_SERVICE_CREDENTIAL_FILE` | the credential (SD-JWT VC); useless without the key |
| `FACIS_SERVICE_K8S_TOKEN_FILE` | the pod's projected token |
| `FACIS_SERVICE_AUDIENCE` | default `facis-lakehouse` |

## Set up one service

1. OpenBao: a transit key (`ecdsa-p256`, not exportable); a policy with
   `update` on `<mount>/sign/<key>/sha2-256` only; a Kubernetes role bound to the service's
   ServiceAccount and namespace, `audience=openbao`, `token_num_uses=1`, `token_ttl=60`.
2. The organisation's issuer offers a `FapServiceCredential`; its wallet accepts it with
   that key. Put the credential in a Secret, key `credential`, mounted by the service.
3. The guard: `serviceLogin.enabled` and `vcts` in the chart; the service in the policy
   data, `facis.login_config.services.<service DID>` = `{type, allowed_roles, purposes, audiences}`. With Keycloak:
   one audience, and exactly the roles and purposes of the credential. Otherwise the guard answers 403 ("does not
   match its credential" in its log).
4. Keycloak: the service's account, `services/guard/keycloak/setup-services.sh`
   ([Keycloak mode](../guard/docs/keycloak-broker.md#services)).
5. Trino: authentication type `JWT` with `key-file` = `<realm>/protocol/openid-connect/certs`,
   `principal-field=lakehouse_user`, `required-issuer` = the realm (without Keycloak: the guard's JWKS
   and the guard), `required-audience=facis-lakehouse`. The services send the same `lakehouse_user` as
   their Trino user, so Trino needs no impersonation rule, and the policy engine reads the service, its
   organisation, roles and purposes from that name ([`infrastructure/opa`](../../infrastructure/opa/README.md)).
   Restart the coordinator.

The credential expires: issue a new one before, and revoke the old one. A running service
reads the new file at its next login.
