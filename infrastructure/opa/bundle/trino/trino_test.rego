# SPDX-License-Identifier: Apache-2.0
package facis.trino

org_x := "did:web:org-x.facis.cloud"

org_y := "did:web:org-y.facis.cloud"

lake := "fap-iotai-stackable"

registered(role, lakehouse) := object.union({"allowed_roles": [role], "purposes": ["operations"]}, lakehouse)

services := {
	"did:web:org-x.facis.cloud:services:nifi": registered("data_engineer", {"lakehouse": {"read": ["bronze"], "write": ["bronze"]}}),
	"did:web:org-x.facis.cloud:services:jobs": registered("data_engineer", {"lakehouse": {"write": ["silver", "gold"], "maintain": ["bronze", "silver", "gold"]}}),
	"did:web:org-x.facis.cloud:services:insight": registered("data_engineer", {"lakehouse": {"read": ["gold"]}}),
	"did:web:org-x.facis.cloud:services:plain": registered("data_engineer", {}),
	"did:web:org-x.facis.cloud:services:analyst": registered("data_analyst", {"lakehouse": {"write": ["gold"], "maintain": ["gold"]}}),
	"did:web:org-x.facis.cloud:services:broken": registered("data_engineer", {"lakehouse": "gold"}),
	"did:web:org-y.facis.cloud:services:connector": registered("data_engineer", {"lakehouse": {"write": ["gold"], "maintain": ["gold"]}}),
}

lakehouse_data := {
	"catalog": lake,
	"owner": org_x,
	"shared": {"gold.net_grid_hourly": [org_y]},
	"legacy_users": {
		"old-client": {"expires": "2027-01-31T00:00:00Z", "read": ["gold"]},
		"old-writer": {"expires": "2027-01-31T00:00:00Z", "read": ["bronze"], "write": ["bronze"]},
		"no-date": {"read": ["gold"]},
		"bad-date": {"expires": "soon", "read": ["gold"]},
		"a|b": {"expires": "2027-01-31T00:00:00Z", "read": ["gold"]},
	},
}

now := time.parse_rfc3339_ns("2026-12-21T12:00:00Z")

wallet := "did:jwk:eyJrdHkiOiJFQyJ9"

person(org, roles) := sprintf("%s|%s|%s|analytics", [wallet, org, roles])

svc(org, name) := sprintf("%s:services:%s|%s|data_engineer|operations", [org, name, org])

analyst := person(org_x, "data_analyst")

engineer := person(org_x, "data_engineer")

admin := person(org_x, "administrator")

nifi := svc(org_x, "nifi")

jobs := svc(org_x, "jobs")

connector_y := svc(org_y, "connector")

context(who) := {"identity": {"user": who, "groups": []}, "queryId": "q", "softwareStack": {"trinoVersion": "477"}}

ask_at(who, operation, resource, at) := d if {
	d := decision with input as {"context": context(who), "action": {"operation": operation, "resource": resource}}
		with data.facis.lakehouse_config as lakehouse_data
		with data.facis.login_config as {"services": services}
		with time.now_ns as at
}

ask(who, operation, resource) := ask_at(who, operation, resource, now).allow

keep(who, operation, resources) := r if {
	r := batch with input as {"context": context(who), "action": {"operation": operation, "filterResources": resources}}
		with data.facis.lakehouse_config as lakehouse_data
		with data.facis.login_config as {"services": services}
		with time.now_ns as now
}

rows(who, t) := r if {
	r := rowFilters with input as {"context": context(who), "action": {"operation": "GetRowFilters", "resource": t}}
		with data.facis.lakehouse_config as lakehouse_data
		with data.facis.login_config as {"services": services}
		with time.now_ns as now
}

table(schema, name) := {"table": {"catalogName": lake, "schemaName": schema, "tableName": name}}

cols(schema, name, columns) := {"table": object.union(table(schema, name).table, {"columns": columns})}

sys(schema, name) := {"table": {"catalogName": "system", "schemaName": schema, "tableName": name, "columns": ["c"]}}

