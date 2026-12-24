#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""The checks of run.sh against a running Trino.

    check.py seed  URL    creates schemas, bronze and silver tables, gold views
    check.py check URL    every statement below, with the expected answer

The statements of the lakehouse jobs are not copied: the modules of
infrastructure/lakehouse run with a connection that sends their SQL here.
Only the storage address differs (local files instead of S3).
"""

from __future__ import annotations

import json
import logging
import sys
import time
import types
import urllib.error
import urllib.request
from pathlib import Path

for missing in ("requests", "tabulate", "trino"):  # imported by the jobs, not used here
    sys.modules.setdefault(missing, types.ModuleType(missing))
sys.modules["tabulate"].tabulate = str
sys.modules["trino"].dbapi = types.SimpleNamespace(Connection=object)
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lakehouse"))
import maintain_lakehouse  # noqa: E402
import materialize_gold  # noqa: E402
import materialize_silver  # noqa: E402
import setup_lakehouse  # noqa: E402

CATALOG = "fap-iotai-stackable"
MODE, URL = sys.argv[1], sys.argv[2]
X, Y = "did:web:org-x.facis.cloud", "did:web:org-y.facis.cloud"
WALLET = "did:jwk:eyJrdHkiOiJFQyJ9"


def person(org: str, roles: str, purposes: str = "analytics") -> str:
    return f"{WALLET}|{org}|{roles}|{purposes}"


def service(org: str, name: str, role: str = "data_engineer", purpose: str = "operations") -> str:
    return f"{org}:services:{name}|{org}|{role}|{purpose}"


ANALYST, ADMIN = person(X, "data_analyst"), person(X, "administrator")
NIFI, JOBS = service(X, "nifi"), service(X, "lakehouse-jobs")
INSIGHT = service(X, "ai-insight", purpose="ai_insight")
SUPERSET = service(X, "superset", "data_analyst", "analytics")
CONNECTOR_X = service(X, "dsp-connector", purpose="analytics")
CONNECTOR_Y = service(Y, "dsp-connector", purpose="analytics")


class Refused(Exception):
    pass


class Client:
    """Trino's client protocol: one user, header login."""

    def __init__(self, user: str, acting_as: str | None = None) -> None:
        self.headers = {"X-Trino-User": acting_as or user, "X-Trino-Original-User": user, "X-Trino-Catalog": CATALOG,
                        "X-Trino-Schema": "gold", "X-Trino-Client-Capabilities": "SESSION_AUTHORIZATION"}

    def _call(self, url: str, body: bytes | None = None) -> dict:
        try:
            with urllib.request.urlopen(urllib.request.Request(url, body, self.headers), timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as error:
            raise Refused(f"HTTP {error.code} {error.read().decode()[:200]}") from None

    def run(self, sql: str) -> tuple[list[str], list]:
        answer = self._call(f"{URL}/v1/statement", sql.replace("s3a://lake/", "local:///").encode())
        columns, rows = [], []
        while True:
            columns = [c["name"] for c in answer.get("columns", [])] or columns
            rows += answer.get("data", [])
            if "error" in answer:
                raise Refused(answer["error"]["message"])
            if "nextUri" not in answer:
                return columns, rows
            answer = self._call(answer["nextUri"])

    def execute(self, sql: str, params: tuple | None = None) -> list:
        return self.run(sql)[1]

    # the jobs' plain connection surface
    def cursor(self) -> "Client":
        self._rows: list = []
        return types.SimpleNamespace(execute=self._keep, fetchall=lambda: self._rows)

    def _keep(self, sql: str, params: tuple | None = None) -> None:
        self._rows = self.run(sql)[1]


failed = total = 0


# Trino's message when SELECT * has no column left for this user
NO_COLUMN = "Relation not found or not allowed"


def check(name: str, user: str, sql: str, expected=None, refused: str | None = None, acting_as: str | None = None) -> None:
    """expected: a function of (columns, rows); refused: part of the error message."""
    global failed, total
    total += 1
    try:
        columns, rows = Client(user, acting_as).run(sql)
        ok, got = refused is None and (expected is None or bool(expected(columns, rows))), f"{columns} {rows[:4]}"
    except Refused as error:
        ok, got = refused is not None and refused in str(error), str(error)
    failed += not ok
    print(f"{'ok   ' if ok else 'FAIL '} {name}: {got[:230]}")


def step(name: str, action) -> None:
    global failed, total
    total += 1
    try:
        action()
        ok, got = True, "done"
    except (Exception, SystemExit) as error:  # the jobs leave with sys.exit(1)
        ok, got = False, f"{type(error).__name__} {error}"
    failed += not ok
    print(f"{'ok   ' if ok else 'FAIL '} {name}: {got}")


def names(*wanted: str):
    return lambda columns, rows: sorted(r[0] for r in rows) == sorted(wanted)


def seed() -> None:
    admin = Client("seed")
    assert setup_lakehouse.create_schemas(admin, CATALOG, "lake")
    assert setup_lakehouse.create_bronze_tables(admin, CATALOG, "lake") == len(setup_lakehouse.TOPIC_TABLE_MAP)
    for table, view in setup_lakehouse.SILVER_VIEWS.items():
        select = materialize_silver.build_select_sql(CATALOG, table, None)
        admin.run(f'CREATE TABLE "{CATALOG}".silver.{table} WITH (format = \'PARQUET\', location = \'local:///warehouse/silver.db/{table}\') AS {select}')
    assert setup_lakehouse.create_gold_views(admin, CATALOG) == len(setup_lakehouse.GOLD_VIEWS)
    print("seeded")


def insert(table: str, offset: int, message: dict) -> str:
    # the statement of infrastructure/lakehouse/setup_nifi.py (build_insert_template)
    return (
        f'INSERT INTO "{CATALOG}".bronze.{table} '
        "(ingestion_timestamp, kafka_topic, kafka_partition, kafka_offset, message_key, raw_value) VALUES ("
        f"CURRENT_TIMESTAMP, 't', CAST(0 AS INTEGER), CAST({offset} AS BIGINT), 'k', '{json.dumps(message)}')"
    )


def run_checks() -> None:
    denied = "Access Denied"
    print("-- NiFi")
    for offset, day in enumerate(["2025-12-31", "2026-03-01", "2026-06-30", "2026-07-01", "2026-10-02"]):
        at = f"{day}T10:00:00Z"
        check(f"NiFi inserts a meter reading of {day}", NIFI,
              insert("energy_meter", offset, {"timestamp": at, "site_id": "s", "meter_id": "m", "active_power_kw": 5}))
    check("NiFi: a price", NIFI, insert("energy_price", 1, {"timestamp": "2026-03-01T10:00:00Z", "price_eur_per_kwh": 0.3}))
    check("NiFi cannot delete from bronze", NIFI, "DELETE FROM bronze.energy_meter", refused=denied)
    check("NiFi cannot drop a bronze table", NIFI, "DROP TABLE bronze.weather", refused=denied)

    check("a view runs with its owner's rights: owner unknown to the policy", ADMIN, "SELECT count(hour) FROM gold.net_grid_hourly", refused=denied)

    print("-- lakehouse jobs (the scripts themselves)")
    jobs = Client(JOBS)
    step("silver: MERGE or replace of every table", lambda: materialize_silver.materialize_all(jobs, CATALOG, "lake", None, False, False))
    step("silver, second run: MERGE", lambda: materialize_silver.materialize_all(jobs, CATALOG, "lake", None, False, False))
    step("gold, first run: DROP VIEW, CREATE TABLE AS", lambda: materialize_gold.materialize_all(jobs, CATALOG, "lake", None, False))
    step("gold, second run: CREATE OR REPLACE TABLE AS", lambda: materialize_gold.materialize_all(jobs, CATALOG, "lake", None, False))

    def maintenance() -> None:
        for schema in ("bronze", "silver", "gold"):
            tables = maintain_lakehouse.query(jobs, f'SELECT table_name FROM "{CATALOG}".information_schema.tables '
                                              f"WHERE table_schema = '{schema}' AND table_type = 'BASE TABLE' ORDER BY table_name")
            assert tables, f"no table in {schema}"
            for (table,) in tables:
                assert maintain_lakehouse.maintain(jobs, CATALOG, schema, table), f"{schema}.{table}"

    step("maintenance of every table", maintenance)
    check("NiFi refused on gold", NIFI, "INSERT INTO gold.net_grid_hourly (hour) VALUES (current_timestamp)", refused=denied)
    check("jobs cannot insert into bronze", JOBS, insert("weather", 1, {}), refused=denied)
    check("jobs cannot drop a table", JOBS, "DROP TABLE gold.weather_hourly", refused=denied)
    check("jobs cannot create a schema", JOBS, "CREATE SCHEMA other", refused=denied)
    check("jobs cannot roll a table back", JOBS, "ALTER TABLE gold.weather_hourly EXECUTE rollback_to_snapshot(1)", refused=denied)
    check("jobs: all rows of the grid table", JOBS, "SELECT count(*) FROM gold.net_grid_hourly", lambda c, r: r == [[5]])

    print("-- analyst of the owner")
    granted = ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"]
    check("SELECT *: granted columns, rows of the first half of 2026", ANALYST, "SELECT * FROM gold.net_grid_hourly ORDER BY hour",
          lambda c, r: c == granted and [x[0][:10] for x in r] == ["2026-03-01", "2026-06-30"])
    check("count(*) is filtered too", ANALYST, "SELECT count(*) FROM gold.net_grid_hourly", lambda c, r: r == [[2]])
    check("a predicate cannot widen the rows", ANALYST, "SELECT count(*) FROM gold.net_grid_hourly WHERE hour >= TIMESTAMP '2026-07-01' OR true", lambda c, r: r == [[2]])
    check("forbidden column", ANALYST, "SELECT estimated_hourly_cost_eur FROM gold.net_grid_hourly", refused=denied)
    check("forbidden column in a predicate", ANALYST, "SELECT hour FROM gold.net_grid_hourly WHERE estimated_hourly_cost_eur > 0", refused=denied)
    check("forbidden column in a subquery", ANALYST, "SELECT (SELECT max(avg_price_eur_per_kwh) FROM gold.net_grid_hourly)", refused=denied)
    check("JOIN with an open table", ANALYST, "SELECT g.hour, w.* FROM gold.net_grid_hourly g LEFT JOIN gold.weather_hourly w ON g.hour = w.hour", lambda c, r: len(r) == 2)
    check("JOIN: the forbidden column stays forbidden", ANALYST, "SELECT * FROM gold.weather_hourly w JOIN gold.net_grid_hourly g ON g.avg_price_eur_per_kwh = 1", refused=denied)
    check("earlier version of the table: same rows", ANALYST, "SELECT count(*) FROM gold.net_grid_hourly FOR TIMESTAMP AS OF (current_timestamp - INTERVAL '1' SECOND)", lambda c, r: r == [[2]])
    check("DESCRIBE hides the columns", ANALYST, "DESCRIBE gold.net_grid_hourly", names(*granted))
    check("information_schema hides them too", ANALYST, "SELECT column_name FROM information_schema.columns WHERE table_name = 'net_grid_hourly'", names(*granted))
    check("JDBC's list of columns too", ANALYST, "SELECT column_name FROM system.jdbc.columns WHERE table_cat = 'fap-iotai-stackable' AND table_name = 'net_grid_hourly'", names(*granted))
    check("SHOW TABLES of gold", ANALYST, "SHOW TABLES FROM gold", names(*setup_lakehouse.GOLD_VIEWS))
    check("SHOW SCHEMAS", ANALYST, "SHOW SCHEMAS", names("gold", "information_schema"))
    check("SHOW CATALOGS", ANALYST, "SHOW CATALOGS", names(CATALOG, "system"))
    check("JDBC's list of tables", ANALYST, "SELECT DISTINCT table_schem FROM system.jdbc.tables WHERE table_cat = 'fap-iotai-stackable'", lambda c, r: {x[0] for x in r} <= {"gold", "information_schema"})
    check("table comments (Python client)", ANALYST, "SELECT comment FROM system.metadata.table_comments WHERE catalog_name = 'fap-iotai-stackable' AND schema_name = 'gold' AND table_name = 'weather_hourly'", lambda c, r: len(r) == 1)
    check("silver refused", ANALYST, "SELECT * FROM silver.energy_meter", refused=NO_COLUMN)
    check("SHOW TABLES of silver", ANALYST, "SHOW TABLES FROM silver", refused=denied)
    for suffix in ("files", "partitions", "history", "manifests"):
        check(f"metadata table ${suffix}", ANALYST, f'SELECT * FROM gold."net_grid_hourly${suffix}"', refused=NO_COLUMN)
    check("change feed of the table", ANALYST, "SELECT * FROM TABLE(system.table_changes('gold', 'net_grid_hourly', 1, 2))", refused=denied)
    check("definition of the table", ANALYST, "SHOW CREATE TABLE gold.net_grid_hourly", refused=denied)
    check("statistics of the table", ANALYST, "SHOW STATS FOR gold.net_grid_hourly", lambda c, r: not {"estimated_hourly_cost_eur", "avg_price_eur_per_kwh"} & {x[0] for x in r})
    check("EXPLAIN of a forbidden column", ANALYST, "EXPLAIN SELECT avg_price_eur_per_kwh FROM gold.net_grid_hourly", refused=denied)
    check("nodes of the cluster", ANALYST, "SELECT * FROM system.runtime.nodes", refused=NO_COLUMN)
    check("only their own queries", ANALYST, 'SELECT DISTINCT "user" FROM system.runtime.queries', lambda c, r: r == [[ANALYST]])
    check("write", ANALYST, "CREATE TABLE gold.copy AS SELECT * FROM gold.weather_hourly", refused=denied)
    check("view", ANALYST, "CREATE VIEW gold.v AS SELECT * FROM gold.weather_hourly", refused=denied)
    check("GRANT", ANALYST, f'GRANT SELECT ON gold.net_grid_hourly TO USER "{ANALYST}"', refused=denied)
    check("SET SESSION", ANALYST, "SET SESSION query_max_run_time = '1m'", refused=denied)
    check("SHOW FUNCTIONS", ANALYST, "SHOW FUNCTIONS", lambda c, r: len(r) > 100)

    print("-- other callers")
    operator = person(X, "operator", "operations")
    check("operator: two columns, recent rows", operator, "SELECT * FROM gold.net_grid_hourly", lambda c, r: c == ["hour", "net_grid_kw"] and len(r) == 1)
    check("operator: tables", operator, "SHOW TABLES FROM gold", names("streetlight_zone_hourly", "net_grid_hourly", "anomaly_candidates"))
    check("administrator: everything", ADMIN, "SELECT * FROM gold.net_grid_hourly", lambda c, r: len(c) == 6 and len(r) == 5)
    check("administrator does not write", ADMIN, "DELETE FROM gold.net_grid_hourly", refused=denied)
    check("administrator cannot act for another user", ADMIN, f"SET SESSION AUTHORIZATION '{JOBS}'", refused=denied)
    check("administrator cannot send another user's name", ADMIN, "SELECT 1", refused=denied, acting_as=JOBS)
    check("engineer: all rows", person(X, "data_engineer"), "SELECT count(*) FROM gold.net_grid_hourly", lambda c, r: r == [[5]])
    check("Superset is an analyst", SUPERSET, "SELECT * FROM gold.net_grid_hourly", lambda c, r: c == granted and len(r) == 2)
    check("AI Insight: cost column, all rows", INSIGHT, "SELECT hour, estimated_hourly_cost_eur FROM gold.net_grid_hourly", lambda c, r: len(r) == 5)
    check("AI Insight: no silver", INSIGHT, "SELECT * FROM silver.weather", refused=NO_COLUMN)
    check("connector of the owner: bronze", CONNECTOR_X, "SELECT count(*) FROM bronze.energy_meter", lambda c, r: r == [[5]])
    check("connector of the owner does not write", CONNECTOR_X, insert("weather", 1, {}), refused=denied)
    check("connector of the other organisation: shared table", CONNECTOR_Y, "SELECT count(*) FROM gold.net_grid_hourly", lambda c, r: r == [[5]])
    check("connector of the other organisation: any other table", CONNECTOR_Y, "SELECT * FROM gold.weather_hourly", refused=NO_COLUMN)
    check("connector of the other organisation: table list", CONNECTOR_Y, "SELECT table_name FROM information_schema.tables WHERE table_schema IN ('gold', 'bronze')", names("net_grid_hourly"))
    check("administrator of the other organisation", person(Y, "administrator"), "SELECT hour FROM gold.net_grid_hourly", refused=denied)
    check("organisation without a shared table", person("did:web:org-z.facis.cloud", "administrator"), "SELECT 1", refused=denied)
    for user in ("admin", WALLET, person(X, "administrator,root"), person(X, "administrator") + "|x", person(X, "administrator", ""),
                 service(X, "unknown"), service(X, "nifi", "administrator"), "legacy-expired"):
        check(f"refused user {user[-60:]}", user, "SELECT 1", refused=denied)
    check("legacy user: gold", "legacy-client", "SELECT count(*) FROM gold.net_grid_hourly", lambda c, r: r == [[5]])
    check("legacy user: silver", "legacy-client", "SELECT * FROM silver.weather", refused=NO_COLUMN)
    check("legacy user: write", "legacy-client", "DELETE FROM gold.weather_hourly", refused=denied)


logging.disable(logging.INFO)
maintain_lakehouse.RETRY_WAIT_SECONDS = 0
if MODE == "seed":
    seed()
else:
    started = time.time()
    run_checks()
    print(f"{total} checks, {failed} failed, {time.time() - started:.0f} s")
    sys.exit(1 if failed else 0)
