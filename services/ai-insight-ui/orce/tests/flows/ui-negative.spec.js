// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// ui-negative.spec.js — negative cases of the AI Insight UI: every action of the
// dispatcher without a token, with an expired or forged token, and with a token
// without the role it needs; the events pushed to sockets; the session table;
// the HTTP routes of the UI's ORCE (deploy, connections); the certificates of the
// UI's own calls. Real node bodies (the DSP connector's run-node.js harness) and
// a real JWKS endpoint.
//
// A test marked { todo } asserts the fail-closed behaviour the code does not
// have yet (a known gap, see ops/negative/cases.yaml): it runs and fails without
// failing the suite. Remove the todo when the gap is closed.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { runNode } = require('../../../../dsp-connector/orce/tests/harness/run-node.js');

const TAB = (f) => path.join(__dirname, '../../../flows/tabs', f);
const SUB = (f) => path.join(__dirname, '../../flows', f);
const DISPATCHER = TAB('0-Dispatcher.json');
const SESSION = TAB('4-Session-Context.json');
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [Object.assign(rsa.publicKey.export({ format: 'jwk' }), { kid: 'r' })] };
let server, ENV;
test.before(async () => {
    server = http.createServer((q, r) => { r.statusCode = 200; r.end(JSON.stringify(jwks)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    ENV = { AI_INSIGHT_AUTH__ISSUER: 'https://login.example.org/', AI_INSIGHT_AUTH__JWKS_URL: 'http://127.0.0.1:' + server.address().port + '/jwks',
        AI_INSIGHT_AUTH__AUDIENCE: 'facis-ai-insight' };
});
test.after(() => server.close());

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims, key) {
    const now = Math.floor(Date.now() / 1000);
    const input = b64({ alg: 'RS256', kid: 'r' }) + '.' +
        b64(Object.assign({ iss: 'https://login.example.org/', aud: ['facis-ai-insight'], sub: 'did:jwk:x', iat: now, exp: now + 300, roles: ['data_analyst'] }, claims));
    return input + '.' + crypto.sign('sha256', Buffer.from(input), key || rsa.privateKey).toString('base64url');
}

// a frame from the client, as the uibuilder node hands it over: normalize -> validate -> verify token
async function enter(frame, flowCtx) {
    const ctx = flowCtx || new Map();
    const step = async (id, msg) => {
        const r = await runNode(DISPATCHER, id, { msg, env: ENV, flowCtx: ctx });
        assert.deepEqual(r.errors, []);
        return r.sent.length ? r.sent[0] : r.result;
    };
    const n = await runNode(DISPATCHER, 'fn_dispatcher_normalize', { msg: Object.assign({ _socketId: 'asker', _uib: { _socketId: 'asker' } }, frame), env: ENV });
    const v = await step('fn_dispatcher_validate', n.result);
    if (v[1]) return { refused: v[1]._result.errors.action };
    const a = await step('fn_dispatcher_auth', v[0]);
    if (a[1]) return { refused: a[1]._result.errors.action };
    return { passed: a[0] };
}
const frame = (action, t) => Object.assign({ type: 'command', action, requestId: 'x', payload: {} }, t === undefined ? {} : { token: t });

// every action the dispatcher routes (the switch and the subflows), ping aside
const ACTIONS = [
    'insight.request', 'init', 'trino.query', 'llm.freeform', 'bootstrap.session',
    'alerts.list', 'alerts.detail', 'alerts.acknowledge',
    'data-sources.list', 'provenance.insights', 'provenance.transfers', 'integrations.health',
    'schemas.list', 'schemas.describe', 'admin.users', 'admin.roles', 'admin.access',
    'smart-city.events.current', 'smart-city.events.history', 'smart-city.events.recent', 'smart-city.events.zones',
    'smart-city.streetlights.current', 'smart-city.streetlights.history', 'smart-city.streetlights.list',
    'smart-city.traffic.current', 'smart-city.traffic.history', 'smart-city.traffic.summary', 'smart-city.traffic.zones',
    'smart-city.weather.current', 'smart-city.weather.history', 'smart-city.zones.detail', 'smart-city.zones.list',
    'data-products.list', 'data-products.detail', 'data-products.energy.list', 'data-products.city.list',
    'analytics.anomalies', 'analytics.correlations', 'analytics.meters.history', 'analytics.pv.history',
    'analytics.recommendations', 'analytics.trends', 'analytics.weather.history', 'no-such.action',
];

test('dispatcher: the action table covers every action the switch and the subflows route', () => {
    const named = new Set();
    const files = [DISPATCHER, ...fs.readdirSync(path.join(__dirname, '../../flows')).map(SUB)];
    for (const f of files) {
        for (const n of JSON.parse(fs.readFileSync(f, 'utf8'))) {
            for (const m of String(n.func || '').matchAll(/(?:action === |case )'([a-z-]+\.[a-zA-Z.-]+)'/g)) named.add(m[1]);
            for (const m of String(n.func || '').matchAll(/'((?:smart-city|data-products|analytics|admin|schemas)\.[a-zA-Z.-]+)'\s*:/g)) named.add(m[1]);
        }
    }
    const missing = [...named].filter((a) => a !== 'ping' && !ACTIONS.includes(a));
    assert.deepEqual(missing, []);
});

test('dispatcher: every action but ping is refused without a token, with an expired, a forged or a foreign token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const bad = [
        [undefined, /^unauthorized: a token is required/],
        ['', /^unauthorized: a token is required/],
        ['not.a.token', /^unauthorized: malformed token/],
        [token({ exp: now - 60 }), /^token_expired/],
        [token({}, other.privateKey), /^unauthorized: token signature invalid/],
        [token({ iss: 'https://evil.example.org/' }), /^unauthorized: unexpected token issuer/],
        [token({ aud: ['another-app'] }), /^unauthorized: token is for another audience/],
    ];
    for (const action of ACTIONS) {
        for (const [t, why] of bad) {
            const r = await enter(frame(action, t));
            assert.ok(!r.passed, action + ' passed with ' + why);
            assert.match(r.refused, why, action);
        }
    }
});

