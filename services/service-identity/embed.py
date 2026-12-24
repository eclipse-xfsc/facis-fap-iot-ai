#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Puts service-token.js into the function nodes that need the service's token, and
person-token.js into those of the dashboard that read for the person who asks.
Edit these files, never the flows. embed.py writes; embed.py --check fails when a
flow holds another version (CI)."""
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
SERVICES = HERE.parent
NODES = {
    "dsp-connector/orce/flows/facis-dsp-data.json": "dsp-data-service-token",
    "dsp-connector/orce/flows/facis-dsp-catalogue.json": "dsp-cat-service-token",
    "ai-insight-service/orce/flows/ai-insight-anomaly.json": "fn_get_trino_token_prepare",
    "ai-insight-ui/flows/tabs/5-KPI-Broadcast.json": "kpi_broadcast_token_request",
}
PERSON = {
    "ai-insight-ui/orce/flows/analytics.json": "fn_analytics_service_token",
    "ai-insight-ui/orce/flows/data-products.json": "fn_data_products_service_token",
    "ai-insight-ui/orce/flows/schemas.json": "fn_schemas_service_token",
    "ai-insight-ui/orce/flows/smart-city.json": "fn_smart_city_service_token",
    "ai-insight-ui/flows/tabs/2-LLM-Router.json": "keycloak-token-request",
    "ai-insight-ui/flows/tabs/3-Trino-Query.json": "trino-token-fetch",
}
LIBS = [{"var": v, "module": m} for v, m in (("crypto", "crypto"), ("fs", "fs"), ("url", "url"), ("httpmod", "http"), ("https", "https"))]
PERSON_LIBS = [{"var": m, "module": m} for m in ("http", "https")]
# the merged copy of the UI's tabs is rebuilt from them, order kept
FULL = SERVICES / "ai-insight-ui/flows/flows.full.json"


def merged():
    full = json.loads(FULL.read_text())
    tabs = {n["id"]: n for p in sorted((FULL.parent / "tabs").glob("*.json")) for n in json.loads(p.read_text())}
    out = [tabs.pop(n["id"]) for n in full if n["id"] in tabs]
    return out + list(tabs.values()), full


stale = []
texts = [(NODES, (HERE / "service-token.js").read_text(), LIBS), (PERSON, (HERE / "person-token.js").read_text(), PERSON_LIBS)]
for name, node_id, source, libs in [(n, i, s, l) for nodes, s, l in texts for n, i in nodes.items()]:
    path = SERVICES / name
    text = path.read_text()
    flow = json.loads(text)
    node = next(n for n in flow if n["id"] == node_id)
    if node["func"] == source and node.get("libs") == libs:
        continue
    stale.append(name)
    if "--check" not in sys.argv:
        node["func"], node["libs"], node["outputs"] = source, libs, 2
        indent = 4 if text.startswith("[\n    ") else 2
        path.write_text(json.dumps(flow, indent=indent, ensure_ascii="\\u" in text) + ("\n" if text.endswith("\n") else ""))
new, old = merged()
if new != old:
    stale.append(str(FULL.relative_to(SERVICES)))
    if "--check" not in sys.argv:
        FULL.write_text(json.dumps(new, indent=4 if FULL.read_text().startswith("[\n    ") else 2, ensure_ascii=False) + "\n")
if "--check" in sys.argv and stale:
    sys.exit("run services/service-identity/embed.py: another version in " + ", ".join(stale))
print(("up to date: " if not stale else "written: ") + ", ".join(stale or [*NODES, *PERSON]))
