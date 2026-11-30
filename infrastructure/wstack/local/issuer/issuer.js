// Test issuer of the local W-Stack: an issuing plugin with named credential
// types. Local tests only.
//
// The W-Stack's dummy content signer issues one fixed type under one fixed name
// ("SDJWT Credential"). This plugin adds one SD-JWT VC type per role, and one
// for participants, each with its own type (vct) and title. It registers them
// next to the dummy signer's and has the W-Stack issue and sign them, the way
// any issuing plugin does:
//   <- wellknown.issuer.registration   registers its credential configurations
//   -> credential.offer.url            asks the issuance service for an offer
//   <- facis.local.issuer.issue        is asked for the credential of an offer
//   -> signer /v1/credential           the tenant's key signs it
// HTTP (cluster-internal): POST /offers {roles, claims} or {configuration, claims}
//   returns {offer, configuration, title}; GET /api/schema/<type> the SD-JWT VC
//   type metadata; GET /types; GET /healthz.
// Node.js 18+, no dependencies.
'use strict';
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8080);
const TENANT = process.env.TENANT || 'connector';
const GROUP = process.env.GROUP || 'default';
const ORIGIN = String(process.env.ORIGIN || '').replace(/\/+$/, '');   // https://<tenant host>
const NATS = new URL(process.env.NATS_URL || 'nats://nats.infrastructure.svc.cluster.local:4222');
const SIGNER = process.env.SIGNER_CREDENTIAL_URL || 'http://signer.ocm-wstack.svc.cluster.local:8080/v1/credential';
const TOPIC = 'facis.local.issuer';
if (!/^https:\/\/[^/]+$/.test(ORIGIN)) { console.error('ORIGIN must be https://<tenant host>'); process.exit(2); }

const ROLES = { administrator: 'Administrator', data_engineer: 'Data engineer', data_scientist: 'Data scientist', data_analyst: 'Data analyst', operator: 'Operator' };
const pascal = (s) => s.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
const PERSON = { name: 'Name', email: 'E-mail', org_did: 'Organisation', roles: 'Roles', purposes: 'Purposes' };
const TYPES = {};
for (const [role, label] of Object.entries(ROLES)) {
    TYPES[pascal(role) + 'RoleCredential'] = { title: label + ' role credential', role, claims: PERSON };
}
TYPES.FapIotAiRoleCredential = { title: 'IoT & AI role credential (several roles)', claims: PERSON };
TYPES.FacisParticipantCredential = { title: 'FACIS participant credential',
    claims: { legalName: 'Legal name', participantRoles: 'Participant roles' } };
const vctOf = (id) => ORIGIN + '/api/schema/' + id;
const typeForRoles = (roles) => {
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => Object.prototype.hasOwnProperty.call(ROLES, r))) return null;
    return roles.length === 1 ? pascal(roles[0]) + 'RoleCredential' : 'FapIotAiRoleCredential';
};

const configuration = (id) => ({
    format: 'dc+sd-jwt',
    cryptographic_binding_methods_supported: ['jwk'],
    credential_signing_alg_values_supported: ['ES256'],
    vct: vctOf(id),
    proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
    credential_metadata: {
        display: [{ name: TYPES[id].title, locale: 'en-US', background_color: '#0B3D62', text_color: '#FFFFFF' }],
        claims: Object.entries(TYPES[id].claims).map(([k, name]) => ({ path: [k], display: [{ name, locale: 'en-US' }] }))
    },
    topic: TOPIC
});

