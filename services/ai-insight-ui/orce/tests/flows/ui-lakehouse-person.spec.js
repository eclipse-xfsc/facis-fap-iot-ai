// SPDX-License-Identifier: Apache-2.0
'use strict';
// The dashboard reads the lakehouse as the person who asks (TC-GOV-001): their own token,
// the columns their role may read; the KPI broadcast only to people who may read all of it;
// the assistant's free question only when the policy allows the prompt (TC-AI-003).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode } = require('../../../../dsp-connector/orce/tests/harness/run-node.js');

const TAB = (f) => path.join(__dirname, '../../../flows/tabs', f), FLOW = (f) => path.join(__dirname, '../../flows', f);
const nodes = (f) => new Map(JSON.parse(fs.readFileSync(f, 'utf8')).map((n) => [n.id, n]));
const user = (roles) => `did:key:ana|did:web:org-a.example.org|${roles}|analytics,ai_insight`;
const result = (r) => (r.sent.length ? r.sent[0] : r.result);
// stands for the policy: an analyst reads no cost and a window of rows, a data scientist all
const policy = async (p, b) => {
    const { identity, ...rest } = b.input.context, analyst = identity.user.includes('|data_analyst|'), t = b.input.action.resource.table;
    if (p.endsWith('rowFilters')) return { body: { result: analyst ? [{ expression: 'hour < x' }] : [] } };
    return { body: { result: !(analyst && t.columns.some((c) => /price|cost/.test(c))) } };
};
const PERSON = { 'analytics.json': 'fn_analytics_service_token', 'data-products.json': 'fn_data_products_service_token', 'schemas.json': 'fn_schemas_service_token', 'smart-city.json': 'fn_smart_city_service_token' };
const TOKEN_NODES = [...Object.entries(PERSON).map(([f, i]) => [FLOW(f), i]), [TAB('2-LLM-Router.json'), 'keycloak-token-request'], [TAB('3-Trino-Query.json'), 'trino-token-fetch']];
const caller = (roles) => ({ sub: 'did:key:ana', roles: [roles], purpose: ['ai_insight'], lakehouse: { access_token: 'PERSON', user: user(roles) } });

test('every flow that answers a person reads with their token; the service never lends its own', async () => {
    for (const [file, id] of TOKEN_NODES) {
        const out = result(await runNode(file, id, { msg: { _caller: caller('data_scientist'), _opaClient: policy }, env: {} }));
        assert.equal(JSON.stringify(out[0].trinoAuth), JSON.stringify({ access_token: 'PERSON', user: user('data_scientist'), source: 'person' }), file);
        for (const c of [undefined, { sub: 'x', roles: ['administrator'] }]) {
            const no = result(await runNode(file, id, { msg: { _caller: c, trinoAuth: { access_token: 'SERVICE' } }, env: {} }));
            assert.equal(no[0], null, file); assert.equal(no[1].trinoAuth, undefined, 'a token left in the message is dropped');
        }
        assert.ok(!nodes(file).get(id).func.includes('FACIS_SERVICE_CREDENTIAL_FILE'), file);
    }
});

test('columns the person may not read are NULL in the fixed queries, also when the policy does not answer', async () => {
    const run = async (roles, client) => result(await runNode(FLOW('analytics.json'), 'fn_analytics_service_token', { env: {}, msg: { _caller: caller(roles), _opaClient: client,
        _sql: 'SELECT hour, avg_price_eur_per_kwh, estimated_hourly_cost_eur FROM "gold"."net_grid_hourly"' } }))[0];
    assert.match((await run('data_scientist', policy))._sql, /avg_price_eur_per_kwh, estimated_hourly_cost_eur/);
    for (const client of [policy, async () => { throw new Error('down'); }]) {
        assert.equal((await run('data_analyst', client))._sql, 'SELECT hour, CAST(NULL AS DOUBLE) AS avg_price_eur_per_kwh, CAST(NULL AS DOUBLE) AS estimated_hourly_cost_eur FROM "gold"."net_grid_hourly"');
    }
    for (const [file, id, extra] of [[TAB('3-Trino-Query.json'), 'execute-trino-sql', { originalTrinoRequest: { recordDetails: { queryType: 'kpi-summary' } } }], [TAB('2-LLM-Router.json'), 'build-trino-sql', { trinoQuery: {} }]]) {
        const sql = result(await runNode(file, id, { env: {}, msg: { trinoAuth: { access_token: 'PERSON', user: 'u' }, _hiddenColumns: ['estimated_hourly_cost_eur'], ...extra } }))[0];
        assert.ok(!/estimated_hourly_cost_eur/.test(sql.payload.replace(/ AS estimated_hourly_cost_eur/g, '')) && /CAST\(NULL AS DOUBLE\)/.test(sql.payload), id);
        assert.equal(sql.headers['X-Trino-Catalog'], 'fap-iotai-stackable');
        assert.equal(sql.headers.Authorization, 'Bearer PERSON');
    }
});

