// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// dsp-data-trino-harness.spec.js — tests dsp-data-lookup-fn (catalogue
// lookup) and dsp-data-trino-fn (Trino query + pagination + response
// shaping) from facis-dsp-data.json via ../harness/run-node.js. The Trino
// call is exercised against a real local HTTP server (not mocked at the
// https module level) so the pagination loop and column/row zipping run
// for real, not against a hand-written stand-in for Trino's response shape.
//
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runNode } = require('../harness/run-node.js');

const DATA_FLOW = '../flows/facis-dsp-data.json';

// dsp-data-lookup-fn reads its path via env.get('DSP_DATASETS_PATH') with
// the real pod's ConfigMap mount (/data/dsp-config/datasets.json) as the
// production default — this test overrides that env var to point at a
// tmpdir fixture instead, so it never has to touch "/" (always writable,
// no root needed, works on every OS/CI). Fixture content is copied from
// the committed source file, never duplicated inline, so it can't drift
// from the real catalogue.
const TMP_DATASETS_FILE = path.join(os.tmpdir(), 'dsp-data-trino-harness-datasets.json');
const REAL_DATASETS_FILE = path.join(__dirname, '../../config/datasets.json');

before(() => {
    fs.copyFileSync(REAL_DATASETS_FILE, TMP_DATASETS_FILE);
});

after(() => {
    fs.rmSync(TMP_DATASETS_FILE, { force: true });
});

function baseWindow(overrides) {
    return Object.assign({ assetId: 'dataset:facis:net-grid-hourly', from: '', to: '', agreementId: '', roles: '' }, overrides);
}

// Gateway decision headers as facis-apisix's serverless-pre-function sets
// them (X-Facis-Gateway / X-Facis-Row-Predicate / X-Facis-Columns, lowercased
// by Node-RED's http-in). Tests on the enforced path must carry them: without
// the marker the connector fails closed with gateway_decision_missing.
const GW_SECRET = 'test-decision-secret';
function gwHeaders(overrides) {
    const h = Object.assign({
        'x-facis-gateway': 'facis-apisix',
        'x-facis-row-predicate': '',
        'x-facis-columns': ''
    }, overrides);
    // same signing as the gateway's serverless-post-function: HMAC-SHA256 over
    // "predicate\ncolumns", hex-encoded, in X-Facis-Decision-Sig
    h['x-facis-decision-sig'] = require('node:crypto').createHmac('sha256', GW_SECRET)
        .update(h['x-facis-row-predicate'] + '\n' + h['x-facis-columns'], 'utf8').digest('hex');
    return h;
}

test('lookup: known assetId resolves schema/table/timeColumn from the real datasets.json', async () => {
    const r = await runNode(DATA_FLOW, 'dsp-data-lookup-fn', {
        env: { DSP_DATASETS_PATH: TMP_DATASETS_FILE },
        msg: { _dspDataWindow: baseWindow() }
    });
    assert.equal(r.result[0]._dspDataWindow.schema, 'gold');
    assert.equal(r.result[0]._dspDataWindow.table, 'net_grid_hourly');
    assert.equal(r.result[0]._dspDataWindow.timeColumn, 'hour');
    assert.equal(r.result[1], null);
});

test('lookup: unknown assetId → 404 asset_not_found', async () => {
    const r = await runNode(DATA_FLOW, 'dsp-data-lookup-fn', {
        env: { DSP_DATASETS_PATH: TMP_DATASETS_FILE },
        msg: { _dspDataWindow: baseWindow({ assetId: 'dataset:facis:does-not-exist' }) }
    });
    assert.equal(r.result[0], null);
    assert.equal(r.result[1].statusCode, 404);
    assert.equal(r.result[1].payload['dspace:code'], 'asset_not_found');
});

