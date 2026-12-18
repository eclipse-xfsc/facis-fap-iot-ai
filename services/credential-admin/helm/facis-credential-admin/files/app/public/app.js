// SPDX-License-Identifier: Apache-2.0
'use strict';
const $ = (id) => document.getElementById(id);
let me = null;
let editing = null;          // the person whose roles are on screen
let pollTimer = null;

const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids.filter((k) => k !== null && k !== undefined)); return e; };
const day = (t) => (t ? new Date(t).toLocaleDateString() : '');
const when = (t) => (t ? new Date(t).toLocaleString() : '');
const roleNames = (rs) => (rs || []).map((r) => (me.roles[r] || r)).join(', ');

async function api(method, path, body) {
    const headers = method === 'GET' ? {} : { 'x-csrf': me ? me.csrf : '', 'content-type': 'application/json' };
    const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'same-origin' });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { show('signin'); throw new Error('Your session ended: sign in again.'); }
    if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
    return d;
}
function fail(e) { $('error').textContent = e.message; $('error').hidden = false; }
function ok() { $('error').hidden = true; }

function show(view) {
    for (const s of document.querySelectorAll('.view')) s.hidden = true;
    $('editor').hidden = true;
    $('signin').hidden = view !== 'signin';
    $('nav').hidden = view === 'signin';
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.view === view);
    if (view !== 'signin') $('view-' + view).hidden = false;
    clearInterval(pollTimer);
    if (view === 'mine') { loadMine().catch(fail); pollTimer = setInterval(() => loadMine().catch(() => {}), 5000); }
    if (view === 'people') loadPeople().catch(fail);
    if (view === 'history') loadHistory().catch(fail);
}

function credItem(c, admin, sub) {
    const label = { offered: 'Offered, waiting for the wallet', issued: 'In a wallet', revoked: 'Revoked', failed: 'Issuing failed', expired: 'Offer expired', withdrawn: 'Offer cancelled (grant changed)' }[c.state] || c.state;
    const li = el('li', {}, el('span', { className: 'state ' + c.state, textContent: label }),
        el('span', { className: 'grow' }, 'Offered ' + when(c.created) + (c.issuedAt ? ' · issued ' + when(c.issuedAt) : '') + (c.revokedAt ? ' · revoked ' + when(c.revokedAt) : ''),
            c.problem ? el('span', { className: 'problem', textContent: c.problem }) : null));
    if (admin && c.state === 'issued') {
        const b = el('button', { type: 'button', className: 'danger small', textContent: 'Revoke' });
        b.addEventListener('click', async () => {
            if (!confirm('Revoke this credential? The person can no longer sign in with it (within 5 minutes).')) return;
            try { ok(); editing.grant = await api('POST', '/api/members/' + encodeURIComponent(sub) + '/credentials/' + c.id + '/revoke'); openEditor(editing); } catch (e) { fail(e); }
        });
        li.append(b);
    }
    return li;
}

