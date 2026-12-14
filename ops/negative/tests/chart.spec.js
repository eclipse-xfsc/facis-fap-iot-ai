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
