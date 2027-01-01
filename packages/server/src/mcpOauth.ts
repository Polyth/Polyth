// The OAuth client for MCP servers that ask a person to sign in (MCP
// authorization 2025-11-25): find the sign-in service, register Polyth there,
// authorization code with PKCE, refresh and revocation. No state is kept here.
//
// Every address below comes from metadata the remote service wrote, so it is
// data: https only, bounded in size and time, and never a private address
// unless the MCP server the person configured is on a private one itself.
import { createHash, randomBytes } from "node:crypto";
import { inspectOutboundHttpUrl, openPinnedHttp, pinnedHttpRequest } from "@polyth/outbound";

export type NetworkPolicy = "public-only" | "user-origin";

const REQUEST_TIMEOUT_MS = 10_000;
/** All of finding the sign-in service, however many places it takes. */
const DISCOVERY_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const MAX_URL = 2_048;
const MAX_SCOPE = 4_096;
const MAX_TOKEN = 32_768;
const CLIENT_NAME = "Polyth";
/** Some services refuse a request that does not name its client. */
export const MCP_USER_AGENT = "polyth";

type ClientMethod = "none" | "client_secret_post" | "client_secret_basic";

/** Polyth's own registration with one sign-in service. */
export interface McpOauthClient {
  id: string;
  secret?: string;
  method: ClientMethod;
  redirectUri: string;
  /** Typed in by a person; never replaced by an automatic registration. */
  manual?: true;
  expiresAt?: number;
}

/** What one MCP server's metadata says about signing in. */
export interface McpSignInOffer {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  /** The audience to request; absent when the server publishes no resource metadata. */
  resource?: string;
  scope?: string;
  authMethods?: string[];
  /** The service promised to name itself in the callback (RFC 9207). */
  issuerInCallback: boolean;
  policy: NetworkPolicy;
}

export interface McpTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

/** `required`: only a new sign-in helps. `unavailable`: worth another try later. */
type SignInErrorCode = "sign-in-required" | "sign-in-client-rejected" | "client-needed" | "unavailable" | "sign-in-failed";
const STATUS: Record<SignInErrorCode, number> = {
  "sign-in-required": 409, "sign-in-client-rejected": 409, "client-needed": 409, unavailable: 503, "sign-in-failed": 422,
};
export const signInError = (code: SignInErrorCode, message: string): Error & { code: SignInErrorCode; status: number } =>
  Object.assign(new Error(message), { code, status: STATUS[code] });
export const signInErrorCode = (error: unknown): string | undefined => {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
};

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.length <= 512).slice(0, 256) : undefined;
const plain = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "";

interface OauthResponse { status: number; headers: Headers; body: string }

const within = (deadline?: AbortSignal): AbortSignal => {
  const own = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return deadline ? AbortSignal.any([deadline, own]) : own;
};

async function send(url: URL, policy: NetworkPolicy, init: {
  method?: "GET" | "POST"; headers?: Record<string, string>; body?: string; deadline?: AbortSignal;
} = {}): Promise<OauthResponse> {
  const decision = await inspectOutboundHttpUrl(url.toString(), { policy });
  if (!decision.ok) throw signInError("unavailable", `${url.host}: ${decision.reason}`);
  try {
    const response = await pinnedHttpRequest(decision.url, decision.addresses, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        "user-agent": MCP_USER_AGENT,
        ...init.headers,
        ...(init.body !== undefined ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      timeoutMs: REQUEST_TIMEOUT_MS,
      signal: within(init.deadline),
      maxBytes: MAX_RESPONSE_BYTES,
    });
    return { status: response.status, headers: response.headers, body: response.body.toString("utf8") };
  } catch {
    throw signInError("unavailable", `${url.host} did not answer`);
  }
}

const parseJson = (body: string): JsonRecord | undefined => {
  try { return record(JSON.parse(body)); } catch { return undefined; }
};

/** An address from remote metadata. Plain http only on the very host the
 *  person configured over plain http (a server on their own machine). */
const endpoint = (raw: unknown, mcp: URL): URL | undefined => {
  if (typeof raw !== "string" || !raw || raw.length > MAX_URL) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.username || url.password || url.hash) return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && mcp.protocol === "http:" && url.hostname === mcp.hostname ? url : undefined;
};

/** A metadata document, or undefined when none is there. Redirects are
 *  followed here only, each hop checked like the first address. */
async function metadata(from: URL, mcp: URL, policy: NetworkPolicy, deadline: AbortSignal): Promise<JsonRecord | undefined> {
  let url = from;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await send(url, policy, { deadline });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      const next = location ? endpoint(URL.canParse(location, url) ? new URL(location, url).toString() : "", mcp) : undefined;
      if (!next) return undefined;
      url = next;
      continue;
    }
    if (response.status >= 500) throw signInError("unavailable", `${url.host} answered HTTP ${response.status}`);
    return response.status === 200 ? parseJson(response.body) : undefined;
  }
  return undefined;
}