// --- NATS: the few protocol lines this needs -------------------------------------
let sock = null;
let up = false;
let buf = Buffer.alloc(0);
const subs = new Map();        // subject -> {sid, handler}
const INBOX = '_INBOX.' + crypto.randomBytes(8).toString('hex');
const waiting = new Map();     // reply subject -> resolve
const raw = (s) => { if (sock && !sock.destroyed) sock.write(s); };
const publish = (subject, data, reply) => {
    const b = Buffer.from(data);
    raw('PUB ' + subject + (reply ? ' ' + reply : '') + ' ' + b.length + '\r\n');
    raw(b); raw('\r\n');
};
const request = (subject, data, timeout) => new Promise((resolve, reject) => {
    const reply = INBOX + '.' + crypto.randomBytes(6).toString('hex');
    const t = setTimeout(() => { waiting.delete(reply); reject(new Error('no answer on ' + subject)); }, timeout);
    waiting.set(reply, (d) => { clearTimeout(t); waiting.delete(reply); resolve(d); });
    publish(subject, data, reply);
});
function onMessage(subject, reply, data) {
    if (waiting.has(subject)) return waiting.get(subject)(data);
    const s = subs.get(subject);
    if (s) s.handler(data, reply);
}
function feed(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
        const eol = buf.indexOf('\r\n');
        if (eol < 0) return;
        const line = buf.toString('utf8', 0, eol);
        if (line.startsWith('MSG ')) {
            const f = line.split(' ');                       // MSG <subject> <sid> [reply] <bytes>
            const size = Number(f[f.length - 1]);
            if (buf.length < eol + 2 + size + 2) return;
            const data = buf.subarray(eol + 2, eol + 2 + size);
            const reply = f.length === 5 ? f[3] : null;
            buf = buf.subarray(eol + 2 + size + 2);
            onMessage(f[1], reply, data);
            continue;
        }
        buf = buf.subarray(eol + 2);
        if (line.startsWith('PING')) raw('PONG\r\n');
        else if (line.startsWith('INFO')) {
            raw('CONNECT {"verbose":false,"pedantic":false,"name":"facis-local-issuer","lang":"node","version":"1"}\r\n');
            raw('SUB ' + INBOX + '.* 1\r\n');
            let sid = 2;
            for (const subject of subs.keys()) raw('SUB ' + subject + ' ' + (sid++) + '\r\n');
            up = true;
            register();
        } else if (line.startsWith('-ERR')) console.error('nats: ' + line);
    }
}
function connect() {
    buf = Buffer.alloc(0);
    sock = net.connect({ host: NATS.hostname, port: Number(NATS.port || 4222) });
    sock.setKeepAlive(true, 15000);
    sock.on('data', feed);
    sock.on('error', (e) => console.error('nats: ' + e.message));
    sock.on('close', () => { up = false; setTimeout(connect, 2000); });
}
const event = (type, data) => JSON.stringify({ specversion: '1.0', id: crypto.randomUUID(), source: 'facis-local-issuer',
    type, datacontenttype: 'application/json', time: new Date().toISOString(), data });
const dataOf = (b) => JSON.parse(b.toString('utf8')).data || {};

// --- registration, offers, issuance ----------------------------------------------
let registering = false;
async function register() {
    if (!up || registering) return;
    registering = true;
    // one by one: the well-known service rewrites the tenant's list at each event
    for (const id of Object.keys(TYPES)) {
        publish('wellknown.issuer.registration', event('wellknown.issuer.credential.registration',
            { tenant_id: TENANT, request_id: crypto.randomUUID(), issuer: ORIGIN, ConfigurationId: id, CredentialConfiguration: configuration(id) }));
        await new Promise((r) => setTimeout(r, 200));
    }
    registering = false;
}
setInterval(register, 30000);

