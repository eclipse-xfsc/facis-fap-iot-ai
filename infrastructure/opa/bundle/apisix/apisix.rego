# apisix.rego — adapter package for the APISIX `opa` plugin (CR Flow D /
# FR-IAM-009 "APISIX routes"). The gateway authenticates the Keycloak token with
# the openid-connect plugin (bearer_only) on the same route, then asks this
# policy whether the request may proceed: POST /v1/data/facis/apisix, the
# plugin reads .result = {"allow": bool, "reason": str, "predicate": str}.
#
# The token signature is verified by APISIX, NOT here: io.jwt.decode only
# extracts claims from the already-verified bearer token carried in
# input.request.headers.authorization.
package facis.apisix

default result := {"allow": false, "reason": "deny by default", "predicate": ""}

auth_header := h if {
	h := input.request.headers.authorization
}

bearer_token := t if {
	startswith(auth_header, "Bearer ")
	t := substring(auth_header, 7, -1)
}

claims := c if {
	[_, payload, _] := io.jwt.decode(bearer_token)
	c := payload
}

# Keycloak carries realm roles under realm_access.roles
# (AI_INSIGHT_AUTH__ROLES_CLAIM=realm_access.roles); the guard's own tokens use
# a flat "roles" claim.
token_roles := r if {
	r := claims.realm_access.roles
} else := r if {
	r := claims.roles
}

org_did := d if {
	d := claims.org_did
} else := ""

request_path := p if {
	p := split(input.request.uri, "?")[0]
}

asset_id := a if {
	startswith(request_path, "/lakehouse/data/")
	a := substring(request_path, 16, -1)
}

asset := a if {
	a := data.facis.vocabulary.lakehouse.assets[asset_id]
}

read_decision := d if {
	d := data.facis.lakehouse.read with input as {
		"roles": token_roles,
		"layer": asset.layer,
		"table": asset.table,
		"columns": [],
	}
}

row_decision := d if {
	d := data.facis.lakehouse.row_filter with input as {
		"roles": token_roles,
		"org_did": org_did,
		"layer": asset.layer,
		"table": asset.table,
	}
}

result := {"allow": true, "reason": read_decision.reason, "predicate": row_decision.predicate} if {
	read_decision.allow
	row_decision.allow
} else := {"allow": false, "reason": read_decision.reason, "predicate": ""} if {
	not read_decision.allow
} else := {"allow": false, "reason": row_decision.reason, "predicate": ""}