/** The parameters of the Bearer challenge in a `WWW-Authenticate` header. */
export function bearerChallenge(header: string | null): Record<string, string> | undefined {
  const start = header?.match(/(?:^|,)\s*Bearer(?=\s|,|$)/i);
  if (!header || !start) return undefined;
  const out: Record<string, string> = {};
  const rest = header.slice(start.index! + start[0].length, start.index! + start[0].length + 8_192);
  for (const match of rest.matchAll(/([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s",]+))/g)) {
    const key = match[1]!.toLowerCase();
    if (!Object.hasOwn(out, key)) out[key] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!;
  }
  return out;
}

const scopeList = (value: string | undefined): string[] =>
  [...new Set((value ?? "").split(/\s+/).filter((scope) => /^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/.test(scope)))];
export const joinScopes = (...values: Array<string | undefined>): string | undefined => {
  const joined = [...new Set(values.flatMap(scopeList))].join(" ").slice(0, MAX_SCOPE);
  return joined || undefined;
};

/** What the server answers to somebody who is not signed in. */
async function askUnsigned(mcp: URL, headers: Record<string, string>, policy: NetworkPolicy, deadline: AbortSignal): Promise<Record<string, string> | undefined> {
  const decision = await inspectOutboundHttpUrl(mcp.toString(), { policy });
  if (!decision.ok) throw signInError("unavailable", `${mcp.host}: ${decision.reason}`);
  const body = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "polyth", version: "0.1.0" } },
  });
  try {
    const response = await openPinnedHttp(decision.url, decision.addresses, {
      method: "POST",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        "user-agent": MCP_USER_AGENT,
      },
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
      signal: within(deadline),
    });
    response.body.on("error", () => { /* destroyed below */ });
    response.body.destroy();
    return response.status === 401 ? bearerChallenge(response.headers.get("www-authenticate")) ?? {} : undefined;
  } catch {
    throw signInError("unavailable", `${mcp.host} did not answer`);
  }
}

/** RFC 8414 / OpenID Connect places for one issuer's metadata, in order. */
const issuerMetadataUrls = (issuer: URL): URL[] => {
  const path = issuer.pathname.replace(/\/+$/, "");
  const places = path
    ? [`/.well-known/oauth-authorization-server${path}`, `/.well-known/openid-configuration${path}`, `${path}/.well-known/openid-configuration`]
    : ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"];
  return places.map((place) => new URL(place, issuer.origin));
};
export const sameIssuer = (left: string, right: string): boolean => left.replace(/\/+$/, "") === right.replace(/\/+$/, "");

/** May a token for `configured` be used at `requested`? Same origin, and the
 *  same path or one below it. */
