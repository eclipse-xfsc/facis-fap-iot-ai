# SPDX-License-Identifier: Apache-2.0
package facis.contract

# Negative cases of contract enforcement: columns outside the contract, other
# roles, unknown or empty contract types, malformed organisations.

neg_analytics := "urn:facis:contract:net-grid-hourly:analytics-h1-2026"

neg_operations := "urn:facis:contract:net-grid-hourly:operations-recent"

# a column outside the contract is never granted
test_neg_column_outside_contract_not_granted if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": ["data_analyst"], "columns": ["hour", "cost_eur", "consumer_id"]}
	d.allow == true
	d.columns == ["hour"]
}

# the operator contract never grants the analyst's columns
test_neg_operator_contract_other_columns_not_granted if {
	d := enforce with input as {"contract_type": neg_operations, "roles": ["operator"], "columns": ["consumption_kw", "generation_kw", "net_grid_kw"]}
	d.allow == true
	d.columns == ["net_grid_kw"]
}

# the contract's date window is always part of the predicate
test_neg_date_window_always_applied if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": ["data_analyst"]}
	contains(d.predicate, "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'")
}

test_neg_empty_contract_type_denied if {
	d := enforce with input as {"contract_type": "", "roles": ["data_analyst"]}
	d.allow == false
	d.columns == []
}

test_neg_no_contract_type_denied if {
	d := enforce with input as {"roles": ["administrator"]}
	d.allow == false
}

test_neg_no_roles_denied if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": []}
	d.allow == false
	d.predicate == ""
}

test_neg_unknown_roles_denied if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": ["Data_Analyst", "data_consumer"]}
	d.allow == false
}

test_neg_enforce_malformed_org_did_denied if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": ["data_analyst"], "org_did": "did:web:x' OR '1'='1"}
	d.allow == false
	d.predicate == ""
}

test_neg_enforce_org_without_dataset_denied if {
	d := enforce_org with input as {"contract_type": neg_analytics}
	d.allow == false
}

test_neg_enforce_org_unknown_contract_denied if {
	d := enforce_org with input as {"contract_type": "urn:facis:contract:forged", "dataset": "dataset:facis:net-grid-hourly"}
	d.allow == false
}

# known gap NEG-AI-049: asked only for columns outside the contract, enforce
# allows with an empty column list, which the data plane reads as every column.
# This test asserts today's answer, so it fails when the gap closes: then invert
# it (allow == false), drop this comment and remove the gap from cases.yaml.
test_neg_ai_049_only_columns_outside_contract_allowed_with_none if {
	d := enforce with input as {"contract_type": neg_analytics, "roles": ["data_analyst"], "columns": ["consumer_id"]}
	d.allow == true
	d.columns == []
}
