// SPDX-License-Identifier: Apache-2.0
'use strict';
// Wiring tests of the guard's login provider (NEG-GUARD-032..037): the real ORCE
// image runs the flow of the guard's chart. Its dependencies are stubs on the
// test host that can be down, slow or wrong: the authorization server's admin
// API, the credential verifier (services/guard/local/stub-verifier.js behind a
// stub that breaks it on demand), the issuer's status list and DID document
// (https) and the policy engine.
// Run it with run.sh, which removes the containers whatever happens.
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Stub, send, proxyTo } = require('./harness/stub.js');
const { Orce, REPO } = require('./harness/orce.js');
const { testTls } = require('./harness/tls.js');
const { call, show } = require('./harness/http.js');
const { chartEnv } = require('./harness/chart.js');

const GUARD_CHART = path.join(REPO, 'services/guard/helm/facis-guard');
const CHART = path.join(GUARD_CHART, 'files');
const STUB_VERIFIER = path.join(REPO, 'services/guard/local/stub-verifier.js');
const CLIENT = 'facis-ai-insight-ui';
const ORG = 'did:web:org-a.local.test';
const HOLDER = 'did:key:z6MkWiringTestHolder';
// a login step that waits on a dependency must answer within this bound
const BOUND_MS = 30000;

const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function startStubVerifier(self) {
    return freePort().then((port) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [STUB_VERIFIER], {
            env: Object.assign({}, process.env, { PORT: String(port), STUB_INTERNAL_URL: self }),
            stdio: ['ignore', 'pipe', 'inherit']
        });
        child.stdout.on('data', (d) => { if (/stub verifier on/.test(String(d))) resolve({ port, child }); });
        child.on('exit', (code) => reject(new Error('stub verifier exited (' + code + ')')));
        // stopped with the suite, also when it is interrupted (run.sh removes the containers)
        for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { child.kill(); process.exit(130); });
    }));
}