grid := cols("gold", "net_grid_hourly", ["hour", "net_grid_kw"])

grid_all := cols("gold", "net_grid_hourly", ["hour", "avg_consumption_kw", "estimated_hourly_cost_eur"])

no_rows := [{"expression": "false"}]

# --- people ---

test_analyst_granted_columns if ask(analyst, "SelectFromColumns", grid)

test_analyst_forbidden_column if not ask(analyst, "SelectFromColumns", grid_all)

test_analyst_count_star if ask(analyst, "SelectFromColumns", cols("gold", "net_grid_hourly", []))

test_analyst_select_star_columns if keep(analyst, "FilterColumns", [grid_all]) == [0, 1]

test_analyst_unknown_table_has_no_columns if keep(analyst, "FilterColumns", [cols("silver", "weather", ["a"])]) == []

test_filter_columns_one_by_one if {
	ask(analyst, "FilterColumns", cols("gold", "net_grid_hourly", ["hour"]))
	not ask(analyst, "FilterColumns", cols("gold", "net_grid_hourly", ["estimated_hourly_cost_eur"]))
}

test_analyst_row_filter if {
	rows(analyst, table("gold", "net_grid_hourly")) == [{"expression": "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'"}]
}

test_analyst_no_row_filter_on_open_table if rows(analyst, table("gold", "weather_hourly")) == []

test_analyst_layers if {
	not ask(analyst, "SelectFromColumns", cols("silver", "weather", ["a"]))
	not ask(analyst, "SelectFromColumns", cols("bronze", "weather", ["a"]))
	rows(analyst, table("silver", "weather")) == no_rows
}

test_analyst_metadata if {
	keep(analyst, "FilterTables", [table("gold", "net_grid_hourly"), table("silver", "weather"), table("bronze", "x")]) == [0]
	schemas := [{"schema": {"catalogName": lake, "schemaName": s}} | some s in ["bronze", "gold", "silver", "information_schema"]]
	keep(analyst, "FilterSchemas", schemas) == [1, 3]
	keep(analyst, "FilterCatalogs", [{"catalog": {"name": n}} | some n in [lake, "system", "other"]]) == [0, 1]
	ask(analyst, "SelectFromColumns", {"table": object.union(table("information_schema", "columns").table, {"columns": ["c"]})})
	ask(analyst, "SelectFromColumns", sys("jdbc", "tables"))
	not ask(analyst, "SelectFromColumns", sys("runtime", "nodes"))
	not ask(analyst, "SelectFromColumns", sys("metadata", "materialized_views"))
}

# data_engineer reads every row only as a registered service, never as a person
test_engineer_service_all_rows if rows(svc(org_x, "insight"), table("gold", "net_grid_hourly")) == []

test_engineer_person_no_rows if rows(engineer, table("gold", "net_grid_hourly")) == no_rows

test_administrator_all_rows if {
	ask(admin, "SelectFromColumns", grid_all)
	rows(admin, table("gold", "net_grid_hourly")) == []
}

# data_scientist (AI Insight people) reads the full table, within the column policy
test_scientist_all_rows if rows(person(org_x, "data_scientist"), table("gold", "net_grid_hourly")) == []

test_people_never_write if {
	every who in [admin, engineer, person(org_x, "administrator,data_engineer")] {
		every operation in ["InsertIntoTable", "CreateTable", "DropView", "DeleteFromTable", "SetTableProperties"] {
			not ask(who, operation, table("gold", "weather_hourly"))
		}
	}
}

test_hidden_table_names if {
	every name in ["net_grid_hourly$files", "net_grid_hourly$partitions", "net_grid_hourly$data", "net_grid_hourly$snapshots", "net_grid_hourly@1", "NET_GRID_HOURLY"] {
		not ask(analyst, "SelectFromColumns", cols("gold", name, ["hour"]))
		rows(analyst, table("gold", name)) == no_rows
	}
}

