# SPDX-License-Identifier: Apache-2.0
package facis.ai_insight

# fixture 50 — vocabulary: AI requires the ai_insight purpose (not "analytics")
test_fixture_ai_insight_allow if {
	allow.allow == true with input as {"roles": ["data_scientist"], "purpose": ["ai_insight"]}
}

# fixture 51 — analytics alone does not open AI Insight
test_fixture_ai_insight_deny_analytics_purpose if {
	allow.allow == false with input as {"roles": ["data_scientist"], "purpose": ["analytics"]}
}

# vocabulary: administrator is an AI role
test_ai_insight_allow_administrator if {
	allow.allow == true with input as {"roles": ["administrator"], "purpose": ["ai_insight", "operations"]}
}

# vocabulary: data_engineer is NOT an AI role
test_ai_insight_deny_data_engineer if {
	allow.allow == false with input as {"roles": ["data_engineer"], "purpose": ["ai_insight"]}
}

test_ai_insight_deny_no_purpose if {
	allow.allow == false with input as {"roles": ["data_scientist"], "purpose": []}
}

# --- prompt limits (TC-AI-003) ------------------------------------------------

asked(roles, chars, before) := {"roles": roles, "purpose": ["ai_insight"], "prompt_chars": chars, "prompts_last_minute": before}

test_prompt_within_the_limits if {
	prompt.allow == true with input as asked(["data_analyst"], 30000, 0)
	prompt.allow == true with input as asked(["data_scientist"], 60000, 9)
}

test_prompt_too_large_for_the_role if {
	prompt.allow == false with input as asked(["data_analyst"], 30001, 0)
	prompt.allow == false with input as asked(["administrator"], 60001, 0)
}

# the largest limit of the caller's roles counts; a role without AI access gives none
test_prompt_several_roles if {
	prompt.allow == true with input as asked(["data_analyst", "data_scientist"], 40000, 0)
	prompt.allow == false with input as asked(["data_analyst", "operator"], 40000, 0)
}

test_prompt_too_many if {
	prompt.allow == false with input as asked(["data_scientist"], 100, 10)
	prompt.retry == true with input as asked(["data_scientist"], 100, 10)
}

test_prompt_size_missing_or_not_a_number if {
	prompt.allow == false with input as {"roles": ["data_scientist"], "purpose": ["ai_insight"]}
	prompt.allow == false with input as asked(["data_scientist"], "10", 0)
	prompt.allow == false with input as asked(["data_scientist"], 0, 0)
	prompt.allow == false with input as asked(["data_scientist"], 10, null)
}

test_prompt_needs_role_and_purpose if {
	prompt.allow == false with input as asked(["operator"], 10, 0)
	prompt.allow == false with input as object.union(asked(["data_scientist"], 10, 0), {"purpose": ["analytics"]})
}

test_prompt_limits_follow_the_vocabulary if {
	limits := {"max_chars": {"data_analyst": 5}, "prompts_per_minute": 1}
	prompt.allow == false with input as asked(["data_analyst"], 6, 0) with data.facis.vocabulary.ai_insight.prompt_limits as limits
	prompt.allow == false with input as asked(["data_scientist"], 1, 0) with data.facis.vocabulary.ai_insight.prompt_limits as limits
}