test('trino: single-page result is returned as {assetId, schema, table, columns, rows, rowCount}', async () => {
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
            columns: [{ name: 'hour' }, { name: 'net_grid_kw' }],
            data: [['2026-04-01T00:00:00.000Z', 1.5], ['2026-04-01T01:00:00.000Z', 2.5]]
        }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + port, DSP_TRINO_USER: 'admin', DSP_TRINO_PASSWORD: 'x', DSP_TRINO_CATALOG: 'fap-iotai-stackable', OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour' }) }
        });
        const out = r.sent[0];
        assert.equal(out.statusCode, 200);
        // JSON round-trip, not assert.deepEqual: columns/rows[0] are
        // constructed inside run-node.js's vm sandbox, so they belong to
        // that context's own Array/Object realm — deepStrictEqual's
        // prototype check fails against a host-realm literal even when
        // every property is identical (see iam-revocation-harness.spec.js
        // for the established precedent of this exact harness boundary).
        assert.equal(JSON.stringify(out.payload.columns), JSON.stringify(['hour', 'net_grid_kw']));
        assert.equal(out.payload.rowCount, 2);
        assert.equal(JSON.stringify(out.payload.rows[0]), JSON.stringify({ hour: '2026-04-01T00:00:00.000Z', net_grid_kw: 1.5 }));
    } finally {
        server.close();
    }
});

test('trino: follows nextUri across two pages and concatenates rows', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
        hits++;
        res.setHeader('Content-Type', 'application/json');
        if (hits === 1) {
            res.end(JSON.stringify({
                columns: [{ name: 'hour' }],
                data: [['2026-04-01T00:00:00.000Z']],
                nextUri: 'http://127.0.0.1:' + server.address().port + '/page2'
            }));
        } else {
            res.end(JSON.stringify({ data: [['2026-04-01T01:00:00.000Z']] }));
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: null }) }
        });
        assert.equal(r.sent[0].payload.rowCount, 2);
        assert.equal(hits, 2);
    } finally {
        server.close();
    }
});

test('trino: Trino error response → 502 data_source_unavailable', async () => {
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Table not found' } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'missing_table', timeColumn: null }) }
        });
        assert.equal(r.sent[0].statusCode, 502);
        assert.equal(r.sent[0].payload['dspace:code'], 'data_source_unavailable');
    } finally {
        server.close();
    }
});

// A slow Trino answers many times with a nextUri and no rows before the first data.
function slowTrino(emptyAnswers) {
    const seen = { polls: 0, cancelled: 0 };
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'DELETE') { seen.cancelled++; res.statusCode = 204; res.end(); return; }
        seen.polls++;
        const next = 'http://' + req.headers.host + '/page' + seen.polls;
        if (seen.polls <= emptyAnswers) setTimeout(() => res.end(JSON.stringify({ nextUri: next })), 5);
        else res.end(JSON.stringify({ columns: [{ name: 'hour' }], data: [['2026-04-01T00:00:00.000Z']] }));
    });
    return { server, seen };
}

test('trino: rows that come after more than 25 empty answers are returned', async () => {
    const { server, seen } = slowTrino(94);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: null }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.equal(r.sent[0].payload.rowCount, 1);
        assert.equal(seen.polls, 95);
    } finally {
        server.close();
    }
});

test('trino: query not finished in time → 504 data_source_timeout, query cancelled, no partial result', async () => {
    const { server, seen } = slowTrino(Infinity);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, DSP_TRINO_TIMEOUT_SECONDS: '0.3', OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: null }) }
        });
        assert.equal(r.sent.length, 1);
        assert.equal(r.sent[0].statusCode, 504);
        assert.equal(r.sent[0].payload['dspace:code'], 'data_source_timeout');
        assert.equal(r.sent[0].payload.rows, undefined);
        for (let i = 0; i < 100 && !seen.cancelled; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(seen.cancelled, 1);
    } finally {
        server.close();
    }
});

test('trino: a connection left without an answer → 504 data_source_timeout', async () => {
    const server = http.createServer(() => {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, DSP_TRINO_TIMEOUT_SECONDS: '0.2', OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: null }) }
        });
        assert.equal(r.sent[0].statusCode, 504);
        assert.equal(r.sent[0].payload['dspace:code'], 'data_source_timeout');
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('trino: malformed from/to → 400 invalid_window, no request sent', async () => {
    const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
        env: { DSP_TRINO_URL: 'http://127.0.0.1:1', OCM_ENFORCEMENT_OPTIONAL: 'true' },
        msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', from: 'not-a-date', to: '2026-04-01T00:00:00Z' }) }
    });
    assert.equal(r.sent[0].statusCode, 400);
    assert.equal(r.sent[0].payload['dspace:code'], 'invalid_window');
});

