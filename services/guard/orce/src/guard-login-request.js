// SPDX-License-Identifier: Apache-2.0
// Reply of the authorization server to GET .../requests/login. Only the
// first-party web applications may use the wallet login. Then asks the
// verifier to create a presentation request (body per verifier release, see
// guard-config).
//
// Remembered login (GUARD_REMEMBER_FOR_SECONDS > 0): when the browser still
// has a login session of the authorization server (skip), no presentation is
// asked. The claims verified at that session's login are taken from the
// guard's session store, and the login goes through the same checks as a
// presented credential, for this application: the status list (still not
// revoked) and the login policy (roles allowed for this client). An unknown
// or expired session, a holder locked out since, or remembering switched off,
// ends that login session and starts the authorization again, so the wallet
// is asked.
// libs: crypto, url. Outputs: 1 = verifier request, 2 = error page,
// 3 = status list fetch (remembered login), 4 = end the login session (restart).
const cfg = global.get('guardConfig');
const fail = (code, title, text) => {
    msg._guardError = { code, title, text };
    return [null, msg, null, null];
};
if (!cfg || !cfg.ok) {
    return fail(503, 'Login unavailable', 'The login service is not configured. Contact the platform administrator.');
}
const lr = msg.payload;
if (msg.statusCode !== 200 || !lr || typeof lr !== 'object') {
    // unknown (404), used (410) or expired challenge (401 request_unauthorized in
    // Hydra 26); anything else: the admin API is down or refuses this provider
    const expired = msg.statusCode === 404 || msg.statusCode === 410 ||
        (msg.statusCode === 401 && lr && lr.error === 'request_unauthorized');
    return fail(expired ? 410 : 502, expired ? 'Login request expired' : 'Login unavailable',
        expired ? 'Start the login again from the application.' : 'The authorization server did not answer. Try again later.');
}
const clientId = lr.client && typeof lr.client.client_id === 'string' ? lr.client.client_id : '';
if (!cfg.firstPartyClients.includes(clientId)) {
    node.log(JSON.stringify({ event: 'guard.login.refused', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, reason: 'client not allowed', client_id: clientId }));
    return fail(403, 'Application not allowed', 'This application may not use the wallet login.');
}

msg._guard.appClient = clientId;
const sid = typeof lr.session_id === 'string' && /^[A-Za-z0-9._~-]{1,256}$/.test(lr.session_id) ? lr.session_id : '';
msg._guard.sessionId = sid;

if (lr.skip === true) {
    const now = Date.now();
    const sessions = flow.get('guardSessions') || {};
    const s = sid ? sessions[sid] : null;
    const same = cfg.rememberFor > 0 && s && s.expires > now && typeof lr.subject === 'string' && s.subject === lr.subject;
    // a holder locked out since (failures from another browser) is not let in
    // by a session opened before: the wallet is asked, and refuses it there
    const hl = same ? (flow.get('guardLockouts') || {})['holder:' + s.subject] : null;
    const locked = !!(hl && hl.until > now);
    const usable = same && !locked;
    if (!usable) {
        // the wallet must be asked: end the login session, then start the
        // authorization again (the authorization server then asks for a login)
        if (s) { delete sessions[sid]; flow.set('guardSessions', sessions); }
        let restart = null;
        try {
            const u = new url.URL(String(lr.request_url || ''));
            if ((u.protocol === 'https:' || u.protocol === 'http:') && /\/oauth2\/auth$/.test(u.pathname)) restart = u.href;
        } catch (e) {
            restart = null;
        }
        if (!sid || !restart) return fail(502, 'Login unavailable', 'Start the login again from the application.');
        node.log(JSON.stringify({ event: 'guard.session.restart', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, client_id: clientId,
            reason: cfg.rememberFor <= 0 ? 'remembering off' : (locked ? 'holder locked out' : (s ? 'session expired or another subject' : 'session unknown')) }));
        msg._guard.restartUrl = restart;
        msg.method = 'DELETE';
        msg.url = cfg.hydraAdmin + '/admin/oauth2/auth/sessions/login?sid=' + encodeURIComponent(sid);
        msg.headers = { accept: 'application/json' };
        msg.payload = '';
        return [null, null, null, msg];
    }
    // a short-lived attempt carries the login through the status list and policy
    // nodes, as a presentation would; it never reaches the login page
    const attempts = flow.get('guardAttempts') || {};
    const id = crypto.randomBytes(32).toString('hex');
    attempts[id] = {
        challenge: msg._guard.challenge,
        cid: msg._guard.cid,
        appClient: clientId,
        addr: msg._guard.addr,
        sessionId: sid,
        requestUrl: String(lr.request_url || ''),
        remembered: true,
        created: now,
        expires: now + 60000,
        status: 'pending',
        busy: true
    };
    flow.set('guardAttempts', attempts);
    msg._guard.attemptId = id;
    msg._guard.remembered = true;
    msg._guard.holder = s.subject;
    msg._guard.credential = Object.assign({}, s.credential);
    msg._guard.credentialExp = s.credentialExp;
    msg._guard.statusUri = s.statusUri;
    msg._guard.statusIndex = s.statusIndex;
    msg.method = 'GET';
    msg.url = s.statusUri;
    msg.headers = { accept: cfg.statusListAccept };
    msg.payload = '';
    return [null, null, msg, null];
}

const v = cfg.verifier;
msg.method = 'POST';
msg.url = v.base + v.createPath;
msg.headers = { 'content-type': 'application/json', accept: 'application/json', 'x-tenantId': v.tenant, 'x-groupid': v.group };
msg.payload = JSON.stringify(v.createBody);
return [msg, null, null, null];
