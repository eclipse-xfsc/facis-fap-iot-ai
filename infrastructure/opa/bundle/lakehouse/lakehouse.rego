# SPDX-License-Identifier: Apache-2.0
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

# --- column level -----------------------------------------------------------
# Query input "columns" is the caller's wish list; the decision returns the
# columns the table's column_policy actually grants this caller (role-specific
# entry wins over the table default; no policy -> the requested columns pass
# through, previous behaviour). The data plane projects exactly the returned
# columns in its SQL SELECT.
column_policy_entry(layer, table) := e if {
	key := sprintf("%s.%s", [layer, table])
	e := object.get(data.facis.vocabulary.lakehouse.column_policy, key, {})
}

role_column_lists(layer, table, roles) := lists if {
	roles_map := object.get(column_policy_entry(layer, table), "roles", {})
	lists := [l |
		some r in data.facis.common.effective_roles(roles)
		l := object.get(roles_map, r, null)
		l != null
	]
}

column_policy_conflict(layer, table, roles) if {
	count(role_column_lists(layer, table, roles)) > 1
}

# the column list granted to this caller, before intersecting the request;
# null when the table has no column policy
granted_columns(layer, table, roles) := cols if {
	lists := role_column_lists(layer, table, roles)
	count(lists) == 1
	cols := lists[0]
} else := cols if {
	count(role_column_lists(layer, table, roles)) == 0
	cols := object.get(column_policy_entry(layer, table), "default", null)
} else := null

allowed_columns(layer, table, roles, requested) := cols if {
	g := granted_columns(layer, table, roles)
	g == null
	cols := requested
} else := cols if {
	g := granted_columns(layer, table, roles)
	g != null
	count(requested) == 0
	cols := g
} else := cols if {
	g := granted_columns(layer, table, roles)
	g != null
	count(requested) > 0
	cols := [c | some c in requested; c in g]
}

# NEG-AI-049: a non-empty wish list that intersects to nothing is empty
empty_requested_intersection(layer, table, roles, requested) if {
	count(requested) > 0
	allowed_columns(layer, table, roles, requested) == []
}

# on allow, the decision returns the permitted columns so the caller can
# project exactly those in its query (F7: "allow with the permitted columns")
read := {"allow": true, "reason": sprintf("role may read %s.%s", [input.layer, input.table]), "columns": allowed_columns(input.layer, input.table, input.roles, object.get(input, "columns", []))} if {
	layer_known(input.layer)
	role_allowed_on(input.layer, input.roles)
	table_allowed(input.layer, input.table, input.roles)
	table_unrestricted(input.layer, input.table, input.roles)
	did_ok
	not column_policy_conflict(input.layer, input.table, input.roles)

	# NEG-AI-049: a non-empty wish list that intersects to nothing is a denial,
	# never an allow with an empty column list (the data plane would read it as
	# no restriction, SELECT *)
	not empty_requested_intersection(input.layer, input.table, input.roles, object.get(input, "columns", []))
} else := {"allow": false, "reason": sprintf("no requested column of %s.%s is granted to this caller (the requested columns do not overlap the granted ones)", [input.layer, input.table])} if {
	# NEG-AI-049: a non-empty wish list that intersects to nothing is a denial,
	# never an allow with an empty column list (the data plane would read it as
	# no restriction, SELECT *)
	count(object.get(input, "columns", [])) > 0
	allowed_columns(input.layer, input.table, input.roles, object.get(input, "columns", [])) == []
} else := {"allow": false, "reason": sprintf("conflicting column-policy entries for %s.%s — fix the configuration", [input.layer, input.table])} if {
	layer_known(input.layer)
	column_policy_conflict(input.layer, input.table, input.roles)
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
	entry_caller_ok(f)
]

# an entry with "callers" applies only to those kinds of caller: "service" is set by
# facis.trino for a registered service, and forced to "person" for the gateway
entry_caller_ok(f) if not "callers" in object.keys(f)

entry_caller_ok(f) if object.get(input, "caller", "person") in f.callers

# administrator takes precedence over any row-filter entry: full table, no
# predicate (and no conflict error when the caller also carries another
# filtered role). This branch must stay before the conflict/match branches.
row_filter := {"allow": true, "reason": sprintf("administrator precedence on %s.%s: no row filter", [input.layer, input.table]), "predicate": ""} if {
	read_gate.allow
	row_did_ok
	"administrator" in data.facis.common.effective_roles(input.roles)
}