test_other_catalogue if {
	not ask(admin, "SelectFromColumns", {"table": {"catalogName": "other", "schemaName": "gold", "tableName": "weather_hourly", "columns": ["a"]}})
}

# --- user names ---

test_malformed_names_refused if {
	every who in [
		"",
		"admin",
		"|||",
		wallet,
		sprintf("%s|%s|data_analyst", [wallet, org_x]),
		sprintf("%s|%s|data_analyst|analytics|x", [wallet, org_x]),
		sprintf("%s|%s||analytics", [wallet, org_x]),
		sprintf("%s|%s|data_analyst|", [wallet, org_x]),
		sprintf("%s|%s|data_analyst,|analytics", [wallet, org_x]),
		sprintf("%s|%s|data_analyst,root|analytics", [wallet, org_x]),
		sprintf("%s|%s|data_analyst,data_analyst|analytics", [wallet, org_x]),
		sprintf("%s|%s| data_analyst|analytics", [wallet, org_x]),
		sprintf("%s|%s|data_analyst|anything", [wallet, org_x]),
		sprintf("not-a-did|%s|data_analyst|analytics", [org_x]),
		sprintf("%s|not-a-did|data_analyst|analytics", [wallet]),
		sprintf("%s\n|%s|data_analyst|analytics", [wallet, org_x]),
		sprintf("%s'|%s|data_analyst|analytics", [wallet, org_x]),
	] {
		not ask(who, "ExecuteQuery", {})
		not ask(who, "SelectFromColumns", grid)
		rows(who, table("gold", "net_grid_hourly")) == no_rows
	}
}

test_name_that_is_not_text if {
	every who in [null, 1, ["a"], {"a": "b"}] {
		not ask(who, "ExecuteQuery", {})
	}
}

test_organisation_without_share_refused if {
	who := person("did:web:org-z.facis.cloud", "administrator")
	not ask(who, "ExecuteQuery", {})
	not ask(who, "SelectFromColumns", sys("jdbc", "tables"))
}

# --- services ---

test_nifi_only_inserts_into_bronze if {
	ask(nifi, "InsertIntoTable", table("bronze", "energy_meter"))
	not ask(nifi, "InsertIntoTable", table("gold", "net_grid_hourly"))
	not ask(nifi, "CreateTable", table("bronze", "energy_meter"))
	not ask(nifi, "DropTable", table("bronze", "energy_meter"))
	not ask(nifi, "DeleteFromTable", table("bronze", "energy_meter"))
	not ask(nifi, "SelectFromColumns", grid)
}

test_jobs_write_silver_and_gold if {
	every operation in ["CreateTable", "InsertIntoTable", "ShowCreateTable"] {
		ask(jobs, operation, table("silver", "weather"))
		ask(jobs, operation, table("gold", "net_grid_hourly"))
		not ask(jobs, operation, table("bronze", "weather"))
	}
	ask(jobs, "DropView", table("gold", "weather_hourly"))
	not ask(jobs, "DropTable", table("gold", "weather_hourly"))
	rows(jobs, table("gold", "net_grid_hourly")) == []
}

procedure(schema, name) := object.union(table(schema, "weather"), {"function": {"functionName": name}})

properties(names) := {"table": object.union(table("bronze", "weather").table, {"properties": {n: "x" | some n in names}})}

test_jobs_maintain if {
	every name in ["EXPIRE_SNAPSHOTS", "OPTIMIZE", "OPTIMIZE_MANIFESTS", "optimize"] { ask(jobs, "ExecuteTableProcedure", procedure("bronze", name)) }
	not ask(jobs, "ExecuteTableProcedure", procedure("bronze", "ROLLBACK_TO_SNAPSHOT"))
	not ask(nifi, "ExecuteTableProcedure", procedure("bronze", "OPTIMIZE"))
	ask(jobs, "SetTableProperties", properties(["extra_properties"]))
	not ask(jobs, "SetTableProperties", properties(["extra_properties", "location"]))
	not ask(jobs, "SetTableProperties", properties([]))
	ask(jobs, "SelectFromColumns", cols("bronze", "weather$snapshots", ["snapshot_id"]))
	rows(jobs, table("bronze", "weather$snapshots")) == []
	not ask(jobs, "SelectFromColumns", cols("bronze", "weather$files", ["a"]))
	not ask(nifi, "SelectFromColumns", cols("bronze", "weather$snapshots", ["snapshot_id"]))
}

