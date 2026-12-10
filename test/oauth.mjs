import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

const post = (url, fields, headers = {}) =>
  fetch(url, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(fields) });

export async function checkOAuth(url, ownerSecret, syncSecret, exercise) {
  const origin = new URL(url).origin;
  const resource = new URL("mcp", url).href;
  const challenge = await fetch(resource);
  assert.equal(challenge.status, 401);
  const metadataUrl = challenge.headers
    .get("www-authenticate")
    .match(/resource_metadata="([^"]+)"/)[1];
  const metadata = await (await fetch(metadataUrl)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.scopes_supported, ["anki"]);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  const server = await (
    await fetch(new URL("/.well-known/oauth-authorization-server", origin))
  ).json();
  assert.equal(server.issuer, origin);
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);

  const redirectUri = "https://client.example/callback";
  const registration = await fetch(server.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "<Test client>",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const entry = new URL(server.authorization_endpoint);
  entry.search = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: redirectUri,
    resource,
    state: "from-client",
    scope: "anki offline_access",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const unregistered = new URL(entry);
  unregistered.searchParams.set("redirect_uri", "https://other.example/callback");
  const invalid = await fetch(unregistered, { redirect: "manual" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.has("location"), false);

  async function consentForm() {
    const response = await fetch(entry);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /&lt;Test client&gt;/);
    assert.match(html, /client\.example/);
    const input = html.match(/<input\b[^>]*\bname="handle"[^>]*>/)[0];
    const handle = input.match(/\bvalue="([^"]+)"/)[1];
    const cookie = response.headers.getSetCookie()[0].split(";")[0];
    return (decision, secret, headers = { origin, cookie }) =>
      post(server.authorization_endpoint, { decision, secret, handle }, headers);
  }
  const denied = await (await consentForm())("deny", "");
  assert.equal(denied.status, 303);
  assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "access_denied");
  const submit = await consentForm();
  assert.equal((await submit("approve", syncSecret)).status, 403);
  assert.equal((await submit("approve", ownerSecret, { origin })).status, 400);
  const allowed = await submit("approve", ownerSecret);
  assert.equal(allowed.status, 303);
  const callback = new URL(allowed.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), "from-client");
  const grant = {
    grant_type: "authorization_code",
    client_id,
    redirect_uri: redirectUri,
    code: callback.searchParams.get("code"),
    code_verifier: verifier,
    resource,
  };
  assert.equal(
    (await post(server.token_endpoint, { ...grant, resource: origin + "/other" })).status,
    400,
  );
  const exchange = await post(server.token_endpoint, grant);
  assert.equal(exchange.status, 200);
  const tokens = await exchange.json();
  assert.ok(tokens.access_token && tokens.refresh_token);
  const refresh = await post(server.token_endpoint, {
    grant_type: "refresh_token",
    client_id,
    refresh_token: tokens.refresh_token,
    resource,
  });
  assert.equal(refresh.status, 200);
  const refreshed = await refresh.json();
  await exercise(refreshed.access_token);
  const revoked = await post(server.revocation_endpoint, {
    client_id,
    token: refreshed.refresh_token,
    token_type_hint: "refresh_token",
  });
  assert.equal(revoked.status, 200);
  assert.equal(
    (await fetch(resource, { headers: { Authorization: "Bearer " + refreshed.access_token } }))
      .status,
    401,
  );
}
