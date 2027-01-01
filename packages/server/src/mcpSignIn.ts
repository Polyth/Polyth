// Signing in to an MCP server: the attempts that wait for a browser to come
// back, and the access ("grant") each finished one leaves behind.
//
// A grant belongs to one configured server and one address. It lives beside
// that server's other secrets (the Space's private file or the person's vault)
// and is renewed here, one renewal at a time, because most services replace
// the refresh token with every use.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { McpSignInFlowDto, McpSignInStartDto } from "@polyth/contracts/capability-installations";
import {
  authorizationUrl, createPkce, discoverSignIn, exchangeCode, joinScopes, manualClient, refreshTokens,
  registerClient, revokeTokens, sameIssuer, signInError, signInErrorCode,
  type McpOauthClient, type McpSignInOffer, type McpTokens, type McpTokenSource, type NetworkPolicy,
} from "./mcpOauth.ts";

export const MCP_CALLBACK_PATH = "/api/mcp/oauth/callback";

const FLOW_TTL_MS = 10 * 60_000;
const MAX_FLOWS = 200;
const MAX_FLOWS_PER_PERSON = 8;
/** Renewed this long before it ends, so a request never leaves with access about to expire. */
const RENEW_EARLY_MS = 60_000;
const MAX_ADDRESS = 16_384;

export interface McpGrant extends McpTokenSource {
  /** New with every sign-in, so what an earlier one allowed ends with it. */
  id: string;
  /** The MCP address it was given for. Another address is not signed in. */
  url: string;
  tokens: McpTokens;
  state: "active" | "renew";
  /** Scopes the service reported missing; asked for at the next sign-in. */
  wantScope?: string;
  signedInAt: number;
}

interface StoredClient extends McpOauthClient {
  /** Sent to the service, and nobody has come back with it yet. */
  unproven?: true;
}

export interface SignInDocument {
  grants: Record<string, McpGrant>;
  clients: Record<string, StoredClient>;
}

/** Where one Space or one person keeps grants. Read afresh every time. */
export interface SignInStore {
  /** Names the store in keys: two owners never share a renewal. */
  key: string;
  read(): SignInDocument;
  write(document: SignInDocument): void;
}

export const signInDocument = (raw: unknown): SignInDocument => {
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Partial<SignInDocument> : {};
  const map = <T>(value: unknown): Record<string, T> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, T> : {};
  return { grants: map<McpGrant>(doc.grants), clients: map<StoredClient>(doc.clients) };
};

export const grantIn = (document: SignInDocument, serverId: string, url: string): McpGrant | undefined => {
  const grant = Object.hasOwn(document.grants, serverId) ? document.grants[serverId] : undefined;
  return grant?.url === url && typeof grant.tokens?.accessToken === "string" ? grant : undefined;
};

interface FlowOwner { spaceId: string; userId: string }

interface Flow {
  id: string;
  /** SHA-256 of the one-time `state`; the value itself is only in the browser's address. */
  stateHash: Buffer;
  owner: FlowOwner;
  target: string;
  server: string;
  service: string;
  locale: string;
  offer: McpSignInOffer;
  client: StoredClient;
  clientKey: string;
  store: SignInStore;
  url: string;
  serverId: string;
  scope?: string;
  verifier: string;
  expiresAt: number;
  state: McpSignInFlowDto["state"];
  message?: string;
  declined?: boolean;
  finishing?: Promise<void>;
  save(grant: McpGrant): Promise<void>;
}

export interface McpCallbackResult {
  state: "done" | "confirm" | "declined" | "failed" | "other-account" | "unknown";
  locale?: string;
  /** The configured server's name and the service's host. */
  server?: string;
  service?: string;
  /** Who started it, for the page that asks an unrecognised browser. */
  userId?: string;
  message?: string;
}

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const hash = (value: string): Buffer => createHash("sha256").update(value).digest();
const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return ""; } };