test_register_narrows if {
	insight := svc(org_x, "insight")
	ask(insight, "SelectFromColumns", grid_all)
	rows(insight, table("gold", "net_grid_hourly")) == []
	not ask(insight, "SelectFromColumns", cols("silver", "weather", ["a"]))
	not ask(insight, "InsertIntoTable", table("gold", "weather_hourly"))
}

test_service_without_list_never_writes if {
	ask(svc(org_x, "plain"), "SelectFromColumns", cols("silver", "weather", ["a"]))
	not ask(svc(org_x, "plain"), "InsertIntoTable", table("bronze", "weather"))
}

test_register_does_not_widen_a_role if {
	who := sprintf("%s:services:analyst|%s|data_analyst|operations", [org_x, org_x])
	ask(who, "SelectFromColumns", grid)
	not ask(who, "InsertIntoTable", table("gold", "weather_hourly"))
	not ask(who, "ExecuteTableProcedure", procedure("gold", "optimize"))
}

test_services_not_as_registered_refused if {
	every who in [
		svc(org_x, "unknown"),
		svc(org_x, "broken"),
		svc(org_x, ""),
		sprintf("%s:services:nifi|%s|administrator|operations", [org_x, org_x]),
		sprintf("%s:services:nifi|%s|data_engineer|research", [org_x, org_x]),
		sprintf("%s:services:connector|%s|data_engineer|operations", [org_y, org_x]),
		sprintf("%s:services:nifi|%s|data_engineer|operations", [org_x, org_y]),
	] {
		not ask(who, "ExecuteQuery", {})
		not ask(who, "SelectFromColumns", grid)
	}
}

# --- the other organisation ---

test_other_organisation_reads_shared_only if {
	ask(connector_y, "SelectFromColumns", grid_all)
	rows(connector_y, table("gold", "net_grid_hourly")) == []
	not ask(connector_y, "SelectFromColumns", cols("gold", "weather_hourly", ["hour"]))
	rows(connector_y, table("gold", "weather_hourly")) == no_rows
	keep(connector_y, "FilterTables", [table("gold", "weather_hourly"), table("gold", "net_grid_hourly")]) == [1]
	keep(connector_y, "FilterSchemas", [{"schema": {"catalogName": lake, "schemaName": s}} | some s in ["bronze", "gold"]]) == [1]
}

test_other_organisation_never_writes if {
	not ask(connector_y, "InsertIntoTable", table("gold", "net_grid_hourly"))
	not ask(connector_y, "ExecuteTableProcedure", object.union(table("gold", "net_grid_hourly"), {"function": {"functionName": "optimize"}}))
}

test_other_organisation_administrator_refused if {
	who := person(org_y, "administrator")
	not ask(who, "SelectFromColumns", grid)
	rows(who, table("gold", "net_grid_hourly")) == no_rows
}

test_other_organisation_administrator_and_analyst_is_an_analyst if {
	who := person(org_y, "administrator,data_analyst")
	ask(who, "SelectFromColumns", grid)
	not ask(who, "SelectFromColumns", grid_all)
	count(rows(who, table("gold", "net_grid_hourly"))) == 1
	rows(who, table("gold", "net_grid_hourly")) != no_rows
}

# --- queries, impersonation, everything else ---

test_queries if {
	own := {"user": {"user": analyst, "groups": []}}
	every operation in ["ViewQueryOwnedBy", "KillQueryOwnedBy"] {
		ask(analyst, operation, own)
		not ask(admin, operation, own)
	}
	keep(analyst, "FilterViewQueryOwnedBy", [{"user": {"user": admin}}, own]) == [1]
}