// --- my credential -----------------------------------------------------------------
async function loadMine() {
    const g = await api('GET', '/api/my');
    $('mine-none').hidden = !!(g && !g.withdrawn);
    $('mine-grant').hidden = !(g && !g.withdrawn);
    if (!g || g.withdrawn) return;
    $('mine-roles').textContent = roleNames(g.roles);
    $('mine-purposes').textContent = g.purposes.length ? g.purposes.join(', ') : '(none)';
    $('mine-until').textContent = day(g.validUntil);
    $('mine-by').textContent = (g.grantedBy || '') + ' on ' + day(g.grantedAt);
    $('mine-creds').replaceChildren(...g.credentials.slice().reverse().map((c) => credItem(c, false)));
    if (!$('offer').hidden && g.credentials.some((c) => c.state === 'issued' && c.id === $('offer').dataset.id)) $('offer').hidden = true;
}
$('pickup').addEventListener('click', async () => {
    $('pickup').disabled = true;
    try {
        ok();
        const o = await api('POST', '/api/my/offers');
        $('offer').dataset.id = o.id;
        $('link').value = o.offer;
        // the issuer's SVG of the link, parsed as an image document: no script runs in it
        $('qr').replaceChildren(document.importNode(new DOMParser().parseFromString(o.qr, 'image/svg+xml').documentElement, true));
        $('wallets').replaceChildren(...me.wallets.map((w) => el('a', { className: 'button secondary', href: w.url.replace('{offer}', encodeURIComponent(o.offer)),
            target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in ' + w.name })));
        $('offer').hidden = false;
        await loadMine();
    } catch (e) { fail(e); } finally { $('pickup').disabled = false; }
});

// --- people ------------------------------------------------------------------------
async function loadPeople() {
    const people = await api('GET', '/api/members');
    $('org').textContent = me.orgDid;
    $('people').tBodies[0].replaceChildren(...people.map((m) => {
        const g = m.grant && !m.grant.withdrawn ? m.grant : null;
        const counts = g ? g.credentials.reduce((a, c) => { a[c.state] = (a[c.state] || 0) + 1; return a; }, {}) : {};
        // someone who left, withdrawn already, is still listed while a revocation failed:
        // the editor then offers the per-credential Revoke (the sweep also retries)
        const leftWithdrawn = m.left && m.grant && m.grant.withdrawn;
        const b = el('button', { type: 'button', className: 'secondary small',
            textContent: m.self ? 'You' : leftWithdrawn ? 'Credentials' : m.left ? 'Withdraw' : g ? 'Change' : 'Grant roles', disabled: m.self });
        b.addEventListener('click', () => openEditor(m));
        const note = leftWithdrawn ? 'left the organisation, roles withdrawn: a revocation failed and is retried'
            : m.left ? 'left the organisation: withdraw the roles' : m.email || '(no e-mail)';
        return el('tr', {}, el('td', {}, m.name || m.username || m.sub, el('small', { textContent: note })),
            el('td', { textContent: g ? roleNames(g.roles) : '—' }), el('td', { textContent: g ? day(g.validUntil) : '' }),
            el('td', { textContent: Object.entries(counts).map(([k, v]) => v + ' ' + k).join(', ') }), el('td', {}, b));
    }));
}
function checks(box, values, labels, chosen) {
    box.replaceChildren(...values.map((v) => el('label', {}, el('input', { type: 'checkbox', value: v, checked: chosen.includes(v) }), labels ? labels[v] : v)));
}
function openEditor(m) {
    editing = m;
    const g = m.grant && !m.grant.withdrawn ? m.grant : null;
    $('ed-name').textContent = (m.name || m.username || m.sub) + (m.left ? ' (left the organisation)' : '');
    $('ed-save').hidden = !!m.left;   // only a withdrawal for someone who left
    checks($('ed-roles'), Object.keys(me.roles), me.roles, g ? g.roles : []);
    checks($('ed-purposes'), me.purposes, null, g ? g.purposes : []);
    const def = new Date(Date.now() + 90 * 86400000);
    $('ed-until').value = (g ? new Date(g.validUntil) : def).toISOString().slice(0, 10);
    $('ed-until').min = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    $('ed-until').max = new Date(Date.now() + me.maxValidityDays * 86400000).toISOString().slice(0, 10);
    $('ed-withdraw').hidden = !g;
    $('ed-creds').replaceChildren(...((m.grant && m.grant.credentials) || []).slice().reverse().map((c) => credItem(c, true, m.sub)));
    $('editor').hidden = false;
    $('editor').scrollIntoView({ behavior: 'smooth' });
}
const picked = (box) => [...box.querySelectorAll('input:checked')].map((i) => i.value);
$('ed-save').addEventListener('click', async () => {
    try {
        ok();
        const had = editing.grant && !editing.grant.withdrawn && editing.grant.credentials.some((c) => c.state === 'issued');
        if (had && !confirm('Changing the roles revokes the credentials already issued; the person picks up a new one. Continue?')) return;
        editing.grant = await api('PUT', '/api/members/' + encodeURIComponent(editing.sub) + '/grant',
            { roles: picked($('ed-roles')), purposes: picked($('ed-purposes')), validUntil: $('ed-until').value + 'T23:59:59Z' });
        if (editing.grant.revocationFailures) {
            // saved, but earlier credentials are still valid: keep the editor open on them (retried every 5 minutes)
            fail(new Error(editing.grant.revocationFailures + ' earlier credential(s) could not be revoked yet: see the list.'));
            openEditor(editing);
        } else {
            $('editor').hidden = true;
        }
        await loadPeople();
    } catch (e) { fail(e); }
});
$('ed-withdraw').addEventListener('click', async () => {
    if (!confirm('Withdraw all roles? Every credential issued to this person is revoked.')) return;
    try {
        ok();
        const r = await api('DELETE', '/api/members/' + encodeURIComponent(editing.sub) + '/grant');
        if (r.revocationFailures) fail(new Error(r.revocationFailures + ' credential(s) could not be revoked: see the list.'));
        editing.grant = r;
        openEditor(editing);
        await loadPeople();
    } catch (e) { fail(e); }
});
$('ed-cancel').addEventListener('click', () => { $('editor').hidden = true; });

// --- history -----------------------------------------------------------------------
const ACTIONS = { 'grant.created': 'granted roles to', 'grant.changed': 'changed the roles of', 'grant.withdrawn': 'withdrew the roles of',
    'grant.expired': 'expiry of the grant of', 'offer.created': 'asked for a credential:', 'credential.issued': 'received a credential:',
    'credential.revoked': 'revoked a credential of', 'credential.revoke_failed': 'FAILED to revoke a credential of' };
async function loadHistory() {
    const h = await api('GET', '/api/history');
    const names = {};
    try { for (const m of await api('GET', '/api/members')) names[m.sub] = m.name || m.username; } catch (e) { /* names are a convenience */ }
    const who = (s) => (s === 'system' ? 'The system' : names[s] || s);
    $('history').replaceChildren(...h.map((e) => el('li', {}, el('span', { className: 'grow' },
        when(e.at) + ' · ' + who(e.actor) + ' ' + (ACTIONS[e.action] || e.action) + ' ' + (e.actor === e.subject ? '' : who(e.subject)) +
        (e.roles ? ' (' + roleNames(e.roles) + ')' : '') + (e.reason ? ' — ' + e.reason : ''),
        e.error ? el('span', { className: 'problem', textContent: e.error }) : null))));
}

// --- start -------------------------------------------------------------------------
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => show(t.dataset.view));
$('logout').addEventListener('click', async () => {
    try { const r = await api('POST', '/logout'); location.href = r.next || '/'; } catch (e) { location.href = '/'; }
});
(async () => {
    try {
        me = await api('GET', '/api/me');
    } catch (e) { $('error').hidden = true; return show('signin'); }
    $('who').textContent = (me.name || me.email) + ' · ' + me.orgDid + (me.isAdmin ? ' · credential administrator' : '');
    for (const a of document.querySelectorAll('[data-admin]')) a.hidden = !me.isAdmin;
    show(me.isAdmin ? 'people' : 'mine');
})();