export interface McpSignInService {
  begin(input: {
    store: SignInStore;
    owner: FlowOwner;
    serverId: string;
    server: string;
    url: string;
    headers: Record<string, string>;
    policy: NetworkPolicy;
    /** This server's origin as the person's browser reaches it. */
    origin: string;
    locale: string;
    client?: { id: string; secret?: string };
    save(grant: McpGrant): Promise<void>;
  }): Promise<McpSignInStartDto>;
  status(owner: FlowOwner, flowId: string): McpSignInFlowDto;
  /** The address the browser ended on, pasted by the person who started it. */
  finish(owner: FlowOwner, flowId: string, address: string): Promise<McpSignInFlowDto>;
  cancel(owner: FlowOwner, flowId: string): void;
  /** The service sent a browser back. `viewer` is the account signed in there, if any. */
  callback(viewer: string | undefined, search: string, confirmed: boolean): Promise<McpCallbackResult>;
  /** Does this server publish a way to sign in? */
  offered(input: { url: string; headers: Record<string, string>; policy: NetworkPolicy }): Promise<boolean>;
  /** Access that works now. `rejected` names access the service just refused. */
  access(store: SignInStore, serverId: string, url: string, rejected?: string): Promise<string | undefined>;
  /** Fresh access was refused too: only the person can help. */
  refused(store: SignInStore, serverId: string, url: string): void;
  /** The service wants more than this access covers; the rest keeps working. */
  narrow(store: SignInStore, serverId: string, url: string, scope: string): void;
  /** Drops the grant here at once and asks the service to end it. */
  forget(store: SignInStore, serverIds: readonly string[]): void;
}

