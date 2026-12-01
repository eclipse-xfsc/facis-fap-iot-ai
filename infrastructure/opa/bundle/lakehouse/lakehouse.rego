# lakehouse.rego — package lakehouse: read access to the Trino catalog
# fap-iotai-stackable, layers bronze/silver/gold, per the permissions in
# data.facis.vocabulary. Column restriction: bronze.consumer and
# silver.consumer_load carry consumer-level identifiers, visible only to administrator and data_engineer.
# Operator on gold is limited to the three operator tables.
# Query: POST /v1/data/facis/lakehouse/read
#   {"input": {"roles": [...], "layer": "gold", "table": "streetlight_zone_hourly",
#              "columns": ["zone_id", ...]}}
# Decision object: {"allow": bool, "reason": str}. Deny by default.
package facis.lakehouse

default read := {"allow": false, "reason": "deny by default"}

layer_known(layer) if {
	layer in object.keys(data.facis.vocabulary.catalogue.layers)
}

role_allowed_on(layer, roles) if {
	some r in data.facis.common.effective_roles(roles)
	r in data.facis.vocabulary.catalogue.layers[layer].allowed_roles
}

# operator on gold may only read the three operator tables; an operator
# accompanied by a stronger role is governed by that role (rules are
# mutually exclusive: at most one matches, otherwise the value is undefined
# and the caller treats it as deny)
table_allowed(_, _, roles) if {
	not "operator" in data.facis.common.effective_roles(roles)
}

table_allowed(_, _, roles) if {
	"operator" in data.facis.common.effective_roles(roles)
	not data.facis.common.effective_roles(roles) == ["operator"]
}

table_allowed(layer, table, roles) if {
	data.facis.common.effective_roles(roles) == ["operator"]
	layer == "gold"
	table in data.facis.vocabulary.catalogue.layers.gold.operator_tables
}

# restricted tables (consumer identifiers) need administrator or data_engineer
table_unrestricted(layer, table, roles) if {
	key := sprintf("%s.%s", [layer, table])
	not key in object.keys(data.facis.vocabulary.lakehouse.restricted_tables)
} else if {
	key := sprintf("%s.%s", [layer, table])
	some r in data.facis.common.effective_roles(roles)
	r in data.facis.vocabulary.lakehouse.restricted_tables[key].restricted_to
}

# row level: when the caller carries an org_did claim (row-level identity of the
# rows it may see), it must be a well-formed DID before anything is allowed
did_ok if {
	object.get(input, "org_did", "") == ""
}

did_ok if {
	data.facis.common.valid_did(input.org_did)
}

# on allow, the decision echoes the permitted columns so the caller can project
# exactly those in its query (F7: "allow with the permitted columns")
read := {"allow": true, "reason": sprintf("role may read %s.%s", [input.layer, input.table]), "columns": object.get(input, "columns", [])} if {
	layer_known(input.layer)
	role_allowed_on(input.layer, input.roles)
	table_allowed(input.layer, input.table, input.roles)
	table_unrestricted(input.layer, input.table, input.roles)
	did_ok
} else := {"allow": false, "reason": "invalid org_did claim (row-level identity)"} if {
	object.get(input, "org_did", "") != ""
	not data.facis.common.valid_did(input.org_did)
} else := {"allow": false, "reason": sprintf("unknown layer: %s", [input.layer])} if {
	not layer_known(input.layer)
} else := {"allow": false, "reason": sprintf("no caller role may read layer %s", [input.layer])} if {
	layer_known(input.layer)
	not role_allowed_on(input.layer, input.roles)
} else := {"allow": false, "reason": sprintf("table %s.%s is not in the operator's gold subset", [input.layer, input.table])} if {
	layer_known(input.layer)
	role_allowed_on(input.layer, input.roles)
	not table_allowed(input.layer, input.table, input.roles)
} else := {"allow": false, "reason": sprintf("table %s.%s carries consumer identifiers — administrator/data_engineer only", [input.layer, input.table])}

# --- row level --------------------------------------------------------------
# Query: POST /v1/data/facis/lakehouse/row_filter
#   {"input": {"roles": [...], "org_did": "did:web:...", "layer": "gold",
#              "table": "net_grid_hourly"}}
# Decision object: {"allow": bool, "reason": str, "predicate": str}. Deny by default.
# The predicate is a SQL WHERE fragment taken ONLY from
# data.facis.vocabulary.lakehouse.row_filters — never from the client — and is
# meant to be applied by the data plane (Trino WHERE clause) once this decision
# allows the read (TC-GOV-001 row/column filtering).

default row_filter := {"allow": false, "reason": "deny by default", "predicate": ""}

read_gate := r if {
	r := read with input as {"roles": input.roles, "layer": input.layer, "table": input.table, "columns": object.get(input, "columns", [])}
}

# an org_did claim, when present, must be a well-formed DID before any row
# filter can match (same rule as the read gate's row-level identity check)
row_did_ok if {
	object.get(input, "org_did", "") == ""
}

row_did_ok if {
	data.facis.common.valid_did(input.org_did)
}

row_filter_entries(layer, table) := entries if {
	key := sprintf("%s.%s", [layer, table])
	entries := object.get(data.facis.vocabulary.lakehouse.row_filters, key, [])
}

entry_role_ok(f) if {
	count(object.get(f, "roles", [])) == 0
} else if {
	some r in data.facis.common.effective_roles(input.roles)
	r in object.get(f, "roles", [])
}

entry_org_ok(f) if {
	object.get(f, "org_did", "") == ""
} else if {
	object.get(f, "org_did", "") == object.get(input, "org_did", "")
}

# entries matching this caller's verified claims. More than one match means a
# contradictory configuration: reject it (deny) instead of failing with a
# Rego "multiple outputs" conflict error at eval time.
matching_entries := [f |
	some f in row_filter_entries(input.layer, input.table)
	entry_role_ok(f)
	entry_org_ok(f)
]

# All branches below are mutually exclusive, so exactly one fires (the old
# else-chain let the conflict branch and the no-match branch fire together).
row_filter := {"allow": false, "reason": sprintf("conflicting row-filter entries for %s.%s (%d match this caller) — fix the configuration", [input.layer, input.table, count(matching_entries)]), "predicate": ""} if {
	read_gate.allow
	row_did_ok
	count(matching_entries) > 1
}

row_filter := {"allow": true, "reason": sprintf("row filter on %s.%s", [input.layer, input.table]), "predicate": matching_entries[0].predicate} if {
	read_gate.allow
	row_did_ok
	count(matching_entries) == 1
}

row_filter := {"allow": true, "reason": sprintf("no row filter configured for %s.%s — full table within table policy", [input.layer, input.table]), "predicate": ""} if {
	read_gate.allow
	row_did_ok
	count(row_filter_entries(input.layer, input.table)) == 0
}

row_filter := {"allow": false, "reason": "no row-level filter matches this caller's claims", "predicate": ""} if {
	read_gate.allow
	row_did_ok
	count(row_filter_entries(input.layer, input.table)) > 0
	count(matching_entries) == 0
}

row_filter := {"allow": false, "reason": "invalid org_did claim (row-level identity)", "predicate": ""} if {
	not row_did_ok
}

row_filter := {"allow": false, "reason": read_gate.reason, "predicate": ""} if {
	not read_gate.allow
}
