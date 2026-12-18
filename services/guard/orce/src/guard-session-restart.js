// SPDX-License-Identifier: Apache-2.0
// Reply of the authorization server to ending a login session (DELETE
// .../sessions/login?sid=...). The browser is sent back to the application's
// authorization request: with no login session left, the authorization server
// asks for a login, and the login page asks the wallet. The URL is the one the
// authorization server gave for this login request (checked before use).
// libs: url. Outputs: 1 = redirect, 2 = error page.
const g = msg._guard || {};
let restart = null;
try {
    const u = new url.URL(String(g.restartUrl || ''));
    if ((u.protocol === 'https:' || u.protocol === 'http:') && /\/oauth2\/auth$/.test(u.pathname)) restart = u.href;
} catch (e) {
    restart = null;
}
if (msg.statusCode !== 204 || !restart) {
    node.log(JSON.stringify({ event: 'guard.session.error', at: new Date().toISOString(), correlationId: (msg._guard || {}).cid, step: 'end', http: msg.statusCode }));
    msg._guardError = { code: 502, title: 'Login unavailable', text: 'Start the login again from the application.' };
    return [null, msg];
}
msg.statusCode = 302;
msg.headers = { location: restart, 'cache-control': 'no-store' };
delete msg.cookies;
msg.payload = '';
return [msg, null];
