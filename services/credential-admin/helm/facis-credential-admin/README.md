<!-- SPDX-License-Identifier: Apache-2.0 -->
# facis-credential-admin

Helm chart for the organisation credential administration app
(`services/credential-admin`). It runs the stock `node` image, pinned by
digest, with the app's code mounted from a ConfigMap: the app uses Node's
standard library only, so there is no image of its own to build or publish.

The chart's `files/app` is a copy of `services/credential-admin/app`. Run
`./sync-app.sh` after changing the app; CI fails when the copy is stale
(`./sync-app.sh --check`).

## Install

The Keycloak client comes first (`../../keycloak/setup.sh`, with
`<publicUrl>/callback` as its redirect URI). Then:

```bash
kubectl -n <namespace> create secret generic credential-admin \
  --from-file=client-secret=<client secret file> \
  --from-file=issuer-token=<issuer API token file>

helm upgrade --install credential-admin . -n <namespace> \
  --set publicUrl=https://<admin host> \
  --set oidc.issuer=https://<keycloak>/realms/facis \
  --set keycloak.url=https://<keycloak> \
  --set issuer.url=http://<issuing plugin service>:8080 \
  --set issuer.origin=https://<tenant host> \
  --set statusList.url=http://<status list service>:8080 \
  --set statusList.tenant=<tenant> \
  --set existingSecret=credential-admin \
  --set ingress.enabled=true --set ingress.className=<class> \
  --set ingress.tlsSecretName=<tls secret>
```

`values.yaml` documents every value. The chart refuses to render without the
required ones, and refuses an http `publicUrl` unless `dev=true`.

## What it deploys

- one Deployment, one replica, `Recreate`: the records are one JSON file and
  sessions are held in memory;
- a PersistentVolumeClaim for the records, kept on uninstall
  (`helm.sh/resource-policy: keep`), or `persistence.existingClaim`;
- the Secret with `client-secret` and `issuer-token`, unless `existingSecret`
  names one (created by hand or by an external secret store);
- a Service and, with `ingress.enabled`, an Ingress for `publicUrl`'s host.

The pod runs as user 1000 with a read-only root filesystem and no service
account token. `caBundle.configMap` adds a CA bundle for Keycloak, the issuer
and the status list service.
