// SPDX-License-Identifier: Apache-2.0
// The token for the lakehouse is the caller's own: what a person reads in the dashboard is
// decided by Trino's policy on their organisation and role, not on the service's.
// Embedded in the dashboard's flows by embed.py; edit it here only.
// msg._caller.lakehouse is set by the dispatcher from the token it has verified, when that
// token is meant for the lakehouse too (audience) and names its user (lakehouse_user).
// msg._hiddenColumns: the columns of gold.net_grid_hourly this person may not read; the
// fixed queries read NULL there, instead of failing as a whole. Trino refuses them anyway.
// libs: http, https.
// Outputs: 1 = msg.trinoAuth = {access_token, user, source}; 2 = no access, msg.trinoAuth unset.
delete msg.trinoAuth;
const own = msg._caller && msg._caller.lakehouse;
if (!own || !own.access_token || !own.user) {
    node.warn(JSON.stringify({ event: 'person.token', at: new Date().toISOString(), result: 'refused', reason: 'the token is not for the lakehouse', sub: (msg._caller && msg._caller.sub) || null }));
    msg.serviceTokenError = 'the token is not for the lakehouse';
    return [null, msg];
}
const COLUMNS = ['avg_price_eur_per_kwh', 'estimated_hourly_cost_eur'];
const opa = String(env.get('AI_INSIGHT_POLICY__OPA_URL') || 'http://policy-engine:8181').replace(/\/+$/, '') + '/v1/data/facis/trino/allow';
const ask = msg._opaClient || ((path, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = (opa.startsWith('https:') ? https : http).request(opa, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, timeout: 3000 }, (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; if (buf.length > 65536) req.destroy(new Error('answer too large')); });
        res.on('end', () => { try { resolve({ body: JSON.parse(buf) }); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
}));
const visible = async (column) => {
    const table = { catalogName: env.get('AI_INSIGHT_TRINO__CATALOG') || 'fap-iotai-stackable', schemaName: 'gold', tableName: 'net_grid_hourly', columns: [column] };
    try {
        const r = await ask('/v1/data/facis/trino/allow', { input: { context: { identity: { user: own.user, groups: [] } }, action: { operation: 'SelectFromColumns', resource: { table } } } });
        return r.body.result === true;
    } catch (e) { return false; }
};
(async () => {
    const seen = await Promise.all(COLUMNS.map(visible));
    msg._hiddenColumns = COLUMNS.filter((c, i) => !seen[i]);
    if (typeof msg._sql === 'string') {
        // a column this person may not read is NULL; in a select list it keeps its name. A
        // qualified or quoted name of it is left as it is: Trino then refuses the whole query.
        msg._sql = ((hidden => hidden.some((c) => new RegExp('[."]\\s*' + c + '\\b|\\b' + c + '\\s*"', 'i').test(msg._sql)) ? [] : hidden)(msg._hiddenColumns || [])).reduce((s, c) => s.replace(new RegExp('((?:SELECT|,)\\s*)?\\b' + c + '\\b', 'gi'),
            (m, lead, at, all) => (lead || '') + 'CAST(NULL AS DOUBLE)' + (lead && /^\s*(,|FROM\b)/i.test(all.slice(at + m.length)) ? ' AS ' + c : '')), msg._sql);
    }
    msg.trinoAuth = { access_token: own.access_token, user: own.user, source: 'person' };
    node.send([msg, null]);
})();
return null;
