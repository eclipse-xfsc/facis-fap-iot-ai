# SPDX-License-Identifier: Apache-2.0
# ai_insight.rego — package ai_insight: AI Insight is open to administrator,
# data_scientist and data_analyst (the role list is in the vocabulary) and
# REQUIRES the `ai_insight` purpose in the token.
# Query: POST /v1/data/facis/ai_insight/allow  {"input": {"roles": [...], "purpose": [...]}}
#        POST /v1/data/facis/ai_insight/prompt {"input": {"roles", "purpose",
#             "prompt_chars": <size of what is sent to the model>,
#             "prompts_last_minute": <prompts of this person before this one>}}
#             the same conditions and the volume limits of the vocabulary (TC-AI-003)
# Decision object: {"allow": bool, "reason": str}. Deny by default.
package facis.ai_insight

default allow := {"allow": false, "reason": "deny by default"}

ai_role_present(roles) if {
	some r in data.facis.common.effective_roles(roles)
	r in data.facis.vocabulary.ai_insight.allowed_roles
}

purpose_ok(purposes) if {
	is_array(purposes)
	count(purposes) > 0
	every p in purposes { p in data.facis.vocabulary.purposes }
	data.facis.vocabulary.ai_insight.required_purpose in purposes
}

allow := {"allow": true, "reason": "AI-authorised role declaring the ai_insight purpose"} if {
	ai_role_present(input.roles)
	purpose_ok(input.purpose)
} else := {"allow": false, "reason": "no AI-authorised role in the token claims"} if {
	not ai_role_present(input.roles)
} else := {"allow": false, "reason": "the ai_insight purpose must be declared (and all purposes known)"}

default prompt := {"allow": false, "reason": "deny by default"}

max_chars(roles) := max({n |
	some r in data.facis.common.effective_roles(roles)
	n := data.facis.vocabulary.ai_insight.prompt_limits.max_chars[r]
})

size_known if {
	is_number(input.prompt_chars)
	input.prompt_chars > 0
	is_number(input.prompts_last_minute)
	input.prompts_last_minute >= 0
}

prompt := allow if {
	not allow.allow
} else := {"allow": false, "reason": "the size of the prompt is not known"} if {
	not size_known
} else := {"allow": false, "reason": sprintf("prompt of %d characters, the limit for this role is %d", [input.prompt_chars, max_chars(input.roles)])} if {
	input.prompt_chars > max_chars(input.roles)
} else := {"allow": false, "reason": sprintf("more than %d prompts in a minute", [data.facis.vocabulary.ai_insight.prompt_limits.prompts_per_minute]), "retry": true} if {
	input.prompts_last_minute >= data.facis.vocabulary.ai_insight.prompt_limits.prompts_per_minute
} else := {"allow": true, "reason": "within the prompt limits"} if {
	input.prompt_chars <= max_chars(input.roles)
}
