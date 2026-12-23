# SPDX-License-Identifier: Apache-2.0
# contract.rego: package facis.contract, enforcement of DSP-negotiated ODRL
# contracts (CR Flow D / TC-GOV-001). The contracts themselves live in
# data.facis.vocabulary.contracts, keyed by contract type (the odrl:Agreement
# @id finalized by the DSP negotiation, see
# services/dsp-connector/orce/config/contracts.json). This package never
# redefines them.
#
# Two queries:
#   POST /v1/data/facis/contract/profile
#     {"input": {"contract_type": "...", "roles": [...], "org_did": "..."}}
#     -> {"allow": bool, "reason": str}: user profile verification: the
#        caller's VERIFIED claims must match the contract (at least one role
#        admitted by the contract, well-formed org_did).
#   POST /v1/data/facis/contract/enforce
#     {"input": {"contract_type": "...", "roles": [...], "org_did": "...",
#                "columns": [...] (optional)}}
#     -> {"allow": bool, "reason": str, "predicate": str, "columns": [...]}
#        full enforcement: profile verification + table/column gate +
#          row predicate composed of the contract's date window AND the
#          role-matching lakehouse row filter + column selection, where the
#          selected columns are intersected with the contract's own
#          "columns" term (empty = no extra restriction).
#
# Deny by default; claims are input only, never negotiated by the client.
package facis.contract

default profile := {"allow": false, "reason": "deny by default"}

default enforce := {"allow": false, "reason": "deny by default", "predicate": "", "columns": []}

contract := c if {
	c := object.get(data.facis.vocabulary.contracts, input.contract_type, null)
}

contract_known if {
	contract != null
}

# ISO 8601 instant (2026-01-01T00:00:00Z) -> Trino timestamp literal
# (2026-01-01 00:00:00). The value comes from the vocabulary, never the client.
ts_literal(iso) := s if {
	s := replace(replace(iso, "T", " "), "Z", "")
}

# the contract's date window as a SQL WHERE fragment on the table's time
# column; an empty date_to means open-ended, an empty date_from means no lower
# bound (the upper bound alone is still emitted); both empty means the
# contract carries no date bound at all (e.g. the admin full-access contract)
date_predicate(c) := "" if {
	object.get(c, "date_from", "") == ""
	object.get(c, "date_to", "") == ""
} else := p if {
	object.get(c, "date_from", "") == ""
	object.get(c, "date_to", "") != ""
	p := sprintf("%s < TIMESTAMP '%s'", [c.time_column, ts_literal(c.date_to)])
} else := p if {
	object.get(c, "date_from", "") != ""
	object.get(c, "date_to", "") != ""
	p := sprintf("%s >= TIMESTAMP '%s' AND %s < TIMESTAMP '%s'", [c.time_column, ts_literal(c.date_from), c.time_column, ts_literal(c.date_to)])
} else := p if {
	object.get(c, "date_from", "") != ""
	p := sprintf("%s >= TIMESTAMP '%s'", [c.time_column, ts_literal(c.date_from)])
}

combine_predicates(a, b) := p if {
	b == ""
	p := a
} else := p if {
	a == ""
	p := b
} else := p if {
	p := sprintf("(%s) AND (%s)", [a, b])
}

# --- contract column restriction ---------------------------------------------
# The contract's own "columns" list is a column-level contract term: the
# selected columns are the intersection of what the role allow-list grants and
# what the contract names. An absent or empty list means no restriction beyond
# the role allow-list (e.g. the admin full-access contract). Values come from
# the vocabulary, never from the client.
contract_columns(c) := object.get(c, "columns", [])

intersect_columns(a, b) := [x | some x in a; some y in b; x == y]

restricted_columns(granted, c) := granted if {
	contract_columns(c) == []
} else := intersect_columns(granted, contract_columns(c))

# a contract that names columns must overlap the columns the caller may see;
# an empty intersection is a deny, never "allow with zero columns" (the data
# plane builds SELECT * for an empty column list)
empty_column_intersection(granted, c) if {
	contract_columns(c) != []
	intersect_columns(granted, contract_columns(c)) == []
}

# --- user profile verification ----------------------------------------------
# org_did, when present, must be a well-formed DID (same rule as the
# lakehouse row-level identity check)
profile_org_ok if {
	object.get(input, "org_did", "") == ""
}

profile_org_ok if {
	data.facis.common.valid_did(input.org_did)
}

profile := {"allow": true, "reason": sprintf("profile matches contract %s", [input.contract_type])} if {
	contract_known
	profile_org_ok
	some r in data.facis.common.effective_roles(input.roles)
	r in contract.roles
} else := {"allow": false, "reason": sprintf("unknown contract type: %s", [input.contract_type])} if {
	not contract_known
} else := {"allow": false, "reason": "invalid org_did claim (profile verification)"} if {
	contract_known
	not profile_org_ok
} else := {"allow": false, "reason": sprintf("no caller role is admitted by contract %s", [input.contract_type])}