test('KPI broadcast: only sockets of people who may read the whole table', async () => {
    const f = TAB('5-KPI-Broadcast.json'), later = Date.now() + 60000;
    assert.deepEqual(nodes(f).get('kpi_broadcast_build_event').wires, [['kpi_broadcast_audience']]);
    const globalCtx = new Map([['uiVerifiedSockets', { scientist: later, analyst: later, unnamed: later, gone: 1 }],
        ['uiSocketUsers', { scientist: user('data_scientist'), analyst: user('data_analyst'), gone: user('data_scientist') }]]);
    const run = async (client) => { const r = await runNode(f, 'kpi_broadcast_audience', { env: {}, globalCtx, msg: { payload: { type: 'event' }, _opaClient: client } }); return r.sent[0]; };
    const msg = await run(policy);
    assert.deepEqual([...msg._audience], ['scientist']);
    assert.equal(await run(async () => { throw new Error('down'); }), undefined, 'no answer: not sent');
    const D = TAB('0-Dispatcher.json'), built = result(await runNode(D, 'fn_build_response', { msg }));
    const sent = result(await runNode(D, 'merge-session-send', { msg: built, globalCtx }));
    assert.deepEqual([...sent[0]].map((m) => m._socketId), ['scientist']);
    assert.equal(sent[0][0]._audience, undefined);
});

test('free question: the model is reached only through the policy', async () => {
    const f = TAB('2-LLM-Router.json'), n = nodes(f);
    assert.deepEqual([...n.values()].filter((x) => (x.wires || []).some((w) => w.includes('switch-llm-provider'))).map((x) => x.id), ['llm-prompt-policy']);
    const seen = [], ask = async (answer) => result(await runNode(f, 'llm-prompt-policy', { env: {}, globalCtx: new Map(), msg: { _fap: true, _req: { requestId: 'r1' }, _caller: caller('data_analyst'),
        llmSystemPrompt: '12345', llmMessages: [{ role: 'user', content: '123' }], _opaClient: async (p, b) => { seen.push([p, b.input]); return { body: { result: answer } }; } } }));
    const ok = await ask({ allow: true });
    assert.ok(ok[0]); assert.equal(seen[0][0], '/v1/data/facis/ai_insight/prompt');
    assert.equal(seen[0][1].prompt_chars, 8); assert.deepEqual([...seen[0][1].purpose], ['ai_insight']);
    for (const [answer, code] of [[{ allow: false, reason: 'the ai_insight purpose must be declared' }, /^forbidden: /], [{ allow: false, retry: true }, /^rate_limited: /], [undefined, /^unavailable: /]]) {
        const no = await ask(answer);
        assert.equal(no[0], null); assert.match(no[1]._result.errors.action, code);
    }
});

test('free question: text only, never in the name of the system; no SQL in the time bounds', async () => {
    const f = TAB('2-LLM-Router.json'), ask = async (payload) => result(await runNode(f, 'fetch-trino-context', { env: {}, msg: { _req: { payload } } }));
    assert.deepEqual(nodes(f).get('fetch-trino-context').wires, [['keycloak-token-request'], ['link-response-llm']]);
    assert.ok((await ask({ userQuestion: 'q', conversationContext: [{ role: 'assistant', content: 'a' }], params: { start_ts: '2026-03-01T00:00:00Z', end_ts: '2026-03-02T00:00:00Z' } }))[0]);
    for (const bad of [{}, { userQuestion: [{ type: 'text', text: 'x'.repeat(100000) }] }, { userQuestion: 'q', conversationContext: 'x' }, { userQuestion: 'q', conversationContext: [{ role: 'system', content: 'a' }] },
        { userQuestion: 'q', conversationContext: [{ role: 'user', content: [{ text: 'a' }] }] }, { userQuestion: 'q', params: { start_ts: "2026-01-01') OR (1=1", end_ts: '2026-03-02T00:00:00Z' } }]) {
        const out = await ask(bad);
        assert.equal(out[0], null); assert.equal(out[1]._result.ok, false);
    }
});