// --- policy enforcement at the data plane (CR Flow D / TC-GOV-001) ----------
// The trino fn first POSTs the signed roles to OPA facis.lakehouse.enforce;
// the returned row predicate and column projection must land in the SQL.

function stubOpaAndTrino(opaResult, trinoReply, captured) {
    return http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/v1/data/')) {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                captured.opaPath = req.url;
                captured.opaInput = JSON.parse(body).input;
                res.end(JSON.stringify({ result: opaResult }));
            });
            return;
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            captured.sql = body;
            res.end(JSON.stringify(trinoReply));
        });
    });
}

test('policy: OPA allow -> predicate applied and columns projected in the SQL', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'", columns: ['hour', 'net_grid_kw'] },
        { columns: [{ name: 'hour' }, { name: 'net_grid_kw' }], data: [['2026-04-01T00:00:00.000Z', 1.5]] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst', from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        // roles from the signed URL are what OPA is asked about
        assert.equal(JSON.stringify(captured.opaInput.roles), JSON.stringify(['data_analyst']));
        assert.equal(captured.opaInput.layer, 'gold');
        assert.equal(captured.opaInput.table, 'net_grid_hourly');
        // column projection + time window + row predicate in one SELECT
        assert.ok(captured.sql.startsWith('SELECT "hour", "net_grid_kw" FROM'), captured.sql);
        assert.ok(captured.sql.includes("hour BETWEEN TIMESTAMP '2026-04-01 00:00:00' AND TIMESTAMP '2026-04-02 00:00:00'"), captured.sql);
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00')"), captured.sql);
    } finally {
        server.close();
    }
});

test('policy: OPA deny -> 403 policy_denied and Trino is never called', async () => {
    const captured = {};
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/v1/data/')) {
            res.end(JSON.stringify({ result: { allow: false, reason: "no row-level filter matches this caller's claims", predicate: '', columns: [] } }));
            return;
        }
        trinoHits++;
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_scientist' }) }
        });
        assert.equal(r.sent[0].statusCode, 403);
        assert.equal(r.sent[0].payload['dspace:code'], 'policy_denied');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

test('policy: OCM_POLICY_URL unset -> fail closed 503, Trino is never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        trinoHits++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'weather_hourly', timeColumn: 'hour', from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' }) }
        });
        assert.equal(r.sent[0].statusCode, 503);
        assert.equal(r.sent[0].payload['dspace:code'], 'policy_engine_not_configured');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

test('policy: OCM_POLICY_URL unset + OCM_ENFORCEMENT_OPTIONAL=true -> signed window only, SELECT * (local dev opt-in)', async () => {
    const captured = {};
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { captured.sql = body; res.end(JSON.stringify({ columns: [{ name: 'hour' }], data: [] })); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_ENFORCEMENT_OPTIONAL: 'true' },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'weather_hourly', timeColumn: 'hour', from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.ok(captured.sql.startsWith('SELECT * FROM'), captured.sql);
        assert.ok(captured.sql.includes('WHERE hour BETWEEN'), captured.sql);
    } finally {
        server.close();
    }
});

test('policy: OPA unreachable (connection refused) -> 503 policy_engine_unavailable, Trino is never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        trinoHits++;
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const deadPort = server.address().port;
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Trino stub stays up on another port so only the OPA call can fail
    const trino = http.createServer((req, res) => {
        trinoHits++;
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => trino.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + trino.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + deadPort, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' }) }
        });
        assert.equal(r.sent[0].statusCode, 503);
        assert.equal(r.sent[0].payload['dspace:code'], 'policy_engine_unavailable');
        assert.equal(trinoHits, 0);
    } finally {
        trino.close();
    }
});

test('policy: OPA answers non-JSON -> 503 policy_engine_unavailable, Trino is never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        if (req.url.startsWith('/v1/data/')) {
            res.setHeader('Content-Type', 'text/html');
            res.end('<html>gateway error</html>');
            return;
        }
        trinoHits++;
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' }) }
        });
        assert.equal(r.sent[0].statusCode, 503);
        assert.equal(r.sent[0].payload['dspace:code'], 'policy_engine_unavailable');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

// --- the negotiated ODRL agreement bounds the pull (CR Flow D / TC-GOV-001) --
// agreementId -> finalized negotiation -> offer -> contractType: the data
// plane clamps the requested window to the contract's date window and asks
// facis.contract.enforce instead of a bare role lookup.

