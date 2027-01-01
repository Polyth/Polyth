// Finding an MCP server's sign-in service: the shapes real servers publish,
// and the ones Polyth must not follow.
import test from "node:test";
import assert from "node:assert/strict";
import { bearerChallenge, discoverSignIn, joinScopes } from "../src/mcpOauth.ts";
import { signInMcpServer } from "./support/signInMcpServer.ts";

const discover = (url: string) => discoverSignIn({ url, policy: "user-origin" });

test("the challenge of a 401 is read whatever else the header carries", () => {
  assert.deepEqual(
    bearerChallenge(`Basic realm="a", Bearer error="invalid_token", resource_metadata="https://x.example/.well-known/a\\"b", scope="read write"`),
    { error: "invalid_token", resource_metadata: `https://x.example/.well-known/a"b`, scope: "read write" },
  );
  assert.deepEqual(bearerChallenge("Bearer"), {});
  for (const none of [null, "", `Basic realm="Bearer"`, "Bearership x=1"]) assert.equal(bearerChallenge(none), undefined);
  assert.equal(joinScopes("read write", undefined, "write admin", "bad\u0000scope \"quoted\""), "read write admin");
  assert.equal(joinScopes("", undefined), undefined);
});

test("published metadata gives the whole offer, lasting access included", async (t) => {
  const service = await signInMcpServer(t);
  service.settings.serviceDocument = { scopes_supported: ["read", "offline_access"] };
  const offer = await discover(service.url);
  assert.deepEqual(offer, {
    issuer: service.origin,
    authorizationEndpoint: `${service.origin}/authorize`,
    tokenEndpoint: `${service.origin}/token`,
    registrationEndpoint: `${service.origin}/register`,
    revocationEndpoint: `${service.origin}/revoke`,
    resource: service.url,
    scope: "read offline_access",
    authMethods: ["none", "client_secret_post"],
    issuerInCallback: false,
    policy: "user-origin",
  });
});

test("servers that publish less are found too", async (t) => {
  const service = await signInMcpServer(t);
  // The first version of the specification: the server is its own service.
  service.settings.resourceMetadata = false;
  const legacy = await discover(service.url);
  assert.deepEqual([legacy?.tokenEndpoint, legacy?.resource], [`${service.origin}/token`, undefined]);
  // OpenID Connect's place for the same document.
  service.settings.serviceMetadataPath = "/.well-known/openid-configuration";
  assert.equal((await discover(service.url))?.tokenEndpoint, `${service.origin}/token`);
  service.settings.serviceMetadataPath = "/nowhere";
  assert.equal(await discover(service.url), null, "no metadata means no sign-in");
});

test("metadata that contradicts itself or weakens the sign-in is refused", async (t) => {
  const service = await signInMcpServer(t);
  const refused = async (pattern: RegExp): Promise<void> => {
    await assert.rejects(discover(service.url), (error: Error & { code?: string }) => error.code === "sign-in-failed" && pattern.test(error.message));
    service.settings.resourceDocument = {};
    service.settings.serviceDocument = {};
  };
  service.settings.serviceDocument = { issuer: "https://accounts.example" };
  await refused(/names another sign-in service/);
  service.settings.serviceDocument = { code_challenge_methods_supported: ["plain"] };
  await refused(/PKCE/);
  service.settings.resourceDocument = { resource: "http://127.0.0.1:1/mcp" };
  await refused(/another address/);
  service.settings.resourceDocument = { resource: `${service.origin}/mcp/inner` };
  await refused(/another address/);

  service.settings.resourceDocument = { resource: service.origin };
  assert.equal((await discover(service.url))?.resource, service.origin, "a whole origin covers its own paths");
  service.settings.resourceDocument = {};
  service.settings.serviceDocument = { issuer: `${service.origin}/` };
  assert.equal((await discover(service.url))?.issuer, `${service.origin}/`, "a trailing slash is the same service");
});

test("addresses in metadata are never followed off https, except on the server's own plain-http host", async (t) => {
  const service = await signInMcpServer(t);
  for (const address of ["http://accounts.example/token", "file:///etc/passwd", "https://user:pass@accounts.example/token", "https://accounts.example/token#x", 42]) {
    service.settings.serviceDocument = { token_endpoint: address };
    assert.equal(await discover(service.url), null, String(address));
  }
  service.settings.serviceDocument = { registration_endpoint: "http://accounts.example/register", revocation_endpoint: "javascript:alert(1)" };
  const offer = await discover(service.url);
  assert.deepEqual([offer?.registrationEndpoint, offer?.revocationEndpoint], [undefined, undefined]);
});
