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

# no row filter configured -> table policy applies, empty predicate
test_rowfilter_no_config_allows_full_table if {
	d := row_filter with input as {"roles": ["data_analyst"], "layer": "gold", "table": "net_grid_hourly"}
	d.allow == true
	d.predicate == ""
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