const CONTRACTS_PATH = require('path').join(__dirname, '..', '..', 'config', 'contracts.json');
const NEGOTIATIONS = {
    'neg-1': { id: 'neg-1', state: 'FINALIZED', agreementId: 'agr-1', offerId: 'offer:facis:net-grid-hourly:read', counterparty: 'did:web:consumer.example.org' }
};
const CATALOGUE = [{
    id: 'dataset:facis:net-grid-hourly',
    offers: [{ id: 'offer:facis:net-grid-hourly:read', contractType: 'urn:facis:contract:net-grid-hourly:analytics-h1-2026' }]
}];

test('agreement: known agreement -> facis.contract.enforce_org called, window clamped to the contract', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'", columns: ['hour', 'net_grid_kw'] },
        { columns: [{ name: 'hour' }, { name: 'net_grid_kw' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const globalCtx = new Map([['negotiations', NEGOTIATIONS], ['dspCatalogue', CATALOGUE]]);
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET, DSP_CONTRACTS_PATH: CONTRACTS_PATH },
            globalCtx,
            // the consumer asks for a full-year window; the contract clamps it to H1 2026
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_consumer', agreementId: 'agr-1', from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        // org-level gate: the DSP counterparty's signed-URL roles are participant
        // roles (data_consumer), which the person-level facis.contract.enforce
        // would deny, so the agreement path must stay on enforce_org; the
        // person-level restriction arrives via the X-Facis-* gateway headers
        assert.ok(captured.opaPath.endsWith('/v1/data/facis/contract/enforce_org'), captured.opaPath);
        assert.equal(captured.opaInput.contract_type, 'urn:facis:contract:net-grid-hourly:analytics-h1-2026');
        assert.equal(captured.opaInput.dataset, 'dataset:facis:net-grid-hourly');
        assert.equal(captured.opaInput.org_did, 'did:web:consumer.example.org');
        assert.equal(captured.opaInput.roles, undefined, 'no person roles sent on the org path');
        // window clamped to the contract's date_to (2026-07-01)
        assert.ok(captured.sql.includes("hour BETWEEN TIMESTAMP '2026-01-01 00:00:00' AND TIMESTAMP '2026-07-01 00:00:00'"), captured.sql);
    } finally {
        server.close();
    }
});

test('agreement: unknown agreementId -> 403 agreement_not_found, OPA and Trino never called', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
        hits++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ result: { allow: true }, columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            globalCtx: new Map([['negotiations', NEGOTIATIONS], ['dspCatalogue', CATALOGUE]]),
            msg: { req: { headers: gwHeaders() }, _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_consumer', agreementId: 'agr-unknown' }) }
        });
        assert.equal(r.sent[0].statusCode, 403);
        assert.equal(r.sent[0].payload['dspace:code'], 'agreement_not_found');
        assert.equal(hits, 0);
    } finally {
        server.close();
    }
});