# --- full contract enforcement ----------------------------------------------
enforce := {"allow": true, "reason": sprintf("contract %s enforced on %s.%s", [input.contract_type, contract.layer, contract.table]), "predicate": p, "columns": restricted_columns(r.columns, contract)} if {
	contract_known
	profile.allow
	r := data.facis.lakehouse.read with input as {
		"roles": input.roles,
		"org_did": object.get(input, "org_did", ""),
		"layer": contract.layer,
		"table": contract.table,
		"columns": object.get(input, "columns", []),
	}
	r.allow
	f := data.facis.lakehouse.row_filter with input as {
		"roles": input.roles,
		"org_did": object.get(input, "org_did", ""),
		"layer": contract.layer,
		"table": contract.table,
	}
	f.allow
	p := combine_predicates(date_predicate(contract), f.predicate)
	not empty_column_intersection(r.columns, contract)
} else := {"allow": false, "reason": sprintf("unknown contract type: %s", [input.contract_type]), "predicate": "", "columns": []} if {
	not contract_known
} else := {"allow": false, "reason": "contract columns do not overlap the columns the caller's roles may see", "predicate": "", "columns": []} if {
	contract_known
	r := data.facis.lakehouse.read with input as {
		"roles": input.roles,
		"org_did": object.get(input, "org_did", ""),
		"layer": contract.layer,
		"table": contract.table,
		"columns": object.get(input, "columns", []),
	}
	r.allow
	empty_column_intersection(r.columns, contract)
} else := {"allow": false, "reason": profile.reason, "predicate": "", "columns": []} if {
	contract_known
	not profile.allow
} else := {"allow": false, "reason": r.reason, "predicate": "", "columns": []} if {
	r := data.facis.lakehouse.read with input as {
		"roles": input.roles,
		"org_did": object.get(input, "org_did", ""),
		"layer": contract.layer,
		"table": contract.table,
		"columns": object.get(input, "columns", []),
	}
	not r.allow
} else := {"allow": false, "reason": f.reason, "predicate": "", "columns": []} if {
	f := data.facis.lakehouse.row_filter with input as {
		"roles": input.roles,
		"org_did": object.get(input, "org_did", ""),
		"layer": contract.layer,
		"table": contract.table,
	}
	not f.allow
}

# --- organisation-level enforcement (DSP data path) -------------------------
# Query: POST /v1/data/facis/contract/enforce_org
#   {"input": {"contract_type": "...", "org_did": "did:web:..." (optional),
#              "dataset": "dataset:facis:...", "columns": [...] (optional)}}
# A DSP counterparty proves its ORGANISATION (participant VC), not a person:
# no person-role check and no lakehouse role read apply here. The provider
# verifies separately that a finalized agreement exists with this
# contract_type and that its assignee is the counterparty's DID. This rule
# checks only what the provider can verify from the policy bundle: the
# contract is known and the requested dataset is the contract's own. It
# returns the contract's date predicate and the table's default column list;
# the person-level role/column filtering happens on the lakehouse path of the
# side that holds the data (facis.lakehouse.read / facis.apisix).
default enforce_org := {"allow": false, "reason": "deny by default", "predicate": "", "columns": []}

enforce_org := {"allow": true, "reason": sprintf("org-level contract %s enforced on %s", [input.contract_type, contract.dataset]), "predicate": date_predicate(contract), "columns": cols} if {
	contract_known
	object.get(input, "dataset", "") == contract.dataset
	key := sprintf("%s.%s", [contract.layer, contract.table])
	cols := restricted_columns(object.get(data.facis.vocabulary.lakehouse.column_policy[key], "default", []), contract)
	not empty_column_intersection(object.get(data.facis.vocabulary.lakehouse.column_policy[key], "default", []), contract)
} else := {"allow": false, "reason": sprintf("unknown contract type: %s", [input.contract_type]), "predicate": "", "columns": []} if {
	not contract_known
} else := {"allow": false, "reason": "contract columns do not overlap the table's default columns", "predicate": "", "columns": []} if {
	contract_known
	object.get(input, "dataset", "") == contract.dataset
	key := sprintf("%s.%s", [contract.layer, contract.table])
	empty_column_intersection(object.get(data.facis.vocabulary.lakehouse.column_policy[key], "default", []), contract)
} else := {"allow": false, "reason": sprintf("contract %s does not cover dataset %s", [input.contract_type, object.get(input, "dataset", "")]), "predicate": "", "columns": []}
