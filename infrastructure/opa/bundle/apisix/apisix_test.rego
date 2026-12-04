package facis.apisix

# Fake but well-formed JWTs (io.jwt.decode does NOT verify the signature —
# in production the openid-connect plugin on the same route has already
# validated it against Keycloak's JWKS).
analyst_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiZGF0YV9hbmFseXN0Il19LCJvcmdfZGlkIjoiZGlkOndlYjpvcmcteC5leGFtcGxlLm9yZyJ9.fakesig"
operator_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsib3BlcmF0b3IiXX0sIm9yZ19kaWQiOiJkaWQ6d2ViOm9yZy15LmV4YW1wbGUub3JnIn0.fakesig"
flat_roles_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlcyI6WyJkYXRhX2FuYWx5c3QiXX0.fakesig"

req(path, token) := {"request": {"path": path, "method": "GET", "headers": {"authorization": sprintf("Bearer %s", [token])}}}

# data_analyst may read gold.net_grid_hourly through the gateway
test_allow_analyst_gold if {
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly?token=abc", analyst_token)
	r.allow == true
	r.predicate == ""
}

# flat "roles" claim (guard tokens) is also understood
test_allow_flat_roles_claim if {
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly", flat_roles_token)
	r.allow == true
}

# operator may NOT read gold tables outside its 3-table subset (weather_hourly)
test_deny_operator_non_subset_table if {
	r := result with input as req("/lakehouse/data/dataset:facis:weather-hourly", operator_token)
	r.allow == false
}

# operator IS allowed on one of its three gold tables
test_allow_operator_streetlight if {
	r := result with input as req("/lakehouse/data/dataset:facis:streetlight-zone-hourly", operator_token)
	r.allow == true
}

# no Authorization header -> deny (openid-connect would 401 first in practice)
test_deny_no_token if {
	r := result with input as {"request": {"path": "/lakehouse/data/dataset:facis:net-grid-hourly", "headers": {}}}
	r.allow == false
	r.reason == "deny by default"
}

# unknown asset id -> deny
test_deny_unknown_asset if {
	r := result with input as req("/lakehouse/data/dataset:facis:does-not-exist", analyst_token)
	r.allow == false
}

# a row filter matching the caller is decided but NOT yet applied by the data
# plane -> the gateway denies instead of serving the whole table
test_row_predicate_not_applied_denies if {
	filters := {"gold.net_grid_hourly": [{"roles": ["data_analyst"], "org_did": "did:web:org-x.example.org", "predicate": "zone_id = 'north'"}]}
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly", analyst_token)
		with data.facis.vocabulary.lakehouse.row_filters as filters
	r.allow == false
	startswith(r.reason, "row-level filter matches but is not applied")
	r.predicate == "zone_id = 'north'"
}
