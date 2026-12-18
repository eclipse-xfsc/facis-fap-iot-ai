// SPDX-License-Identifier: Apache-2.0
'use strict';
// Runs inside the ORCE container before Node-RED starts, and prepares its home
// (/data) as the service's Helm chart does, with the chart's files mounted
// under /negsuite:
//   guard      as the chart's "prepare" init container: the QR code library the
//              chart bundles, a settings wrapper (function modules on, no editor
//              and no admin API), the flow file
//   connector  as the chart's init containers: the modules its function nodes
//              and Kafka nodes need (here stubs: no database and no Kafka, see
//              modules/), the datasets file, the flow file
// Usage: node prepare.js guard|connector
const fs = require('fs');
const path = require('path');

const DATA = '/data';
const service = process.argv[2];

const pkgFile = path.join(DATA, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
// ORCE loads only the modules its package.json lists
const addModule = (name, version, from) => {
    const dir = path.join(DATA, 'node_modules', name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(from, dir, { recursive: true });
    pkg.dependencies = Object.assign({}, pkg.dependencies, { [name]: version });
};

if (service === 'guard') {
    const dir = path.join(DATA, 'node_modules', 'qrcode');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync('/negsuite/vendor/qrcode.js', path.join(dir, 'index.js'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'qrcode', version: '1.5.4', main: 'index.js' }));
    pkg.dependencies = Object.assign({}, pkg.dependencies, { qrcode: '1.5.4' });
    if (!fs.existsSync(path.join(DATA, 'settings.base.js'))) fs.renameSync(path.join(DATA, 'settings.js'), path.join(DATA, 'settings.base.js'));
    fs.writeFileSync(path.join(DATA, 'settings.js'),
        "module.exports = Object.assign({}, require('./settings.base.js'), {\n" +
        '    functionExternalModules: true,\n    httpAdminRoot: false,\n    httpRequestTimeout: 10000\n});\n');
} else if (service === 'connector') {
    const mods = '/negsuite/runtime/modules';
    addModule('pg', '0.0.1', path.join(mods, 'pg'));
    addModule('node-rdkafka', '0.0.1', path.join(mods, 'node-rdkafka'));
    addModule('negsuite-kafka-nodes', '0.0.1', path.join(mods, 'negsuite-kafka-nodes'));
    fs.mkdirSync(path.join(DATA, 'dsp-config'), { recursive: true });
    fs.mkdirSync(path.join(DATA, 'dsp-state'), { recursive: true });
    fs.copyFileSync('/negsuite/config/datasets.json', path.join(DATA, 'dsp-config', 'datasets.json'));
    // NEG-DSP-020: bound every outgoing HTTP call, so a dependency that never
    // answers cannot hold a request for the runtime's 120 s default
    if (!fs.existsSync(path.join(DATA, 'settings.base.js'))) fs.renameSync(path.join(DATA, 'settings.js'), path.join(DATA, 'settings.base.js'));
    fs.writeFileSync(path.join(DATA, 'settings.js'),
        "module.exports = Object.assign({}, require('./settings.base.js'), {\n" +
        '    functionExternalModules: true,\n    httpRequestTimeout: 10000\n});\n');
} else {
    console.error('usage: prepare.js guard|connector');
    process.exit(2);
}
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 4));

// the flow file: the chart's flow files, in name order, as one list
const flows = [];
for (const f of fs.readdirSync('/negsuite/flows').filter((x) => x.endsWith('.json')).sort()) {
    flows.push(...JSON.parse(fs.readFileSync(path.join('/negsuite/flows', f), 'utf8')));
}
fs.writeFileSync(path.join(DATA, 'flows.json'), JSON.stringify(flows));
console.log('[negsuite] ' + service + ': ' + flows.length + ' flow nodes prepared');