test_impersonation_refused if {
	not ask(admin, "ImpersonateUser", {"user": {"user": jobs}})
	not ask("old-client", "ImpersonateUser", {"user": {"user": admin}})
}

test_unlisted_operations_refused if {
	every operation in [
		"", "SomethingNew", "CreateSchema", "DropSchema", "CreateCatalog", "DropTable", "RenameTable", "TruncateTable", "UpdateTableColumns",
		"CreateView", "CreateViewWithSelectFromColumns", "CreateMaterializedView", "SetSystemSessionProperty", "SetCatalogSessionProperty",
		"ReadSystemInformation", "WriteSystemInformation", "ExecuteProcedure", "ExecuteFunction", "CreateFunction", "SetTableAuthorization",
	] {
		every who in [admin, jobs, "old-writer"] {
			not ask(who, operation, table("gold", "weather_hourly"))
			keep(who, operation, [table("gold", "weather_hourly")]) == []
		}
	}
}

# --- legacy users ---

test_legacy_inside_its_list if {
	ask("old-client", "SelectFromColumns", grid_all)
	rows("old-client", table("gold", "net_grid_hourly")) == []
	not ask("old-client", "SelectFromColumns", cols("silver", "weather", ["a"]))
	rows("old-client", table("silver", "weather")) == no_rows
	not ask("old-client", "InsertIntoTable", table("gold", "weather_hourly"))
	not ask("old-client", "SelectFromColumns", cols("gold", "weather_hourly$files", ["a"]))
}

test_legacy_writer if {
	ask("old-writer", "InsertIntoTable", table("bronze", "weather"))
	not ask("old-writer", "InsertIntoTable", table("silver", "weather"))
}

test_legacy_after_expiry if {
	ask_at("old-client", "ExecuteQuery", {}, time.parse_rfc3339_ns("2027-01-30T23:59:59Z")).allow
	not ask_at("old-client", "ExecuteQuery", {}, time.parse_rfc3339_ns("2027-01-31T00:00:00Z")).allow
	not ask_at("old-client", "SelectFromColumns", grid, time.parse_rfc3339_ns("2027-01-31T00:00:00Z")).allow
}

test_legacy_without_valid_date_or_with_separator if {
	every who in ["no-date", "bad-date", "a|b", "OLD-CLIENT"] { not ask(who, "ExecuteQuery", {}) }
}

# --- no data, no input ---

test_refused_without_deployment_data if {
	d := decision with input as {"context": context(admin), "action": {"operation": "ExecuteQuery"}}
	d.allow == false
}

test_empty_input_refused if {
	allow == false with input as {}
	batch == [] with input as {}
	rowFilters == no_rows with input as {}
	batchColumnMasks == [] with input as {}
	decision.allow == false with input as {}
}

test_graceful_shutdown_of_a_worker_and_nothing_else if {
	stop := "graceful-shutdown-user"
	ask(stop, "WriteSystemInformation", {})
	not ask(stop, "ReadSystemInformation", {})
	not ask(stop, "ExecuteQuery", {})
	not ask(stop, "SelectFromColumns", table("gold", "weather_hourly"))
	not ask(admin, "WriteSystemInformation", {})
	not ask(jobs, "WriteSystemInformation", {})
}

weather_read(u) := {
	"context": {"identity": {"user": u, "groups": []}},
	"action": {"operation": "SelectFromColumns", "resource": {"table": {"catalogName": lake, "schemaName": "gold", "tableName": "weather_hourly", "columns": ["hour"]}}},
}

# a person or a service whose only purpose is not one for reading data gets no table
test_no_reading_purpose_no_data if {
	allow with input as weather_read(admin) with data.facis.lakehouse_config as lakehouse_data
	not allow with input as weather_read(replace(admin, "|analytics", "|maintenance")) with data.facis.lakehouse_config as lakehouse_data
}
