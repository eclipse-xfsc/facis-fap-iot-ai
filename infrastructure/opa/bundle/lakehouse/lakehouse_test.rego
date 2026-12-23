# SPDX-License-Identifier: Apache-2.0
package facis.lakehouse

# vocabulary: bronze = administrator + data_engineer
test_bronze_engineer_allow if {
	read.allow == true with input as {"roles": ["data_engineer"], "layer": "bronze", "table": "consumer", "columns": ["ts"]}
}

test_bronze_analyst_deny if {
	read.allow == false with input as {"roles": ["data_analyst"], "layer": "bronze", "table": "events", "columns": ["ts"]}
}

# vocabulary: silver = administrator, data_engineer, data_scientist
test_silver_scientist_allow if {
	read.allow == true with input as {"roles": ["data_scientist"], "layer": "silver", "table": "net_grid_hourly", "columns": ["ts"]}
}

test_silver_operator_deny if {
	read.allow == false with input as {"roles": ["operator"], "layer": "silver", "table": "net_grid_hourly", "columns": ["ts"]}
}

# vocabulary: gold = administrator, data_engineer, data_scientist, data_analyst + operator (3 tables)
test_gold_operator_table_allow if {
	read.allow == true with input as {"roles": ["operator"], "layer": "gold", "table": "streetlight_zone_hourly", "columns": ["zone_id"]}
}

test_gold_operator_other_table_deny if {
	read.allow == false with input as {"roles": ["operator"], "layer": "gold", "table": "consumer_insights", "columns": ["c"]}
}

test_gold_engineer_allow if {
	read.allow == true with input as {"roles": ["data_engineer"], "layer": "gold", "table": "anomaly_candidates", "columns": ["c"]}
}

# column restriction: bronze.consumer / silver.consumer_load = admin+engineer only
test_consumer_load_scientist_deny if {
	read.allow == false with input as {"roles": ["data_scientist"], "layer": "silver", "table": "consumer_load", "columns": ["load_kw"]}
}

test_consumer_load_admin_allow if {
	read.allow == true with input as {"roles": ["administrator"], "layer": "silver", "table": "consumer_load", "columns": ["load_kw", "consumer_id"]}
}

test_unknown_layer_deny if {
	read.allow == false with input as {"roles": ["administrator"], "layer": "platinum", "table": "t", "columns": []}
}

# --- row level --------------------------------------------------------------

# no row filter configured (gold.weather_hourly) -> table policy applies, empty predicate
test_rowfilter_no_config_allows_full_table if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "weather_hourly"}
	d.allow == true
	d.predicate == ""
}

# gold.net_grid_hourly has role-scoped DATE windows configured (TC-GOV-001):
# data_analyst gets H1 2026, operator gets from 2026-10-01, anyone else denied
test_rowfilter_analyst_date_window if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"
}

