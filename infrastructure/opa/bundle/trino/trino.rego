# SPDX-License-Identifier: Apache-2.0
# trino.rego — package trino: the decisions Trino's OPA access control asks for
# (TC-GOV-001, TC-AI-003). It only translates: roles, columns and row predicates are
# decided by facis.lakehouse from data.facis.vocabulary, never here.
# Queries (Trino's own request format, set by opa.policy.*):
#   POST /v1/data/facis/trino/allow             one operation            -> boolean
#   POST /v1/data/facis/trino/batch             filterResources          -> indices to keep
#   POST /v1/data/facis/trino/rowFilters        one table                -> [{"expression": SQL}]
#   POST /v1/data/facis/trino/batchColumnMasks  always [] (a forbidden column is refused, not masked)
#   POST /v1/data/facis/trino/decision          as allow, with the reason (for people)
#
# The caller is Trino's user name, taken from a signed token by Trino:
#   <DID>|<organisation DID>|<role,role>|<purpose,purpose>
# Deployment data: data.facis.lakehouse_config (catalogue, owner, shared tables, legacy
# users) and data.facis.login_config.services (registered services). Without it, or for
# an operation that is not listed below, everything is refused.
package facis.trino

# --- the caller --------------------------------------------------------------

user := input.context.identity.user

config := data.facis.lakehouse_config

write_policy := data.facis.vocabulary.lakehouse.write

# a comma-separated claim: at least one value, all known, none twice
known_values(text, known) := values if {
	values := split(text, ",")
	every v in values { v in known }
	count({v | some v in values}) == count(values)
}

caller := {"did": parts[0], "org": parts[1], "roles": roles, "purposes": purposes} if {
	is_string(user)
	parts := split(user, "|")
	count(parts) == 4
	regex.match(data.facis.vocabulary.holder_did_pattern, parts[0])
	data.facis.common.valid_did(parts[1])
	roles := known_values(parts[2], data.facis.vocabulary.roles)
	purposes := known_values(parts[3], data.facis.vocabulary.purposes)
}

# a DID of this form is a service: never treated as a person, registered or not
is_service if contains(caller.did, ":services:")

service := registration if {
	is_service
	startswith(caller.did, concat("", [caller.org, ":services:"]))
	registration := data.facis.login_config.services[caller.did]
	every r in caller.roles { r in registration.allowed_roles }
	every p in caller.purposes { p in object.get(registration, "purposes", caller.purposes) }
	is_object(object.get(registration, "lakehouse", {}))
}

identified if {
	caller
	not is_service
}

# what the row filters see: a registered service, or a person
default caller_kind := "person"

caller_kind := "service" if service

identified if service

is_owner if {
	identified
	caller.org == config.owner
}

# the tables ("<layer>.<table>") the owner shares with the caller's organisation
shared_tables contains key if {
	identified
	not is_owner
	some key, organisations in config.shared
	caller.org in organisations
}

# A client that still logs in with a password: exact user name, until its expiry date.
legacy := entry if {
	is_string(user)
	not contains(user, "|")
	entry := config.legacy_users[user]
	time.now_ns() < time.parse_rfc3339_ns(entry.expires)
}

admitted if is_owner

admitted if count(shared_tables) > 0

admitted if legacy

# --- what the caller may read ------------------------------------------------

# the register can narrow a service to some layers, never widen
layer_open(_) if not is_service

layer_open(layer) if layer in object.get(object.get(service, "lakehouse", {}), "read", [layer])

roles_on(layer, table) := data.facis.lakehouse.roles_for(layer, table, caller.org, caller.roles) if {
	identified
	config.owner
	not other_service
}

# another organisation's registered service (its connector, its jobs) on a table shared
# with it: its roles, never administrator
roles_on(layer, table) := [r | some r in caller.roles; r != "administrator"] if {
	identified
	config.owner
	other_service
	data.facis.lakehouse.shared_with(layer, table, caller.org)
}

other_service if {
	is_service
	not is_owner
}

# Only plain names: a name such as "net_grid_hourly$files" reaches the data or the
# statistics of a table without its rules.
plain_name(table) if regex.match(`^[a-z0-9_]+$`, table)

governed(t) if {
	t.catalogName == config.catalog
	data.facis.lakehouse.layer_known(t.schemaName)
}

