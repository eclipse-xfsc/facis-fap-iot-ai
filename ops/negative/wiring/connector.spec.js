// SPDX-License-Identifier: Apache-2.0
'use strict';
// Wiring tests of the DSP connector (NEG-DSP-001, 011, 013..020, 024): the real
// ORCE image runs the flows of the connector's chart. Its dependencies are
// stubs on the test host that can be down, slow or wrong: the W-Stack crypto
// provider, the policy engine, the tenant's retrieval and storage services, a
// provider connector, and the issuer's status list and the participants'
// did:web documents (https). The database and Kafka are stand-ins inside the
// container (runtime/modules): no database, and Kafka publishes are logged.
// Three connectors run: "configured" (the chart's settings), "bare" (no
// settings at all) and "unknown" (unknown values for the two mode settings).
// Run it with run.sh, which removes the containers whatever happens.
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Stub, send, readJson } = require('./harness/stub.js');
const { Orce, REPO, IMAGE } = require('./harness/orce.js');
const { testTls } = require('./harness/tls.js');
const { call, show } = require('./harness/http.js');
const { chartEnv } = require('./harness/chart.js');
const fx = require(path.join(REPO, 'services/dsp-connector/orce/tests/harness/sdjwt-fixtures.js'));

const CONNECTOR_CHART = path.join(REPO, 'services/dsp-connector/helm/facis-dsp-connector');
const CHART = path.join(CONNECTOR_CHART, 'files');
// what the chart requires; the settings script reads none of it
const CHART_SECRETS = ['dsp.hmacSecret', 'dsp.pg.password', 'dedicatedOrce.adminToken', 'dsp.serviceIdentity.credentialSecret', 'dsp.serviceIdentity.openbao.role',
    'dsp.serviceIdentity.openbao.key', 'dsp.serviceIdentity.openbao.address', 'dsp.serviceIdentity.tokenUrl'].flatMap((k) => ['--set', k + '=https://x.test/x']);
const DATASET = 'dataset:facis:net-grid-hourly';
const OFFER = 'offer:facis:net-grid-hourly:read';
const ADMIN = crypto.randomBytes(24).toString('hex');
const REQUEST_ID = crypto.randomUUID();
// the routes behind a link call to iam.verify must answer within this
const BOUND_MS = 20000;

// every route that requires a presentation (with the catalogue verified)
const GATED = [
    ['POST', '/dsp/negotiations', { counterparty: 'did:web:someone.test', offerId: OFFER }],
    ['GET', '/dsp/negotiations/neg-wiring'],
    ['POST', '/dsp/negotiations/neg-wiring/terminate', {}],
    ['POST', '/dsp/transfers', { agreementId: 'agr-wiring', assetId: DATASET }],
    ['POST', '/dsp/transfers/request', { agreementId: 'agr-wiring' }],
    ['GET', '/dsp/transfers'],
    ['POST', '/dsp/transfers/tp-wiring/suspend', {}],
    ['POST', '/dsp/transfers/tp-wiring/terminate', {}],
    ['POST', '/dsp/transfers/tp-wiring/suspension', {}],
    ['POST', '/dsp/transfers/tp-wiring/termination', {}],
    ['POST', '/dsp/transfers/tp-wiring/start', {}],
    ['POST', '/dsp/transfers/tp-wiring/completion', {}],
    ['POST', '/dsp/catalog/request', {}],
    ['POST', '/dsp/catalogue/request', {}]
];
const RETIRED = [
    ['GET', '/iam/hub/credentials'], ['POST', '/iam/hub/credentials'], ['GET', '/iam/hub/credentials/c1'],
    ['DELETE', '/iam/hub/credentials/c1'], ['POST', '/iam/hub/credentials/c1/revoke'], ['GET', '/iam/hub/participant'],
    ['POST', '/iam/hub/participant'], ['GET', '/iam/status-list'], ['POST', '/iam/oid4vci/credential'],
    ['GET', '/.well-known/did.json'], ['GET', '/.well-known/openid-credential-issuer']
];

