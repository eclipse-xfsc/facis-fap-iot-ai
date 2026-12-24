# SPDX-License-Identifier: Apache-2.0
package system.log_test

import data.system.log
import rego.v1

gateway := {"input": {"request": {
	"path": "/lakehouse/data/x?token=abc&roles=r",
	"query": {"token": "abc"},
	"headers": {"authorization": "Bearer t", "Cookie": "s=1", "X-Correlation-ID": "c-1"},
}}}

test_headers_masked_but_the_correlation_id if {
	{"op": "upsert", "path": "/input/request/headers", "value": {"X-Correlation-ID": "c-1"}} in log.mask with input as gateway
}

test_signed_link_masked if {
	m := log.mask with input as gateway
	{"op": "upsert", "path": "/input/request/path", "value": "/lakehouse/data/x"} in m
	"/input/request/query" in m
}

test_nothing_masked_without_a_request if {
	count(log.mask) == 0 with input as {"input": {"org_did": "did:web:a", "roles": ["operator"]}}
}

test_gateway_answer_holds_the_decision_only if {
	answer := {"bearer_token": "t", "claims": {"email": "a@b.c"}, "result": {"allow": true}}
	logged := {"input": gateway.input, "result": answer}
	{"op": "upsert", "path": "/result", "value": {"result": {"allow": true}}} in log.mask with input as logged
}

test_gateway_result_keeps_the_caller if {
	caller := {"roles": ["operator"], "org_did": "did:web:a", "purpose": ["analytics"]}
	logged := {"input": gateway.input, "result": {"allow": false, "reason": "no", "caller": caller, "predicate": "x = 1", "columns": ["c"]}}
	{"op": "upsert", "path": "/result", "value": {"allow": false, "reason": "no", "caller": caller}} in log.mask with input as logged
}