test('dispatcher: an action carried in data or with a forged caller is refused all the same', async () => {
    for (const action of ACTIONS) {
        const r = await enter({ data: frame(action), _caller: { sub: 'admin', roles: ['administrator'] }, _req: { action, token: token() } });
        assert.match(r.refused, /^unauthorized: a token is required/, action);
    }
});

// The roles an action needs: the dispatcher's own list, the administration in its
// subflow, and for the others the role the application's pages ask for (router
// meta: integrations, schemas and provenance are not for viewers). A token with
// another role, or none, is refused by the dispatcher or by the subflow's first node.
const ENTRY = {
    'trino.query': [TAB('3-Trino-Query.json'), 'prepare-trino-auth'],
    'integrations.health': [SUB('integrations.json'), 'fn_int_probe'],
    'schemas.list': [SUB('schemas.json'), 'fn_schemas_route'],
    'schemas.describe': [SUB('schemas.json'), 'fn_schemas_route'],
    'provenance.insights': [SUB('provenance.json'), 'switch_provenance_action'],
    'provenance.transfers': [SUB('provenance.json'), 'switch_provenance_action'],
    'admin.users': [SUB('admin.json'), 'fn_admin_route'],
    'admin.roles': [SUB('admin.json'), 'fn_admin_route'],
    'admin.access': [SUB('admin.json'), 'fn_admin_route'],
};
const ROLE_CASES = [
    ['llm.freeform', [['operator'], []]],
    ['alerts.acknowledge', [['data_analyst'], []]],
    ['admin.users', [['data_analyst'], ['operator'], []]],
    ['admin.roles', [['data_analyst'], []]],
    ['admin.access', [['data_analyst'], []]],
    ['trino.query', [[]], { todo: 'NEG-AI-033: trino.query runs a query on the lakehouse for any verified token, without a role' }],
    ['integrations.health', [[]], { todo: 'NEG-AI-034: the role is only checked by the application\'s pages; the dispatcher and the subflow serve any verified token' }],
    ['schemas.list', [[]], { todo: 'NEG-AI-034: the role is only checked by the application\'s pages; the dispatcher and the subflow serve any verified token' }],
    ['schemas.describe', [[]], { todo: 'NEG-AI-034: the role is only checked by the application\'s pages; the dispatcher and the subflow serve any verified token' }],
    ['provenance.insights', [[]], { todo: 'NEG-AI-034: the role is only checked by the application\'s pages; the dispatcher and the subflow serve any verified token' }],
    ['provenance.transfers', [[]], { todo: 'NEG-AI-034: the role is only checked by the application\'s pages; the dispatcher and the subflow serve any verified token' }],
];
for (const [action, roleSets, known = {}] of ROLE_CASES) {
    test('dispatcher: a token without the role is refused — ' + action, known, async () => {
        for (const roles of roleSets) {
            const r = await enter(frame(action, token({ roles })));
            if (r.refused) {
                assert.match(r.refused, /^forbidden/, action + ' ' + JSON.stringify(roles));
                continue;
            }
            const [file, id] = ENTRY[action] || [];
            assert.ok(file, action + ' passed the dispatcher with ' + JSON.stringify(roles));
            const s = await runNode(file, id, { msg: r.passed, env: { KEYCLOAK_ADMIN_USER: 'u', KEYCLOAK_ADMIN_PASSWORD: 'p' } });
            const out = [].concat(s.sent.length ? s.sent[0] : s.result).find(Boolean);
            assert.ok(out && out._result && out._result.ok === false && /role/.test(JSON.stringify(out._result.errors)),
                action + ' served with ' + JSON.stringify(roles));
        }
    });
}

