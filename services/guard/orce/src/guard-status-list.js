// SPDX-License-Identifier: Apache-2.0
// The status list of the presented credential, signed by the credential's
// issuer: the JWT's kid is a key of the issuer's DID document (just fetched),
// the signature is checked with it, and the list is the one the credential
// points to. An unsigned list is refused. Accepted shapes:
//   - IETF Token Status List (JWT): status_list {bits, lst = base64url(zlib)}.
//     The format reads entries from the least significant bit; the W-Stack's
//     status service fills them from the most significant one
//     (GUARD_STATUS_LIST_BIT_ORDER);
//   - W3C Bitstring Status List credential (JWT): credentialSubject.encodedList
//     = multibase "u" + base64url(gzip), index 0 is the left-most bit.
// Any error, a missing list or an index beyond it refuses the login (the
// credential's non-revocation cannot be shown). Then asks the policy engine.
// libs: zlib, crypto. Outputs: 1 = policy request, 2 = refusal.
const cfg = global.get('guardConfig');
const g = msg._guard || {};
const attempts = flow.get('guardAttempts') || {};
const a = attempts[g.attemptId];
const refuse = (reason, counts) => {
    g.refusal = { reason, countsAsFailure: counts !== false };
    return [null, msg];
};
if (!cfg || !cfg.ok || !a) return refuse('configuration or attempt missing', false);

const issuer = g.credential.issuer;
let didDoc = msg.payload;
if (Buffer.isBuffer(didDoc)) didDoc = didDoc.toString('utf8');
if (typeof didDoc === 'string') { try { didDoc = JSON.parse(didDoc); } catch (e) { didDoc = null; } }
if (msg.statusCode !== 200 || !didDoc || typeof didDoc !== 'object' || didDoc.id !== issuer) return refuse('credential issuer DID document unavailable', false);

const b64json = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')); } catch (e) { return null; } };
const [h64, p64, s64] = String(g.statusJwt || '').split('.');
delete g.statusJwt;
const head = b64json(h64);
const doc = b64json(p64);
if (!head || !doc || typeof head !== 'object' || typeof doc !== 'object') return refuse('credential status list not readable', false);

// signature, by a key of the credential's issuer
const algs = { ES256: 'sha256', ES384: 'sha384', ES512: 'sha512', EdDSA: null };
const methods = (Array.isArray(didDoc.verificationMethod) ? didDoc.verificationMethod : [])
    .filter((m) => m && m.publicKeyJwk && typeof m.id === 'string')
    .map((m) => ({ id: m.id.startsWith('#') ? issuer + m.id : m.id, jwk: m.publicKeyJwk }));
const vm = methods.find((m) => m.id === head.kid);
if (!vm || !Object.prototype.hasOwnProperty.call(algs, head.alg)) return refuse('credential status list not signed by the credential issuer', false);
let signed = false;
try {
    const key = crypto.createPublicKey({ key: vm.jwk, format: 'jwk' });
    signed = crypto.verify(algs[head.alg], Buffer.from(h64 + '.' + p64), head.alg === 'EdDSA' ? key : { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s64, 'base64url'));
} catch (e) {
    signed = false;
}
if (!signed) return refuse('credential status list signature invalid', false);
if (typeof doc.exp === 'number' && doc.exp < Math.floor(Date.now() / 1000)) return refuse('credential status list expired', false);

let bytes = null;
let bits = 1;
let lsbFirst = false;
let subject = null;
const unzip = (s) => zlib.unzipSync(Buffer.from(s, 'base64url'), { maxOutputLength: 16 * 1024 * 1024 });
try {
    const vc = doc.vc && typeof doc.vc === 'object' ? doc.vc : doc;
    const subj = vc.credentialSubject;
    if (head.typ === 'statuslist+jwt' && doc.status_list && typeof doc.status_list.lst === 'string') {
        bits = Number(doc.status_list.bits);
        if (![1, 2, 4, 8].includes(bits)) return refuse('credential status list not readable', false);
        bytes = unzip(doc.status_list.lst);
        lsbFirst = cfg.statusListBitOrder === 'lsb';
        subject = doc.sub;
    } else if (subj && typeof subj.encodedList === 'string') {
        bytes = unzip(subj.encodedList.startsWith('u') ? subj.encodedList.slice(1) : subj.encodedList);
        subject = vc.id || doc.jti;
    }
} catch (e) {
    bytes = null;
}
if (!bytes) return refuse('credential status list not readable', false);
if (subject !== g.statusUri) return refuse('credential status list is not the one the credential points to', false);

const index = g.statusIndex;
const bitPos = index * bits;
const byteAt = Math.floor(bitPos / 8);
if (!Number.isInteger(index) || index < 0 || byteAt >= bytes.length) return refuse('credential status index outside the list', false);
const shift = lsbFirst ? (bitPos % 8) : (8 - bits - (bitPos % 8));
const value = (bytes[byteAt] >> shift) & ((1 << bits) - 1);
if (value !== 0) return refuse('credential revoked or suspended');

msg.method = 'POST';
msg.url = cfg.policyUrl;
msg.headers = { 'content-type': 'application/json', accept: 'application/json' };
msg.payload = JSON.stringify({
    input: {
        org_did: g.credential.org_did,
        roles: g.credential.roles,
        purpose: g.credential.purpose,
        issuer: g.credential.issuer,
        client_id: a.appClient,
        correlation_id: g.cid   // not a claim: for the decision log
    }
});
return [msg, null];
