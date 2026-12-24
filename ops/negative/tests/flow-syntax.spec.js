// SPDX-License-Identifier: Apache-2.0
'use strict';
// node --test ops/negative/tests/*.spec.js
//
// Every function node of every flow file must compile. ORCE only notices a syntax error when a message reaches
// the node: the request behind it is then never answered.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.json') ? [path.join(d, e.name)] : []));
const nodesOf = (file) => {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; }
    const list = Array.isArray(doc) ? doc : doc && typeof doc === 'object' ? Object.values(doc).filter(Array.isArray).flat() : [];
    return list.filter((n) => n && n.type === 'function' && typeof n.func === 'string');
};
// as ORCE wraps it: an async function with the runtime's names in scope
const compile = (code) => new Function('msg', 'node', 'env', 'flow', 'global', 'context', 'RED', `return async () => {${code}\n};`);
const flows = walk(path.join(repo, 'services')).map((f) => [path.relative(repo, f), nodesOf(f)]).filter(([, n]) => n.length);

test('flow files are found', () => assert.ok(flows.length >= 20, `${flows.length} flow files`));
for (const [file, nodes] of flows) {
    test(`${file}: ${nodes.length} function nodes compile`, () => {
        const bad = [];
        for (const n of nodes) for (const part of ['func', 'initialize', 'finalize']) if (n[part]) { try { compile(n[part]); } catch (e) { bad.push(`${n.id} "${n.name}" ${part}: ${e.message}`); } }
        assert.deepEqual(bad, []);
    });
}