# the decision of facis.lakehouse, with its row predicate and the granted columns
verdict(t, columns) := d if {
	governed(t)
	plain_name(t.tableName)
	layer_open(t.schemaName)
	claims := {
		"roles": roles_on(t.schemaName, t.tableName),
		"org_did": caller.org,
		"layer": t.schemaName,
		"table": t.tableName,
		"columns": columns,
		"purpose": caller.purposes,
		"caller": caller_kind,
	}
	data.facis.lakehouse.purpose_ok(caller.purposes)
	d := data.facis.lakehouse.enforce with input as claims
}

legacy_reads(t) if {
	governed(t)
	plain_name(t.tableName)
	t.schemaName in legacy.read
}

# What Trino's own SHOW and DESCRIBE, the JDBC driver and the Python client read. Trino
# filters their rows with the Filter* operations below.
information_schema := {"columns", "schemata", "tables", "views"}

system_tables := {
	"jdbc": {
		"attributes", "catalogs", "columns", "procedure_columns", "procedures", "pseudo_columns", "schemas",
		"super_tables", "super_types", "table_types", "tables", "types", "udts",
	},
	"metadata": {"catalogs", "table_comments"},
	"runtime": {"queries"},
}

metadata_table(t) if {
	t.catalogName in {"system", config.catalog}
	t.schemaName == "information_schema"
	t.tableName in information_schema
}

metadata_table(t) if {
	t.catalogName == "system"
	t.tableName in system_tables[t.schemaName]
}

# --- what the caller may write -----------------------------------------------
# Registered services of the owner with a writing role, on the layers their
# registration lists: without a list, nothing. People never write.

writing_service if {
	is_owner
	service
	some r in caller.roles
	r in write_policy.roles
}

writes(layer) if {
	writing_service
	layer in service.lakehouse.write
}

writes(layer) if layer in legacy.write

maintains(layer) if {
	writing_service
	layer in service.lakehouse.maintain
}

# "<table>$snapshots" and "<table>$properties", for the maintenance job
maintenance_table(t) if {
	governed(t)
	maintains(t.schemaName)
	[table, kind] := split(t.tableName, "$")
	plain_name(table)
	kind in write_policy.maintenance.metadata_tables
}

# --- operations --------------------------------------------------------------
# permitted(operation, resource): true for what is listed here, and nothing else.

permitted("ExecuteQuery", _) if admitted

# the Stackable operator's stop hook: a worker finishes its queries before it leaves.
# This user can do nothing else; without it, a restart cuts the queries short.
permitted("WriteSystemInformation", _) if user == "graceful-shutdown-user"

permitted(operation, resource) if {
	operation in {"ViewQueryOwnedBy", "FilterViewQueryOwnedBy", "KillQueryOwnedBy"}
	admitted
	resource.user.user == user
}

permitted(operation, resource) if {
	operation in {"AccessCatalog", "FilterCatalogs", "ShowSchemas"}
	admitted
	resource.catalog.name in {"system", config.catalog}
}

permitted(operation, resource) if {
	operation in {"FilterSchemas", "ShowTables"}
	schema_visible(resource.schema)
}

permitted(operation, resource) if {
	operation in {"FilterTables", "ShowColumns"}
	table_visible(resource.table)
}

# one column at a time, when Trino runs without opa.policy.batched-uri
permitted("FilterColumns", resource) if {
	count(resource.table.columns) > 0
	count(visible_columns(resource.table)) == count(resource.table.columns)
}

permitted("SelectFromColumns", resource) if {
	admitted
	metadata_table(resource.table)
}

permitted("SelectFromColumns", resource) if maintenance_table(resource.table)

permitted("SelectFromColumns", resource) if legacy_reads(resource.table)

permitted("SelectFromColumns", resource) if {
	columns := object.get(resource.table, "columns", [])
	d := verdict(resource.table, columns)
	d.allow
	every c in columns { c in d.columns }
}

permitted(operation, resource) if {
	governed(resource.table)
	plain_name(resource.table.tableName)
	writes(resource.table.schemaName)
	operation in write_policy.operations[resource.table.schemaName]
}

permitted("ExecuteTableProcedure", resource) if {
	governed(resource.table)
	plain_name(resource.table.tableName)
	maintains(resource.table.schemaName)

	# Trino sends the name in upper case
	lower(resource.function.functionName) in write_policy.maintenance.procedures
}

