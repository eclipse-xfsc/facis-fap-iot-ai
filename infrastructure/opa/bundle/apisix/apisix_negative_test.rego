# SPDX-License-Identifier: Apache-2.0
package facis.apisix

# Negative cases of the gateway's decision: every request below is denied.
# The tokens are well-formed but signed with a test key: io.jwt.decode does
# not verify the signature (the openid-connect plugin on the same route did).

neg_token(claims) := io.jwt.encode_sign({"alg": "HS256", "typ": "JWT"}, claims, {"kty": "oct", "k": "dGVzdC1rZXk"})

neg_req(path, authorization) := {"request": {"path": path, "method": "GET", "headers": {"authorization": authorization}}}

neg_asset := "/lakehouse/data/dataset:facis:net-grid-hourly"

neg_analyst := {"roles": ["data_analyst"], "org_did": "did:web:org.example.org"}

neg_denied(path, authorization) if {
	r := result with input as neg_req(path, authorization)
	r.allow == false
	r.predicate == ""
}

test_neg_no_authorization_header_denied if {
	r := result with input as {"request": {"path": neg_asset, "method": "GET", "headers": {}}}
	r.allow == false
}

test_neg_basic_authorization_denied if {
	neg_denied(neg_asset, "Basic dXNlcjpwYXNz")
}

test_neg_bearer_without_token_denied if {
	neg_denied(neg_asset, "Bearer ")
}

test_neg_malformed_token_denied if {
	neg_denied(neg_asset, "Bearer not-a-jwt")
}

test_neg_token_without_roles_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"sub": "x"})]))
}

test_neg_roles_claim_not_a_list_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": "administrator"})]))
}

test_neg_unknown_role_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["superuser", "offline_access"]})]))
}

test_neg_participant_role_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["data_consumer", "data_provider"]})]))
}

test_neg_operator_on_bronze_denied if {
	neg_denied("/lakehouse/data/dataset:facis:modbus-ingest-raw", sprintf("Bearer %s", [neg_token({"roles": ["operator"]})]))
}

test_neg_analyst_on_bronze_denied if {
	neg_denied("/lakehouse/data/dataset:facis:opcua-ingest-raw", sprintf("Bearer %s", [neg_token(neg_analyst)]))
}

test_neg_path_outside_the_route_denied if {
	neg_denied("/lakehouse/other/dataset:facis:net-grid-hourly", sprintf("Bearer %s", [neg_token(neg_analyst)]))
}

test_neg_empty_asset_denied if {
	neg_denied("/lakehouse/data/", sprintf("Bearer %s", [neg_token(neg_analyst)]))
}

test_neg_asset_with_traversal_denied if {
	neg_denied("/lakehouse/data/dataset:facis:net-grid-hourly/../dataset:facis:modbus-ingest-raw", sprintf("Bearer %s", [neg_token(neg_analyst)]))
}

test_neg_malformed_org_did_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["data_analyst"], "org_did": "did:web:x' OR '1'='1"})]))
}

test_neg_org_did_not_a_string_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["data_analyst"], "org_did": ["did:web:org.example.org"]})]))
}

# the row predicate comes from the vocabulary only, never from a claim
test_neg_predicate_claim_ignored if {
	t := neg_token({"roles": ["data_analyst"], "purpose": ["analytics"], "predicate": "1=1", "row_filter": "1=1", "columns": ["consumer_id"]})
	r := result with input as neg_req(neg_asset, sprintf("Bearer %s", [t]))
	r.allow == true
	r.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"
	not "consumer_id" in r.columns
	not "cost_eur" in r.columns
}

test_neg_unknown_contract_type_denied if {
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["data_analyst"], "contract_type": "urn:facis:contract:forged"})]))
}

test_neg_contract_of_another_role_denied if {
	t := neg_token({"roles": ["data_analyst"], "contract_type": "urn:facis:contract:net-grid-hourly:admin-full-access"})
	neg_denied(neg_asset, sprintf("Bearer %s", [t]))
}

# a contract never opens an asset outside its dataset, even for an administrator
test_neg_contract_for_another_asset_denied if {
	t := neg_token({"roles": ["administrator"], "contract_type": "urn:facis:contract:net-grid-hourly:admin-full-access"})
	neg_denied("/lakehouse/data/dataset:facis:modbus-ingest-raw", sprintf("Bearer %s", [t]))
}

# purpose and organisation count like the role (TC-GOV-001)
test_neg_no_reading_purpose_denied if {
	every purpose in [[], ["maintenance"], ["unknown"], "analytics"] {
		neg_denied(neg_asset, sprintf("Bearer %s", [neg_token({"roles": ["administrator"], "purpose": purpose})]))
	}
	contract := {"roles": ["data_analyst"], "contract_type": "urn:facis:contract:net-grid-hourly:analyst-h1-2026"}
	neg_denied(neg_asset, sprintf("Bearer %s", [neg_token(contract)]))
}

neg_owned := {"owner": "did:web:org-x.example.org", "shared": {"gold.net_grid_hourly": ["did:web:org-y.example.org"]}}

neg_answer(org, asset, role) := r if {
	t := neg_token({"roles": [role], "purpose": ["analytics"], "org_did": org})
	req := neg_req(sprintf("/lakehouse/data/dataset:facis:%s", [asset]), sprintf("Bearer %s", [t]))
	r := result with input as req with data.facis.lakehouse_config as neg_owned
}

test_neg_other_organisation_only_on_shared_tables if {
	neg_answer("did:web:org-x.example.org", "weather-hourly", "data_analyst").allow
	neg_answer("did:web:org-y.example.org", "net-grid-hourly", "data_analyst").allow
	not neg_answer("did:web:org-y.example.org", "weather-hourly", "data_analyst").allow
	not neg_answer("did:web:org-y.example.org", "net-grid-hourly", "administrator").allow
	not neg_answer("did:web:org-z.example.org", "net-grid-hourly", "data_analyst").allow
}

test_neg_refusal_names_the_caller if {
	r := result with input as neg_req("/lakehouse/data/dataset:facis:modbus-ingest-raw", sprintf("Bearer %s", [neg_token({"roles": ["data_analyst"], "org_did": "did:web:org.example.org", "purpose": ["analytics"], "email": "a@b.c"})]))
	r.allow == false
	r.caller == {"roles": ["data_analyst"], "org_did": "did:web:org.example.org", "purpose": ["analytics"]}
}