test('agreement without contract template -> finalized agreement alone authorizes, OPA not called (DSP path)', async () => {
    const captured = {};
    let opaHits = 0;
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/v1/data/')) { opaHits++; res.end(JSON.stringify({ result: { allow: false } })); return; }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { captured.sql = body; res.end(JSON.stringify({ columns: [{ name: 'hour' }], data: [] })); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const negs = { 'neg-2': { id: 'neg-2', state: 'FINALIZED', agreementId: 'agr-2', offerId: 'offer:facis:energy-balance-hourly:read', counterparty: 'did:web:consumer.example.org' } };
        const cat = [{ id: 'dataset:facis:energy-balance-hourly', offers: [{ id: 'offer:facis:energy-balance-hourly:read' }] }];
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET, DSP_CONTRACTS_PATH: CONTRACTS_PATH },
            globalCtx: new Map([['negotiations', negs], ['dspCatalogue', cat]]),
            // no X-Facis-* headers: the direct DSP pull path (/api/data via the ingress)
            msg: { _dspDataWindow: baseWindow({ assetId: 'dataset:facis:energy-balance-hourly', schema: 'gold', table: 'energy_balance_hourly', timeColumn: 'hour', roles: 'data_consumer', agreementId: 'agr-2', from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.equal(opaHits, 0, 'no person-role gate on the DSP path');
        assert.ok(captured.sql.includes("hour BETWEEN TIMESTAMP '2026-04-01 00:00:00' AND TIMESTAMP '2026-04-02 00:00:00'"), captured.sql);
    } finally {
        server.close();
    }
});

// --- the gateway's OPA decision arrives as X-Facis-* headers ----------------
// facis-apisix's serverless-post-function forwards facis/apisix/result's
// predicate + columns upstream. The data plane re-applies them ADDITIVELY on
// top of its own OPA decision (conjunction of predicates, intersection of
// columns): a forged header on the public /api/data path can only narrow the
// result, never widen it. Their absence is the direct DSP pull path and is
// not an error.

test('gateway: missing X-Facis-* headers (direct DSP pull path) -> served per the connector OPA decision, no 403', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'", columns: ['hour'] },
        { columns: [{ name: 'hour' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: { _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' }) }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00')"), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: predicate + columns are re-applied and combined with the data plane OPA decision', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'", columns: ['hour', 'zone_id', 'net_grid_kw'] },
        { columns: [{ name: 'hour' }, { name: 'net_grid_kw' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({
                    'x-facis-row-predicate': "hour < TIMESTAMP '2026-07-01 00:00:00'",
                    'x-facis-columns': '["hour", "net_grid_kw"]'
                }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst', from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' })
            }
        });
        assert.equal(r.sent[0].statusCode, 200);
        // column projection is the INTERSECTION of both decisions (zone_id dropped)
        assert.ok(captured.sql.startsWith('SELECT "hour", "net_grid_kw" FROM'), captured.sql);
        // row predicate is the CONJUNCTION of both decisions
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00') AND (hour < TIMESTAMP '2026-07-01 00:00:00')"), captured.sql);
        assert.ok(captured.sql.includes("hour BETWEEN TIMESTAMP '2026-04-01 00:00:00' AND TIMESTAMP '2026-04-02 00:00:00'"), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: columns that do not overlap the OPA decision -> 403 policy_denied, Trino never called', async () => {
    const captured = {};
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/v1/data/')) {
            res.end(JSON.stringify({ result: { allow: true, reason: 'ok', predicate: '', columns: ['hour'] } }));
            return;
        }
        trinoHits++;
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({ 'x-facis-columns': '["cost_eur"]' }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 403);
        assert.equal(r.sent[0].payload['dspace:code'], 'policy_denied');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

test('gateway: malformed row predicate header -> 502 invalid_gateway_predicate, Trino never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        trinoHits++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        // includes the quoted-parentheses breakout: the naive paren count sees
        // '(' and ')' inside the string literals and passes, but the group is
        // really closed early at "1=1)"
        for (const bad of [
            "hour; DROP TABLE net_grid_hourly; --",
            "1=1) OR (1=1",
            "hour >= (SELECT 1",
            "x='(' AND 1=1) OR (')' = ')'",
            "hour >= '2026-01-01" // unterminated string literal
        ]) {
            const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
                env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
                msg: {
                    req: { headers: gwHeaders({ 'x-facis-row-predicate': bad }) },
                    _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
                }
            });
            assert.equal(r.sent[0].statusCode, 502, bad);
            assert.equal(r.sent[0].payload['dspace:code'], 'invalid_gateway_predicate', bad);
        }
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

test('gateway: forged predicate cannot cancel the OPA row filter (additive-only combination)', async () => {
    // even if a caller on the public /api/data path sends a syntactically
    // valid, balanced header predicate, the combination is "(opa) AND (gw)",
    // so the effective WHERE is always at least as strict as the OPA predicate
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'", columns: ['hour', 'net_grid_kw'] },
        { columns: [{ name: 'hour' }, { name: 'net_grid_kw' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({ 'x-facis-row-predicate': 'hour >= TIMESTAMP \'2026-08-01 00:00:00\'' }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 200);
        // the OPA predicate (H1 2026) is still present and ANDed, not replaced
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00') AND (hour >= TIMESTAMP '2026-08-01 00:00:00')"), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: predicate with parentheses inside a string literal is accepted (quote-aware count)', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: '', columns: ['hour'] },
        { columns: [{ name: 'hour' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({ 'x-facis-row-predicate': "zone_id = 'a(b)c' AND note <> 'x)y'" }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.ok(captured.sql.includes("(zone_id = 'a(b)c' AND note <> 'x)y')"), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: marker present but signature invalid/missing -> 502 invalid_gateway_decision, Trino never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        trinoHits++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const env = { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET };
        const win = baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' });
        // blind-probe attempt with a WRONG signature
        const badSig = gwHeaders({ 'x-facis-row-predicate': "EXISTS (SELECT 1 FROM gold.net_grid_hourly WHERE cost_eur > 100)" });
        badSig['x-facis-decision-sig'] = 'deadbeef';
        let r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', { env, msg: { req: { headers: badSig }, _dspDataWindow: win } });
        assert.equal(r.sent[0].statusCode, 502);
        assert.equal(r.sent[0].payload['dspace:code'], 'invalid_gateway_decision');
        // signature computed over a DIFFERENT predicate (tampered after signing)
        const tampered = gwHeaders({ 'x-facis-row-predicate': '' });
        tampered['x-facis-row-predicate'] = "EXISTS (SELECT 1 FROM gold.net_grid_hourly WHERE cost_eur > 100)";
        r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', { env, msg: { req: { headers: tampered }, _dspDataWindow: win } });
        assert.equal(r.sent[0].statusCode, 502);
        assert.equal(r.sent[0].payload['dspace:code'], 'invalid_gateway_decision');
        // marker present, signature header missing entirely
        const noSig = gwHeaders();
        delete noSig['x-facis-decision-sig'];
        r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', { env, msg: { req: { headers: noSig }, _dspDataWindow: win } });
        assert.equal(r.sent[0].statusCode, 502);
        assert.equal(r.sent[0].payload['dspace:code'], 'invalid_gateway_decision');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});

test('gateway: unsigned X-Facis-Row-Predicate WITHOUT the marker is ignored (direct DSP path), never applied', async () => {
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'", columns: ['hour'] },
        { columns: [{ name: 'hour' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        // a client on the public /api/data path sets only a predicate header,
        // no X-Facis-Gateway marker and no valid signature
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: { 'x-facis-row-predicate': "EXISTS (SELECT 1 FROM gold.net_grid_hourly WHERE cost_eur > 100)" } },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 200);
        assert.ok(!captured.sql.includes('EXISTS'), captured.sql);
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00')"), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: sentinel values for no restriction (predicate "1=1", columns "[]") verify and narrow nothing', async () => {
    // the gateway sends "1=1" / "[]" because empty header values are dropped
    // when proxying; the signature is computed over exactly those values
    const captured = {};
    const server = stubOpaAndTrino(
        { allow: true, reason: 'ok', predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'", columns: ['hour', 'net_grid_kw'] },
        { columns: [{ name: 'hour' }, { name: 'net_grid_kw' }], data: [] },
        captured
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({ 'x-facis-row-predicate': '1=1', 'x-facis-columns': '[]' }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 200);
        // "1=1" is ANDed in (harmless) and "[]" means no column restriction
        assert.ok(captured.sql.includes("(hour >= TIMESTAMP '2026-01-01 00:00:00') AND (1=1)"), captured.sql);
        assert.ok(captured.sql.startsWith('SELECT "hour", "net_grid_kw" FROM'), captured.sql);
    } finally {
        server.close();
    }
});

test('gateway: malformed columns header -> 502 invalid_gateway_columns, Trino never called', async () => {
    let trinoHits = 0;
    const server = http.createServer((req, res) => {
        trinoHits++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ columns: [], data: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const r = await runNode(DATA_FLOW, 'dsp-data-trino-fn', {
            env: { DSP_TRINO_URL: 'http://127.0.0.1:' + server.address().port, OCM_POLICY_URL: 'http://127.0.0.1:' + server.address().port, FACIS_DECISION_HMAC_SECRET: GW_SECRET },
            msg: {
                req: { headers: gwHeaders({ 'x-facis-columns': 'not-json' }) },
                _dspDataWindow: baseWindow({ schema: 'gold', table: 'net_grid_hourly', timeColumn: 'hour', roles: 'data_analyst' })
            }
        });
        assert.equal(r.sent[0].statusCode, 502);
        assert.equal(r.sent[0].payload['dspace:code'], 'invalid_gateway_columns');
        assert.equal(trinoHits, 0);
    } finally {
        server.close();
    }
});