describe('connector wiring', () => {
    const stubs = {};
    const conns = {};
    let tmp, port, ISS, P, Q, STATUS;
    let policyAnswer, offerRow;

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'negsuite-connector-'));
        const tls = testTls(tmp, ['issuer.test', 'participant.test', 'other.test']);
        const doc = (did, key) => ({ id: did, verificationMethod: [{ id: did + '#key-1', type: 'JsonWebKey2020', controller: did, publicKeyJwk: fx.pub(key) }] });
        stubs.web = await new Stub('web', (req, res, body, url) => {
            const host = String(req.headers.host || '').split(':')[0];
            if (url.pathname === '/.well-known/did.json') {
                const d = { 'issuer.test': doc(ISS, fx.keys.issuer), 'participant.test': doc(P, fx.keys.participant), 'other.test': doc(Q, fx.keys.other) }[host];
                return d ? send(res, 200, d) : send(res, 404, { error: 'unknown DID' });
            }
            if (url.pathname === '/status/1' && host === 'issuer.test') {
                return send(res, 200, fx.statusListToken({ kid: ISS + '#key-1', sub: STATUS }), 'application/statuslist+jwt');
            }
            return send(res, 404, { error: 'not found' });
        }, {
            tls: { key: tls.key, cert: tls.cert },
            routes: { did: (m, p) => p === '/.well-known/did.json', statusList: (m, p) => p.startsWith('/status/') }
        }).start();
        port = stubs.web.port;
        ISS = 'did:web:issuer.test%3A' + port;
        P = 'did:web:participant.test%3A' + port;
        Q = 'did:web:other.test%3A' + port;
        STATUS = 'https://issuer.test:' + port + '/status/1';

        // the crypto provider vouches for any issuer signature, and names the credential's issuer and subject
        stubs.crypto = await new Stub('crypto', (req, res, body) => {
            const b = readJson(body) || {};
            const token = Buffer.from(String(b.presentation || ''), 'base64').toString('utf8');
            const pl = JSON.parse(Buffer.from(token.split('~')[0].split('.')[1], 'base64url').toString('utf8'));
            return send(res, 200, { valid: true, disclosedCredential: { iss: pl.iss, sub: pl.sub, vct: pl.vct } });
        }, {
            routes: { verify: (m, p) => p === '/v1/presentation/verify', proof: (m, p) => p === '/v1/presentation/proof' }
        }).start();
        stubs.policy = await new Stub('policy', (req, res) => send(res, 200, policyAnswer), { routes: { permit: () => true } }).start();
        stubs.retrieval = await new Stub('retrieval', (req, res, body, url) => {
            if (req.method === 'PUT' && /\/offering\/retrieve\//.test(url.pathname)) return send(res, 200, JSON.stringify(REQUEST_ID));
            if (req.method === 'GET' && /\/offering\/list\//.test(url.pathname)) return send(res, 200, offerRow ? [offerRow] : []);
            if (req.method === 'DELETE' && /\/offering\/clear\//.test(url.pathname)) return send(res, 200, {});
            return send(res, 404, { error: 'not found' });
        }, {
            routes: {
                retrieve: (m, p) => /\/offering\/retrieve\//.test(p),
                list: (m, p) => /\/offering\/list\//.test(p),
                clear: (m, p) => /\/offering\/clear\//.test(p)
            }
        }).start();
        stubs.storage = await new Stub('storage', (req, res) => send(res, 500, { error: 'wiring stub' })).start();
        stubs.provider = await new Stub('provider', (req, res) => send(res, 500, { error: 'wiring stub' })).start();

        const at = (s) => 'http://host.docker.internal:' + s.port;
        // the chart's environment (its Secret: the settings of templates/_settings.tpl and
        // the secrets) with the chart's defaults, given the stubs as dependencies. Kafka,
        // Trino and the connector's database are not part of these cases: a closed port.
        const closed = '127.0.0.1:9';
        const env = Object.assign(chartEnv({
            chart: CONNECTOR_CHART, template: 'templates/orce-secret.yaml', kind: 'Secret', nameSuffix: '-dsp-secrets',
            values: {
                dedicatedOrce: { adminToken: 'wiring' },
                dsp: {
                    hmacSecret: crypto.randomBytes(24).toString('hex'),
                    dataApiBaseUrl: 'https://data.test',
                    kafkaBootstrap: closed,
                    kafkaBrokers: closed,
                    trino: { url: 'http://' + closed },
                    pg: { password: 'wiring' },
                    serviceIdentity: {
                        tokenUrl: 'https://guard.test/guard/service/token', credentialSecret: 'wiring',
                        openbao: { address: 'http://' + closed, role: 'wiring', key: 'transit/wiring' }
                    },
                    iam: {
                        adminToken: ADMIN,
                        audience: fx.CONNECTOR_AUD,
                        participantVct: fx.VCT,
                        trustedIssuers: ISS,
                        policyUrl: at(stubs.policy),
                        wallet: {
                            cryptoUrl: at(stubs.crypto),
                            storageUrl: at(stubs.storage),
                            retrievalUrl: at(stubs.retrieval),
                            tenant: 'wiring',
                            keyNamespace: 'transit',
                            key: 'wiring-key'
                        }
                    }
                }
            }
        }), { DSP_PG_URI: 'postgres://wiring@' + closed + '/none' });
        const connector = (variant, e) => new Orce({
            service: 'connector', variant, env: e, flowsDir: path.join(CHART, 'orce-flows'),
            mounts: [[path.join(CHART, 'orce-config'), '/negsuite/config']], hosts: ['issuer.test', 'participant.test', 'other.test'],
            caFile: tls.caFile, healthPath: '/api/v1/dsp/health',
            // the catalogue (its offers) is loaded shortly after the flows start
            isReady: (health, logs) => /DSP catalogue: \d+ dataset\(s\) loaded/.test(logs)
        });
        conns.configured = connector('configured', env);
        conns.bare = connector('bare', {});
        conns.unknown = connector('unknown', Object.assign({}, env, { DSP_IAM_CATALOGUE: 'required', DSP_IAM_ENFORCE: 'strict' }));
        await Promise.all(Object.values(conns).map((c) => c.start()));
    }, { timeout: 400000 });

    after(async () => {
        await Promise.all(Object.values(conns).map((c) => c.stop()));
        await Promise.all(Object.values(stubs).map((s) => s.stop()));
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    beforeEach(async () => {
        policyAnswer = { result: { allow: true } };
        offerRow = null;
        await Promise.all(Object.values(stubs).map((s) => s.reset()));
    });

    // a fresh presentation (new nonce) of participant P, or of the other participant Q
    const presentation = (who) => {
        const holderKey = who === 'q' ? fx.keys.other : fx.keys.participant;
        const c = fx.credential({ holderKey, claims: { iss: ISS, sub: who === 'q' ? Q : P, status: { status_list: { idx: 3, uri: STATUS } } } });
        return fx.presentation({ credential: c, kbKey: holderKey });
    };
    const bearer = (token) => ({ authorization: 'Bearer ' + token });
    const req = (c, method, p, opts = {}) => call(c.base + p, Object.assign({ method }, opts));

    // a finalized negotiation and a completed http-pull transfer of participant who
    async function agreementAndTransfer(c, who) {
        const n = await req(c, 'POST', '/dsp/negotiations', { headers: bearer(presentation(who)), body: { counterparty: who === 'q' ? Q : P, offerId: OFFER } });
        assert.equal(n.status, 200, 'negotiation: ' + show(n));
        assert.equal(n.json.state, 'FINALIZED', 'negotiation: ' + show(n));
        const t = await req(c, 'POST', '/dsp/transfers', { headers: bearer(presentation(who)), body: { agreementId: n.json.agreementId, assetId: DATASET, format: 'http-pull' } });
        assert.equal(t.status, 202, 'transfer: ' + show(t));
        return { negotiationId: n.json.id, agreementId: n.json.agreementId, transferId: t.json.transferId };
    }

    const kafkaPublishes = async (c) => (await c.logs()).split('\n').filter((l) => l.includes('NEGSUITE_KAFKA_PUBLISH'));

    test('control: a valid presentation negotiates, transfers and lists (the wiring and the stubs work)', async () => {
        const c = conns.configured;
        const { transferId } = await agreementAndTransfer(c, 'p');
        const theirs = await agreementAndTransfer(c, 'q');
        const list = await req(c, 'GET', '/dsp/transfers', { headers: bearer(presentation('p')) });
        assert.equal(list.status, 200, show(list));
        assert.ok(list.json.some((t) => t.id === transferId), 'the transfer is not listed: ' + show(list));
        assert.ok(!list.json.some((t) => t.id === theirs.transferId), 'another participant\'s transfer is listed');
        const cat = await req(c, 'POST', '/dsp/catalog/request', { headers: bearer(presentation('p')), body: {} });
        assert.equal(cat.status, 200, 'catalogue: ' + show(cat));
        assert.ok(stubs.crypto.callsTo('verify').length >= 4);
    });

    test('NEG-DSP-001: DSP request without a presentation', async () => {
        const c = conns.configured;
        for (const auth of [null, 'Basic d2lyaW5nOndpcmluZw==', 'Bearer']) {
            for (const [method, p, body] of GATED) {
                const r = await req(c, method, p, { headers: auth ? { authorization: auth } : {}, body });
                const what = method + ' ' + p + ' (' + (auth || 'no Authorization') + ')';
                assert.equal(r.status, 401, what + ': ' + show(r));
                assert.equal(r.json && r.json['dspace:code'], 'missing_authorization', what + ': ' + show(r));
                assert.equal(r.headers.get('www-authenticate'), 'Bearer', what);
            }
        }
        assert.equal(stubs.crypto.calls.length, 0, 'the crypto provider was asked');
        assert.equal(stubs.policy.calls.length, 0, 'the policy engine was asked');
    });

    test('NEG-DSP-011: policy engine unavailable at negotiation', async () => {
        const c = conns.configured;
        const cases = [['refused'], ['reset'], ['error'], ['garbage'], ['up', { result: {} }], ['up', { result: { allow: 'yes' } }]];
        for (const [mode, answer] of cases) {
            await stubs.policy.reset();
            await stubs.policy.set(mode);
            if (answer) policyAnswer = answer;
            const what = 'policy engine ' + mode + (answer ? ' ' + JSON.stringify(answer) : '');
            const r = await req(c, 'POST', '/dsp/negotiations', { headers: bearer(presentation('p')), body: { counterparty: P, offerId: OFFER } });
            assert.equal(r.status, 502, what + ': ' + show(r));
            assert.equal(r.json && r.json.code, 'policy_unreachable', what + ': ' + show(r));
            // no agreement: the negotiation stays REQUESTED
            await stubs.policy.reset();
            const n = await req(c, 'GET', '/dsp/negotiations/' + encodeURIComponent(r.json.providerPid), { headers: bearer(presentation('p')) });
            assert.equal(n.status, 200, what + ', read back: ' + show(n));
            assert.equal(n.json.state, 'REQUESTED', what + ': ' + show(n));
            assert.equal(n.json.agreementId, undefined, what + ': an agreement was made');
        }
    });

    test('NEG-DSP-013: missing settings fail closed', async () => {
        const c = conns.bare;
        for (const [method, p, body] of GATED.filter(([, x]) => !x.includes('/catalog'))) {
            const r = await req(c, method, p, { headers: bearer(presentation('p')), body });
            assert.equal(r.status, 401, method + ' ' + p + ': ' + show(r));
            assert.equal(r.json && r.json['dspace:code'], 'config_missing', method + ' ' + p + ': ' + show(r));
        }
        for (const s of Object.values(stubs)) assert.equal(s.calls.length, 0, s.name + ' was called');
    });

    test('NEG-DSP-014: credential offers accepted only with the admin token, from trusted issuers', async () => {
        const offer = { credential_offer_uri: 'https://issuer.test:' + port + '/offers/1' };
        const wrong = crypto.randomBytes(24).toString('hex');
        const refusedAuth = [{}, { authorization: 'Basic ' + Buffer.from('admin:' + ADMIN).toString('base64') }, bearer(wrong),
            bearer(wrong + 'x'), bearer(ADMIN.slice(0, -1)), bearer(presentation('p'))];
        for (const headers of refusedAuth) {
            const r = await req(conns.configured, 'POST', '/iam/credentials/offers', { headers, body: offer });
            assert.equal(r.status, 401, JSON.stringify(headers).slice(0, 80) + ': ' + show(r));
            assert.equal(r.json && r.json.error, 'unauthorized');
        }
        // no admin token configured: refuses every call, the token of another connector too
        for (const headers of [{}, bearer(ADMIN), { authorization: 'Bearer ' }]) {
            const r = await req(conns.bare, 'POST', '/iam/credentials/offers', { headers, body: offer });
            assert.equal(r.status, 401, 'bare: ' + show(r));
        }
        assert.equal(stubs.retrieval.calls.length, 0, 'an unauthorized offer reached the retrieval service');

        // with the admin token: an untrusted issuer, another credential type or format is refused
        const row = (issuer, format, vct) => ({ requestId: REQUEST_ID, offering: { credential_issuer: issuer, credential_configuration_ids: ['participant'] },
            metadata: { credential_configurations_supported: { participant: { format, vct } } } });
        const trusted = 'https://issuer.test:' + port;
        for (const [what, r0] of [['untrusted issuer', row('https://evil.test', 'dc+sd-jwt', fx.VCT)],
            ['another type', row(trusted, 'dc+sd-jwt', 'https://issuer.test/vct/OtherCredential')], ['another format', row(trusted, 'jwt_vc_json', fx.VCT)]]) {
            await stubs.retrieval.reset();
            offerRow = r0;
            const r = await req(conns.configured, 'POST', '/iam/credentials/offers', { headers: bearer(ADMIN), body: offer });
            assert.equal(r.status, 403, what + ': ' + show(r));
            assert.equal(r.json.error, 'offer_refused', what);
            const clears = stubs.retrieval.callsTo('clear');
            assert.equal(clears.length, 1, what + ': the offer was not cleared');
            assert.equal(JSON.parse(clears[0].body).accept, false, what + ': the offer was accepted');
        }
        // control: the trusted issuer's participant credential is accepted
        await stubs.retrieval.reset();
        offerRow = row(trusted, 'dc+sd-jwt', fx.VCT);
        const ok = await req(conns.configured, 'POST', '/iam/credentials/offers', { headers: bearer(ADMIN), body: offer });
        assert.equal(ok.status, 201, 'control, trusted offer: ' + show(ok));
        assert.equal(JSON.parse(stubs.retrieval.callsTo('clear')[0].body).accept, true);
    });

    test('NEG-DSP-015: consumer ingest without the admin token', async () => {
        const body = { providerBaseUrl: 'http://host.docker.internal:' + stubs.provider.port, assetId: DATASET, agreementId: 'agr-wiring' };
        const published = (await kafkaPublishes(conns.configured)).length + (await kafkaPublishes(conns.bare)).length;
        for (const headers of [{}, { authorization: 'Basic ' + Buffer.from('admin:' + ADMIN).toString('base64') },
            bearer(crypto.randomBytes(24).toString('hex')), bearer(presentation('p'))]) {
            const r = await req(conns.configured, 'POST', '/dsp/ingest', { headers, body });
            assert.equal(r.status, 401, show(r));
            assert.equal(r.json && r.json['dspace:code'], 'unauthorized', show(r));
        }
        for (const headers of [{}, bearer(ADMIN)]) {
            const r = await req(conns.bare, 'POST', '/dsp/ingest', { headers, body });
            assert.equal(r.status, 401, 'bare: ' + show(r));
        }
        for (const s of [stubs.storage, stubs.crypto, stubs.provider]) assert.equal(s.calls.length, 0, s.name + ' was called for a refused ingest');
        const now = (await kafkaPublishes(conns.configured)).length + (await kafkaPublishes(conns.bare)).length;
        assert.equal(now, published, 'a refused ingest published to Kafka');
        // control: the admin token passes the gate (the tenant storage is asked for the credential to present)
        await req(conns.configured, 'POST', '/dsp/ingest', { headers: bearer(ADMIN), body });
        assert.ok(stubs.storage.calls.length > 0, 'control: the admin token did not pass the gate');
    });

    test('NEG-DSP-016: transfer read by id without a presentation', {}, async () => {
        const c = conns.configured;
        const { transferId } = await agreementAndTransfer(c, 'p');
        const r = await req(c, 'GET', '/dsp/transfers/' + encodeURIComponent(transferId));
        assert.doesNotMatch(r.text, /token=/, 'the pull URL and its token are answered without a presentation');
        assert.equal(r.status, 401, show(r));
        assert.equal(r.json && r.json['dspace:code'], 'missing_authorization');
    });

    test('NEG-DSP-017: catalogue dataset read by id without a presentation (catalogue mode verified)', {}, async () => {
        const c = conns.configured;
        const cat = await req(c, 'POST', '/dsp/catalog/request', { body: {} });
        assert.equal(cat.status, 401, 'the catalogue is not in verified mode: ' + show(cat));
        const r = await req(c, 'GET', '/dsp/catalog/datasets/' + encodeURIComponent(DATASET));
        assert.equal(r.status, 401, show(r));
        assert.equal(r.json && r.json['dspace:code'], 'missing_authorization');
    });

    test('NEG-DSP-018: an unset or unknown mode value does not open the gates', {}, async () => {
        for (const [what, c] of [['DSP_IAM_CATALOGUE unset', conns.bare], ['DSP_IAM_CATALOGUE=required', conns.unknown]]) {
            const r = await req(c, 'POST', '/dsp/catalog/request', { body: {} });
            assert.equal(r.status, 401, what + ': the catalogue answers without a presentation: ' + show(r));
        }
        // DSP_IAM_ENFORCE=strict: the presentation is verified, but the list is not limited to the caller's transfers
        const mine = await agreementAndTransfer(conns.unknown, 'p');
        const theirs = await agreementAndTransfer(conns.unknown, 'q');
        const list = await req(conns.unknown, 'GET', '/dsp/transfers', { headers: bearer(presentation('p')) });
        assert.equal(list.status, 200, show(list));
        assert.ok(list.json.some((t) => t.id === mine.transferId), 'the caller\'s own transfer is missing');
        assert.ok(!list.json.some((t) => t.id === theirs.transferId), 'DSP_IAM_ENFORCE=strict: another participant\'s transfer is listed');
    });

    test('NEG-DSP-019: crypto provider unavailable is reported as unavailable, not as a bad signature', async () => {
        // a 500 is not an outage: the signer answers it for a presentation it refuses
        for (const [mode, route] of [['refused', '*'], ['reset', 'verify']]) {
            await stubs.crypto.reset();
            await stubs.crypto.set(mode, route);
            const r = await req(conns.configured, 'POST', '/dsp/negotiations', { headers: bearer(presentation('p')), body: { counterparty: P, offerId: OFFER } });
            assert.equal(r.status, 503, 'crypto provider ' + mode + ': ' + show(r));
        }
    });

    test('NEG-DSP-020: a link call that times out gets an answer (within ' + BOUND_MS / 1000 + ' s)', {
        timeout: BOUND_MS + 30000
    }, async () => {
        await stubs.crypto.set('hang', 'verify');
        const r = await req(conns.configured, 'POST', '/dsp/transfers', { headers: bearer(presentation('p')),
            body: { agreementId: 'agr-wiring', assetId: DATASET }, timeoutMs: BOUND_MS });
        assert.ok(!r.timedOut && r.status >= 400, 'iam.verify hanging: ' + show(r));
    });

    test('NEG-DSP-020: a status list that never answers is a refusal with its reason, on every kind of request', { timeout: 60000 }, async () => {
        for (const [method, route, body] of [['POST', '/dsp/negotiations', { counterparty: P, offerId: OFFER }], ['GET', '/dsp/transfers'], ['POST', '/dsp/catalog/request', {}]]) {
            await stubs.web.set('hang', 'statusList');
            const started = Date.now();
            const r = await req(conns.configured, method, route, { headers: bearer(presentation('p')), body, timeoutMs: BOUND_MS });
            assert.equal(r.status, 401, route + ': ' + show(r));
            assert.equal(r.json['dspace:code'], 'status_unavailable', show(r));
            assert.ok(Date.now() - started < 8000, route + ' answered after ' + (Date.now() - started) + ' ms');
        }
    });

    test('NEG-DSP-020: the chart\'s settings script bounds every outgoing call, also where its first version ran', async () => {
        const out = execFileSync('helm', ['template', 'x', CONNECTOR_CHART, '-s', 'templates/orce-deployment.yaml', ...CHART_SECRETS], { encoding: 'utf8' });
        const block = out.slice(out.indexOf('- name: init-settings'));
        const script = block.slice(block.indexOf("<<'JS'") + 6, block.search(/\n\s*JS\n/)).replace(/^ {14}/gm, '');
        const image = execFileSync('docker', ['run', '--rm', '--platform', 'linux/amd64', '--entrypoint', 'cat', IMAGE, '/data/settings.js'], { encoding: 'utf8' });
        assert.match(image, /\/\/httpRequestTimeout: 120000,/, 'the image holds the line as a comment');
        const dir = fs.mkdtempSync(path.join(tmp, 'settings-')), file = path.join(dir, 'settings.js'), js = path.join(dir, 'patch.js');
        fs.writeFileSync(js, script.replaceAll('/mnt/orce-data/settings.js', file));
        for (const start of [image, image.replace('httpRequestTimeout: 120000,', 'httpRequestTimeout: 10000, // FACIS:http-request-timeout-patch,'), image.replace(/.*httpRequestTimeout: 120000,\n/, '')]) {
            fs.writeFileSync(file, start);
            for (let n = 0; n < 2; n++) execFileSync('node', [js]);
            const text = fs.readFileSync(file, 'utf8');
            assert.equal((text.match(/^ *httpRequestTimeout: 10000,/gm) || []).length, 1);
            execFileSync('node', ['--check', file]);
        }
    });

    test('NEG-DSP-024: retired identity routes answer 410', async () => {
        for (const [name, c] of [['configured', conns.configured], ['bare', conns.bare]]) {
            for (const [method, p] of RETIRED) {
                const r = await req(c, method, p, { headers: { authorization: 'Bearer ' + ADMIN }, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
                assert.equal(r.status, 410, name + ' ' + method + ' ' + p + ': ' + show(r));
            }
        }
    });
});