const resourceCovers = (configured: URL, requested: URL): boolean => {
  const base = configured.pathname.replace(/\/*$/, "/");
  return configured.origin === requested.origin && requested.pathname.replace(/\/*$/, "/").startsWith(base);
};

/** How to sign in to this MCP server, or null when it offers no sign-in. */
export async function discoverSignIn(input: {
  url: string; headers?: Record<string, string>; policy: NetworkPolicy;
}): Promise<McpSignInOffer | null> {
  const mcp = new URL(input.url);
  // A server on the internet has no business naming a private address.
  const reachable = input.policy === "public-only"
    || (await inspectOutboundHttpUrl(input.url, { policy: "public-only" })).ok;
  const policy: NetworkPolicy = reachable ? "public-only" : "user-origin";
  const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const challenge = await askUnsigned(mcp, input.headers ?? {}, input.policy, deadline);

  const named = endpoint(challenge?.resource_metadata, mcp);
  const path = mcp.pathname.replace(/\/+$/, "");
  const places = named ? [named] : [
    ...(path ? [new URL(`/.well-known/oauth-protected-resource${path}`, mcp.origin)] : []),
    new URL("/.well-known/oauth-protected-resource", mcp.origin),
  ];
  // One place that is down must not hide the next one, nor pass for "no sign-in".
  let trouble: unknown;
  const look = async (place: URL): Promise<JsonRecord | undefined> => {
    try { return await metadata(place, mcp, policy, deadline); } catch (error) { trouble ??= error; return undefined; }
  };
  let protectedResource: JsonRecord | undefined;
  for (const place of places) {
    protectedResource = await look(place);
    if (protectedResource) break;
  }

  let resource: string | undefined;
  if (typeof protectedResource?.resource === "string") {
    const stated = endpoint(protectedResource.resource, mcp);
    if (!stated || !resourceCovers(stated, mcp)) {
      throw signInError("sign-in-failed", `${mcp.host} describes the sign-in of another address`);
    }
    resource = protectedResource.resource;
  }

  // Without resource metadata the MCP server is its own sign-in service, as
  // the first version of the specification had it.
  const listed = strings(protectedResource?.authorization_servers)?.map((entry) => endpoint(entry, mcp)).filter((entry) => entry !== undefined) ?? [];
  const issuers = listed.length ? listed.slice(0, 4) : [new URL("/", mcp.origin)];
  for (const issuer of issuers) {
    for (const place of issuerMetadataUrls(issuer)) {
      const found = await look(place);
      const authorization = endpoint(found?.authorization_endpoint, mcp);
      const token = endpoint(found?.token_endpoint, mcp);
      if (!found || !authorization || !token) continue;
      const stated = typeof found.issuer === "string" ? found.issuer : issuer.toString();
      if (listed.length && !sameIssuer(stated, issuer.toString())) {
        throw signInError("sign-in-failed", `${issuer.host} names another sign-in service than ${mcp.host} does`);
      }
      const challengeMethods = strings(found.code_challenge_methods_supported);
      if (challengeMethods && !challengeMethods.includes("S256")) {
        throw signInError("sign-in-failed", `${issuer.host} does not support a protected sign-in (PKCE)`);
      }
      const registration = endpoint(found.registration_endpoint, mcp);
      const revocation = endpoint(found.revocation_endpoint, mcp);
      const authMethods = strings(found.token_endpoint_auth_methods_supported);
      const wanted = joinScopes(challenge?.scope) ?? joinScopes(strings(protectedResource?.scopes_supported)?.join(" "));
      // Without it many services hand out access that ends within the hour.
      const scope = wanted && strings(found.scopes_supported)?.includes("offline_access") ? joinScopes(wanted, "offline_access") : wanted;
      return {
        issuer: stated,
        authorizationEndpoint: authorization.toString(),
        tokenEndpoint: token.toString(),
        ...(registration ? { registrationEndpoint: registration.toString() } : {}),
        ...(revocation ? { revocationEndpoint: revocation.toString() } : {}),
        ...(resource !== undefined ? { resource } : {}),
        ...(scope ? { scope } : {}),
        ...(authMethods ? { authMethods } : {}),
        issuerInCallback: found.authorization_response_iss_parameter_supported === true,
        policy,
      };
    }
  }
  if (trouble) throw trouble;
  return null;
}

const clientMethod = (supported: string[] | undefined, hasSecret: boolean): ClientMethod => {
  if (!hasSecret) return "none";
  if (!supported?.length || supported.includes("client_secret_post")) return "client_secret_post";
  return supported.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post";
};

/** A registration a person made with the service and typed in. */
export function manualClient(offer: McpSignInOffer, redirectUri: string, input: { id: string; secret?: string }): McpOauthClient {
  const id = input.id.trim();
  const secret = input.secret?.trim();
  if (!id || id.length > 2_048 || /[\u0000-\u0020\u007f]/.test(id)) throw Object.assign(new Error("Enter the client ID the service gave you"), { code: "invalid-input" });
  if (secret && (secret.length > 4_096 || /[\u0000-\u0020\u007f]/.test(secret))) throw Object.assign(new Error("The client secret is not valid"), { code: "invalid-input" });
  return { id, ...(secret ? { secret } : {}), method: clientMethod(offer.authMethods, !!secret), redirectUri, manual: true };
}

/** Dynamic client registration (RFC 7591). Nothing about the person is sent. */
export async function registerClient(offer: McpSignInOffer, redirectUri: string): Promise<McpOauthClient> {
  const host = new URL(offer.issuer).host;
  if (!offer.registrationEndpoint) throw signInError("client-needed", `${host} does not let apps register themselves`);
  const open = !offer.authMethods?.length || offer.authMethods.includes("none");
  const response = await send(new URL(offer.registrationEndpoint), offer.policy, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      application_type: redirectUri.startsWith("https:") ? "web" : "native",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: open ? "none" : clientMethod(offer.authMethods, true),
      ...(offer.scope ? { scope: offer.scope } : {}),
    }),
  });
  if (response.status >= 500 || response.status === 429) throw signInError("unavailable", `${host} answered HTTP ${response.status}`);
  const body = parseJson(response.body);
  const id = typeof body?.client_id === "string" && body.client_id.length <= 2_048 ? body.client_id : "";
  if (response.status < 200 || response.status >= 300 || !id) {
    const why = plain(body?.error_description) || plain(body?.error);
    throw signInError("client-needed", why || `${host} did not accept Polyth's registration`);
  }
  const secret = typeof body?.client_secret === "string" && body.client_secret ? body.client_secret : undefined;
  const stated = body?.token_endpoint_auth_method;
  const method: ClientMethod = secret && (stated === "client_secret_post" || stated === "client_secret_basic")
    ? stated : clientMethod(offer.authMethods, !!secret);
  const expires = Number(body?.client_secret_expires_at ?? 0);
  return {
    id, method, redirectUri,
    ...(secret ? { secret } : {}),
    ...(secret && Number.isFinite(expires) && expires > 0 ? { expiresAt: expires * 1_000 } : {}),
  };
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizationUrl(offer: McpSignInOffer, client: McpOauthClient, input: { state: string; challenge: string; scope?: string }): string {
  const url = new URL(offer.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.id);
  url.searchParams.set("redirect_uri", client.redirectUri);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  if (input.scope) url.searchParams.set("scope", input.scope);
  // OpenID Connect gives lasting access only after showing its consent page.
  if (scopeList(input.scope).includes("offline_access")) url.searchParams.set("prompt", "consent");
  if (offer.resource) url.searchParams.set("resource", offer.resource);
  return url.toString();
}

