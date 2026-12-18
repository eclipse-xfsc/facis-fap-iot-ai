// SPDX-License-Identifier: Apache-2.0
// Every refusal of a login attempt ends here. The attempt ends (single use).
// A refusal caused by the presentation counts as a failure for the client
// address and for the holder; after GUARD_LOCKOUT_MAX_FAILURES failures
// within GUARD_LOCKOUT_WINDOW_SECONDS, both are locked out for
// GUARD_LOCKOUT_SECONDS. Failures of the platform (verifier, status list or
// policy engine unavailable) do not count. The page gets a generic message;
// the reason goes to the audit log only.
// A remembered login (no presentation was made) is not counted either: its
// login session is ended, its stored claims dropped, and the authorization
// starts again, so the user can present a credential (another role, a valid
// one) instead of being held until the session ends.
// Any refusal of a fresh attempt is also rejected at the authorization server,
// so the login request does not stay open until it expires.
// Outputs: 1 = JSON answer, 2 = end the login session (remembered login),
//          3 = reject the login request at the authorization server.
const cfg = global.get('guardConfig');
const g = msg._guard || {};
const r = g.refusal || { reason: 'refused', countsAsFailure: true };
const attempts = flow.get('guardAttempts') || {};
const a = attempts[g.attemptId];
const now = Date.now();
let locked = false;

if (a && a.remembered) {
    delete attempts[g.attemptId];
    flow.set('guardAttempts', attempts);
    const sessions = flow.get('guardSessions') || {};
    if (a.sessionId && sessions[a.sessionId]) { delete sessions[a.sessionId]; flow.set('guardSessions', sessions); }
    node.log(JSON.stringify({ event: 'guard.login.refused', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, reason: r.reason, counted: false, client_id: a.appClient, remembered: true }));
    msg._guard.restartUrl = a.requestUrl;
    msg.method = 'DELETE';
    msg.url = (cfg && cfg.hydraAdmin) + '/admin/oauth2/auth/sessions/login?sid=' + encodeURIComponent(a.sessionId || '');
    msg.headers = { accept: 'application/json' };
    msg.payload = '';
    return [null, msg, null];
}

if (a) {
    a.busy = false;
    a.status = 'refused';
    a.message = 'The login was refused. Check that you presented a valid role credential for this application.';
    flow.set('guardAttempts', attempts);
}
if (cfg && cfg.ok && r.countsAsFailure) {
    const locks = flow.get('guardLockouts') || {};
    const keys = [];
    if (a && a.addr) keys.push('addr:' + a.addr);
    if (g.holder) keys.push('holder:' + g.holder);
    for (const k of keys) {
        const l = locks[k] || { failures: [], until: 0 };
        l.failures = l.failures.filter((t) => t > now - cfg.lockout.windowSeconds * 1000);
        l.failures.push(now);
        if (l.failures.length >= cfg.lockout.maxFailures) {
            l.until = now + cfg.lockout.seconds * 1000;
            l.failures = [];
            locked = true;
            node.log(JSON.stringify({ event: 'guard.lockout.set', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, key: k.split(':')[0], until: new Date(l.until).toISOString() }));
        }
        locks[k] = l;
    }
    for (const [k, l] of Object.entries(locks)) {
        if (l.until < now && l.failures.every((t) => t <= now - cfg.lockout.windowSeconds * 1000)) delete locks[k];
    }
    flow.set('guardLockouts', locks);
}
node.log(JSON.stringify({ event: 'guard.login.refused', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, reason: r.reason, counted: r.countsAsFailure, client_id: a && a.appClient }));

msg.statusCode = 200;
msg.headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
delete msg.cookies;
msg.payload = { state: 'refused', message: locked ? 'Too many failed attempts. Logins are paused for a while.' : (a ? a.message : 'The login was refused.') };

// the login request of a fresh attempt is rejected at the authorization server
let reject = null;
if (cfg && cfg.ok && a && a.challenge) {
    reject = {
        method: 'PUT',
        url: cfg.hydraAdmin + '/admin/oauth2/auth/requests/login/reject?login_challenge=' + encodeURIComponent(a.challenge),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        payload: JSON.stringify({ error: 'access_denied', error_description: 'The login was refused by the login provider.' })
    };
}
return [msg, null, reject];
