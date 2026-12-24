#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 49-trino-clients.sh: NiFi's connection pool and Superset's database use the pod's sidecar
# (48-trino-proxy.sh) instead of a Trino password.
#   49-trino-clients.sh nifi|superset [--apply]     without --apply: shows them, no password
. "$(dirname "$0")/lib.sh"
load_config
require_context
NS="${TRINO_NAMESPACE}"; OUT="${SITE}/out/trino-clients"; install -d -m 700 "${OUT}"
case "${1:-}" in
  nifi)
    port=18197; kubectl -n "${WSTACK_NAMESPACE}" port-forward "svc/issuer-${ORG_A_TENANT}" "${port}:8080" >/dev/null 2>&1 & pf=$!
    trap 'kill ${pf} 2>/dev/null || true' EXIT
    for _ in $(seq 1 60); do curl -fs -o /dev/null "http://127.0.0.1:${port}/healthz" && break; sleep 0.25; done
    if [ "${APPLY}" = 1 ]; then seen="$("${KIT_DIR}/48-trino-proxy.sh" check)"; [[ "${seen}" == *"services:nifi"* ]] || die "the sidecar of NiFi does not answer"; fi
    OFFERS="http://127.0.0.1:${port}/offers" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}" OUT="${OUT}" \
    WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" LOGIN="https://${LOGIN_HOST}" ORG_DID="did:web:${ORG_A_HOST}" NIFI="https://${NIFI_HOST}" \
      node "${KIT_DIR}/49-trino-clients.js" "$([ "${APPLY}" = 1 ] && echo apply || true)" ;;
  superset)
    kubectl -n "${NS}" exec -i superset-node-default-0 -c superset -- sh -c 'cat > /tmp/fap-trino.py; cd /stackable; python /tmp/fap-trino.py "$1" 2>/dev/null | grep "^>"' _ "${APPLY}" <<'PY'
import json, sys
from superset.app import create_app
with create_app().app_context():
    from superset import db
    from superset.models.core import Database
    for d in db.session.query(Database).all():
        if not d.sqlalchemy_uri.startswith("trino"): continue
        extra = json.loads(d.extra or "{}")
        args = extra.get("engine_params", {}).get("connect_args", {})
        print(">", d.id, d.database_name, d.sqlalchemy_uri, "password:", "set" if d.password else "none", "impersonate:", d.impersonate_user, "connect_args:", sorted(args), "encrypted_extra:", "set" if d.encrypted_extra else "none")
        if sys.argv[1] != "1": continue
        path = d.sqlalchemy_uri.split("//", 1)[1].split("/", 1)[1:]
        d.password = None
        d.sqlalchemy_uri = "trino://superset@localhost:8081/" + (path[0].split("?")[0] if path else "")
        d.encrypted_extra = None
        d.impersonate_user = False
        extra.setdefault("engine_params", {})["connect_args"] = {"http_scheme": "http", "source": "facis-superset"}
        d.extra = json.dumps(extra)
        db.session.commit()
        with d.get_sqla_engine() as e:
            n = e.connect().exec_driver_sql("select current_user").scalar()
        print("> ok", d.database_name, "now", d.sqlalchemy_uri, "Trino sees", n)
PY
    ;;
  *) die "usage: 49-trino-clients.sh nifi|superset [--apply]" ;;
esac