const pending = new Map();     // offer code -> {id, claims, until}
async function offer(id, claims) {
    const rep = dataOf(await request('credential.offer.url', event('credential.offer.url.v1', {
        tenant_id: TENANT, request_id: crypto.randomUUID(), group_id: GROUP,
        Params: { credentialConfiguration: [{ configuration_id: id }], grantType: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
            twoFactor: { enabled: false }, nonce: crypto.randomUUID() } }), 30000));
    const link = rep.CredentialOffer && rep.CredentialOffer.credential_offer;
    if (!link || !rep.Code) throw new Error('the issuance service returned no offer: ' + JSON.stringify(rep.error || rep).slice(0, 200));
    for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k);
    pending.set(rep.Code, { id, claims, until: Date.now() + 3600000 });
    return link;
}
async function issue(req) {
    const p = pending.get(req.Code);
    if (!p) throw new Error('no offer with this code (the issuer restarted?)');
    const r = await fetch(SIGNER, { method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { 'content-type': 'application/json', 'x-origin': ORIGIN + '/api/status', 'x-tenantid': req.tenant_id, 'x-groupid': req.group_id || GROUP },
        body: JSON.stringify({
            '@context': ['https://www.w3.org/2018/credentials/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
            type: ['VerifiableCredential', p.id], issuer: 'did:web:' + new URL(ORIGIN).hostname, issuanceDate: new Date().toISOString(),
            format: 'dc+sd-jwt', credentialSubject: Object.assign({}, p.claims, { vct: vctOf(p.id) }), holder: req.Holder || undefined,
            namespace: req.Namespace, group: req.Group, key: req.SignerKey, status: true, statuslisttype: 'application/statuslist+jwt', nonce: req.Code }) });
    const text = await r.text();
    if (!r.ok) throw new Error('signer: HTTP ' + r.status + ' ' + text.slice(0, 200));
    pending.delete(req.Code);
    console.log('issued: ' + TYPES[p.id].title);
    return text.replace(/"/g, '').trim();
}
subs.set(TOPIC + '.issue', { handler: async (data, reply) => {
    let req = {};
    const out = {};
    try {
        req = dataOf(data);
        out.Credential = await issue(req);
        out.Format = 'dc+sd-jwt';
    } catch (e) {
        console.error('issue: ' + e.message);
        out.error = { id: 'credential-issue-error', status: 400, msg: e.message };
    }
    if (reply) publish(reply, event('facis.local.issuer', Object.assign({ tenant_id: req.tenant_id, request_id: req.request_id, group_id: req.group_id }, out)));
} });

const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
    const path = new URL(req.url, 'http://issuer').pathname;
    if (req.method === 'GET' && path === '/healthz') return send(res, up ? 200 : 503, { up });
    if (req.method === 'GET' && path === '/types') return send(res, 200, Object.keys(TYPES).map((id) => ({ configuration: id, title: TYPES[id].title, vct: vctOf(id), role: TYPES[id].role })));
    const id = path.replace(/^\/api\/schema\//, '');
    if (req.method === 'GET' && path !== id && Object.prototype.hasOwnProperty.call(TYPES, id)) {
        return send(res, 200, { vct: vctOf(id), name: TYPES[id].title, display: [{ locale: 'en-US', name: TYPES[id].title }],
            claims: Object.entries(TYPES[id].claims).map(([k, label]) => ({ path: [k], display: [{ locale: 'en-US', label }] })) });
    }
    if (req.method !== 'POST' || path !== '/offers') return send(res, 404, { error: 'not found' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
        try {
            const b = JSON.parse(body);
            const conf = b.configuration || typeForRoles(b.roles);
            if (!conf || !Object.prototype.hasOwnProperty.call(TYPES, conf)) return send(res, 400, { error: 'unknown role or type; roles: ' + Object.keys(ROLES).join(', ') });
            const claims = Object.assign({}, b.claims, TYPES[conf].claims === PERSON ? { roles: TYPES[conf].role ? [TYPES[conf].role] : b.roles } : {});
            send(res, 200, { offer: await offer(conf, claims), configuration: conf, title: TYPES[conf].title });
        } catch (e) {
            send(res, 502, { error: e.message });
        }
    });
}).listen(PORT, () => console.log('local issuer on :' + PORT + ', ' + Object.keys(TYPES).length + ' types for ' + ORIGIN));
connect();
