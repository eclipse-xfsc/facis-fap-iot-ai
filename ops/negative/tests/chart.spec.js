// SPDX-License-Identifier: Apache-2.0
'use strict';
// node --test ops/negative/tests/*.spec.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseData } = require('../wiring/harness/chart.js');

const doc = (block, lines) => ['apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: x-login-env', block + ':', ...lines, ''].join('\n');

test('reads every quoted setting of the block, unescaped', () => {
    const env = parseData(doc('data', ['  A_B: "1"', '  WALLETS: "[{\\"name\\":\\"w\\"}]"', '  EMPTY: ""']), 'data');
    assert.deepEqual(env, { A_B: '1', WALLETS: '[{"name":"w"}]', EMPTY: '' });
});

test('stops at the end of the block', () => {
    assert.deepEqual(parseData(doc('stringData', ['  K: "v"']) + 'type: Opaque\n', 'stringData'), { K: 'v' });
});

test('refuses a line it does not understand instead of dropping it', () => {
    assert.throws(() => parseData(doc('data', ['  K: v']), 'data'), /unexpected line/);
    assert.throws(() => parseData(doc('data', ['  K: |', '    v']), 'data'), /unexpected line/);
    assert.throws(() => parseData(doc('other', ['  K: "v"']), 'data'), /no data block/);
});

test('the wiring tier runs the ORCE image the charts pin', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    delete process.env.ORCE_IMAGE;
    const { IMAGE } = require('../wiring/harness/orce.js');
    const repo = path.resolve(__dirname, '../../..');
    const pin = (chart, block) => {
        const text = fs.readFileSync(path.join(repo, chart, 'values.yaml'), 'utf8');
        // the first image of the top-level block (the chart's values, not a template)
        const start = text.search(new RegExp('^' + block + ':', 'm'));
        const m = start >= 0 && text.slice(start).match(/\n {2}image:\n {4}repository: (\S+)\n(?: {4}#.*\n)* {4}tag: "([^"]+)"/);
        assert.ok(m, chart + ': no image of ' + block);
        return m[1] + ':' + m[2];
    };
    assert.equal(IMAGE, pin('services/guard/helm/facis-guard', 'loginProvider'));
    const connector = pin('services/dsp-connector/helm/facis-dsp-connector', 'dedicatedOrce');
    assert.ok(IMAGE.startsWith(connector.split('@')[0] + '@') || IMAGE === connector, 'the connector chart pins ' + connector);
});
