// SPDX-License-Identifier: Apache-2.0
'use strict';
const $ = (id) => document.getElementById(id);
let types = [];
let shown = null;        // the offer on screen
const chosen = () => types.find((t) => t.configuration === document.querySelector('input[name=type]:checked').value);
const isParticipant = (t) => t.configuration === 'FacisParticipantCredential';
function sync() {
    const p = isParticipant(chosen());
    $('person').hidden = p;
    $('orgname').hidden = !p;
}
async function init() {
    const meta = await (await fetch('/types')).json();
    types = meta.filter((t) => t.role || isParticipant(t));
    $('org').value = 'did:web:' + new URL(meta[0].vct).hostname;
    types.forEach((t, i) => {
        const label = document.createElement('label');
        const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'type', value: t.configuration, checked: i === 0 });
        input.addEventListener('change', sync);
        label.append(input, t.title);
        $('types').append(label);
    });
    sync();
    poll();
}
$('create').addEventListener('click', async () => {
    const t = chosen();
    const org = $('org').value.trim();
    const claims = isParticipant(t)
        ? { sub: org, legalName: $('legal').value, participantRoles: ['data_provider', 'data_consumer'] }
        : { org_did: org, name: $('name').value, email: $('email').value, purposes: ['analytics', 'ai_insight'] };
    $('create').disabled = true;
    $('error').hidden = true;
    try {
        const r = await fetch('/offers', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(t.role ? { roles: [t.role], claims } : { configuration: t.configuration, claims }) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
        shown = d.id;
        $('title').textContent = d.title;
        $('link').value = d.offer;
        $('open').href = 'http://localhost:7106/?link=' + encodeURIComponent(d.offer);
        // the server's own SVG of the link, parsed as an image document: no script can run in it
        $('qr').replaceChildren(document.importNode(new DOMParser().parseFromString(d.qr, 'image/svg+xml').documentElement, true));
        $('offer').hidden = false;
        $('copy').textContent = 'Copy the link';
        refresh();
    } catch (e) {
        $('error').textContent = 'No offer: ' + e.message;
        $('error').hidden = false;
    } finally {
        $('create').disabled = false;
    }
});
$('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('link').value); } catch (e) { $('link').select(); document.execCommand('copy'); }
    $('copy').textContent = 'Copied';
});
const time = (t) => new Date(t).toLocaleTimeString();
function step(text, cls) {
    const d = document.createElement('div');
    d.textContent = text;
    if (cls) d.className = cls;
    return d;
}
function render(offers) {
    $('none').hidden = offers.length > 0;
    $('log').replaceChildren(...offers.map((o) => {
        const li = document.createElement('li');
        const b = document.createElement('b');
        b.textContent = o.title;
        const steps = document.createElement('div');
        steps.className = 'steps';
        steps.append(step(time(o.created) + '  Offer created by the W-Stack', 'done'));
        if (o.state === 'issued') {
            steps.append(step(time(o.ended) + '  Requested by a wallet, signed by the tenant key, delivered', 'done'));
            steps.append(step('Bound to the wallet key ' + (o.holder || '(unknown)')));
            for (const [k, v] of Object.entries(o.claims)) steps.append(step(k + ': ' + (Array.isArray(v) ? v.join(', ') : v)));
        } else if (o.state === 'failed') steps.append(step(time(o.ended) + '  Issuing failed: ' + o.error, 'failed'));
        else if (o.state === 'expired') steps.append(step(time(o.ended) + '  Expired: no wallet redeemed it', 'failed'));
        else steps.append(step('Waiting for a wallet'));
        li.append(b, steps);
        return li;
    }));
    const mine = offers.find((o) => o.id === shown);
    if (mine && mine.state === 'issued') { $('offer').hidden = true; shown = null; }
}
async function refresh() {
    let r;
    try { r = await fetch('/offers', { cache: 'no-store' }); } catch (e) { return; /* the port-forward may be restarting */ }
    if (r.status === 401) {
        // the issuer has an API token: offers are made through the credential administration app
        $('create').disabled = true;
        $('error').textContent = 'This issuer makes offers only through the credential administration app (it has an API token). '
            + 'To use this page, redeploy it with ISSUER_API_TOKEN_FILE=off.';
        $('error').hidden = false;
        return;
    }
    try { if (r.ok) render(await r.json()); } catch (e) { /* not JSON: ignore this round */ }
}
async function poll() { await refresh(); setTimeout(poll, 2000); }
init().catch((e) => { $('error').textContent = 'The issuer does not answer: ' + e.message; $('error').hidden = false; });
