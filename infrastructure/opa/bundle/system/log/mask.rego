# SPDX-License-Identifier: Apache-2.0
# What the decision log must never hold (NFR-ICAM-04). The gateway sends the whole
# request as input: its headers carry the caller's token and cookies, and the query of
# a data link its signature. A caller that asks for the whole facis.apisix package,
# rather than its result, also gets the decoded token in the answer. OPA applies this to each decision before logging it.
package system.log

import rego.v1

# only the correlation id is kept
mask contains {"op": "upsert", "path": "/input/request/headers", "value": kept} if {
	headers := input.input.request.headers
	kept := {k: v | some k, v in headers; lower(k) == "x-correlation-id"}
}

mask contains {"op": "upsert", "path": sprintf("/input/request/%s", [field]), "value": split(value, "?")[0]} if {
	some field in ["path", "uri"]
	value := input.input.request[field]
	contains(value, "?")
}

mask contains "/input/request/query" if input.input.request.query

# of a gateway decision, the decision itself and whom it is about (role, organisation, purpose)
mask contains {"op": "upsert", "path": "/result", "value": kept} if {
	input.input.request
	is_object(input.result)
	kept := {k: v | some k, v in input.result; k in {"allow", "reason", "result", "caller"}}
}