// --- events pushed to sockets -------------------------------------------------------

async function push(flowCtx) {
    const r = await runNode(DISPATCHER, 'merge-session-send', { msg: { payload: { type: 'event', event: 'kpi.update', data: 1 } }, env: {}, flowCtx });
    return Array.from(r.result[0], (m) => m._socketId).sort();
}

test('events: a socket that never sent a valid token gets none', async () => {
    const ctx = new Map();
    const now = Math.floor(Date.now() / 1000);
    for (const [socket, t] of [['anon', undefined], ['forged', token({}, other.privateKey)], ['expired', token({ exp: now - 60 })], ['foreign', token({ aud: ['x'] })]]) {
        await runNode(DISPATCHER, 'fn_dispatcher_auth', { msg: { _req: { type: 'command', action: 'alerts.list', requestId: 'r', token: t }, _socketId: socket }, env: ENV, flowCtx: ctx });
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await push(ctx), []);
});

test('events: a socket gets none once its client has disconnected (logout closes the page)',
    { todo: 'NEG-AI-036: the disconnect is handled by the session tab, whose context the dispatcher does not read; events keep being addressed to the socket until its token expires' }, async () => {
        const dispatcherCtx = new Map();
        const sessionCtx = new Map();
        await runNode(DISPATCHER, 'fn_dispatcher_auth', { msg: { _req: { type: 'command', action: 'alerts.list', requestId: 'r', token: token() }, _socketId: 'alice' }, env: ENV, flowCtx: dispatcherCtx });
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(await push(dispatcherCtx), ['alice']);
        // the uibuilder control output goes to the session tab (link-to-session-control)
        await runNode(SESSION, 'fn_session_lifecycle', { msg: { uibuilderCtrl: 'client disconnect', _socketId: 'alice' }, env: {}, flowCtx: sessionCtx });
        assert.deepEqual(await push(dispatcherCtx), []);
    });

test('sessions: connections without a token do not evict the sessions of other users',
    { todo: 'NEG-AI-037: every socket connect, with or without a token, takes a session; at 1000 the oldest 10% are dropped' }, async () => {
        // alice is connected, then 999 sockets connect without ever sending a token
        const sessions = { alice: { connectedAt: Date.now() - 1000, conversationHistory: [{ q: 'what changed?' }], messageCount: 1, preferences: {} } };
        for (let i = 0; i < 999; i++) sessions['anonymous-' + i] = { connectedAt: Date.now(), conversationHistory: [], messageCount: 0, preferences: {} };
        const ctx = new Map([['sessions', sessions]]);
        // one more anonymous connect (the real node)
        await runNode(SESSION, 'fn_session_lifecycle', { msg: { uibuilderCtrl: 'client connect', _socketId: 'anonymous-999' }, env: {}, flowCtx: ctx });
        assert.ok(ctx.get('sessions').alice, 'alice\'s session was evicted by anonymous connections');
    });

// --- the HTTP routes of the UI's ORCE --------------------------------------------

