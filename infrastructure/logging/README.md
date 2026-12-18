<!-- SPDX-License-Identifier: Apache-2.0 -->
# Audit log stack

Keeps the audit events of the platform (FR-IAM-010, TC-AUD-001) and makes them searchable in a
web page: what happened, when, and everything that shares a correlation ID.

| Part | Role |
|---|---|
| Collector (Grafana Alloy) | Reads the pods' output through the Kubernetes API, in the listed namespaces only. Keeps the audit events, drops everything else |
| Loki | Stores them on a volume, 90 days by default |
| Grafana | The page, at `publicUrl`, with the dashboard "FACIS audit events". Login required |

Only the chart is part of this repository, under Apache 2.0. Loki and Grafana are separate programs
under AGPL-3.0, run as their official, unmodified images; Alloy is under Apache 2.0.

## Install

```bash
kubectl create namespace logging
# admin-password: local account "admin"; oidc-client-secret: only with grafana.oidc
kubectl -n logging create secret generic facis-logs \
  --from-file=admin-password=<file> --from-file=oidc-client-secret=<file>
helm upgrade --install logs infrastructure/logging/chart -n logging \
  --set publicUrl=https://logs.<domain> --set grafana.existingSecret=facis-logs \
  --set ingress.annotations."cert-manager\.io/cluster-issuer"=<issuer>
```

The host needs a DNS record to the ingress controller. Grafana reads `admin-password` at its first
start only; later, change it in Grafana.

### Login

With `grafana.oidc`, users log in with a Keycloak realm. In that realm, create the confidential
client `facis-logs` (authorization code, PKCE S256, redirect URI `<publicUrl>/login/generic_oauth`)
with the client role `viewer`, and a mapper that puts the client's roles in the ID token as
`resource_access.${client_id}.roles`. Accounts without that role are refused.

## Plug a component in

A component that prints one JSON object per line with these fields needs nothing else than its
namespace in `collect.namespaces`:

```json
{"event": "my-service.thing.done", "at": "2026-12-18T10:00:00Z", "correlationId": "..."}
```

- `event` starts with a lowercase letter; letters, digits, `.`, `_` and `-`, 63 characters at most. Use a
  fixed set of names, it is an index.
- Text before the JSON (ORCE adds some) is removed.
- The decision log of OPA is recognised too and stored as `opa.decision`, with the correlation ID
  from `input.correlation_id` or from the request's `X-Correlation-Id` header.

A component that cannot print its events sends them, one per line, to
`http://facis-logs-collector.logging:3500/loki/api/v1/raw`, as the APISIX gateway does. Its pods must
be listed in `intake.from`.

Never put a token, a credential or personal data that is not needed in an event. As a safety net the
collector replaces anything that looks like a JWT.

## Search

The dashboard filters by event, correlation ID and text. In LogQL:

```
{job="facis-audit", event="guard.login.refused"}
{job="facis-audit"} | correlationId="<id>"
```

## Limits

One replica of each part: events printed while the collector is down are read when it is back, as
long as their pod still exists. Anyone who may change the volume may change the events: it is a
search tool, not a tamper-proof archive.

## Test

`infrastructure/logging/tests/pipeline.sh` (Docker, Helm, jq) runs the collector's and Loki's configuration with the
real images and checks what is kept, labelled, dropped and masked.
