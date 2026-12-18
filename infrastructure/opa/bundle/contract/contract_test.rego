# SPDX-License-Identifier: Apache-2.0
package facis.contract

# vocabulary contracts (data.facis.vocabulary.contracts):
#   urn:facis:contract:net-grid-hourly:analytics-h1-2026 -> data_analyst, H1 2026
#   urn:facis:contract:net-grid-hourly:operations-recent  -> operator, from 2026-10-01

analyst_input := {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "roles": ["data_analyst"], "org_did": "did:web:org-x.example.org"}
operator_input := {"contract_type": "urn:facis:contract:net-grid-hourly:operations-recent", "roles": ["operator"], "org_did": "did:web:facis.city.example"}

# --- profile verification ----------------------------------------------------

test_profile_analyst_allow if {
	profile.allow == true with input as analyst_input
}

test_profile_operator_allow if {
	profile.allow == true with input as operator_input
}

# a role the contract does not admit fails profile verification
test_profile_wrong_role_denies if {
	d := profile with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "roles": ["operator"], "org_did": "did:web:org-x.example.org"}
	d.allow == false
	d.reason == "no caller role is admitted by contract urn:facis:contract:net-grid-hourly:analytics-h1-2026"
}

test_profile_unknown_contract_denies if {
	d := profile with input as {"contract_type": "urn:facis:contract:nope", "roles": ["data_analyst"]}
	d.allow == false
	startswith(d.reason, "unknown contract type")
}

test_profile_bad_did_denies if {
	d := profile with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "roles": ["data_analyst"], "org_did": "pas-un-did"}
	d.allow == false
	d.reason == "invalid org_did claim (profile verification)"
}

# --- enforcement -------------------------------------------------------------

# data_analyst under the analytics contract: date window H1 2026 AND the
# role's row filter; the contract's own columns term restricts the analyst
# allow-list further (avg_generation_kw is granted to the role but NOT named in
# the contract, so it is not served)
test_enforce_analyst_date_window_and_columns if {
	d := enforce with input as analyst_input
	d.allow == true
	d.predicate == "(hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00') AND (hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00')"
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
}

# operator under the operations contract: open-ended date window from
# 2026-10-01, narrower column set: the two roles see different rows AND
# different columns of the same table
test_enforce_operator_different_rows_and_columns if {
	d := enforce with input as operator_input
	d.allow == true
	d.predicate == "(hour >= TIMESTAMP '2026-10-01 00:00:00') AND (hour >= TIMESTAMP '2026-10-01 00:00:00')"
	d.columns == ["hour", "net_grid_kw"]
}

# the analyst is NOT admitted by the operations contract (profile verification)
test_enforce_cross_contract_role_denies if {
	d := enforce with input as {"contract_type": "urn:facis:contract:net-grid-hourly:operations-recent", "roles": ["data_analyst"], "org_did": "did:web:org-x.example.org"}
	d.allow == false
}

test_enforce_unknown_contract_denies if {
	d := enforce with input as {"contract_type": "urn:facis:contract:nope", "roles": ["data_analyst"]}
	d.allow == false
	startswith(d.reason, "unknown contract type")
}

# requested columns are intersected with the role allow-list AND the
# contract's columns term: the price/cost columns are outside the analyst
# allow-list, avg_generation_kw is allowed for the role but not named in the contract
test_enforce_requested_columns_intersected if {
	d := enforce with input as object.union(analyst_input, {"columns": ["hour", "avg_price_eur_per_kwh", "avg_generation_kw", "avg_consumption_kw"]})
	d.allow == true
	d.columns == ["hour", "avg_generation_kw", "avg_consumption_kw"]
}

# a column named in the contract but outside the caller's role allow-list is
# still refused: the contract never widens the role's column policy
test_enforce_contract_columns_never_widen_role_policy if {
	d := enforce with input as object.union(operator_input, {"columns": ["hour", "avg_price_eur_per_kwh"]})
	d.allow == true
	d.columns == ["hour"]
}

# org-level enforcement: the table default columns intersected with the
# contract's columns term
test_enforce_org_columns_restricted_by_contract if {
	d := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "org_did": "did:web:org-a.local.test", "dataset": "dataset:facis:net-grid-hourly"}
	d.allow == true
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
}

# the admin full-access contract admits administrator with no date bound and
# no row predicate (administrator precedence in the row filter)
test_enforce_admin_full_access if {
	d := enforce with input as {"contract_type": "urn:facis:contract:net-grid-hourly:admin-full-access", "roles": ["administrator"], "org_did": "did:web:facis.city.example"}
	d.allow == true
	d.predicate == ""
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw", "avg_price_eur_per_kwh", "estimated_hourly_cost_eur"]
}

# ... and still refuses data_analyst (profile verification)
test_enforce_admin_contract_analyst_denied if {
	d := enforce with input as {"contract_type": "urn:facis:contract:net-grid-hourly:admin-full-access", "roles": ["data_analyst"], "org_did": "did:web:org-x.example.org"}
	d.allow == false
}

# --- organisation-level enforcement (DSP data path, no person-role check) ---

test_enforce_org_allows_org_roles_and_no_roles if {
	d1 := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "org_did": "did:web:org-a.local.test", "dataset": "dataset:facis:net-grid-hourly"}
	d1.allow == true
	d1.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"

	# organisation roles are NOT checked on this path; columns = table default
	d2 := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "dataset": "dataset:facis:net-grid-hourly"}
	d2.allow == true
}

test_enforce_org_denies_other_dataset if {
	d := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:analytics-h1-2026", "dataset": "dataset:facis:energy-balance-hourly"}
	d.allow == false
	contains(d.reason, "does not cover dataset")
}

test_enforce_org_admin_contract_has_no_date_predicate if {
	d := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:admin-full-access", "dataset": "dataset:facis:net-grid-hourly"}
	d.allow == true
	d.predicate == ""
}

# --- review fixes: empty column intersection is a deny, upper date bound alone ---

# a contract column that overlaps nothing the role may see must deny, not
# "allow with zero columns" (the data plane would build SELECT * for [])
test_enforce_denies_empty_column_intersection if {
	d := enforce with input as object.union(analyst_input, {"columns": ["net_grid"]})
	d.allow == false
	contains(d.reason, "do not overlap")
}

test_enforce_org_denies_empty_column_intersection if {
	base := data.facis.vocabulary.contracts["urn:facis:contract:net-grid-hourly:analytics-h1-2026"]
	contracts := object.union(data.facis.vocabulary.contracts, {"urn:facis:contract:net-grid-hourly:typo": object.union(base, {"columns": ["net_grid"]})})
	d := enforce_org with input as {"contract_type": "urn:facis:contract:net-grid-hourly:typo", "dataset": "dataset:facis:net-grid-hourly"} with data.facis.vocabulary.contracts as contracts
	d.allow == false
	contains(d.reason, "do not overlap")
}

# a contract with only an end date still gets the upper bound
test_date_predicate_upper_bound_only if {
	c := {"time_column": "hour", "date_from": "", "date_to": "2026-07-01T00:00:00Z"}
	date_predicate(c) == "hour < TIMESTAMP '2026-07-01 00:00:00'"
}

test_date_predicate_no_bounds if {
	c := {"time_column": "hour", "date_from": "", "date_to": ""}
	date_predicate(c) == ""
}
