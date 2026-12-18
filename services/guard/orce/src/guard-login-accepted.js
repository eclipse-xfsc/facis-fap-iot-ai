// SPDX-License-Identifier: Apache-2.0
// Reply of the authorization server to the login accept: {redirect_to}. The
// attempt ends; the login page follows redirect_to, and the authorization
// server continues with the consent step. A successful login clears the
// failure counts of its address and holder (a lockout in force stays).
// A remembered login (no login page) sends the browser on directly. A
// presented login that the authorization server now remembers keeps what was
// verified in the session store, for the next applications' logins: the
// claims, the credential's status entry and the end of the session. The store
// is in memory: after a restart of the login provider, the next login
// presents again.
// Outputs: 1 = JSON answer, 2 = redirect (remembered login), 3 = error page.
const g = msg._guard || {};
const attempts = flow.get('guardAttempts') || {};
const a = attempts[g.attemptId];
delete msg.cookies;
const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
const json = (code, body) => {
    msg.statusCode = code;
    msg.headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    msg.payload = body;
    return [msg, null, null];
};
if (!a) return json(404, { state: 'unknown' });
a.busy = false;
const ok = msg.statusCode === 200 && typeof p.redirect_to === 'string' && /^https?:\/\//.test(p.redirect_to);
if (!ok) {
    a.status = 'error';
    flow.set('guardAttempts', attempts);
    node.log(JSON.stringify({ event: 'guard.login.error', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, step: 'accept', http: msg.statusCode, remembered: a.remembered === true }));
    if (a.remembered) {
        delete attempts[g.attemptId];
        flow.set('guardAttempts', attempts);
        msg._guardError = { code: 502, title: 'Login unavailable', text: 'The authorization server did not answer. Try again later.' };
        return [null, null, msg];
    }
    return json(200, { state: 'error' });
}

const now = Date.now();
const locks = flow.get('guardLockouts') || {};
for (const k of [a.addr ? 'addr:' + a.addr : null, g.holder ? 'holder:' + g.holder : null]) {
    if (k && locks[k] && !(locks[k].until > now)) delete locks[k];
}
flow.set('guardLockouts', locks);

if (!a.remembered && g.rememberFor > 0 && a.sessionId) {
    const sessions = flow.get('guardSessions') || {};
    for (const [k, s] of Object.entries(sessions)) if (!(s.expires > now)) delete sessions[k];
    sessions[a.sessionId] = {
        subject: g.holder,
        credential: Object.assign({}, g.credential),
        credentialExp: g.credentialExp,
        statusUri: g.statusUri,
        statusIndex: g.statusIndex,
        created: now,
        // never past the credential's exp, to the millisecond (remember_for is in whole seconds)
        expires: typeof g.credentialExp === 'number' ? Math.min(now + g.rememberFor * 1000, g.credentialExp * 1000) : now + g.rememberFor * 1000
    };
    flow.set('guardSessions', sessions);
}
node.log(JSON.stringify({ event: 'guard.login.accepted', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, client_id: a.appClient, org_did: g.credential && g.credential.org_did,
    remembered: a.remembered === true }));

if (a.remembered) {
    delete attempts[g.attemptId];
    flow.set('guardAttempts', attempts);
    msg.statusCode = 302;
    msg.headers = { location: p.redirect_to, 'cache-control': 'no-store' };
    msg.payload = '';
    return [null, msg, null];
}
a.status = 'done';
a.redirectTo = p.redirect_to;
flow.set('guardAttempts', attempts);
return json(200, { state: 'done', redirect_to: a.redirectTo });