test('connections endpoint: refused without a login',
    { todo: 'NEG-AI-038: GET /api/v1/_internal/connections answers anyone (a count of the open sessions)' }, async () => {
        const nodes = JSON.parse(fs.readFileSync(SESSION, 'utf8'));
        const httpIn = nodes.find((n) => n.type === 'http in' && n.url === '/api/v1/_internal/connections');
        const first = httpIn.wires[0][0];
        const r = await runNode(SESSION, first, { msg: { req: { headers: {} }, res: {} }, env: {}, flowCtx: new Map([['sessions', { a: {} }]]) });
        const out = [].concat(r.result).find(Boolean);
        assert.ok([401, 403].includes(out.statusCode), 'answered ' + out.statusCode);
    });

const DEPLOY = SUB('deploy.json');
async function deploy(authorization, env) {
    const r = await runNode(DEPLOY, 'fn_deploy_auth', { msg: { req: { headers: authorization === undefined ? {} : { authorization } }, payload: Buffer.from('PK') }, env: env || { FACIS_DEPLOY_TOKEN: 'deploy-secret-1' } });
    return r.result;
}
test('deploy endpoint: refused without the deploy token, with another or a part of it, and when no token is configured', async () => {
    for (const a of [undefined, '', 'Bearer', 'Bearer ', 'Bearer x', 'Bearer deploy-secret', 'Bearer deploy-secret-1x', 'Basic deploy-secret-1', 'deploy-secret-1', 'Bearer  deploy-secret-1']) {
        const [ok, refused] = await deploy(a);
        assert.equal(ok, null, String(a));
        assert.equal(refused.statusCode, 401, String(a));
    }
    for (const env of [{}, { FACIS_DEPLOY_TOKEN: '' }]) {
        const [ok, refused] = await deploy('Bearer ', env);
        assert.equal(ok, null);
        assert.ok(refused.statusCode >= 500);
    }
    const [ok] = await deploy('Bearer deploy-secret-1');
    assert.ok(ok, 'control: the right token passes');
});

test('deploy endpoint: the token is compared in constant time',
    { todo: 'NEG-AI-040: the deploy token is compared with !==, whose time depends on the matching prefix' }, () => {
        const node = JSON.parse(fs.readFileSync(DEPLOY, 'utf8')).find((n) => n.id === 'fn_deploy_auth');
        assert.ok((node.libs || []).some((l) => l.module === 'crypto'), 'no crypto lib');
        assert.match(node.func, /timingSafeEqual/);
        assert.doesNotMatch(node.func, /presented !== expected/);
    });

// --- the UI's own calls ------------------------------------------------------------

for (const file of ['analytics.json', 'data-products.json', 'schemas.json', 'smart-city.json', '5-KPI-Broadcast.json']) {
    test('outgoing calls: the certificates of Keycloak and Trino are checked — ' + file,
        { todo: 'NEG-AI-041: the Keycloak password grant and the Trino queries are sent without checking the certificate' }, () => {
            const p = file.includes('KPI') ? TAB(file) : SUB(file);
            const nodes = JSON.parse(fs.readFileSync(p, 'utf8'));
            assert.doesNotMatch(JSON.stringify(nodes.map((n) => n.func || '')), /rejectUnauthorized: false/);
            assert.deepEqual(nodes.filter((n) => n.type === 'tls-config' && n.verifyservercert === false).map((n) => n.id), []);
        });
}

test('insight proxy: a refusal of the AI Insight service reaches the client',
    { todo: 'NEG-AI-042: the proxy sends the service\'s 4xx/5xx answers to a catch node that does not exist, so the client gets no answer and times out' }, async () => {
        const p = TAB('1-AI-Insight-Proxy.json');
        const nodes = JSON.parse(fs.readFileSync(p, 'utf8'));
        // the node that formats the answer turns a refusal into an error result, when it gets it
        const r = await runNode(p, 'format-insight-response', { msg: { statusCode: 403, payload: { detail: 'Policy denied' }, _fap: true, originalAction: 'energy-summary' }, env: {} });
        assert.equal(r.result._result.ok, false);
        const req = nodes.find((n) => n.id === 'http-insight-request');
        const caught = nodes.some((n) => n.type === 'catch' && (!n.scope || n.scope.includes(req.id)));
        assert.ok(req.senderr === false || caught, 'senderr is on and no catch node covers the request');
    });