export function createMcpSignIn(options: { now?: () => number } = {}): McpSignInService {
  const now = options.now ?? Date.now;
  const flows = new Map<string, Flow>();
  const renewals = new Map<string, Promise<string>>();

  const ended = (flow: Flow): boolean => flow.expiresAt <= now();
  const prune = (): void => {
    for (const [id, flow] of flows) if (ended(flow) && !flow.finishing) flows.delete(id);
    while (flows.size > MAX_FLOWS) flows.delete(flows.keys().next().value!);
  };
  const flowDto = (flow: Flow): McpSignInFlowDto => ({
    flowId: flow.id,
    state: flow.state === "waiting" && ended(flow) ? "expired" : flow.state,
    ...(flow.message ? { message: flow.message } : {}),
  });
  const requireFlow = (owner: FlowOwner, flowId: string): Flow => {
    const flow = flows.get(flowId);
    if (!flow || flow.owner.userId !== owner.userId || flow.owner.spaceId !== owner.spaceId) {
      throw Object.assign(new Error("This sign-in is over. Start it again."), { code: "not-found" });
    }
    return flow;
  };
  const changeGrant = (store: SignInStore, serverId: string, grantId: string, change: (grant: McpGrant) => void): boolean => {
    const document = store.read();
    const grant = Object.hasOwn(document.grants, serverId) ? document.grants[serverId] : undefined;
    // Signed out, or signed in anew, while the service was answering.
    if (grant?.id !== grantId) return false;
    change(grant);
    store.write(document);
    return true;
  };

  /** Polyth's registration with the service: the person's own, one that is
   *  known to work, or a new one. A registration nobody ever came back with
   *  may be one the service has dropped, so it is not tried twice. */
  const clientFor = async (input: {
    store: SignInStore; offer: McpSignInOffer; redirectUri: string; key: string; typed?: { id: string; secret?: string };
  }): Promise<StoredClient> => {
    if (input.typed) return manualClient(input.offer, input.redirectUri, input.typed);
    const clients = input.store.read().clients;
    const known = Object.hasOwn(clients, input.key) ? clients[input.key] : undefined;
    if (known && known.redirectUri === input.redirectUri && (known.manual || (!known.unproven && (known.expiresAt ?? Infinity) > now() + FLOW_TTL_MS))) return known;
    return registerClient(input.offer, input.redirectUri);
  };
  const saveClient = (store: SignInStore, key: string, client: StoredClient): void => {
    const document = store.read();
    document.clients[key] = client;
    store.write(document);
  };

  const complete = (flow: Flow, params: URLSearchParams): Promise<void> => flow.finishing ??= (async () => {
    try {
      const refused = params.get("error");
      if (refused) {
        flow.declined = refused === "access_denied";
        const why = (params.get("error_description") ?? refused).replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
        throw signInError("sign-in-failed", flow.declined ? "The sign-in was declined" : `${flow.service} refused the sign-in: ${why}`);
      }
      // Another service's answer must not be redeemed here (RFC 9207).
      const issuer = params.get("iss");
      if (issuer !== null ? !sameIssuer(issuer, flow.offer.issuer) : flow.offer.issuerInCallback) {
        throw signInError("sign-in-failed", "The answer came from another sign-in service");
      }
      const code = params.get("code");
      if (!code || code.length > MAX_ADDRESS) throw signInError("sign-in-failed", "The service sent no sign-in code back");
      const { unproven: _unproven, ...client } = flow.client;
      const source: McpTokenSource = {
        issuer: flow.offer.issuer,
        tokenEndpoint: flow.offer.tokenEndpoint,
        ...(flow.offer.revocationEndpoint ? { revocationEndpoint: flow.offer.revocationEndpoint } : {}),
        ...(flow.offer.resource ? { resource: flow.offer.resource } : {}),
        policy: flow.offer.policy,
        client,
      };
      const tokens = await exchangeCode(source, { code, verifier: flow.verifier });
      saveClient(flow.store, flow.clientKey, client);
      await flow.save({
        ...source,
        id: randomUUID(),
        url: flow.url,
        tokens: { ...tokens, ...(tokens.scope ?? flow.scope ? { scope: tokens.scope ?? flow.scope! } : {}) },
        state: "active",
        signedInAt: now(),
      });
      flow.state = "done";
    } catch (error) {
      flow.state = "failed";
      flow.message = error instanceof Error ? error.message.slice(0, 300) : "The sign-in failed";
    } finally {
      flow.verifier = "";
    }
  })();

  const paramsOf = (text: string): URLSearchParams => {
    const value = text.trim();
    if (!value || value.length > MAX_ADDRESS) return new URLSearchParams();
    const query = value.includes("?") ? value.slice(value.indexOf("?") + 1) : value;
    return new URLSearchParams(query.split("#")[0]);
  };
  const matches = (flow: Flow, state: string | null): boolean => !!state && timingSafeEqual(flow.stateHash, hash(state));

  return {
    async begin(input) {
      prune();
      const redirectUri = new URL(MCP_CALLBACK_PATH, input.origin).toString();
      const offer = await discoverSignIn({ url: input.url, headers: input.headers, policy: input.policy });
      const service = hostOf(input.url);
      if (!offer) throw Object.assign(new Error(`${service} does not offer a sign-in`), { code: "unsupported" });
      const clientKey = `${offer.issuer}\n${redirectUri}`;
      let client: StoredClient;
      try {
        client = await clientFor({
          store: input.store, offer, redirectUri, key: clientKey, ...(input.client ? { typed: input.client } : {}),
        });
      } catch (error) {
        if (signInErrorCode(error) !== "client-needed") throw error;
        return { state: "client-needed", service: hostOf(offer.issuer) || service, redirectUri, message: (error as Error).message };
      }
      if (!client.manual) client = { ...client, unproven: true };
      saveClient(input.store, clientKey, client);

      const target = `${input.store.key}\n${input.serverId}`;
      // A newer attempt for the same server replaces the one before it.
      for (const [id, flow] of flows) if (flow.target === target && flow.state === "waiting" && !flow.finishing) flows.delete(id);
      const mine = [...flows.values()].filter((flow) => flow.owner.userId === input.owner.userId && !flow.finishing);
      for (const flow of mine.slice(0, Math.max(0, mine.length - MAX_FLOWS_PER_PERSON + 1))) flows.delete(flow.id);

      const state = randomBytes(32).toString("base64url");
      const pkce = createPkce();
      const scope = joinScopes(offer.scope, grantIn(input.store.read(), input.serverId, input.url)?.wantScope);
      const flow: Flow = {
        id: randomUUID(), stateHash: hash(state), owner: { ...input.owner }, target,
        server: input.server, service, locale: input.locale, offer, client, clientKey, store: input.store,
        url: input.url, serverId: input.serverId, ...(scope ? { scope } : {}), verifier: pkce.verifier,
        expiresAt: now() + FLOW_TTL_MS, state: "waiting", save: input.save,
      };
      flows.set(flow.id, flow);
      return {
        state: "open", flowId: flow.id, service, redirectUri, expiresAt: flow.expiresAt,
        url: authorizationUrl(offer, client, { state, challenge: pkce.challenge, ...(scope ? { scope } : {}) }),
      };
    },
    status(owner, flowId) { return flowDto(requireFlow(owner, flowId)); },
    async finish(owner, flowId, address) {
      const flow = requireFlow(owner, flowId);
      if (flow.state !== "waiting" || ended(flow)) return flowDto(flow);
      const params = paramsOf(address);
      if (!params.get("code") && !params.get("error")) throw invalid("Paste the whole address the browser ended on, with its code");
      if (!matches(flow, params.get("state"))) throw invalid("This address belongs to another sign-in. Start again.");
      await complete(flow, params);
      return flowDto(flow);
    },
    cancel(owner, flowId) {
      const flow = flows.get(flowId);
      if (flow && flow.owner.userId === owner.userId && flow.owner.spaceId === owner.spaceId && !flow.finishing) flows.delete(flowId);
    },
    async callback(viewer, search, confirmed) {
      const params = paramsOf(search);
      const state = params.get("state");
      const flow = [...flows.values()].find((candidate) => matches(candidate, state));
      if (!flow) return { state: "unknown" };
      const known = { locale: flow.locale, server: flow.server, service: flow.service };
      // Somebody else's account on this Polyth: whoever started this would
      // receive that person's access to the service.
      if (viewer !== undefined && viewer !== flow.owner.userId) return { state: "other-account", locale: flow.locale };
      if (ended(flow) && !flow.finishing) return { state: "unknown", locale: flow.locale };
      if (viewer === undefined && !confirmed && !flow.finishing) return { state: "confirm", ...known, userId: flow.owner.userId };
      await complete(flow, params);
      if (flow.state === "done") return { state: "done", ...known };
      return { state: flow.declined ? "declined" : "failed", ...known, ...(flow.message ? { message: flow.message } : {}) };
    },
    async offered(input) {
      try { return await discoverSignIn(input) !== null; }
      // Its sign-in is described, only not in a way Polyth accepts or not now:
      // starting one says exactly what is wrong.
      catch { return true; }
    },
    async access(store, serverId, url, rejected) {
      const grant = grantIn(store.read(), serverId, url);
      if (!grant) return undefined;
      const over = (): Error => signInError("sign-in-required", `Sign in to ${hostOf(url)} again`);
      if (grant.state === "renew") throw over();
      const { accessToken, refreshToken, expiresAt } = grant.tokens;
      const stale = rejected === accessToken;
      const left = (expiresAt ?? Infinity) - now();
      if (!stale && left > RENEW_EARLY_MS) return accessToken;
      const giveUp = (): never => {
        changeGrant(store, serverId, grant.id, (current) => { current.state = "renew"; });
        throw over();
      };
      if (!refreshToken) return !stale && left > 0 ? accessToken : giveUp();
      const key = `${store.key}\n${serverId}\n${grant.id}`;
      let renewal = renewals.get(key);
      if (!renewal) {
        renewal = (async () => {
          try {
            const fresh = await refreshTokens(grant, refreshToken);
            const tokens: McpTokens = { ...(grant.tokens.scope ? { scope: grant.tokens.scope } : {}), refreshToken, ...fresh };
            if (!changeGrant(store, serverId, grant.id, (current) => { current.tokens = tokens; })) throw over();
            return tokens.accessToken;
          } catch (error) {
            const code = signInErrorCode(error);
            if (code === "sign-in-client-rejected") {
              const document = store.read();
              for (const [name, client] of Object.entries(document.clients)) if (client.id === grant.client.id && !client.manual) delete document.clients[name];
              store.write(document);
            }
            if (code === "sign-in-required" || code === "sign-in-client-rejected") return giveUp();
            // The service is away for the moment; what is left still works.
            if (!stale && left > 0) return accessToken;
            throw error;
          }
        })();
        renewals.set(key, renewal);
        void renewal.catch(() => undefined).finally(() => { if (renewals.get(key) === renewal) renewals.delete(key); });
      }
      const renewed = await renewal;
      // Joined a renewal that fell back to the very access just refused: the
      // service is away, which is no reason to ask the person to sign in.
      if (renewed === rejected) throw signInError("unavailable", `${hostOf(grant.issuer)} did not answer`);
      return renewed;
    },
    refused(store, serverId, url) {
      const grant = grantIn(store.read(), serverId, url);
      if (grant) changeGrant(store, serverId, grant.id, (current) => { current.state = "renew"; });
    },
    narrow(store, serverId, url, scope) {
      const grant = grantIn(store.read(), serverId, url);
      const wanted = joinScopes(grant?.wantScope, grant?.tokens.scope, scope);
      if (grant && wanted && wanted !== grant.wantScope) changeGrant(store, serverId, grant.id, (current) => { current.wantScope = wanted; });
    },
    forget(store, serverIds) {
      const document = store.read();
      const dropped = serverIds.flatMap((id) => Object.hasOwn(document.grants, id) ? [[id, document.grants[id]!] as const] : []);
      if (!dropped.length) return;
      for (const [id] of dropped) delete document.grants[id];
      store.write(document);
      for (const [, grant] of dropped) void revokeTokens(grant, grant.tokens);
    },
  };
}
