# SPDX-License-Identifier: Apache-2.0
# apisix.rego — adapter package for the APISIX `opa` plugin (CR Flow D /
# FR-IAM-009 "APISIX routes"). The gateway authenticates the token with
# the openid-connect plugin (bearer_only) on the same route, then asks this
# policy whether the request may proceed: POST /v1/data/facis/apisix/result,
# the plugin reads .result = {"allow": bool, "reason": str, "predicate": str}.
#
# Input shape is the plugin's real one (APISIX 3.13 opa plugin): the request
# path travels as input.request.path (NOT input.request.uri).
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

purposes := p if {
	p := claims.purpose
	is_array(p)
} else := []

# Tokens minted under a DSP-negotiated ODRL contract carry the contract type
# (the odrl:Agreement @id); such requests are enforced against that contract.
contract_type := c if {
	c := claims.contract_type
} else := ""

request_path := p if {
	p := split(input.request.path, "?")[0]
}

asset_id := a if {
	startswith(request_path, "/lakehouse/data/")
	a := substring(request_path, 16, -1)
}

asset := a if {
	a := data.facis.vocabulary.lakehouse.assets[asset_id]
}

# role, organisation and purpose, with the rows and columns
data_decision := d if {
	d := data.facis.lakehouse.request with input as {
		"roles": token_roles,
		"org_did": org_did,
		"purpose": purposes,
		"layer": asset.layer,
		"table": asset.table,
		"columns": [],
	}
}

# Contract-carrying tokens: one decision from facis.contract.enforce; user
# profile verification against the contract, date window, row predicate and
# column selection. The data plane re-enforces the same policy itself (it
# calls facis.lakehouse.enforce before querying Trino), so the gateway may
# allow here and still never serve more than the contract grants.
contract_decision := d if {
	contract_type != ""
	d := data.facis.contract.enforce with input as {
		"contract_type": contract_type,
		"roles": token_roles,
		"org_did": org_did,
		"columns": [],
	}
}

# A contract only vouches for its own dataset: the asset in the request path
# must be the contract's dataset, otherwise the contract decision does not
# apply to this request and the request is denied (a contract_type claim must
# never open assets outside the negotiated contract).
contract_asset_mismatch if {
	contract_type != ""
	c := object.get(data.facis.vocabulary.contracts, contract_type, null)
	c != null
	asset_id != c.dataset
}

# whom the decision is about: the decision log keeps this, never the token
caller := {
	"roles": object.get({"r": token_roles}, "r", []),
	"org_did": org_did,
	"purpose": purposes,
}

result := object.union(decision, {"caller": caller})

decision := {"allow": false, "reason": sprintf("contract %s does not cover requested asset %s", [contract_type, asset_id]), "predicate": "", "columns": []} if {
	contract_asset_mismatch
} else := {"allow": false, "reason": "no purpose for reading lakehouse data", "predicate": "", "columns": []} if {
	contract_type != ""
	not data.facis.lakehouse.purpose_ok(purposes)
} else := {"allow": true, "reason": contract_decision.reason, "predicate": contract_decision.predicate, "columns": contract_decision.columns} if {
	contract_decision.allow
} else := {"allow": false, "reason": contract_decision.reason, "predicate": "", "columns": []} if {
	contract_type != ""
	not contract_decision.allow
} else := data_decision
