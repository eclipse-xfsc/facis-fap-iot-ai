# SPDX-License-Identifier: Apache-2.0
package facis.apisix

# Fake but well-formed JWTs (io.jwt.decode does NOT verify the signature —
# in production the openid-connect plugin on the same route has already
# validated it against Keycloak's JWKS).
analyst_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiZGF0YV9hbmFseXN0Il19LCJvcmdfZGlkIjoiZGlkOndlYjpvcmcteC5leGFtcGxlLm9yZyIsInB1cnBvc2UiOlsiYW5hbHl0aWNzIl19.fakesig"
operator_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsib3BlcmF0b3IiXX0sIm9yZ19kaWQiOiJkaWQ6d2ViOm9yZy15LmV4YW1wbGUub3JnIiwicHVycG9zZSI6WyJhbmFseXRpY3MiXX0.fakesig"
flat_roles_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlcyI6WyJkYXRhX2FuYWx5c3QiXSwicHVycG9zZSI6WyJhbmFseXRpY3MiXX0.fakesig"

req(path, token) := {"request": {"path": path, "method": "GET", "headers": {"authorization": sprintf("Bearer %s", [token])}}}

# data_analyst may read gold.net_grid_hourly through the gateway; the row
# filter for that role is a date window, returned in the decision (the data
# plane applies it, see facis.lakehouse.enforce)
test_allow_analyst_gold if {
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly?token=abc", analyst_token)
	r.allow == true
	r.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"
	r.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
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

# a token carrying a DSP-negotiated ODRL contract type is enforced against
# that contract (profile verification + date window + columns)
contract_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsib3BlcmF0b3IiXX0sIm9yZ19kaWQiOiJkaWQ6d2ViOmZhY2lzLmNpdHkuZXhhbXBsZSIsImNvbnRyYWN0X3R5cGUiOiJ1cm46ZmFjaXM6Y29udHJhY3Q6bmV0LWdyaWQtaG91cmx5Om9wZXJhdGlvbnMtcmVjZW50IiwicHVycG9zZSI6WyJhbmFseXRpY3MiXX0.fakesig"

test_contract_token_enforced_by_contract_type if {
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly", contract_token)
	r.allow == true
	r.predicate == "(hour >= TIMESTAMP '2026-10-01 00:00:00') AND (hour >= TIMESTAMP '2026-10-01 00:00:00')"
	r.columns == ["hour", "net_grid_kw"]
}

# the same contract type with a role the contract does not admit -> deny
# (profile verification)
test_contract_token_wrong_role_denies if {
	r := result with input as req("/lakehouse/data/dataset:facis:net-grid-hourly", analyst_contract_token)
	r.allow == false
}

analyst_contract_token := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiZGF0YV9hbmFseXN0Il19LCJvcmdfZGlkIjoiZGlkOndlYjpvcmcteC5leGFtcGxlLm9yZyIsImNvbnRyYWN0X3R5cGUiOiJ1cm46ZmFjaXM6Y29udHJhY3Q6bmV0LWdyaWQtaG91cmx5Om9wZXJhdGlvbnMtcmVjZW50IiwicHVycG9zZSI6WyJhbmFseXRpY3MiXX0.fakesig"

# a contract_type claim must NOT open assets outside the contract's own
# dataset: the operations-recent contract covers only net-grid-hourly
test_contract_token_other_asset_denies if {
	r := result with input as req("/lakehouse/data/dataset:facis:energy-balance-hourly", contract_token)
	r.allow == false
	contains(r.reason, "does not cover requested asset")
}

# unknown asset id with a contract_type claim -> deny as well (the contract
# cannot vouch for an asset the vocabulary does not know)
test_contract_token_unknown_asset_denies if {
	r := result with input as req("/lakehouse/data/dataset:facis:does-not-exist", contract_token)
	r.allow == false
}