/** Everything a token request needs, so a grant can be renewed without its metadata. */
export interface McpTokenSource {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource?: string;
  policy: NetworkPolicy;
  client: McpOauthClient;
}

async function postForm(address: string, source: McpTokenSource, form: Record<string, string>): Promise<OauthResponse> {
  const { client } = source;
  const body = new URLSearchParams(form);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.method === "client_secret_basic" && client.secret) {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`).toString("base64")}`;
  } else {
    body.set("client_id", client.id);
    if (client.secret) body.set("client_secret", client.secret);
  }
  return send(new URL(address), source.policy, { method: "POST", headers, body: body.toString() });
}

async function requestTokens(source: McpTokenSource, form: Record<string, string>, during: "exchange" | "refresh"): Promise<McpTokens> {
  const host = new URL(source.issuer).host;
  const response = await postForm(source.tokenEndpoint, source, {
    ...form,
    ...(source.resource ? { resource: source.resource } : {}),
  });
  const body = parseJson(response.body);
  const error = plain(body?.error, 64);
  if (response.status >= 500 || response.status === 429 || response.status === 408) {
    throw signInError("unavailable", `${host} answered HTTP ${response.status}`);
  }
  if (error === "invalid_client" || error === "unauthorized_client") {
    throw signInError("sign-in-client-rejected", `${host} no longer accepts Polyth's registration`);
  }
  if (response.status < 200 || response.status >= 300 || error) {
    if (during === "refresh") throw signInError("sign-in-required", `${host} ended this access`);
    // The service's own explanation never needs the one-time values back.
    let why = plain(body?.error_description) || error || `HTTP ${response.status}`;
    for (const value of [form.code, form.code_verifier, source.client.secret]) if (value) why = why.split(value).join("…");
    throw signInError("sign-in-failed", `${host} refused the sign-in: ${why}`);
  }
  const accessToken = body?.access_token;
  const type = body?.token_type;
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]+$/.test(accessToken) || accessToken.length > MAX_TOKEN
    || (typeof type === "string" && type.toLowerCase() !== "bearer")) {
    throw signInError("sign-in-failed", `${host} answered with access Polyth cannot use`);
  }
  const expiresIn = Number(body?.expires_in);
  const refreshToken = body?.refresh_token;
  const scope = typeof body?.scope === "string" ? joinScopes(body.scope) : undefined;
  return {
    accessToken,
    ...(typeof refreshToken === "string" && refreshToken && refreshToken.length <= MAX_TOKEN ? { refreshToken } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: Date.now() + expiresIn * 1_000 } : {}),
    ...(scope ? { scope } : {}),
  };
}

export const exchangeCode = (source: McpTokenSource, input: { code: string; verifier: string }): Promise<McpTokens> =>
  requestTokens(source, {
    grant_type: "authorization_code", code: input.code, code_verifier: input.verifier, redirect_uri: source.client.redirectUri,
  }, "exchange");

export const refreshTokens = (source: McpTokenSource, refreshToken: string): Promise<McpTokens> =>
  requestTokens(source, { grant_type: "refresh_token", refresh_token: refreshToken }, "refresh");

/** Best effort (RFC 7009): the grant is forgotten here whatever the service says. */
export async function revokeTokens(source: McpTokenSource, tokens: Pick<McpTokens, "accessToken" | "refreshToken">): Promise<void> {
  if (!source.revocationEndpoint) return;
  await postForm(source.revocationEndpoint, source, tokens.refreshToken
    ? { token: tokens.refreshToken, token_type_hint: "refresh_token" }
    : { token: tokens.accessToken, token_type_hint: "access_token" }).catch(() => undefined);
}
