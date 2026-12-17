// SPDX-License-Identifier: Apache-2.0
"use strict";

// Flow D / F8, machine client: GetTrinoToken can exchange a FapServiceCredential
// (jwt_vc_json) for a short-lived Trino token via the JWT bearer grant, instead
// of the OIDC password grant — no static secret on the data path.
// Runs the real function bodies of the GetTrinoToken subflow (defined in
// flows/ai-insight-anomaly.json).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOW = path.join(__dirname, "../../flows/ai-insight-anomaly.json");
const BASE_ENV = {
    AI_INSIGHT_TRINO__OIDC_TOKEN_URL: "https://identity.facis.cloud/realms/facis/protocol/openid-connect/token",
    AI_INSIGHT_TRINO__OIDC_CLIENT_ID: "trino",
    AI_INSIGHT_TRINO__OIDC_CLIENT_SECRET: "s3cret",
    AI_INSIGHT_TRINO__OIDC_USERNAME: "facis-service",
    AI_INSIGHT_TRINO__OIDC_PASSWORD: "pw",
};
const JWT_VC = "header.payload.signature"; // jwt_vc_json shape: three segments

async function prepare(env) {
    const r = await runNode(FLOW, "fn_get_trino_token_prepare", {
        env: Object.assign({}, BASE_ENV, env),
        globalCtx: new Map(),
        msg: { payload: {} },
    });
    return Array.isArray(r.result) ? r.result : [r.result];
}

test("default grant stays the OIDC password grant", async () => {
    const outs = await prepare({});
    const req = outs[2];
    assert.ok(req && req.payload.includes("grant_type=password"), req && req.payload);
    assert.ok(req.payload.includes("username=facis-service"));
});

test("service_credential grant: raw jwt_vc_json becomes a JWT bearer assertion", async () => {
    const outs = await prepare({
        AI_INSIGHT_TRINO__OIDC_GRANT: "service_credential",
        AI_INSIGHT_TRINO__SERVICE_CREDENTIAL_JSON: JWT_VC,
    });
    const req = outs[2];
    assert.ok(req, "expected the request output");
    assert.ok(req.payload.includes("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer"), req.payload);
    assert.ok(req.payload.includes("assertion=" + encodeURIComponent(JWT_VC)), req.payload);
    assert.ok(!req.payload.includes("password="), "no password on the wire");
});

test("service_credential grant: {\"jwt\": ...} envelope is unwrapped", async () => {
    const outs = await prepare({
        AI_INSIGHT_TRINO__OIDC_GRANT: "service_credential",
        AI_INSIGHT_TRINO__SERVICE_CREDENTIAL_JSON: JSON.stringify({ jwt: JWT_VC }),
    });
    const req = outs[2];
    assert.ok(req.payload.includes("assertion=" + encodeURIComponent(JWT_VC)));
});

test("service_credential grant: malformed credential -> 502, logged, no request", async () => {
    const outs = await prepare({
        AI_INSIGHT_TRINO__OIDC_GRANT: "service_credential",
        AI_INSIGHT_TRINO__SERVICE_CREDENTIAL_JSON: "not-a-jwt",
    });
    assert.equal(outs[1] && outs[1].statusCode, 502);
    assert.equal(outs[2], null);
});

test("service_credential grant: missing credential -> 502 (fail closed)", async () => {
    const outs = await prepare({ AI_INSIGHT_TRINO__OIDC_GRANT: "service_credential" });
    assert.equal(outs[1] && outs[1].statusCode, 502);
});

test("finalize labels the token source fap_service_credential", async () => {
    const r = await runNode(FLOW, "fn_get_trino_token_finish", {
        env: {},
        globalCtx: new Map(),
        msg: { statusCode: 200, payload: { access_token: "tok", expires_in: 300 }, _grant: "service_credential", _oidcVerify: true, _tokenCacheKey: "k" },
    });
    const m = Array.isArray(r.result) ? r.result[0] : r.result;
    assert.equal(m.trinoAuth.source, "fap_service_credential");
    assert.equal(m.trinoAuth.access_token, "tok");
});