test('Trino answers in pages: all are read, and a hidden cost is not a cost of 0', async () => {
    const columns = ['hour', 'net_grid_kw', 'estimated_hourly_cost_eur'].map((name) => ({ name }));
    const pages = { p2: { columns, data: [['h1', 2, null]], nextUri: 'p3' }, p3: { data: [['h0', 4, null]] } };
    const read = async (file, id, more) => result(await runNode(file, id, { env: {}, msg: { payload: { nextUri: 'p2' }, statusCode: 200, trinoAuth: { access_token: 't', user: 'u' }, _trinoFetch: async (u) => pages[u], ...more } }));
    const c = (await read(TAB('2-LLM-Router.json'), 'parse-trino-response')).trinoContext;
    assert.equal(c.dataPoints, 2); assert.equal(c.summary.avgNetGrid, '3.00'); assert.equal(c.summary.avgCost, 'N/A');
    const r = await read(TAB('3-Trino-Query.json'), 'format-trino-result', { _fap: true, trinoQueryType: 'x' });
    assert.equal(r._result.data.data.length, 2);
    const no = await read(TAB('3-Trino-Query.json'), 'format-trino-result', { _fap: true, _trinoFetch: async () => ({ error: { message: 'Access Denied' } }) });
    assert.equal(no._result.ok, false);
});

test('schemas.list and schemas.describe answer', async () => {
    const http = require('node:http');
    const srv = http.createServer((req, res) => res.end(JSON.stringify(req.method === 'POST' ? { nextUri: `http://127.0.0.1:${srv.address().port}/p2` } : { columns: [{ name: 'a' }], data: [['c', 'gold', 't']] })));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
        const r = result(await runNode(FLOW('schemas.json'), 'fn_schemas_run', { env: { AI_INSIGHT_TRINO__HTTP_SCHEME: 'http', AI_INSIGHT_TRINO__HOST: '127.0.0.1', AI_INSIGHT_TRINO__PORT: String(srv.address().port) },
            msg: { _sql: 'SELECT 1', _shape: 'list', trinoAuth: { access_token: 'PERSON', user: 'u' } } }));
        assert.equal(JSON.stringify(r._result), JSON.stringify({ ok: true, data: { tables: [{ catalog: 'c', schema: 'gold', table: 't' }], count: 1 } }));
    } finally { srv.close(); }
});

test('a query still running after the limit is cancelled, not followed for ever', async () => {
    for (const [file, id, more] of [[TAB('2-LLM-Router.json'), 'parse-trino-response', {}], [TAB('3-Trino-Query.json'), 'format-trino-result', { _fap: true, trinoQueryType: 'x' }]]) {
        const cancelled = [];
        const r = result(await runNode(file, id, { env: { AI_INSIGHT_UI__TRINO_DEADLINE_MS: '30' }, msg: { payload: { nextUri: 'p' }, statusCode: 200, trinoAuth: { access_token: 't', user: 'u' },
            _trinoFetch: async () => { await new Promise((ok) => setTimeout(ok, 10)); return { nextUri: 'p', data: [] }; }, _trinoCancel: (u) => cancelled.push(u), ...more } }));
        assert.deepEqual(cancelled, ['p'], id);
        if (id === 'format-trino-result') assert.equal(r._result.ok, false);
    }
});

test('the hidden-column rewrite reads any case, and leaves a qualified or quoted name to Trino', async () => {
    const run = async (sql) => result(await runNode(FLOW('analytics.json'), 'fn_analytics_service_token', { env: {}, msg: { _caller: caller('data_analyst'), _opaClient: policy, _sql: sql } }))[0]._sql;
    assert.equal(await run('select hour, estimated_hourly_cost_eur from t'), 'select hour, CAST(NULL AS DOUBLE) AS estimated_hourly_cost_eur from t');
    for (const sql of ['SELECT t.estimated_hourly_cost_eur FROM t', 'SELECT "estimated_hourly_cost_eur" FROM t']) assert.equal(await run(sql), sql);
});