# All branches below are mutually exclusive, so exactly one fires (the old
# else-chain let the conflict branch and the no-match branch fire together).
row_filter := {"allow": false, "reason": sprintf("conflicting row-filter entries for %s.%s (%d match this caller) — fix the configuration", [input.layer, input.table, count(matching_entries)]), "predicate": ""} if {
	read_gate.allow
	row_did_ok
	not "administrator" in data.facis.common.effective_roles(input.roles)
	count(matching_entries) > 1
}

row_filter := {"allow": true, "reason": sprintf("row filter on %s.%s", [input.layer, input.table]), "predicate": matching_entries[0].predicate} if {
	read_gate.allow
	row_did_ok
	not "administrator" in data.facis.common.effective_roles(input.roles)
	count(matching_entries) == 1
}

row_filter := {"allow": true, "reason": sprintf("no row filter configured for %s.%s — full table within table policy", [input.layer, input.table]), "predicate": ""} if {
	read_gate.allow
	row_did_ok
	not "administrator" in data.facis.common.effective_roles(input.roles)
	count(row_filter_entries(input.layer, input.table)) == 0
}

row_filter := {"allow": false, "reason": "no row-level filter matches this caller's claims", "predicate": ""} if {
	read_gate.allow
	row_did_ok
	not "administrator" in data.facis.common.effective_roles(input.roles)
	count(row_filter_entries(input.layer, input.table)) > 0
	count(matching_entries) == 0
}

row_filter := {"allow": false, "reason": "invalid org_did claim (row-level identity)", "predicate": ""} if {
	not row_did_ok
}

row_filter := {"allow": false, "reason": read_gate.reason, "predicate": ""} if {
	not read_gate.allow
}

# --- a person or a service with a token ---------------------------------------
# Query: POST /v1/data/facis/lakehouse/request
#   as enforce, plus {"purpose": [...]}: the claims of a verified token.
# For who answers such a caller (the gateway, AI Insight, and facis.trino): on top of
# enforce, a purpose for reading data and the organisation that owns the lakehouse.
# The connector asks enforce itself: there the agreement stands for the organisation.

purpose_ok(purposes) if {
	some p in purposes
	p in data.facis.vocabulary.lakehouse.read_purposes
}

lakehouse_owner := data.facis.lakehouse_config.owner

# the roles that count on a table: all for the owner's own people and services; for
# another organisation's people only on a shared table, and only the read roles, whose
# row filters carry the contracts' windows (data_engineer reads every row). Another
# organisation's registered services: see roles_on in facis.trino. Without a configured
# owner, the lakehouse serves one organisation: the login decides who that is.
shared_read_roles := {"data_analyst", "operator"}

roles_for(_, _, _, roles) := roles if not lakehouse_owner

roles_for(_, _, org, roles) := roles if org == lakehouse_owner

roles_for(layer, table, org, roles) := [r | some r in roles; r in shared_read_roles] if {
	org != lakehouse_owner
	shared_with(layer, table, org)
}

shared_with(layer, table, org) if org in object.get(data.facis.lakehouse_config, "shared", {})[sprintf("%s.%s", [layer, table])]

default request := {"allow": false, "reason": "deny by default", "predicate": "", "columns": []}

request := {"allow": false, "reason": "no purpose for reading lakehouse data", "predicate": "", "columns": []} if {
	not purpose_ok(object.get(input, "purpose", []))
} else := {"allow": false, "reason": sprintf("%s.%s is not shared with the caller's organisation", [input.layer, input.table]), "predicate": "", "columns": []} if {
	not roles_for(input.layer, input.table, object.get(input, "org_did", ""), input.roles)
} else := d if {
	d := enforce with input as object.union(input, {"roles": roles_for(input.layer, input.table, object.get(input, "org_did", ""), input.roles), "caller": "person"})
}

# --- combined enforcement ---------------------------------------------------
# Query: POST /v1/data/facis/lakehouse/enforce
#   {"input": {"roles": [...], "org_did": "did:web:...", "layer": "gold",
#              "table": "net_grid_hourly", "columns": [...]}}
# One decision carrying the table/column verdict AND the row predicate, for
# callers that enforce in a single round trip (the DSP data plane applies the
# returned predicate in its SQL WHERE and projects the returned columns).

default enforce := {"allow": false, "reason": "deny by default", "predicate": "", "columns": []}

enforce := {"allow": true, "reason": sprintf("enforced read of %s.%s", [input.layer, input.table]), "predicate": f.predicate, "columns": r.columns} if {
	r := read
	f := row_filter
	r.allow
	f.allow
} else := {"allow": false, "reason": r.reason, "predicate": "", "columns": []} if {
	r := read
	not r.allow
} else := {"allow": false, "reason": f.reason, "predicate": "", "columns": []} if {
	f := row_filter
	not f.allow
}