test_rowfilter_operator_recent_window if {
	d := row_filter with input as {"roles": ["operator"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == "hour >= TIMESTAMP '2026-10-01 00:00:00'"
}

# data_scientist is an AI Insight role (ai_insight.allowed_roles): its row
# filter entry carries an empty predicate, i.e. the full table within the
# column policy — AI Insight must answer 200 for it (docs/demo-scenario-d.md)
test_rowfilter_data_scientist_full_table_allowed if {
	d := row_filter with input as {"roles": ["data_scientist"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == ""
}

test_rowfilter_unlisted_role_denies if {
	d := row_filter with input as {"roles": ["data_engineer"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == false
	d.reason == "no row-level filter matches this caller's claims"
}

# --- column policy ------------------------------------------------------------

# gold.net_grid_hourly has a column policy: the analyst allow-list hides
# avg_price_eur_per_kwh/estimated_hourly_cost_eur; operator gets an even narrower list
test_columns_analyst_allow_list if {
	d := read with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "columns": []}
	d.allow == true
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
}

test_columns_operator_narrower_list if {
	d := read with input as {"roles": ["operator"], "layer": "gold", "table": "net_grid_hourly", "columns": []}
	d.allow == true
	d.columns == ["hour", "net_grid_kw"]
}

# requested columns are intersected with the granted list
test_columns_requested_intersected if {
	d := read with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly", "columns": ["hour", "avg_price_eur_per_kwh"]}
	d.allow == true
	d.columns == ["hour"]
}

# a table without column policy passes the requested columns through
test_columns_no_policy_echoes_request if {
	d := read with input as {"roles": ["data_analyst"], "layer": "gold", "table": "weather_hourly", "columns": ["hour", "temp_c"]}
	d.allow == true
	d.columns == ["hour", "temp_c"]
}

# --- combined enforcement -----------------------------------------------------

test_enforce_combines_read_and_row_filter if {
	d := enforce with input as {"roles": ["data_analyst"], "org_did": "did:web:org-x.example.org", "layer": "gold", "table": "net_grid_hourly", "columns": []}
	d.allow == true
	d.predicate == "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
}

test_enforce_denies_when_row_filter_denies if {
	d := enforce with input as {"roles": ["data_engineer"], "layer": "gold", "table": "net_grid_hourly", "columns": []}
	d.allow == false
}

# a configured row filter matching the caller's role returns its predicate
test_rowfilter_matching_role_returns_predicate if {
	filters := {"gold.net_grid_hourly": [{"roles": ["data_analyst"], "predicate": "zone_id IN ('north','south')"}]}
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly"}
		with data.facis.vocabulary.lakehouse.row_filters as filters
	d.allow == true
	d.predicate == "zone_id IN ('north','south')"
}

# a configured row filter for ANOTHER role denies this caller (fail closed)
test_rowfilter_other_role_denies if {
	filters := {"gold.net_grid_hourly": [{"roles": ["operator"], "predicate": "true"}]}
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly"}
		with data.facis.vocabulary.lakehouse.row_filters as filters
	d.allow == false
	d.reason == "no row-level filter matches this caller's claims"
}

# org_did scoping: entry pinned to an org only matches that org
test_rowfilter_org_mismatch_denies if {
	filters := {"gold.net_grid_hourly": [{"roles": [], "org_did": "did:web:org-x.example.org", "predicate": "true"}]}
	d := row_filter with input as {"roles": ["data_analyst"], "org_did": "did:web:org-y.example.org", "layer": "gold", "table": "net_grid_hourly"}
		with data.facis.vocabulary.lakehouse.row_filters as filters
	d.allow == false
}

test_rowfilter_org_match_allows if {
	filters := {"gold.net_grid_hourly": [{"roles": [], "org_did": "did:web:org-x.example.org", "predicate": "zone_id = 'north'"}]}
	d := row_filter with input as {"roles": ["data_analyst"], "org_did": "did:web:org-x.example.org", "layer": "gold", "table": "net_grid_hourly"}
		with data.facis.vocabulary.lakehouse.row_filters as filters
	d.allow == true
	d.predicate == "zone_id = 'north'"
}

# a malformed org_did claim denies even when the table read would pass
test_rowfilter_bad_did_denies if {
	d := row_filter with input as {"roles": ["administrator"], "org_did": "pas-un-did", "layer": "gold", "table": "net_grid_hourly"}
	d.allow == false
	d.reason == "invalid org_did claim (row-level identity)"
}

# two entries matching the same caller = contradictory configuration -> deny
# (and no Rego "multiple outputs" conflict error at eval time)
test_rowfilter_conflicting_entries_deny if {
	filters := {"gold.net_grid_hourly": [
		{"roles": ["data_analyst"], "predicate": "zone_id = 'north'"},
		{"roles": ["data_analyst"], "org_did": "did:web:org-x.example.org", "predicate": "zone_id = 'south'"},
	]}
	d := row_filter with input as {"roles": ["data_analyst"], "org_did": "did:web:org-x.example.org", "layer": "gold", "table": "net_grid_hourly"}
		with data.facis.vocabulary.lakehouse.row_filters as filters
	d.allow == false
	startswith(d.reason, "conflicting row-filter entries")
}

# row filter never overrides a table-level deny (bronze is not for analysts)
test_rowfilter_table_deny_still_denies if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "bronze", "table": "consumer"}
	d.allow == false
}

# administrator takes precedence over row-filter entries: no predicate (all
# rows), and the column default list (including cost_eur): the unfiltered
# contrast for the demo
test_rowfilter_admin_full_access if {
	d := row_filter with input as {"roles": ["administrator"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == ""
	contains(d.reason, "administrator precedence")
}

# administrator + data_analyst: precedence, not a conflict error
test_rowfilter_admin_plus_analyst_no_conflict if {
	d := row_filter with input as {"roles": ["administrator", "data_analyst"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == ""
}

test_columns_admin_gets_default_list if {
	d := read with input as {"roles": ["administrator"], "layer": "gold", "table": "net_grid_hourly", "columns": []}
	d.allow == true
	d.columns == ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw", "avg_price_eur_per_kwh", "estimated_hourly_cost_eur"]
}
