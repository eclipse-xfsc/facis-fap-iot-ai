// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// ui-dispatcher.spec.js — the dispatcher's token check and what depends on it,
// with the real node bodies (the DSP connector's run-node.js harness) and a real
// JWKS endpoint: no action but ping without a verified token, no SQL from the
// client, the administrator role for the administration, and answers sent to
// the socket that asked.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { runNode } = require('../../../../dsp-connector/orce/tests/harness/run-node.js');

const TAB = (f) => path.join(__dirname, '../../../flows/tabs', f);
const DISPATCHER = TAB('0-Dispatcher.json');
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [Object.assign(rsa.publicKey.export({ format: 'jwk' }), { kid: 'r' }), Object.assign(ec.publicKey.export({ format: 'jwk' }), { kid: 'e' })] };
let server, ENV, fetches = 0, up = true;
test.before(async () => {
    server = http.createServer((q, r) => { fetches++; r.statusCode = up ? 200 : 500; r.end(JSON.stringify(jwks)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    ENV = { AI_INSIGHT_AUTH__ISSUER: 'https://login.example.org/', AI_INSIGHT_AUTH__JWKS_URL: 'http://127.0.0.1:' + server.address().port + '/jwks',
        AI_INSIGHT_AUTH__AUDIENCE: 'facis-ai-insight' };
});
test.after(() => server.close());

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims, head, key) {
    const now = Math.floor(Date.now() / 1000);
    const input = b64(Object.assign({ alg: 'RS256', kid: 'r' }, head)) + '.' +
        b64(Object.assign({ iss: 'https://login.example.org/', aud: ['facis-ai-insight'], sub: 'did:jwk:x', iat: now, exp: now + 300, roles: ['data_analyst'] }, claims));
    return input + '.' + crypto.sign('sha256', Buffer.from(input), key || rsa.privateKey).toString('base64url');
}
const cmd = (action, t, extra) => Object.assign({ _req: { type: 'command', action, requestId: 'r1', token: t }, _socketId: 'sock' }, extra);
async function gate(msg, env, flowCtx, globalCtx) {
    const r = await runNode(DISPATCHER, 'fn_dispatcher_auth', { msg, env: Object.assign({}, ENV, env), flowCtx: flowCtx || new Map(), globalCtx: globalCtx || new Map() });
    assert.deepEqual(r.errors, []);
    for (let i = 0; i < 100 && !r.sent.length && !r.result; i++) await new Promise((ok) => setTimeout(ok, 10));
    const out = r.sent.length ? r.sent[0] : r.result;
    return { pass: out[0], refused: out[1] && out[1]._result.errors.action };
}

test('wiring: validate -> verify token -> switch, refusals answered', () => {
    const nodes = JSON.parse(require('fs').readFileSync(DISPATCHER, 'utf8'));
    const n = (id) => nodes.find((x) => x.id === id);
    assert.deepEqual(n('fn_dispatcher_validate').wires, [['fn_dispatcher_auth'], ['fn_build_response']]);
    assert.deepEqual(n('fn_dispatcher_auth').wires, [['switch_dispatcher_action'], ['fn_build_response']]);
    const intoSwitch = nodes.filter((x) => JSON.stringify(x.wires || []).includes('"switch_dispatcher_action"')).map((x) => x.id);
    assert.deepEqual(intoSwitch, ['fn_dispatcher_auth'], 'nothing else reaches the switch');
});

test('a verified token passes (RSA and EC keys) and gives the caller', async () => {
    const a = await gate(cmd('alerts.list', token()));
    assert.equal(a.pass._caller.sub, 'did:jwk:x');
    assert.deepEqual([...a.pass._caller.roles], ['data_analyst']);
    assert.equal(a.pass._caller.lakehouse, undefined, 'a token for the dashboard only stays out of the lakehouse');
    const both = token({ aud: ['facis-ai-insight', 'facis-lakehouse'], lakehouse_user: 'did:jwk:x|did:web:o|data_analyst|analytics', purpose: ['analytics'], org_did: 'did:web:o' });
    const globalCtx = new Map(), l = (await gate(cmd('alerts.list', both, { _socketId: 'sock' }), {}, undefined, globalCtx)).pass._caller;
    assert.equal(JSON.stringify([l.lakehouse, l.purpose, l.org_did]), JSON.stringify([{ access_token: both, user: 'did:jwk:x|did:web:o|data_analyst|analytics' }, ['analytics'], 'did:web:o']));
    assert.equal(globalCtx.get('uiSocketUsers').sock, l.lakehouse.user);
    assert.equal((await gate(cmd('alerts.list', token({ aud: ['facis-ai-insight', 'facis-lakehouse'] })))).pass._caller.lakehouse, undefined, 'without a lakehouse user');
    const input = token({}, { alg: 'ES256', kid: 'e' }).split('.').slice(0, 2).join('.');
    const es = input + '.' + crypto.sign('sha256', Buffer.from(input), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    assert.ok((await gate(cmd('alerts.list', es))).pass);
});

test('refused: no token, another key, issuer, audience, expired, alg tricks', async () => {
    const now = Math.floor(Date.now() / 1000);
    const hmac = (() => { const i = token({}, { alg: 'HS256' }).split('.').slice(0, 2).join('.'); return i + '.' + crypto.createHmac('sha256', rsa.publicKey.export({ type: 'spki', format: 'pem' })).update(i).digest('base64url'); })();
    const cases = [[undefined, /unauthorized/], ['x', /unauthorized/], ['a.b.c', /unauthorized/], [token({}, {}, other.privateKey), /signature/], [token({ iss: 'https://evil/' }), /issuer/],
        [token({ aud: ['another-app'] }), /audience/], [token({ aud: undefined }), /audience/], [token({ exp: now - 60 }), /^token_expired/], [token({ exp: undefined }), /^token_expired/], [token({ nbf: now + 600 }), /not yet/],
        [token({}, { alg: 'none' }), /not supported/], [hmac, /not supported/], [token({}, { kid: 'e' }), /unknown signing key/], [token({}, { kid: 'zz' }), /unknown signing key/], [token({}, { alg: '__proto__' }), /not supported/], ['x'.repeat(20000), /malformed/]];
    for (const [t, why] of cases) {
        const r = await gate(cmd('analytics.overview', t));
        assert.ok(!r.pass, String(why));
        assert.match(r.refused, why);
    }
    const forged = await gate(cmd('admin.users', undefined, { _caller: { sub: 'x', roles: ['administrator'] } }));
    assert.ok(!forged.pass);
    const kept = await gate(cmd('admin.users', token(), { _caller: { sub: 'x', roles: ['administrator'] } }));
    assert.deepEqual([...kept.pass._caller.roles], ['data_analyst'], 'what the client sent is replaced');
});

test('ping needs no token, and carries no forged caller', async () => {
    const r = await gate(cmd('ping', undefined, { _caller: { roles: ['administrator'] } }), { AI_INSIGHT_AUTH__ISSUER: '' });
    assert.ok(r.pass);
    assert.equal(r.pass._caller, undefined);
});

test('unconfigured or issuer unreachable: fails closed; the local opt-out only lifts the audience', async () => {
    for (const k of ['ISSUER', 'JWKS_URL', 'AUDIENCE']) {
        assert.match((await gate(cmd('alerts.list', token()), { ['AI_INSIGHT_AUTH__' + k]: '' })).refused, /not_configured/);
    }
    assert.ok((await gate(cmd('alerts.list', token({ aud: 'x' })), { AI_INSIGHT_AUTH__AUDIENCE: '', AI_INSIGHT_AUTH__ALLOW_ANY_AUDIENCE: 'true' })).pass);
    up = false;
    assert.match((await gate(cmd('alerts.list', token()))).refused, /unavailable/);
    up = true;
});

test('the JWKS is cached, and unknown keys cannot make it refetch at will', async () => {
    const ctx = new Map();
    await gate(cmd('alerts.list', token()), {}, ctx);
    const before = fetches;
    await gate(cmd('alerts.list', token()), {}, ctx);
    for (let i = 0; i < 5; i++) await gate(cmd('alerts.list', token({}, { kid: 'zz' })), {}, ctx);
    assert.equal(fetches, before);
});

test('roles: the language model and the acknowledgement of alerts', async () => {
    assert.ok((await gate(cmd('llm.freeform', token()))).pass);
    assert.match((await gate(cmd('llm.freeform', token({ roles: ['operator'] })))).refused, /forbidden/);
    assert.ok((await gate(cmd('alerts.acknowledge', token({ roles: ['operator'] })))).pass);
    assert.match((await gate(cmd('alerts.acknowledge', token()))).refused, /forbidden/);
    assert.match((await gate(cmd('alerts.acknowledge', token({ roles: 'administrator' })))).refused, /forbidden/);
});

const ADMIN = path.join(__dirname, '../../flows/admin.json');
test('administration: the administrator role of the verified caller, before anything else', async () => {
    for (const c of [undefined, {}, { roles: ['operator'] }, { roles: 'administrator' }]) {
        const r = await runNode(ADMIN, 'fn_admin_route', { msg: { _req: { action: 'admin.users' }, _caller: c }, env: { KEYCLOAK_ADMIN_USER: 'u', KEYCLOAK_ADMIN_PASSWORD: 'p' } });
        assert.match((r.result || r.sent[0])._result.errors.action, /administrator role required/);
    }
    const r = await runNode(ADMIN, 'fn_admin_route', { msg: { _req: { action: 'admin.users' }, _caller: { roles: ['administrator'] } }, env: {} });
    assert.match((r.result || r.sent[0])._result.errors.system, /not configured/);
});

const TRINO = TAB('3-Trino-Query.json');
async function sql(details, trinoAuth) {
    const r = await runNode(TRINO, 'execute-trino-sql', { msg: { _fap: true, _socketId: 'sock', trinoAuth: trinoAuth === undefined ? { access_token: 't', user: 'did:web:svc' } : trinoAuth, originalTrinoRequest: { recordDetails: details } }, env: {} });
    return r.result;
}
test('trino.query: named queries only, no SQL and no SQL fragments from the client', async () => {
    const ok = await sql({ queryType: 'kpi-summary', params: { start_ts: '2026-07-01T00:00:00Z', end_ts: '2026-07-02T00:00:00+02:00' } });
    assert.match(ok[0].payload, /gold\.net_grid_hourly/);
    for (const d of [{ queryType: 'custom', sql: 'SELECT * FROM x' }, { queryType: '__proto__' },
        { queryType: 'kpi-summary', params: { start_ts: "2026-07-01T00:00:00Z') OR 1=1 --", end_ts: '2026-07-02T00:00:00Z' } }]) {
        const r = await sql(d);
        assert.equal(r[0], null, 'nothing is sent to Trino');
        assert.equal(r[1]._result.ok, false);
        assert.equal(r[1]._socketId, 'sock');
    }
    assert.equal((await sql({ queryType: 'kpi-summary' }, null))[0], null, 'no token: answered, nothing sent');
});
test('time bounds: timestamps, or the action is refused', async () => {
    const at = (params) => gate(cmd('llm.freeform', token(), { _req: { type: 'command', action: 'llm.freeform', requestId: 'r', token: token(), payload: { params } } }));
    for (const p of [{}, { start_ts: '', end_ts: null }, { start_ts: '2026-07-01T00:00:00Z', end_ts: '2026-07-02T00:00:00.123+02:00' }]) assert.ok((await at(p)).pass, JSON.stringify(p));
    for (const p of [{ start_ts: "2026-07-01T00:00:00Z') OR 1=1 --" }, { end_ts: ['2026-07-01T00:00:00Z'] }, { start_ts: 5 }, { start_ts: '2026-07-01T00:00:00Z\n' }]) {
        assert.match((await at(p)).refused, /invalid_request/);
    }
});

test('answers go to the socket that asked, never to everyone, whatever the subflow did', async () => {
    const r = await gate(cmd('insight.request', token()));
    assert.equal(r.pass._uiSocket, 'sock');
    for (const _socketId of [undefined, 'someone-else']) {
        const out = await runNode(DISPATCHER, 'fn_build_response', { msg: Object.assign({}, r.pass, { _socketId, _result: { ok: true, data: {} } }), env: {} });
        assert.equal(out.result._socketId, 'sock');
    }
    const spoof = await gate(cmd('ping', undefined, { _uiSocket: 'someone-else' }));
    assert.equal(spoof.pass._uiSocket, 'sock');
});

test('an answer without its socket is dropped, an event still goes to every client', async () => {
    const out = (msg) => runNode(DISPATCHER, 'fn_build_response', { msg, env: {} }).then((r) => r.result);
    assert.equal(await out({ _req: { action: 'alerts.list', requestId: 'r' }, _result: { ok: true, data: {} } }), null);
    assert.equal((await out({ payload: { type: 'event', event: 'kpi.update' } })).payload.event, 'kpi.update');
});

test('schemas.describe: names are strings', async () => {
    for (const bad of [['a'], { a: 1 }, 5]) {
        const r = await runNode(path.join(__dirname, '../../flows/schemas.json'), 'fn_schemas_route', { msg: { _req: { action: 'schemas.describe', payload: { catalog: 'c', schema: bad, table: 't' } } }, env: {} });
        assert.deepEqual(r.errors, []);
        assert.equal(r.result._result.ok, false);
        assert.equal(r.result._sql, undefined);
    }
});

test('the administration checks the certificate of Keycloak', () => {
    const admin = require('fs').readFileSync(path.join(__dirname, '../../flows/admin.json'), 'utf8');
    assert.doesNotMatch(admin, /rejectUnauthorized: false/);
});

test('events go to the sockets that sent a verified token, until it expires, and to nobody else', async () => {
    const flowCtx = new Map();
    const globalCtx = new Map();
    const push = async () => {
        const r = await runNode(DISPATCHER, 'merge-session-send', { msg: { payload: { type: 'event', event: 'kpi.update', data: 1 } }, env: {}, flowCtx, globalCtx });
        assert.deepEqual(r.errors, []);
        assert.ok(Array.isArray(r.result[0]), 'addressed one by one, never a message without a socket');
        assert.ok(r.result[0].every((m) => m._socketId && m.payload.event === 'kpi.update'));
        return Array.from(r.result[0], (m) => m._socketId).sort();   // the node's arrays come from another context
    };
    const from = (socket, t, action) => gate(cmd(action || 'alerts.list', t, { _socketId: socket }), {}, flowCtx, globalCtx);
    assert.deepEqual(await push(), [], 'nobody is connected with a token');
    await from('anonymous', undefined);
    await from('anonymous', undefined, 'ping');
    await from('forged', token({}, {}, other.privateKey));
    await from('elsewhere', token({ aud: ['another'] }));
    await from('expired', token({ exp: Math.floor(Date.now() / 1000) - 60 }));
    assert.deepEqual(await push(), []);
    const exp = Math.floor(Date.now() / 1000) + 300;
    await from('a', token({ exp }));
    await from('b', token());
    await from('viewer', token({ roles: [] }));
    assert.deepEqual(await push(), ['a', 'b', 'viewer']);
    assert.equal(globalCtx.get('uiVerifiedSockets').a, exp * 1000);
    await from('a', undefined);
    assert.deepEqual(await push(), ['a', 'b', 'viewer'], 'a refused message neither adds nor removes');
    globalCtx.get('uiVerifiedSockets').a = Date.now() - 1;
    assert.deepEqual(await push(), ['b', 'viewer'], 'the token has expired');
    await from('c', token());
    assert.ok(!('a' in globalCtx.get('uiVerifiedSockets')), 'forgotten');
    const spoof = await from('d', token(), 'alerts.list');
    assert.equal(spoof.pass._uiSocket, 'd');
});

test('an answer goes to its socket only', async () => {
    const r = await runNode(DISPATCHER, 'merge-session-send', { msg: { _socketId: 'x', payload: { type: 'result' } }, env: {}, flowCtx: new Map([['uiVerifiedSockets', { y: Date.now() + 1e6 }]]) });
    assert.equal(r.result._socketId, 'x');
});

// the whole entrance, as a frame from the client meets it: normalize -> validate -> verify token -> switch
const OUTPUTS = ['insight', 'trino', 'llm', 'ping', 'bootstrap', 'alerts', 'data-sources', 'provenance', 'integrations', 'schemas', 'admin', 'smart-city', 'data-products', 'analytics', 'unknown'];
async function enter(frame, uib) {
    const step = async (id, msg) => {
        const r = await runNode(DISPATCHER, id, { msg, env: ENV, flowCtx: new Map() });
        assert.deepEqual(r.errors, []);
        return r.sent.length ? r.sent[0] : r.result;
    };
    // what uibuilder 7.5.0 does: _socketId only when the client sent none, _uib merged, the server's value last
    const msg = Object.assign({ _socketId: 'asker' }, frame, uib === null ? {} : { _uib: Object.assign({}, frame._uib, { _socketId: 'asker' }) });
    const r = await runNode(DISPATCHER, 'fn_dispatcher_normalize', { msg, env: ENV });
    assert.deepEqual(r.errors, []);
    if (!r.result) return { dropped: true };
    const v = await step('fn_dispatcher_validate', r.result);
    if (v[1]) return { refused: v[1]._result.errors.action, msg: v[1] };
    const a = await step('fn_dispatcher_auth', v[0]);
    if (a[1]) return { refused: a[1]._result.errors.action, msg: a[1] };
    const out = await step('switch_dispatcher_action', a[0]);
    const i = out.findIndex(Boolean);
    return { to: OUTPUTS[i], msg: out[i] };
}
const frame = (action, extra) => Object.assign({ type: 'command', action, requestId: 'x' }, extra);

test('a ping carrying internal fields is a ping, whatever they say', async () => {
    const data = { recordDetails: { userQuestion: 'q' } };
    for (const topic of ['llm.freeform', 'trino.query', 'insight.request', 'init']) {
        const r = await enter(frame('ping', { _legacy: { topic }, data }));
        assert.equal(r.to, 'ping', topic);
    }
    const r = await enter(frame('ping', { _legacy: { topic: 'llm.freeform' }, _req: { action: 'admin.users' }, _caller: { roles: ['administrator'] },
        _result: { ok: true }, _malformed: true, _uiSocket: 'other', _sessionId: 's', _sql: 'SELECT 1', data, url: 'http://x/', headers: { a: 'b' },
        req: { headers: { authorization: 'x' } }, rejectUnauthorized: false, topic: 't', error: {}, payload: { any: 1 } }));
    assert.equal(r.to, 'ping');
    assert.deepEqual(Object.keys(r.msg).sort(), ['_msgid', '_req', '_socketId', '_uiSocket'], 'nothing else goes further');
    assert.equal(r.msg._uiSocket, 'asker');
});

test('a role check cannot be walked around with internal fields', async () => {
    const extra = { _legacy: { topic: 'llm.freeform' }, data: { recordDetails: {} }, token: token({ roles: ['operator'] }) };
    assert.equal((await enter(frame('alerts.list', extra))).to, 'alerts');
    assert.match((await enter(frame('llm.freeform', extra))).refused, /forbidden/);
    assert.match((await enter(frame('llm.freeform', { _caller: { roles: ['administrator'] } }))).refused, /token is required/);
});

test('the envelope is the only input of an action', async () => {
    const data = { recordDetails: { params: { start_ts: 'not a timestamp' } }, session: { _socketId: 'other' } };
    for (const payload of [undefined, null, 'x', 5, [1], {}]) {
        const r = await enter(frame('llm.freeform', { token: token(), payload, data }));
        assert.equal(r.to, 'llm');
        assert.equal(r.msg.data, undefined);
        assert.deepEqual(Object.keys(r.msg._req.payload), []);
    }
    const inData = await enter({ data: frame('llm.freeform', { token: token(), payload: { params: { start_ts: 'not a timestamp' } } }) });
    assert.match(inData.refused, /invalid_request/);
});

test('topic-based messages and junk are answered as malformed', async () => {
    for (const f of [{ topic: 'llm.freeform', payload: {} }, { data: { topic: 'trino.query' } }, { topic: 'ping', token: token() }, {},
        { payload: 'x' }, { data: null }, { data: [] }, frame(['ping']), { type: 'command', action: 'ping' }]) {
        const r = await enter(f);
        assert.match(r.refused || '', /malformed envelope/, JSON.stringify(f));
        assert.equal(r.msg._socketId, 'asker');
    }
});

test('the socket is the one uibuilder reports, never the one the client names', async () => {
    const other = { _socketId: 'other', _uiSocket: 'other', _uib: { _socketId: 'other', clientId: 'other' } };
    const ping = await enter(frame('ping', other));
    assert.deepEqual([ping.msg._socketId, ping.msg._uiSocket], ['asker', 'asker']);
    const bad = await enter(Object.assign({ topic: 'x' }, other));
    assert.equal(bad.msg._socketId, 'asker');
    assert.ok((await enter(frame('ping'), null)).dropped, 'without it, the message is dropped');
    // the node above relies on this setting; without it, uibuilder passes on the _uib the client sent
    for (const f of [DISPATCHER, path.join(__dirname, '../../../flows/flows.full.json')]) {
        const uib = JSON.parse(require('fs').readFileSync(f, 'utf8')).filter((n) => n.type === 'uibuilder');
        assert.deepEqual(uib.map((n) => n.showMsgUib), [true]);
    }
    const nodes = JSON.parse(require('fs').readFileSync(DISPATCHER, 'utf8'));
    assert.deepEqual(nodes.filter((n) => JSON.stringify(n.wires || []).includes('"fn_dispatcher_auth"')).map((n) => n.id), ['fn_dispatcher_validate']);
    assert.deepEqual(nodes.filter((n) => JSON.stringify(n.wires || []).includes('"fn_dispatcher_validate"')).map((n) => n.id), ['fn_dispatcher_normalize']);
});

test('the connections endpoint returns a count, nothing about the connections', async () => {
    // NEG-AI-038: behind the internal bearer token; without it, 401
    const denied = await runNode(TAB('4-Session-Context.json'), 'fn_internal_connections', { msg: { req: { headers: {} } }, env: {}, flowCtx: new Map() });
    assert.equal(denied.result.statusCode, 401);
    for (const ids of [[], ['a', 'b']]) {
        const flowCtx = new Map([['sessions', Object.fromEntries(ids.map((id) => [id, { connectedAt: 1, messageCount: 0 }]))]]);
        const r = await runNode(TAB('4-Session-Context.json'), 'fn_internal_connections', {
            msg: { req: { headers: { authorization: 'Bearer internal-token' } } },
            env: { FACIS_INTERNAL_API_TOKEN: 'internal-token' }, flowCtx });
        assert.deepEqual(r.errors, []);
        assert.equal(JSON.stringify(r.result.payload), JSON.stringify({ count: ids.length }));
    }
});
