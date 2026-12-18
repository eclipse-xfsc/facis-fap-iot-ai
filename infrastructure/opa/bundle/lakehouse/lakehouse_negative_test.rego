# SPDX-License-Identifier: Apache-2.0
package facis.lakehouse

# Negative cases of the lakehouse decisions: callers without a known role,
# malformed organisations, and the row predicate that never comes from input.

test_neg_read_no_roles_denied if {
	d := read with input as {"roles": [], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == false
}

test_neg_read_unknown_roles_denied if {
	d := read with input as {"roles": ["offline_access", "default-roles-facis", "data_consumer"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == false
}

test_neg_read_malformed_org_did_denied if {
	d := read with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "org_did": "did:web:x' OR '1'='1"}
	d.allow == false
}

test_neg_rowfilter_malformed_org_did_denied if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "org_did": "not-a-did"}
	d.allow == false
	d.predicate == ""
}

# a predicate in the input is never the predicate of the decision
test_neg_rowfilter_input_predicate_ignored if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "predicate": "1=1"}
	d.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"
}

test_neg_enforce_scientist_restricted_table_denied if {
	d := enforce with input as {"roles": ["data_scientist"], "layer": "silver", "table": "consumer_load", "columns": ["consumer_id"]}
	d.allow == false
	d.columns == []
}

# a column outside the role's allow-list is never granted
test_neg_columns_outside_allow_list_not_granted if {
	d := read with input as {"roles": ["operator"], "layer": "gold", "table": "net_grid_hourly", "columns": ["hour", "cost_eur", "consumption_kw"]}
	d.allow == true
	d.columns == ["hour"]
}

# NEG-AI-049 (closed): asked only for columns the caller is not granted, read
# denies instead of allowing with an empty column list (which the data plane
# would read as no restriction, SELECT *).
test_neg_ai_049_read_only_columns_not_granted_denied if {
	d := read with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "columns": ["consumer_id"]}
	d.allow == false
	contains(d.reason, "do not overlap")
}
