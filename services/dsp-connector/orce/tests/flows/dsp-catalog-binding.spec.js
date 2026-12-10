// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// dsp-catalog-binding.spec.js — NF-7 Gap 5: POST /dsp/catalog/request (the DSP
// binding spelling) answers with a DSP 2025-1 dcat:Catalog of dcat:Dataset
// entries, while the FACIS spelling POST /dsp/catalogue/request keeps its native
// { datasets, nextCursor } shape. Runs the real dsp-cat-query func string via
// ../harness/run-node.js.
//

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runNode } = require('../harness/run-node.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-catalogue.json');
const CTX = 'https://w3id.org/dspace/2025/1/context.jsonld';

const CATALOGUE = [
    {
        id: 'dataset:facis:net-grid-hourly',
        metadata: { title: 'Net Grid Hourly KPIs', description: 'Hourly KPIs', assetType: 'iot.timeseries', format: 'iceberg/parquet' },
        offers: [{ id: 'offer:facis:net-grid-hourly:read', policySummary: { purpose: 'analytics' } }]
    },
    {
        id: 'dataset:facis:weather-hourly',
        metadata: { title: 'Weather Hourly', description: 'Weather', assetType: 'iot.timeseries', format: 'iceberg/parquet' },
        offers: [{ id: 'offer:facis:weather-hourly:read', policySummary: { purpose: 'analytics' } }]
    }
];

function flowWithCatalogue() {
    return new Map([['catalogue', CATALOGUE]]);
}

test('DSP path returns a valid dcat:Catalog with dcat:Dataset entries', async () => {
    const r = await runNode(FLOW, 'dsp-cat-query', {
        msg: { payload: {}, req: { url: '/dsp/catalog/request' } },
        flowCtx: flowWithCatalogue()
    });
    const cat = r.result[0].payload;
    assert.equal(r.result[0].statusCode, 200);
    assert.equal(cat['@context'][0], CTX);
    assert.equal(cat['@context'].length, 1);
    assert.equal(cat['@type'], 'dcat:Catalog');
    assert.ok(cat['@id'], 'catalog has an @id');
    assert.ok(Array.isArray(cat['dcat:dataset']), 'dcat:dataset is an array');
    assert.equal(cat['dcat:dataset'].length, 2);

    const ds = cat['dcat:dataset'][0];
    assert.equal(ds['@type'], 'dcat:Dataset');
    assert.equal(ds['@id'], 'dataset:facis:net-grid-hourly');
    assert.equal(ds['dct:title'], 'Net Grid Hourly KPIs');
    assert.ok(Array.isArray(ds['dcat:distribution']) && ds['dcat:distribution'].length >= 1);
    assert.equal(ds['dcat:distribution'][0]['@type'], 'dcat:Distribution');
    assert.ok(Array.isArray(ds['odrl:hasPolicy']) && ds['odrl:hasPolicy'].length >= 1);
    assert.equal(ds['odrl:hasPolicy'][0]['@id'], 'offer:facis:net-grid-hourly:read');

    assert.equal(cat.datasets, undefined, 'not the FACIS shape');
    assert.equal(cat.nextCursor, undefined);
});

test('DSP catalog carries a pagination cursor as dspace:nextCursor when more remain', async () => {
    const r = await runNode(FLOW, 'dsp-cat-query', {
        msg: { payload: { page: { limit: 1 } }, req: { url: '/dsp/catalog/request' } },
        flowCtx: flowWithCatalogue()
    });
    const cat = r.result[0].payload;
    assert.equal(cat['dcat:dataset'].length, 1);
    assert.equal(cat['dspace:nextCursor'], '1');
});