permitted("SetTableProperties", resource) if {
	governed(resource.table)
	plain_name(resource.table.tableName)
	maintains(resource.table.schemaName)
	names := object.keys(resource.table.properties)
	count(names) > 0
	every name in names { name in write_policy.maintenance.properties }
}

# the functions of the SQL language only: a connector's table function (Iceberg's
# table_changes) returns rows without the table's rules
permitted("ShowFunctions", resource) if {
	admitted
	resource.schema == {"catalogName": "system", "schemaName": "builtin"}
}

permitted("FilterFunctions", resource) if {
	admitted
	resource.function.catalogName == "system"
	resource.function.schemaName == "builtin"
}

schema_visible(s) if {
	admitted
	s.catalogName in {"system", config.catalog}
	s.schemaName == "information_schema"
}

schema_visible(s) if {
	admitted
	s.catalogName == "system"
	system_tables[s.schemaName]
}

schema_visible(s) if {
	is_owner
	governed(s)
	layer_open(s.schemaName)
	data.facis.lakehouse.role_allowed_on(s.schemaName, caller.roles)
}

schema_visible(s) if {
	governed(s)
	some key in shared_tables
	[layer, table] := split(key, ".")
	layer == s.schemaName
	verdict({"catalogName": s.catalogName, "schemaName": layer, "tableName": table}, []).allow
}

schema_visible(s) if {
	governed(s)
	s.schemaName in legacy.read
}

table_visible(t) if {
	admitted
	metadata_table(t)
}

table_visible(t) if legacy_reads(t)

table_visible(t) if verdict(t, []).allow

# the columns of the request the caller may read: the others do not exist for them
visible_columns(t) := {c | some c in t.columns; column_visible(t, c)}

column_visible(t, _) if {
	admitted
	metadata_table(t)
}

column_visible(t, _) if maintenance_table(t)

column_visible(t, _) if legacy_reads(t)

column_visible(t, c) if {
	d := verdict(t, t.columns)
	d.allow
	c in d.columns
}

# --- answers -----------------------------------------------------------------

default allow := false

allow if permitted(input.action.operation, object.get(input.action, "resource", {}))

default batch := []

batch := [i |
	some i, resource in input.action.filterResources
	permitted(input.action.operation, resource)
] if {
	input.action.operation != "FilterColumns"
}

# one table with all its columns: the indices are those of the columns
batch := [i |
	visible := visible_columns(input.action.filterResources[0].table)
	some i, column in input.action.filterResources[0].table.columns
	column in visible
] if {
	input.action.operation == "FilterColumns"
	count(input.action.filterResources) == 1
}

# No filter only where one is known not to apply; no row in every other case.
default rowFilters := [{"expression": "false"}]

rowFilters := [] if {
	unfiltered(input.action.resource.table)
} else := filters if {
	d := verdict(input.action.resource.table, [])
	d.allow
	filters := [{"expression": p} | some p in [d.predicate]; p != ""]
}

unfiltered(t) if {
	admitted
	metadata_table(t)
}

unfiltered(t) if maintenance_table(t)

unfiltered(t) if legacy_reads(t)

# Trino refuses to replace, merge into or optimise a table that has a row filter
unfiltered(t) if {
	governed(t)
	plain_name(t.tableName)
	writes(t.schemaName)
}

default batchColumnMasks := []

decision := {"allow": true, "reason": sprintf("%s permitted", [input.action.operation])} if {
	allow
} else := {"allow": false, "reason": "the user name is not <DID>|<organisation>|<roles>|<purposes>, nor a legacy user before its expiry date"} if {
	not caller
	not legacy
} else := {"allow": false, "reason": "service not registered, or with other roles, purposes or organisation than registered"} if {
	is_service
	not service
} else := {"allow": false, "reason": "the lakehouse belongs to another organisation, which shares no table with this one"} if {
	not admitted
} else := {"allow": false, "reason": reason} if {
	t := input.action.resource.table
	d := verdict(t, object.get(t, "columns", []))
	not d.allow
	reason := d.reason
} else := {"allow": false, "reason": sprintf("%v not permitted on this resource for this caller", [object.get(input, ["action", "operation"], "operation")])}
