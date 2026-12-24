// SPDX-License-Identifier: Apache-2.0
"use strict";

// The policy engine decides on each prompt before it goes to the language model (TC-AI-003):
// same node in the three insights, no answer and no refusal ever reaches the model.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOWS = { energy: "energy-summary", anomaly: "anomaly", city: "city-status" };
const file = (k) => path.join(__dirname, `../../flows/ai-insight-${FLOWS[k]}.json`);
const nodesOf = (k) => new Map(JSON.parse(fs.readFileSync(file(k), "utf8")).map((n) => [n.id, n]));
const IDENTITY = { sub: "did:key:ana", roles: ["data_analyst"], purpose: ["ai_insight"], org_did: "did:web:org-a.example.org" };

async function ask(k, client, { globalCtx = new Map(), env = {} } = {}) {
    const r = await runNode(file(k), `fn_run_${k}_prompt_policy`, { env, globalCtx, msg: {
        identity: IDENTITY, _authCorrelationId: "corr-1", _opaClient: client, url: "https://llm.example.org",
        payload: { model: "m", messages: [{ role: "system", content: "12345" }, { role: "user", content: "123" }] } } });
    const out = r.sent.length ? r.sent[0] : r.result;
    return { model: out[0], refused: out[1], event: JSON.parse(r.warnings[0] || "null") };
}
const says = (result, calls = []) => async (p, b) => { calls.push([p, b.input]); return { status: 200, body: { result } }; };

for (const k of Object.keys(FLOWS)) {
    test(`${k}: the prompt reaches the model only through the policy`, () => {
        const n = nodesOf(k), node = n.get(`fn_run_${k}_prompt_policy`);
        const into = [...n.values()].filter((x) => (x.wires || []).some((w) => w.includes(`http_llm_${k}_request`))).map((x) => x.id);
        assert.deepEqual(into, [node.id]);
        assert.equal(node.func, nodesOf("energy").get("fn_run_energy_prompt_policy").func, "the copies are equal");
        const refused = n.get(node.z).out[1].wires;
        assert.ok(refused.some((w) => w.id === node.id && w.port === 1), "a refusal is answered");
    });
    test(`${k}: allowed, with the verified claims and the measured size`, async () => {
        const calls = [], r = await ask(k, says({ allow: true, reason: "ok" }, calls));
        assert.equal(r.model.url, "https://llm.example.org"); assert.equal(r.refused, null);
        assert.equal(JSON.stringify(calls), JSON.stringify([["/v1/data/facis/ai_insight/prompt", { roles: ["data_analyst"], purpose: ["ai_insight"], prompt_chars: 8, prompts_last_minute: 0, correlation_id: "corr-1", org_did: "did:web:org-a.example.org" }]]));
        assert.deepEqual([r.event.event, r.event.query, r.event.result, r.event.correlationId, r.event.prompt_chars], ["ai_insight.opa_decision", "facis/ai_insight/prompt", "allowed", "corr-1", 8]);
    });
}
test("refused: 403 with the reason; too many: 429; no answer: 503; the model is never called", async () => {
    for (const [client, status, detail] of [
        [says({ allow: false, reason: "prompt of 8 characters, the limit for this role is 5" }), 403, /limit for this role is 5/],
        [says({ allow: false, reason: "more than 10 prompts in a minute", retry: true }), 429, /more than 10/],
        [says(undefined), 503, /fail closed/],
        [async () => { throw new Error("OPA timeout"); }, 503, /fail closed/],
    ]) {
        const r = await ask("energy", client);
        assert.equal(r.model, null); assert.equal(r.refused._refusedStatus, status); assert.match(r.refused.payload.detail, detail); assert.equal(r.event.result, "denied");
        const sent = await runNode(file("energy"), "fn_energy_502_once", { msg: r.refused });
        assert.equal((sent.result || sent.sent[0]).statusCode, status, "the caller sees this status, not 502");
    }
});
test("prompts are counted per person, also when made together", async () => {
    const globalCtx = new Map(), calls = [];
    await Promise.all([1, 2, 3].map(() => ask("energy", says({ allow: true }, calls), { globalCtx })));
    assert.deepEqual(calls.map(([, i]) => i.prompts_last_minute).sort(), [0, 1, 2]);
});

test('a model that does not answer is logged with its reason, without prompt, answer or key', async () => {
    for (const [file, id] of [['ai-insight-anomaly.json', 'fn_run_anomaly_exec_finish'], ['ai-insight-energy-summary.json', 'fn_run_energy_exec_finish'], ['ai-insight-city-status.json', 'fn_run_city_exec_finish']]) {
        const run = async (statusCode, payload) => {
            const r = await runNode(path.join(__dirname, '../../flows', file), id, { env: {}, globalCtx: new Map(), msg: { statusCode, payload, _authCorrelationId: 'cid-1',
                _anomalyComputed: { llmModel: 'm1' }, _energyComputed: { llmModel: 'm1' }, _cityComputed: { llmModel: 'm1' } } });
            return r.warnings.map((w) => { try { return JSON.parse(w); } catch (e) { return {}; } }).filter((e) => e.event === 'ai_insight.llm_failed');
        };
        const [e] = await run(429, { error: { code: 'credit_balance_exhausted', message: 'SECRET' } });
        assert.equal(e.http, 429, file); assert.equal(e.code, 'credit_balance_exhausted'); assert.equal(e.correlationId, 'cid-1'); assert.ok(!JSON.stringify(e).includes('SECRET'));
        assert.equal((await run(200, { choices: [{ message: { content: 'SECRET, not JSON' } }] }))[0].code, 'unusable_answer');
        assert.equal((await run(200, { choices: [{ message: { content: JSON.stringify({ summary: 's', key_findings: ['a'], recommendations: ['b'] }) } }] })).length, 0);
    }
});
