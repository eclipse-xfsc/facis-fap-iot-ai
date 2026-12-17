// SPDX-License-Identifier: Apache-2.0
'use strict';
// The environment a service's Helm chart gives it, rendered with `helm template`:
// the wiring tests start from it, so a changed default in the chart's values or
// templates reaches them. Only the dependencies' addresses are replaced by stubs.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// values: plain JSON, written to a values file (JSON is YAML), so no --set escaping.
// Returns the data (ConfigMap) or stringData (Secret) of the one document of `kind`
// whose name ends with `nameSuffix`, in template `template`.
function chartEnv({ chart, template, kind, nameSuffix, values }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'negsuite-chart-'));
    try {
        const file = path.join(dir, 'values.json');
        fs.writeFileSync(file, JSON.stringify(values));
        let out;
        try {
            out = execFileSync('helm', ['template', 'negsuite', chart, '-s', template, '-f', file],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            if (e.code === 'ENOENT') throw new Error('helm is not installed: the wiring tests read the chart\'s settings with helm template');
            throw new Error('helm template ' + path.basename(chart) + ' failed: ' + String(e.stderr || e.message).trim());
        }
        const docs = out.split(/^---$/m).filter((d) =>
            new RegExp('^kind: ' + kind + '$', 'm').test(d) && new RegExp('^  name: \\S*' + nameSuffix + '$', 'm').test(d));
        if (docs.length !== 1) throw new Error(template + ': expected one ' + kind + ' named *' + nameSuffix + ', found ' + docs.length);
        return parseData(docs[0], kind === 'Secret' ? 'stringData' : 'data');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// The charts write each setting as `  NAME: "value"` (Helm's quote). Anything else
// under the block is refused rather than guessed.
function parseData(doc, block) {
    const lines = doc.split('\n');
    const start = lines.indexOf(block + ':');
    if (start < 0) throw new Error('no ' + block + ' block');
    const env = {};
    for (const line of lines.slice(start + 1)) {
        if (!line.startsWith('  ')) break;
        const m = /^ {2}([A-Z][A-Z0-9_]*): (".*")$/.exec(line);
        if (!m) throw new Error('unexpected line in ' + block + ': ' + line);
        env[m[1]] = JSON.parse(m[2]);
    }
    return env;
}

module.exports = { chartEnv, parseData };
