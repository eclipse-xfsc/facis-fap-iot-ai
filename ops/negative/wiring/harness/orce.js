// SPDX-License-Identifier: Apache-2.0
'use strict';
// Starts the ORCE image (Node-RED) with a service's flows from its Helm chart,
// prepared as the chart prepares them (runtime/prepare.js), and its
// dependencies pointed at stubs on the test host.
const { execFile } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const REPO = path.resolve(__dirname, '../../../..');
// the release the guard's chart pins (the connector's chart names the same tag)
const IMAGE = process.env.ORCE_IMAGE ||
    'ecofacis/xfsc-orce:2.0.12@sha256:92ca4020ab03c72139e3410a0f234a7a8d1eab309737f1223096291feab77833';
const RUN = process.env.NEGSUITE_WIRING_RUN || 'negsuite-wiring-' + process.pid;
const READY_TIMEOUT_MS = Number(process.env.WIRING_READY_TIMEOUT_MS || 300000);

const docker = (args, opts = {}) => new Promise((resolve, reject) => {
    execFile('docker', args, Object.assign({ maxBuffer: 64 << 20 }, opts), (err, stdout, stderr) => {
        if (err) return reject(new Error('docker ' + args[0] + ' failed: ' + (stderr || err.message).trim()));
        resolve(stdout);
    });
});

class Orce {
    // service: 'guard' | 'connector'; variant: a short name; env: {NAME: value};
    // hosts: names that resolve to the test host inside the container;
    // isReady(answer, logs): the flows have done their start-up work
    constructor({ service, variant, flowsDir, env, hosts, caFile, healthPath, mounts, isReady }) {
        Object.assign(this, { service, variant, flowsDir, env: env || {}, hosts: hosts || [], caFile, healthPath, mounts: mounts || [],
            isReady: isReady || (() => true) });
        this.name = RUN + '-' + service + '-' + variant + '-' + crypto.randomBytes(3).toString('hex');
        this.base = null;
    }

    async start() {
        const args = ['run', '-d', '--name', this.name, '--label', 'negsuite-wiring=' + RUN, '--platform', 'linux/amd64',
            '--add-host', 'host.docker.internal:host-gateway', '-p', '127.0.0.1::1880',
            '-v', path.join(REPO, 'ops/negative/wiring/runtime') + ':/negsuite/runtime:ro',
            '-v', this.flowsDir + ':/negsuite/flows:ro', '-e', 'TZ=UTC'];
        for (const h of this.hosts) args.push('--add-host', h + ':host-gateway');
        for (const [src, dst] of this.mounts) args.push('-v', src + ':' + dst + ':ro');
        if (this.caFile) args.push('-v', this.caFile + ':/negsuite/ca.pem:ro', '-e', 'NODE_EXTRA_CA_CERTS=/negsuite/ca.pem');
        for (const [k, v] of Object.entries(this.env)) args.push('-e', k + '=' + v);
        args.push('--entrypoint', 'sh', IMAGE, '-c',
            'node /negsuite/runtime/prepare.js ' + this.service + ' && exec /usr/src/node-red/entrypoint.sh');
        await docker(args);
        const port = (await docker(['port', this.name, '1880/tcp'])).trim().split('\n')[0].split(':').pop();
        this.base = 'http://127.0.0.1:' + port;
        await this.ready();
        return this;
    }

    // ready: every flow started, the health route answers (any status) and isReady agrees
    async ready() {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        while (Date.now() < deadline) {
            const logs = await this.logs().catch(() => '');
            if (/Waiting for missing types/.test(logs)) throw new Error(this.name + ': flows not started (missing node types)\n' + tail(logs));
            const state = (await docker(['inspect', '-f', '{{.State.Status}}', this.name]).catch(() => '')).trim();
            if (state && state !== 'running') throw new Error(this.name + ' stopped (' + state + ')\n' + tail(logs));
            if (/Started flows/.test(logs)) {
                try {
                    const r = await fetch(this.base + this.healthPath, { signal: AbortSignal.timeout(5000) });
                    if (this.isReady(await r.text(), logs)) return;
                } catch (e) { /* not listening yet */ }
            }
            await new Promise((r) => setTimeout(r, 1000));
        }
        throw new Error(this.name + ' not ready after ' + READY_TIMEOUT_MS / 1000 + ' s\n' + tail(await this.logs().catch(() => '')));
    }

    logs() {
        return new Promise((resolve, reject) => execFile('docker', ['logs', this.name], { maxBuffer: 64 << 20 },
            (err, stdout, stderr) => (err ? reject(err) : resolve(stdout + stderr))));
    }

    async stop() {
        await docker(['rm', '-f', this.name]).catch(() => {});
    }
}

const tail = (s) => s.split('\n').slice(-40).join('\n');

module.exports = { Orce, REPO, IMAGE };