test('FACIS path is unchanged: { datasets, nextCursor } shape (no regression)', async () => {
    const r = await runNode(FLOW, 'dsp-cat-query', {
        msg: { payload: {}, req: { url: '/dsp/catalogue/request' } },
        flowCtx: flowWithCatalogue()
    });
    const body = r.result[0].payload;
    assert.ok(Array.isArray(body.datasets), 'FACIS datasets array');
    assert.equal(body.datasets.length, 2);
    assert.equal(body.nextCursor, null);
    assert.equal(body['@type'], undefined, 'no DSP envelope on the FACIS path');
});

test('unsupported filter still returns a typed CatalogError on the DSP path (400)', async () => {
    const r = await runNode(FLOW, 'dsp-cat-query', {
        msg: { payload: { filter: [] }, req: { url: '/dsp/catalog/request' } },
        flowCtx: flowWithCatalogue()
    });
    assert.equal(r.result[0].statusCode, 400);
    assert.equal(r.result[0].payload['@type'], 'CatalogError');
    assert.equal(r.result[0].payload.code, 'unsupported_filter');
});

test('offer with contractType publishes the ODRL agreement constraints (date window + role) from contracts.json', async () => {
    const contractsPath = path.join(__dirname, '..', '..', 'config', 'contracts.json');
    const catalogue = [{
        id: 'dataset:facis:net-grid-hourly',
        metadata: { title: 'Net Grid Hourly KPIs' },
        offers: [
            { id: 'offer:facis:net-grid-hourly:read', contractType: 'urn:facis:contract:net-grid-hourly:analytics-h1-2026' },
            { id: 'offer:facis:net-grid-hourly:operations-recent', contractType: 'urn:facis:contract:net-grid-hourly:operations-recent' }
        ]
    }];
    const r = await runNode(FLOW, 'dsp-cat-query', {
        env: { DSP_CONTRACTS_PATH: contractsPath },
        msg: { payload: {}, req: { url: '/dsp/catalog/request' } },
        flowCtx: new Map([['catalogue', catalogue]])
    });
    const ds = r.result[0].payload['dcat:dataset'][0];
    assert.equal(ds['odrl:hasPolicy'].length, 2);

    const analytics = ds['odrl:hasPolicy'].find((o) => o['@id'] === 'offer:facis:net-grid-hourly:read');
    const perm = analytics['odrl:permission'][0];
    assert.equal(perm['odrl:target'], 'dataset:facis:net-grid-hourly');
    assert.equal(perm['odrl:action'], 'odrl:use');
    const constraints = perm['odrl:constraint'];
    const dateOps = constraints.filter((c) => c['odrl:leftOperand'] === 'odrl:dateTime').map((c) => c['odrl:operator']);
    assert.equal(JSON.stringify(dateOps.sort()), JSON.stringify(['odrl:gteq', 'odrl:lt']));
    const roleC = constraints.find((c) => String(c['odrl:leftOperand']).endsWith('/role'));
    assert.equal(roleC['odrl:operator'], 'odrl:eq');
    assert.equal(roleC['odrl:rightOperand'], 'data_analyst');

    const operations = ds['odrl:hasPolicy'].find((o) => o['@id'] === 'offer:facis:net-grid-hourly:operations-recent');
    const roleOp = operations['odrl:permission'][0]['odrl:constraint'].find((c) => String(c['odrl:leftOperand']).endsWith('/role'));
    assert.equal(roleOp['odrl:rightOperand'], 'operator');
});

test('offer without contractType keeps the plain odrl:use permission', async () => {
    const r = await runNode(FLOW, 'dsp-cat-query', {
        env: { DSP_CONTRACTS_PATH: path.join(__dirname, '..', '..', 'config', 'contracts.json') },
        msg: { payload: {}, req: { url: '/dsp/catalog/request' } },
        flowCtx: flowWithCatalogue()
    });
    const ds = r.result[0].payload['dcat:dataset'][0];
    const perm = ds['odrl:hasPolicy'][0]['odrl:permission'][0];
    assert.equal(perm['odrl:action'], 'odrl:use');
    assert.equal(perm['odrl:constraint'], undefined);
});