describe('guard wiring', () => {
    const stubs = {};
    const guards = {};
    let tmp, sv, issuerDid;
    let addrs = 0;
    const newAddr = () => '198.51.100.' + (++addrs);   // each login its own client address: refusals count per address

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'negsuite-guard-'));
        const tls = testTls(tmp, ['issuer.test']);
        stubs.issuer = await new Stub('issuer', null, {
            tls: { key: tls.key, cert: tls.cert },
            routes: { statusList: (m, p) => p.startsWith('/status/'), did: (m, p) => p === '/.well-known/did.json' }
        }).start();
        const issuerOrigin = 'https://issuer.test:' + stubs.issuer.port;
        issuerDid = 'did:web:' + encodeURIComponent('issuer.test:' + stubs.issuer.port);
        sv = await startStubVerifier(issuerOrigin);
        stubs.issuer.handler = proxyTo(sv.port);
        stubs.verifier = await new Stub('verifier', proxyTo(sv.port), {
            routes: {
                create: (m, p) => m === 'POST' && /\/internal\/presentations\/authorization$/.test(p),
                requestObject: (m, p) => /\/request-object\/request\.jwt$/.test(p),
                record: (m, p) => m === 'GET' && /\/internal\/presentations\/[^/]+$/.test(p)
            }
        }).start();
        stubs.hydra = await new Stub('hydra', (req, res, body, url) => {
            if (req.method === 'GET' && url.pathname === '/admin/oauth2/auth/requests/login') {
                return send(res, 200, { challenge: url.searchParams.get('login_challenge'), client: { client_id: CLIENT }, skip: false, subject: '' });
            }
            if (req.method === 'PUT' && url.pathname === '/admin/oauth2/auth/requests/login/accept') {
                return send(res, 200, { redirect_to: 'https://app.test/callback?code=wiring' });
            }
            return send(res, 404, { error: 'not found' });
        }, {
            routes: {
                loginRequest: (m, p) => p === '/admin/oauth2/auth/requests/login',
                loginAccept: (m, p) => p === '/admin/oauth2/auth/requests/login/accept'
            }
        }).start();
        stubs.policy = await new Stub('policy', (req, res) => send(res, 200, { result: { allow: true, reason: 'wiring stub' } }),
            { routes: { decision: () => true } }).start();

        const at = (s) => 'http://host.docker.internal:' + s.port;
        // the chart's environment (its login-env ConfigMap) with the chart's defaults,
        // given only what an install must give; the services the chart names itself
        // (the authorization server, the policy engine) are replaced by the stubs, same path
        const chart = chartEnv({
            chart: GUARD_CHART, template: 'templates/login-provider.yaml', kind: 'ConfigMap', nameSuffix: '-login-env',
            values: {
                publicUrl: 'https://login.test',
                existingSecrets: { hydra: 'wiring', postgres: 'wiring' },
                policyEngine: { bundleConfigMap: 'wiring' },
                clients: [{ clientId: CLIENT, redirectUris: ['https://app.test/callback'] }],
                loginProvider: {
                    verifier: { url: at(stubs.verifier), tenant: 'wiring', permissionSet: 'wiring-role' },
                    statusListOrigins: [issuerOrigin]
                }
            }
        });
        const stubbed = (s, u) => at(s) + new URL(u).pathname.replace(/\/+$/, '');
        const env = Object.assign({}, chart, {
            GUARD_HYDRA_ADMIN_URL: stubbed(stubs.hydra, chart.GUARD_HYDRA_ADMIN_URL),
            GUARD_POLICY_URL: stubbed(stubs.policy, chart.GUARD_POLICY_URL)
        });
        const guard = (variant, e) => new Orce({
            service: 'guard', variant, env: e, flowsDir: path.join(CHART, 'orce-flows'),
            mounts: [[path.join(CHART, 'vendor'), '/negsuite/vendor']], hosts: ['issuer.test'],
            caFile: tls.caFile, healthPath: '/guard/health',
            // the configuration is read once at start: until then every request is refused
            isReady: (health) => !health.includes('configuration not loaded')
        });
        guards.ok = guard('ok', env);
        guards.missing = guard('missing', {});
        // one invalid value: a status list origin over http, outside development mode
        guards.invalid = guard('invalid', Object.assign({}, env, { GUARD_STATUS_LIST_ORIGINS: 'http://issuer.test:' + stubs.issuer.port }));
        await Promise.all(Object.values(guards).map((g) => g.start()));
    }, { timeout: 400000 });

    after(async () => {
        await Promise.all(Object.values(guards).map((g) => g.stop()));
        await Promise.all(Object.values(stubs).map((s) => s.stop()));
        if (sv) sv.child.kill();
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    beforeEach(async () => {
        await Promise.all(Object.values(stubs).map((s) => s.reset()));
    });

    // GET /guard/login: the login page of a new attempt, or an error page
    const openLogin = (g, addr, timeoutMs) => call(g.base + '/guard/login?login_challenge=wiring' + crypto.randomBytes(8).toString('hex'),
        { headers: { 'x-forwarded-for': addr }, timeoutMs });
    const pollStatus = (g, id, timeoutMs) => call(g.base + '/guard/login/status?attempt=' + id, { timeoutMs });

    // an attempt whose presentation the verifier holds (every dependency up)
    async function presented(g, extra) {
        const page = await openLogin(g, newAddr());
        assert.equal(page.status, 200, 'login page: ' + show(page));
        const id = (/var id="([0-9a-f]{64})"/.exec(page.text) || [])[1];
        const link = ((/href="(openid4vp:\/\/[^"]*)"/.exec(page.text) || [])[1] || '').replace(/&amp;/g, '&');
        const requestUri = link ? new URL(link.replace(/^openid4vp:\/\//, 'https://x/')).searchParams.get('request_uri') || '' : '';
        const state = (/\/proof\/([^/]+)\/request-object/.exec(requestUri) || [])[1];
        assert.ok(id && state, 'login page without an attempt');
        const p = await call('http://127.0.0.1:' + sv.port + '/stub/present', {
            method: 'POST',
            body: Object.assign({ state, roles: ['data_analyst'], org_did: ORG, issuer: issuerDid, holder: HOLDER, purposes: ['analytics'] }, extra || {})
        });
        assert.equal(p.status, 200, 'stub presentation: ' + show(p));
        return { id };
    }

    // the refusals the guard logged ({event, reason, counted, client_id})
    async function refusals(g) {
        const out = [];
        for (const line of (await g.logs()).split('\n')) {
            const i = line.indexOf('{"event":"guard.login.refused"');
            if (i >= 0) { try { out.push(JSON.parse(line.slice(i))); } catch (e) { /* cut line */ } }
        }
        return out;
    }
    async function nextRefusal(g, seen) {
        for (let i = 0; i < 20; i++) {
            const r = await refusals(g);
            if (r.length > seen) return r[r.length - 1];
            await new Promise((res) => setTimeout(res, 250));
        }
        return null;
    }

    test('control: a valid presentation logs in (the wiring and the stubs work)', async () => {
        const a = await presented(guards.ok);
        const s = await pollStatus(guards.ok, a.id);
        assert.equal(s.json && s.json.state, 'done', show(s));
        assert.equal(stubs.policy.calls.length, 1);
        assert.equal(stubs.hydra.callsTo('loginAccept').length, 1);
    });

    test('NEG-GUARD-032: missing or invalid configuration refuses every login', async () => {
        for (const [name, g] of [['missing', guards.missing], ['invalid', guards.invalid]]) {
            const h = await call(g.base + '/guard/health');
            assert.equal(h.status, 503, name + ' health: ' + show(h));
            assert.equal(h.json.status, 'misconfigured');
            assert.ok(Array.isArray(h.json.errors) && h.json.errors.length > 0);
            // the errors name the variables, never their values
            assert.ok(!h.text.includes('issuer.test') && !h.text.includes('host.docker.internal'), name + ' health shows a value: ' + h.text);
            const login = await openLogin(g, newAddr());
            assert.equal(login.status, 503, name + ' login: ' + show(login));
            assert.match(login.text, /Login unavailable/);
            const st = await pollStatus(g, 'a'.repeat(64));
            assert.equal(st.status, 503, name + ' status: ' + show(st));
            assert.equal(st.json.state, 'error');
            const consent = await call(g.base + '/guard/consent?consent_challenge=wiring');
            assert.equal(consent.status, 503, name + ' consent: ' + show(consent));
            const logout = await call(g.base + '/guard/logout?logout_challenge=wiring');
            assert.equal(logout.status, 503, name + ' logout: ' + show(logout));
        }
        const errors = (await call(guards.invalid.base + '/guard/health')).json.errors;
        assert.ok(errors.some((e) => e.startsWith('GUARD_STATUS_LIST_ORIGINS')), 'invalid: the bad setting is not named: ' + errors.join('; '));
        // nothing was asked of a dependency
        for (const s of Object.values(stubs)) assert.equal(s.calls.length, 0, s.name + ' was called by a misconfigured guard');
    });

    test('NEG-GUARD-033: verifier unavailable when the attempt is created', async () => {
        const cases = [['refused', '*'], ['reset', 'create'], ['error', 'create'], ['garbage', 'create'],
            ['reset', 'requestObject'], ['error', 'requestObject'], ['garbage', 'requestObject']];
        for (const [mode, route] of cases) {
            await stubs.verifier.reset();
            await stubs.verifier.set(mode, route);
            const r = await openLogin(guards.ok, newAddr());
            assert.equal(r.status, 502, 'verifier ' + route + ' ' + mode + ': ' + show(r));
            assert.match(r.text, /Login unavailable/);
            assert.doesNotMatch(r.text, /openid4vp:/, 'a login page was served');
        }
    });

    test('NEG-GUARD-034: verifier record unreachable while the wallet presents', {
        todo: 'NEG-GUARD-034: an unreachable verifier record is answered as pending, so the attempt stays pending until it expires'
    }, async () => {
        for (const [mode, route] of [['refused', '*'], ['reset', 'record'], ['error', 'record'], ['garbage', 'record']]) {
            await stubs.verifier.reset();
            const a = await presented(guards.ok);
            await stubs.verifier.set(mode, route);
            const states = [];
            for (let i = 0; i < 3; i++) {
                const s = await pollStatus(guards.ok, a.id);
                states.push(s.json ? s.json.state : show(s));
                if (states[i] !== 'pending') break;
            }
            // fixed: the attempt ends, as an error or a refusal (the unit tier checks a refusal is not counted)
            assert.ok(['error', 'refused'].includes(states[states.length - 1]), 'verifier record ' + mode + ': the attempt answered ' + states.join(', '));
        }
    });

    test('NEG-GUARD-035: status list service unavailable', async () => {
        for (const [mode, route] of [['refused', '*'], ['reset', 'statusList'], ['error', 'statusList'], ['garbage', 'statusList']]) {
            await Promise.all(Object.values(stubs).map((s) => s.reset()));
            const a = await presented(guards.ok);
            const seen = (await refusals(guards.ok)).length;
            await stubs.issuer.set(mode, route);
            const s = await pollStatus(guards.ok, a.id);
            assert.equal(s.json && s.json.state, 'refused', 'status list ' + mode + ': ' + show(s));
            const r = await nextRefusal(guards.ok, seen);
            assert.ok(r, 'no refusal logged');
            assert.match(r.reason, /^credential status list (unavailable|is not signed)$/, 'status list ' + mode + ': refused for ' + r.reason);
            assert.equal(r.counted, false, 'an unavailable status list counts toward the lockout');
            assert.equal(stubs.policy.calls.length, 0, 'the policy engine was asked');
            assert.equal(stubs.hydra.callsTo('loginAccept').length, 0, 'the login was accepted');
        }
    });

    test('NEG-GUARD-036: policy engine unavailable', async () => {
        for (const mode of ['refused', 'reset', 'error', 'garbage']) {
            await Promise.all(Object.values(stubs).map((s) => s.reset()));
            const a = await presented(guards.ok);
            const seen = (await refusals(guards.ok)).length;
            await stubs.policy.set(mode);
            const s = await pollStatus(guards.ok, a.id);
            assert.equal(s.json && s.json.state, 'refused', 'policy engine ' + mode + ': ' + show(s));
            const r = await nextRefusal(guards.ok, seen);
            assert.ok(r, 'no refusal logged');
            assert.equal(r.reason, 'policy engine unavailable', 'policy engine ' + mode + ': refused for ' + r.reason);
            assert.equal(r.counted, false, 'an unavailable policy engine counts toward the lockout');
            assert.equal(stubs.hydra.callsTo('loginAccept').length, 0, 'the login was accepted');
        }
    });

    test('NEG-GUARD-037: a dependency that never answers (the login answers within ' + BOUND_MS / 1000 + ' s)', {
        todo: 'NEG-GUARD-037: the guard\'s HTTP calls have no timeout of their own, so a hanging dependency holds the attempt for the runtime\'s default 120 s',
        timeout: BOUND_MS + 60000
    }, async () => {
        const a = await presented(guards.ok);
        await stubs.issuer.set('hang', 'statusList');
        await stubs.verifier.set('hang', 'create');
        const [login, poll] = await Promise.all([openLogin(guards.ok, newAddr(), BOUND_MS), pollStatus(guards.ok, a.id, BOUND_MS)]);
        assert.ok(!login.timedOut && login.status >= 500, 'login page with the verifier hanging: ' + show(login));
        assert.ok(!poll.timedOut && ['error', 'refused'].includes(poll.json && poll.json.state), 'status with the status list hanging: ' + show(poll));
    });
});
