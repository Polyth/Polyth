import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import type {
  AuthPrincipal,
  GrantProfileId,
  RemoteAccessPolicy,
  RequestIngress,
  RouteHandler,
  TunnelDiagnosticsDto,
  TunnelStatusDto,
} from "@polyth/contracts";
import {
  REMOTE_CAPABILITY,
  WATCH_COMPANION_GRANTS,
  normalizeDeviceGrants,
  requireLocalTunnelAdmin,
} from "@polyth/contracts";
import { hasInstanceOwnerAuthority, requireInstanceOwnerAuthority } from "@polyth/contracts/instance-authority";
import {
  SERVER_ACCOUNT_REMOVAL_BUS,
  SERVER_APPLICATION_SURFACE,
  SERVER_JOINED_TRANSPORTS,
  SERVER_PERSON_NOTICES,
  packageDataDir,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
  type ServerPersonNotices,
} from "@polyth/plugins";
import { createTunnelStore, grantsForProfile, type TunnelDeviceRecord, type TunnelStore } from "./index.ts";
import { createWatchCodes, type WatchCodes } from "./watches.ts";
import type { TunnelWatchCodeDto, TunnelWatchDto, TunnelWatchesDto } from "./watchesDto.ts";
import { tunnelLocales } from "./i18n/index.ts";
import { startLinkHost, randomIngressSecret, unpackQrModules, type LinkHostClient } from "./host.ts";
import { createLinkHostLifecycle } from "./hostLifecycle.ts";
import { attachTunnelEventsWs, TunnelEventBus } from "./events.ts";
import { buildTunnelDiagnostics, buildTunnelStatus, type TunnelLiveSnapshot } from "./status.ts";
import { fallbackServerName, type TunnelServerNameDto } from "./serverName.ts";
import { deviceBaseLabel, distinctDeviceLabels } from "./deviceLabel.ts";
import { linkIpcPaths } from "./localIpc.ts";
import { createLinkTransport } from "./linkTransport.ts";
import { settingsPage } from "./settingsPage.ts";

const OWNER_USER_ID = "usr_owner";

/** A Link invitation lives one hour to seven days; seven by default. */
const INVITATION_TTL_MIN = 3_600_000;
const INVITATION_TTL_MAX = 604_800_000;
const INVITATION_TTL_DEFAULT = INVITATION_TTL_MAX;
const INVITATION_URL_PREFIX = "https://polyth.app/join#";

const principalUserId = (principal: AuthPrincipal): string | undefined => {
  const userId = (principal as AuthPrincipal & { userId?: unknown }).userId;
  return typeof userId === "string" && userId ? userId : undefined;
};

/** What a companion token of this device may do: the watch's capabilities,
 *  never more than the device itself holds. */
export function companionGrants(device: Pick<TunnelDeviceRecord, "grants">): string[] {
  const full = device.grants.includes(REMOTE_CAPABILITY.deviceFullAccess);
  return WATCH_COMPANION_GRANTS.filter((grant) => full || device.grants.includes(grant));
}

const COMPANION_TOKEN_ID = /^(companion|watch):([0-9a-f]{32}):([0-9a-f]{16})$/;

/** The tunnel's side of companion tokens, for `attachCompanionResolver`: the
 *  ones a paired phone asked for on behalf of its watch, and the ones a watch
 *  got itself with a one-time code. */
export function companionResolver(store: TunnelStore, options: {
  now?: () => number;
  codes?: WatchCodes;
  /** A watch was connected with this person's code, or gave that up. */
  connected?: (watch: { id: string; userId: string }) => void;
  released?: (watch: { id: string; userId: string }) => void;
} = {}) {
  const now = options.now ?? Date.now;
  const touched = new Map<string, number>();
  const principal = (tokenId: string, userId: string, grants: readonly string[]): AuthPrincipal => ({
    kind: "access-token", tokenId, tokenKind: "companion", grants: Object.freeze([...grants]), userId,
  } as AuthPrincipal);
  // No phone narrows a watch connected with a code: it may do what a watch
  // does, and the core still cuts that down to the account's own limits.
  const ofPhone = (device: TunnelDeviceRecord, tag: string): AuthPrincipal =>
    principal(`companion:${device.id}:${tag}`, device.ownerUserId, companionGrants(device));
  const ofWatch = (watch: { id: string; ownerUserId: string }, tag: string): AuthPrincipal =>
    principal(`watch:${watch.id}:${tag}`, watch.ownerUserId, WATCH_COMPANION_GRANTS);
  /** Last use is for the Link page: once a minute is precise enough, but the
   *  first use of a new token counts at once (it ends the one before it). */
  const touch = (key: string, write: () => void): void => {
    const at = now();
    if ((touched.get(key) ?? 0) + 60_000 > at) return;
    if (touched.size >= 512) touched.clear();
    touched.set(key, at);
    write();
  };
  return {
    resolve(token: string): AuthPrincipal | null {
      const phone = store.companionByToken(token);
      if (phone) {
        touch(`${phone.device.id}:${phone.tag}`, () => store.touchCompanion(phone.device.id, phone.tag));
        return ofPhone(phone.device, phone.tag);
      }
      const own = store.watchByToken(token);
      if (!own) return null;
      touch(own.watch.id, () => store.touchWatch(own.watch.id));
      return ofWatch(own.watch, own.tag);
    },
    refresh(tokenId: string): AuthPrincipal | null {
      const [, kind, id, tag] = COMPANION_TOKEN_ID.exec(tokenId) ?? [];
      if (!kind || !id || !tag) return null;
      if (kind === "watch") {
        const watch = store.watchByTag(id, tag);
        return watch ? ofWatch(watch, tag) : null;
      }
      const device = store.companionByTag(id, tag);
      return device ? ofPhone(device, tag) : null;
    },
    /** A watch shows the code its person made: it gets a token of its own. */
    claim(input: { code: string; label: string }): { userId: string; token: string } | null {
      const userId = options.codes?.take(input.code);
      if (!userId) return null;
      const { watch, token } = store.addWatch(userId, input.label);
      options.connected?.({ id: watch.id, userId });
      return { userId, token };
    },
    /** The watch itself ends its connection. A phone's token is not a watch's
     *  to end: it lives and dies with the phone. */
    release(token: string): void {
      const own = store.watchByToken(token);
      if (own && store.removeWatch(own.watch.id)) options.released?.({ id: own.watch.id, userId: own.watch.ownerUserId });
    },
  };
}

const notFound = (message: string): Error =>
  Object.assign(new Error(message), { code: "not-found" });

export const TUNNEL_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: ["tunnel"],
  http: [
    { methods: ["GET"], path: "/api/tunnel/status", capability: REMOTE_CAPABILITY.tunnelStatusRead, mutation: false },
    { methods: ["GET"], path: "/api/tunnel/diagnostics", capability: REMOTE_CAPABILITY.tunnelStatusRead, mutation: false },
    // The paired phone asks for its watch's credential (`companionRoute`).
    { methods: ["POST"], path: "/api/tunnel/companion", capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: true, maxBodyBytes: 1024 },
  ],
  websocket: [
    { path: "/ws/tunnel", capability: REMOTE_CAPABILITY.tunnelStatusRead },
  ],
};

/** Narrow, durable authority seam consumed by server-owned native push.
 *  It exposes neither tunnel records nor connection IDs. */
export interface NativePushAuthorityService {
  hostEndpointId(): Promise<string | undefined>;
  validate(input: { userId: string; spaceId: string; deviceId: string; deviceEndpointId: string }): Promise<boolean>;
}

export async function commitPairingDevice(input: {
  pairingId: string;
  endpointId: string;
  label: string;
  platform?: string;
  grants: string[];
}, deps: {
  store: TunnelStore;
  host: LinkHostClient;
  events: TunnelEventBus;
  /** Tells the invitation's issuer that it was used (`server.person-notices`). */
  notify?: ServerPersonNotices["notify"];
}): Promise<void> {
  // An invitation is one-time and short-lived: a commit that arrives after it
  // was cancelled, used or expired stores nothing, exactly like a commit the
  // store could not persist.
  const invitation = deps.store.invitation(input.pairingId);
  if (invitation && (invitation.state !== "pending" || invitation.expiresAt <= Date.now())) {
    if (invitation.state === "pending") deps.store.finishInvitation(input.pairingId, "expired");
    try {
      await deps.host.request("pairing.storage_failed", { id: input.pairingId });
    } catch { /* the host may already have finalized it */ }
    return;
  }
  let device: ReturnType<TunnelStore["prepareDevice"]> | undefined;
  let activated = false;
  try {
    device = deps.store.prepareDevice({
      ...input,
      pairedVia: "polyth-link",
    });
    await deps.host.request("trust.upsert", {
      deviceId: device.id,
      endpointId: device.endpointId,
      grants: device.grants,
      grantRevision: device.grantRevision,
      revoked: false,
      pairingId: input.pairingId,
    });
    if (device.pairingState !== "active") {
      device = deps.store.markHostAcknowledged(input.pairingId);
      device = deps.store.activatePairing(input.pairingId);
      activated = true;
    }
    await deps.host.request("pairing.finish", { id: input.pairingId });
    deps.store.releasePairingOwner(input.pairingId);
  } catch (error) {
    const failed = device?.pairingId === input.pairingId
      ? deps.store.failPairing(input.pairingId, activated)
      : undefined;
    deps.store.releasePairingOwner(input.pairingId);
    if (failed?.pairingState === "failed") {
      try {
        await deps.host.request("trust.revoke", { deviceId: failed.id, endpointId: failed.endpointId });
      } catch { /* host may already be gone; startup sync excludes failed records */ }
    }
    try {
      await deps.host.request("pairing.storage_failed", { id: input.pairingId });
    } catch { /* pairing may already be gone or finalized */ }
    throw error;
  }
  if (activated) {
    deps.events.emit("tunnel/device-added", { id: device.id, deviceId: device.id }, device.ownerUserId);
    if (invitation) {
      deps.store.finishInvitation(input.pairingId, "used", device.id);
      deps.store.audit("invitation-used", {
        metadata: { pairingId: input.pairingId, forUserId: invitation.forUserId, deviceId: device.id },
      });
      deps.events.emit("tunnel/invitation-used", {
        id: input.pairingId,
        forUserId: invitation.forUserId,
        deviceId: device.id,
        label: device.label,
        platform: device.platform,
      }, invitation.issuedBy);
      if (invitation.spaceId) {
        // In the language the owner invited in: the server knows no other.
        const messages = (invitation.locale && tunnelLocales[invitation.locale as keyof typeof tunnelLocales]) || tunnelLocales.en;
        const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
        const name = invitation.forName || invitation.forUserId;
        deps.notify?.({ userId: invitation.issuedBy, spaceId: invitation.spaceId }, {
          key: `tunnel-invitation-used:${input.pairingId}`,
          title: fill(messages["tunnel.invite.joinedTitle"], { name }),
          body: fill(messages["tunnel.invite.joinedBody"], { device: device.label }),
          author: { userId: invitation.forUserId, name },
          settings: { pageId: "users", itemId: invitation.forUserId },
        });
      }
    }
  }
}

/** Wraps restore for the trust sync: a host too old to know
 *  `pairing.restore` must not fail the sync that already succeeded. */
export async function syncInvitations(store: TunnelStore, host: LinkHostClient): Promise<void> {
  try {
    await restoreInvitations(store, host);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.warn("[polyth-link] invitation restore skipped", typeof code === "string" ? code : "restore-failed");
  }
}

const RESTORE_CHUNK = 64;

/** Hands live invitations back to a host that forgot them on restart. The
 *  host's answer decides each one: a pairing it no longer honors is dead. */
export async function restoreInvitations(store: TunnelStore, host: LinkHostClient): Promise<void> {
  store.sweepInvitations();
  const pending = store.pendingInvitations();
  for (let start = 0; start < pending.length; start += RESTORE_CHUNK) {
    const chunk = pending.slice(start, start + RESTORE_CHUNK);
    const result = await host.request("pairing.restore", {
      invitations: chunk.map((invitation) => ({
        ticket: invitation.ticket,
        grants: grantsForProfile(invitation.profile as GrantProfileId),
        label: invitation.label ?? undefined,
      })),
    });
    const rejected = Array.isArray(result.rejected) ? result.rejected : [];
    for (const entry of rejected) {
      const item = entry as { index?: unknown; code?: unknown };
      const index = typeof item.index === "number" ? item.index : -1;
      const invitation = chunk[index];
      if (!invitation) continue;
      store.finishInvitation(invitation.pairingId, item.code === "pairing-expired" ? "expired" : "cancelled");
    }
  }
}

/** Ends a removed account's Link access: its watches are forgotten, and every
 *  phone it paired is revoked and disconnected. A host that cannot be reached
 *  learns it from the next
 *  trust sync. The phone keeps its identity and may pair under another
 *  account. Returns the revoked device ids. */
export async function revokeAccountDevices(userId: string, deps: {
  store: TunnelStore;
  connections: Map<string, AuthPrincipal>;
  closeDeviceSockets: (deviceId: string) => void;
  host: LinkHostClient | null;
  events: TunnelEventBus;
}): Promise<string[]> {
  for (const watch of deps.store.watches(userId)) deps.store.removeWatch(watch.id);
  const revoked = deps.store.trustList(userId)
    .filter((device) => !device.revokedAt)
    .map((device) => deps.store.revoke(device.id))
    .filter((device): device is NonNullable<typeof device> => Boolean(device?.revokedAt));
  for (const device of revoked) {
    for (const [connectionId, principal] of deps.connections) {
      if (principal.kind === "paired-device" && principal.deviceId === device.id) deps.connections.delete(connectionId);
    }
    deps.closeDeviceSockets(device.id);
    if (deps.host?.available) {
      try {
        await deps.host.request("trust.revoke", { deviceId: device.id, endpointId: device.endpointId });
      } catch (error) {
        console.error("[polyth-link] revoke for a removed account failed", error instanceof Error ? error.message : error);
      }
    }
    deps.events.emit("tunnel/device-revoked", { id: device.id, deviceId: device.id }, userId);
  }
  return revoked.map((device) => device.id);
}

/** The same capabilities, in any order. */
const sameGrantSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((grant) => left.has(grant));
};

export function tunnelRoutes(deps: {
  store: TunnelStore;
  events: TunnelEventBus;
  host: () => LinkHostClient | null;
  ensureHost?: () => Promise<LinkHostClient | null>;
  connections: Map<string, AuthPrincipal>;
  status: (userId: string) => Promise<TunnelStatusDto | Record<string, unknown>>;
  diagnostics: (userId: string) => Promise<TunnelDiagnosticsDto | Record<string, unknown>>;
  closeDeviceSockets: (deviceId: string) => void;
  /** The server name while the owner has not set one (the host name). */
  fallbackServerName?: string;
  /** Hands a changed server name to the running Link host. */
  publishServerName?: (name: string) => Promise<void>;
  /** Whether an account belongs to a Space; an invitation for another
   *  person's app is refused without it. */
  isSpaceMember?: (userId: string, spaceId: string) => boolean;
  /** This server's public HTTPS origin, or null when it has none. */
  publicOrigin?: () => string | null;
  /** One-time codes that connect an Apple Watch without a phone. */
  watchCodes?: WatchCodes;
}): RouteHandler {
  const watchCodes = deps.watchCodes ?? createWatchCodes();
  /** The server's public address as a person types it on a watch. */
  const publicAddress = (): string | null => {
    const origin = deps.publicOrigin?.() ?? null;
    return origin ? new URL(origin).host : null;
  };
  const fallbackName = deps.fallbackServerName ?? "Polyth";
  const serverNameDto = (owner: boolean): TunnelServerNameDto => ({
    name: deps.store.serverName(),
    fallback: fallbackName,
    editable: owner,
    revision: deps.store.serverNameRevision(),
  });
  /** An optional `expectedRevision` (Settings autosave): a non-negative integer. */
  const expectedRevisionOf = (body: Record<string, unknown>): number | undefined => {
    const value = body.expectedRevision;
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || Number(value) < 0) {
      throw Object.assign(new Error("expectedRevision must be a non-negative integer"), { code: "invalid-input" });
    }
    return Number(value);
  };
  const connectionCount = (deviceId: string): number => {
    let count = 0;
    for (const principal of deps.connections.values()) {
      if (principal.kind === "paired-device" && principal.deviceId === deviceId) count += 1;
    }
    return count;
  };
  /** Same-named devices of one account are told apart on its Link page. */
  const shownLabels = (ownerUserId: string) => distinctDeviceLabels(deps.store.list(ownerUserId));
  const dto = (device: ReturnType<TunnelStore["device"]>, labels = device && shownLabels(device.ownerUserId)) => {
    if (!device) return null;
    const count = connectionCount(device.id);
    const shown = deps.store.toDto(device, count > 0, count);
    return { ...shown, label: labels?.get(device.id) ?? shown.label };
  };
  const ownedDevice = (id: string, userId: string) => {
    const device = deps.store.deviceForUser(id, userId);
    if (!device) throw notFound("unknown device");
    return device;
  };
  /** A device of the caller's own, or one the caller, still the instance
   *  owner, paired for someone else: it can see, revoke and forget it. */
  const ownedOrIssuedDevice = (id: string, request: Parameters<RouteHandler>[0]) => {
    const userId = request.space.userId;
    const own = deps.store.deviceForUser(id, userId);
    if (own) return own;
    const device = deps.store.device(id);
    if (device?.issuedBy === userId && hasInstanceOwnerAuthority(request)) return device;
    throw notFound("unknown device");
  };
  const assertPairingOwner = (id: string, userId: string): void => {
    const device = deps.store.pairingOwner(id) ? undefined : deps.store.deviceByPairing(id);
    const owner = deps.store.pairingOwner(id) ?? device?.issuedBy ?? device?.ownerUserId ?? OWNER_USER_ID;
    if (owner !== userId) throw notFound("unknown pairing");
  };
  const dropDevicePrincipals = (deviceId: string): void => {
    for (const [connectionId, principal] of deps.connections) {
      if (principal.kind === "paired-device" && principal.deviceId === deviceId) {
        deps.connections.delete(connectionId);
      }
    }
    deps.closeDeviceSockets(deviceId);
  };
  return async (request) => {
    const { path, method, json } = request;
    if (!path.startsWith("/api/tunnel")) return false;
    if (path === "/api/tunnel/status" && method === "GET") {
      json(200, await deps.status(request.space.userId));
      return true;
    }
    if (path === "/api/tunnel/diagnostics" && method === "GET") {
      json(200, await deps.diagnostics(request.space.userId));
      return true;
    }
    if (path === "/api/tunnel/companion" && method === "POST") {
      // Only a paired device, over its own link, gets a credential for its
      // watch: a browser session, a token or another watch token never does.
      const principal = request.principal;
      if (request.ingress.kind !== "polyth-link" || principal.kind !== "paired-device") {
        throw Object.assign(new Error("not allowed"), { code: "forbidden" });
      }
      request.requireCapability(REMOTE_CAPABILITY.coreSessionsRead);
      const device = deps.store.device(principal.deviceId);
      if (!device || device.ownerUserId !== principalUserId(principal)) {
        throw Object.assign(new Error("not allowed"), { code: "forbidden" });
      }
      const origin = deps.publicOrigin?.() ?? null;
      if (!origin) {
        // Nothing for the watch to reach directly: drop a token left from
        // when the server had a public origin, and keep relaying.
        deps.store.dropCompanion(device.id);
        json(200, { origin: null });
        return true;
      }
      json(200, { origin, token: deps.store.issueCompanion(device.id) });
      return true;
    }
    requireLocalTunnelAdmin(request);
    if (path === "/api/tunnel/pairing" && method === "POST") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      const body = await request.body();
      // An instance owner may pair someone else's app: the device joins that
      // person's account (full access there means that person's own rights,
      // never the owner's), and only the owner sees and approves the pairing.
      const forUserId = typeof body.forUserId === "string" && body.forUserId && body.forUserId !== request.space.userId
        ? body.forUserId
        : undefined;
      if (body.forUserId !== undefined && body.forUserId !== null && typeof body.forUserId !== "string") {
        json(400, { error: "invalid-input", message: "forUserId must be an account id" });
        return true;
      }
      if (forUserId) {
        requireInstanceOwnerAuthority(request, "only the instance owner can pair a device for another person");
        if (!deps.isSpaceMember?.(forUserId, request.space.spaceId)) {
          json(400, { error: "invalid-input", message: "that person is not a member of this Space" });
          return true;
        }
      }
      // A new phone is trusted like this computer unless the owner narrows it.
      const profile = (body.profile === "observe" || body.profile === "interact" || body.profile === "developer"
        ? body.profile
        : "full-remote") as GrantProfileId;
      if (body.mode && body.mode !== "direct-preferred") {
        json(400, { error: "invalid-input", message: "only direct-preferred pairing is available" });
        return true;
      }
      const grants = grantsForProfile(profile);
      const host = deps.ensureHost ? await deps.ensureHost() : deps.host();
      if (!host?.available) {
        json(503, { error: "unavailable", message: "Polyth Link host is not ready. Check host status and try again." });
        return true;
      }
      const result = await host.request("pairing.create", {
        profile,
        mode: "direct-preferred",
        label: typeof body.label === "string" && body.label.trim() ? body.label : deps.store.serverName() || fallbackName,
        grants,
      });
      const packedModules = result.qrModulesPacked as { size?: unknown; bits?: unknown } | undefined;
      delete result.qrModulesPacked;
      if (typeof packedModules?.size === "number" && typeof packedModules.bits === "string") {
        result.qrModules = unpackQrModules({ size: packedModules.size, bits: packedModules.bits });
      }
      const pairingId = typeof (result.pairing as { id?: unknown })?.id === "string"
        ? (result.pairing as { id: string }).id
        : "";
      if (!pairingId) {
        throw Object.assign(new Error("Polyth Link returned no pairing id"), { code: "invalid-response" });
      }
      try {
        deps.store.claimPairing(pairingId, request.space.userId, forUserId);
      } catch (error) {
        try { await host.request("pairing.cancel", { id: pairingId }); } catch { /* fail closed locally */ }
        throw error;
      }
      deps.events.emit("tunnel/pairing-created", { id: pairingId, ...(forUserId ? { forUserId } : {}) }, request.space.userId);
      if (forUserId) deps.store.audit("pairing-issued-for-account", { metadata: { pairingId, profile, issuedBy: request.space.userId, forUserId } });
      json(200, forUserId ? { ...result, forUserId, profile } : result);
      return true;
    }

    if (path === "/api/tunnel/invitations" && method === "POST") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      requireInstanceOwnerAuthority(request, "only the instance owner can invite a teammate's app");
      const body = await request.body();
      if (typeof body.forUserId !== "string" || !body.forUserId) {
        json(400, { error: "invalid-input", message: "forUserId must be an account id" });
        return true;
      }
      const forUserId = body.forUserId;
      if (forUserId === request.space.userId) {
        json(400, { error: "invalid-input", message: "an invitation is for another person's app; pair your own from this page" });
        return true;
      }
      if (!deps.isSpaceMember?.(forUserId, request.space.spaceId)) {
        json(400, { error: "invalid-input", message: "that person is not a member of this Space" });
        return true;
      }
      let profile: GrantProfileId = "full-remote";
      if (body.profile !== undefined) {
        if (body.profile !== "observe" && body.profile !== "interact" && body.profile !== "developer" && body.profile !== "full-remote") {
          json(400, { error: "invalid-input", message: "profile must be observe, interact, developer or full-remote" });
          return true;
        }
        profile = body.profile;
      }
      let ttlMs = INVITATION_TTL_DEFAULT;
      if (body.ttlMs !== undefined) {
        if (typeof body.ttlMs !== "number" || !Number.isInteger(body.ttlMs)
          || body.ttlMs < INVITATION_TTL_MIN || body.ttlMs > INVITATION_TTL_MAX) {
          json(400, { error: "invalid-input", message: "ttlMs must be a whole number of milliseconds from one hour to seven days" });
          return true;
        }
        ttlMs = body.ttlMs;
      }
      const host = deps.ensureHost ? await deps.ensureHost() : deps.host();
      if (!host?.available) {
        json(503, { error: "unavailable", message: "Polyth Link host is not ready. Check host status and try again." });
        return true;
      }
      // One live link per person: an older one must not keep working.
      for (const earlier of deps.store.invitationsByIssuer(request.space.userId)) {
        if (earlier.forUserId !== forUserId) continue;
        try { await host.request("pairing.cancel", { id: earlier.pairingId }); } catch { /* the row is ours to close anyway */ }
        deps.store.finishInvitation(earlier.pairingId, "cancelled");
      }
      const invitationLabel = typeof body.label === "string" && body.label.trim() ? body.label : deps.store.serverName() || fallbackName;
      const result = await host.request("pairing.create", {
        profile,
        mode: "direct-preferred",
        label: invitationLabel,
        grants: grantsForProfile(profile),
        invitation: true,
        ttlMs,
      });
      const shareUrl = typeof result.shareUrl === "string" ? result.shareUrl : "";
      const pairingId = typeof (result.pairing as { id?: unknown })?.id === "string"
        ? (result.pairing as { id: string }).id
        : "";
      if (result.invitation !== true || !shareUrl.startsWith(INVITATION_URL_PREFIX) || !pairingId) {
        if (pairingId) {
          try { await host.request("pairing.cancel", { id: pairingId }); } catch { /* nothing to release locally */ }
        }
        json(501, {
          error: "unsupported",
          message: "This server's Polyth Link is too old for invitations. Update Polyth.",
        });
        return true;
      }
      const packedModules = result.qrModulesPacked as { size?: unknown; bits?: unknown } | undefined;
      delete result.qrModulesPacked;
      if (typeof packedModules?.size === "number" && typeof packedModules.bits === "string") {
        result.qrModules = unpackQrModules({ size: packedModules.size, bits: packedModules.bits });
      }
      const parsedExpiry = typeof (result.pairing as { expiresAt?: unknown })?.expiresAt === "string"
        ? Date.parse((result.pairing as { expiresAt: string }).expiresAt)
        : Number.NaN;
      const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + ttlMs;
      try {
        deps.store.claimPairing(pairingId, request.space.userId, forUserId);
      } catch (error) {
        try { await host.request("pairing.cancel", { id: pairingId }); } catch { /* fail closed locally */ }
        throw error;
      }
      deps.store.createInvitation({
        pairingId,
        issuedBy: request.space.userId,
        forUserId,
        profile,
        ticket: String(result.ticket ?? ""),
        shareUrl,
        label: invitationLabel,
        expiresAt,
        spaceId: request.space.spaceId,
        forName: typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : null,
        locale: typeof body.locale === "string" && Object.hasOwn(tunnelLocales, body.locale) ? body.locale : null,
      });
      // Audit and events carry the identifiers only: never the ticket or the
      // share URL, which together let whoever holds them join the account.
      deps.store.audit("invitation-issued", {
        metadata: { pairingId, forUserId, profile, expiresAt, issuedBy: request.space.userId },
      });
      deps.events.emit("tunnel/invitation-created", { id: pairingId, forUserId }, request.space.userId);
      json(200, {
        id: pairingId,
        forUserId,
        profile,
        url: shareUrl,
        link: String(result.ticket ?? ""),
        expiresAt,
        qrModules: result.qrModules,
      });
      return true;
    }

    if (path === "/api/tunnel/invitations" && method === "GET") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      // Only the instance owner can invite, so only the owner has a list; a
      // 403 also tells the Add user flow not to offer the Polyth app.
      requireInstanceOwnerAuthority(request, "only the instance owner can invite a teammate's app");
      deps.store.sweepInvitations();
      json(200, {
        invitations: deps.store.invitationsByIssuer(request.space.userId).map((invitation) => ({
          id: invitation.pairingId,
          forUserId: invitation.forUserId,
          profile: invitation.profile,
          url: invitation.shareUrl,
          expiresAt: invitation.expiresAt,
          createdAt: invitation.createdAt,
        })),
        // Who already joined through one, newest first: Settings → Users.
        joined: deps.store.joinedByIssuer(request.space.userId).map((invitation) => ({
          forUserId: invitation.forUserId,
          at: invitation.finishedAt,
        })),
      });
      return true;
    }

    const invitationMatch = path.match(/^\/api\/tunnel\/invitations\/([^/]+)$/);
    if (invitationMatch) {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      if (method === "DELETE") {
        deps.store.sweepInvitations();
        const id = invitationMatch[1]!;
        // Unknown, someone else's, already used, cancelled or expired: one
        // answer, so the route never says whether an id exists.
        const invitation = deps.store.invitation(id);
        if (!invitation || invitation.issuedBy !== request.space.userId || invitation.state !== "pending") {
          throw notFound("unknown invitation");
        }
        const host = deps.host();
        if (host?.available) {
          try { await host.request("pairing.cancel", { id }); } catch { /* the row still closes */ }
        }
        deps.store.finishInvitation(id, "cancelled");
        deps.store.audit("invitation-cancelled", { metadata: { pairingId: id, forUserId: invitation.forUserId } });
        json(200, { ok: true });
        return true;
      }
    }

    if (path === "/api/tunnel/server-name" && (method === "GET" || method === "PUT")) {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      if (method === "PUT") {
        // One name for the whole server: every member's phones show it.
        // The instance owner, whatever its account id (canonical installs
        // do not use the legacy `usr_owner`).
        if (!hasInstanceOwnerAuthority(request)) {
          throw Object.assign(new Error("not allowed"), { code: "forbidden" });
        }
        const body = await request.body();
        const { name, changed } = deps.store.setServerName(body.name, expectedRevisionOf(body));
        if (changed) {
          try {
            await deps.publishServerName?.(name || fallbackName);
          } catch { /* the host picks it up when it next starts */ }
          deps.events.emit("tunnel/server-name-changed", { name });
        }
      }
      json(200, serverNameDto(hasInstanceOwnerAuthority(request)));
      return true;
    }

    const pairingMatch = path.match(/^\/api\/tunnel\/pairing\/([^/]+)(?:\/(approve|reject))?$/);
    if (pairingMatch) {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      const id = pairingMatch[1]!;
      assertPairingOwner(id, request.space.userId);
      const host = deps.host();
      if (!host?.available) {
        json(503, { error: "unavailable", message: "Polyth Link host is not running" });
        return true;
      }
      if (method === "GET" && !pairingMatch[2]) {
        const pairing = await host.request("pairing.get", { id });
        const device = pairing.device as { label?: unknown; platform?: unknown } | null | undefined;
        // The approval dialog names the phone as its device row will.
        if (device && typeof device.label === "string") {
          device.label = deviceBaseLabel(device.label, typeof device.platform === "string" ? device.platform : null);
        }
        json(200, pairing);
        return true;
      }
      if (method === "POST" && pairingMatch[2] === "approve") {
        json(200, await host.request("pairing.approve", { id }));
        return true;
      }
      if (method === "POST" && pairingMatch[2] === "reject") {
        const result = await host.request("pairing.reject", { id });
        deps.store.releasePairingOwner(id);
        json(200, result);
        return true;
      }
      if (method === "DELETE") {
        const result = await host.request("pairing.cancel", { id });
        deps.store.releasePairingOwner(id);
        json(200, result);
        return true;
      }
    }

    if (path === "/api/tunnel/watches" && method === "GET") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
      const userId = request.space.userId;
      const labels = shownLabels(userId);
      const watches: TunnelWatchDto[] = [
        ...deps.store.watches(userId).map((watch) => ({
          id: watch.id, label: watch.label, createdAt: watch.createdAt,
          ...(watch.lastUsedAt ? { lastUsedAt: watch.lastUsedAt } : {}),
        })),
        ...deps.store.companionsOf(userId).map(({ device, createdAt, lastUsedAt }) => ({
          id: device.id, label: "Apple Watch", createdAt, lastUsedAt, phone: labels.get(device.id) ?? device.label,
        })),
      ];
      json(200, { address: publicAddress(), codeExpiresAt: watchCodes.pending(userId), watches } satisfies TunnelWatchesDto);
      return true;
    }

    if (path === "/api/tunnel/watches/code" && (method === "POST" || method === "DELETE")) {
      request.requireCapability(REMOTE_CAPABILITY.tunnelPairingManage);
      const userId = request.space.userId;
      if (method === "DELETE") {
        watchCodes.drop(userId);
        json(200, { ok: true });
        return true;
      }
      deps.store.audit("watch-code-issued");
      json(200, { ...watchCodes.issue(userId), address: publicAddress() } satisfies TunnelWatchCodeDto);
      return true;
    }

    const watchMatch = path.match(/^\/api\/tunnel\/watches\/([0-9a-f]{32})$/);
    if (watchMatch && method === "DELETE") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
      const id = watchMatch[1]!;
      if (deps.store.watch(id)?.ownerUserId !== request.space.userId) throw notFound("unknown watch");
      deps.store.removeWatch(id);
      deps.events.emit("tunnel/watch-removed", { id }, request.space.userId);
      json(200, { ok: true });
      return true;
    }

    if (path === "/api/tunnel/devices" && method === "GET") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
      const devices = deps.store.list(request.space.userId);
      const labels = distinctDeviceLabels(devices);
      json(200, devices.map((device) => dto(device, labels)));
      return true;
    }

    if (path === "/api/tunnel/devices/issued" && method === "GET") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
      if (!hasInstanceOwnerAuthority(request)) {
        json(200, []);
        return true;
      }
      json(200, deps.store.listIssuedBy(request.space.userId).map((device) => ({
        ...dto(device),
        accountId: device.ownerUserId,
      })));
      return true;
    }

    const deviceMatch = path.match(/^\/api\/tunnel\/devices\/([^/]+)(?:\/(revoke|restore|grants))?$/);
    if (deviceMatch) {
      const id = deviceMatch[1]!;
      const action = deviceMatch[2];
      if (method === "GET" && !action) {
        request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
        json(200, dto(ownedOrIssuedDevice(id, request)));
        return true;
      }
      if (method === "PATCH" && !action) {
        request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
        ownedDevice(id, request.space.userId);
        const body = await request.body();
        const device = deps.store.rename(id, String(body.label ?? ""));
        if (!device) throw notFound("unknown device");
        deps.events.emit("tunnel/device-updated", { id, deviceId: id }, device.ownerUserId);
        json(200, dto(device));
        return true;
      }
      if (method === "POST" && action === "revoke") {
        request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
        ownedOrIssuedDevice(id, request);
        const device = deps.store.revoke(id);
        if (!device) throw notFound("unknown device");
        dropDevicePrincipals(id);
        const host = deps.ensureHost ? await deps.ensureHost() : deps.host();
        if (host?.available) {
          try {
            await host.request("trust.revoke", { deviceId: id, endpointId: device.endpointId });
          } catch (error) {
            json(503, {
              error: "unavailable",
              message: error instanceof Error ? error.message : "host trust revoke failed",
              state: "partial",
              deviceId: id,
            });
            return true;
          }
        }
        deps.events.emit("tunnel/device-revoked", { id, deviceId: id }, device.ownerUserId);
        json(200, dto(device));
        return true;
      }
      if (method === "POST" && action === "restore") {
        request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
        ownedDevice(id, request.space.userId);
        const device = deps.store.restore(id);
        if (!device) throw notFound("unknown device");
        const host = deps.ensureHost ? await deps.ensureHost() : deps.host();
        if (host?.available) {
          try {
            await host.request("trust.restore", { deviceId: id, endpointId: device.endpointId });
            await host.request("trust.upsert", {
              deviceId: device.id,
              endpointId: device.endpointId,
              grants: device.grants,
              grantRevision: device.grantRevision,
              revoked: false,
            });
          } catch (error) {
            json(503, {
              error: "unavailable",
              message: error instanceof Error ? error.message : "host trust restore failed",
              state: "partial",
              deviceId: id,
            });
            return true;
          }
        }
        deps.events.emit("tunnel/device-updated", { id, deviceId: id }, device.ownerUserId);
        json(200, dto(device));
        return true;
      }
      if (method === "PUT" && action === "grants") {
        request.requireCapability(REMOTE_CAPABILITY.tunnelGrantsManage);
        const current = ownedDevice(id, request.space.userId);
        const body = await request.body();
        const grants = Array.isArray(body.grants) ? body.grants.map(String) : [];
        const expectedRevision = expectedRevisionOf(body);
        // The grants it already has: nothing to write, but they still go to
        // the Link host below, so a retry after a failed host update (503
        // "partial") finishes the job instead of reading as saved.
        const unchanged = sameGrantSet(current.grants, normalizeDeviceGrants(grants));
        if (!unchanged && expectedRevision !== undefined && expectedRevision !== current.grantRevision) {
          throw Object.assign(new Error("This phone's access was changed elsewhere; reload it and try again"), { code: "conflict" });
        }
        const device = unchanged ? current : deps.store.setGrants(id, grants);
        if (!device) throw notFound("unknown device");
        for (const [connectionId, live] of deps.connections) {
          if (live.kind === "paired-device" && live.deviceId === id) {
            deps.connections.set(connectionId, { ...live, grants: device.grants, grantRevision: device.grantRevision });
          }
        }
        const host = deps.ensureHost ? await deps.ensureHost() : deps.host();
        if (host?.available) {
          try {
            await host.request("trust.update_grants", {
              deviceId: id,
              endpointId: device.endpointId,
              grants: device.grants,
              grantRevision: device.grantRevision,
            });
          } catch (error) {
            json(503, {
              error: "unavailable",
              message: error instanceof Error ? error.message : "host grant update failed",
              state: "partial",
              deviceId: id,
            });
            return true;
          }
        }
        deps.events.emit("tunnel/grants-updated", { id, deviceId: id, grantRevision: device.grantRevision }, device.ownerUserId);
        json(200, dto(device));
        return true;
      }
      if (method === "DELETE" && !action) {
        request.requireCapability(REMOTE_CAPABILITY.tunnelDevicesManage);
        ownedOrIssuedDevice(id, request);
        if (!deps.store.forget(id)) throw Object.assign(new Error("revoke the device first"), { code: "conflict" });
        json(200, { ok: true });
        return true;
      }
    }

    if (path === "/api/tunnel/events" && method === "GET") {
      request.requireCapability(REMOTE_CAPABILITY.tunnelStatusRead);
      const after = Number(request.url.searchParams.get("after") ?? "0");
      json(200, deps.events.snapshot(Number.isFinite(after) ? after : 0, request.space.userId));
      return true;
    }

    if (path === "/api/tunnel/identity/rotate" && method === "POST") {
      request.requireCapability(REMOTE_CAPABILITY.serverIdentityRotate);
      if (!hasInstanceOwnerAuthority(request)) {
        throw Object.assign(new Error("not allowed"), { code: "forbidden" });
      }
      const host = deps.host();
      if (!host?.available) {
        json(503, { error: "unavailable", message: "Polyth Link host is not running" });
        return true;
      }
      const revokedIds = deps.store.revokeAll();
      for (const id of revokedIds) dropDevicePrincipals(id);
      for (const watch of deps.store.watches()) deps.store.removeWatch(watch.id);
      watchCodes.clear();
      try {
        const result = await host.request("identity.rotate");
        // The host forgets the invitations and their tickets name the old
        // identity, so every live one is cancelled here. No host call: it has
        // nothing left to cancel.
        for (const invitation of deps.store.pendingInvitations()) {
          deps.store.finishInvitation(invitation.pairingId, "cancelled");
        }
        deps.events.emit("tunnel/identity-rotated", { revoked: revokedIds.length });
        json(200, result);
      } catch (error) {
        json(503, {
          error: "unavailable",
          message: error instanceof Error ? error.message : "host identity rotate failed",
          state: "partial",
          revoked: revokedIds.length,
        });
      }
      return true;
    }

    return false;
  };
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const store = createTunnelStore(join(host.storageDir, "tunnel", "tunnel.db"));
  const events = new TunnelEventBus();
  const fallbackName = fallbackServerName(hostname());
  /** Paired devices learn the name when they connect. A host binary that
   *  predates `host.set_label` answers an error; tickets still carry it. */
  const publishServerName = async (activeHost: LinkHostClient | null, name: string): Promise<void> => {
    if (!activeHost?.available) return;
    await activeHost.request("host.set_label", { label: name });
  };
  const connections = new Map<string, AuthPrincipal>();
  let linkHost: LinkHostClient | null = null;
  let ingressHandle: { close(): Promise<void> } | null = null;
  let endpointBound = false;
  let ingressReady = false;
  let lastErrorCode: string | undefined;
  let acceptingCommitTasks = false;
  let detachHostEvents: (() => void) | null = null;
  let accountRemoval: { dispose(): void } | undefined;
  const pairingCommits = new Map<string, Promise<void>>();
  let ingressSecret = randomIngressSecret();
  const socketDir = join(host.storageDir, "tunnel");
  mkdirSync(socketDir, { recursive: true });
  const { control: controlSocket, ingress: ingressSocket } = linkIpcPaths(socketDir);
  const nativePushAuthority: NativePushAuthorityService = {
    async hostEndpointId() {
      if (!lifecycle.ready || !linkHost?.available) return undefined;
      try {
        const status = await linkHost.request("identity.status");
        return typeof status.endpointId === "string" && status.endpointId ? status.endpointId : undefined;
      } catch { return undefined; }
    },
    async validate(input) {
      const membership = host.services.get(serverServiceKey<{ hasAccess(userId: string, spaceId: string): boolean }>("tenancy.membership"));
      if (!membership?.hasAccess(input.userId, input.spaceId)) return false;
      const device = store.device(input.deviceId);
      return Boolean(
        device && device.endpointId === input.deviceEndpointId && device.ownerUserId === input.userId && device.pairingState === "active" && !device.revokedAt
        && device.grants.includes(REMOTE_CAPABILITY.coreNotificationsRead),
      );
    },
  };
  host.services.provide(serverServiceKey<NativePushAuthorityService>("tunnel.native-push"), nativePushAuthority);

  // Spaces joined on other servers: this server as each person's Link client,
  // contributed to the joined-servers package (when it is installed) as its
  // `link` transport. The state keeps its place under this package's data.
  const linkTransport = createLinkTransport({
    rootDir: () => join(packageDataDir({ storageDir: host.storageDir, pluginId: host.pluginId ?? "tunnel" }), "joined"),
    // The chosen server name only: the host name is not the other server's business.
    serverName: () => store.serverName(),
  });
  let linkContribution: { dispose(): void | Promise<void> } | undefined;

  const syncTrust = async (): Promise<void> => {
    if (!linkHost?.available) return;
    store.recoverIncompletePairings();
    await linkHost.request("trust.sync_begin");
    for (const device of store.trustList()) {
      await linkHost.request("trust.upsert", {
        endpointId: device.endpointId,
        deviceId: device.id,
        grants: device.grants,
        grantRevision: device.grantRevision,
        revoked: Boolean(device.revokedAt),
        pairingId: device.pairingId,
      });
    }
    await linkHost.request("trust.sync_finish");
    // Invitations live only in memory in the host; a restart forgets them.
    await syncInvitations(store, linkHost);
  };

  let eventsEnabled = false;
  const httpContexts = new Set<import("@polyth/plugins").HttpServerContext>();
  const detachers = new Map<import("node:http").Server, () => void>();
  const attachEvents = (ctx: import("@polyth/plugins").HttpServerContext) => {
    detachers.get(ctx.server)?.();
    detachers.set(ctx.server, attachTunnelEventsWs(ctx.server, {
      events,
      authorize: ctx.authorize,
      identity: ctx.identity,
      refreshPrincipal: ctx.refreshPrincipal,
      pairedSockets: ctx.pairedSockets,
    }));
  };
  host.onHttpServer((ctx) => {
    httpContexts.add(ctx);
    ctx.server.on("close", () => {
      httpContexts.delete(ctx);
      detachers.get(ctx.server)?.();
      detachers.delete(ctx.server);
    });
    if (eventsEnabled) attachEvents(ctx);
  });

  const resolvePaired = (ingress: Extract<RequestIngress, { kind: "polyth-link" }>): AuthPrincipal | null => {
    if (!lifecycle.ready || !linkHost?.available) return null;
    const live = connections.get(ingress.connectionId);
    if (!live || live.kind !== "paired-device") return null;
    const device = store.device(live.deviceId);
    if (!device || device.pairingState !== "active" || device.revokedAt) return null;
    return {
      ...live,
      userId: device.ownerUserId,
      grants: device.grants,
      grantRevision: device.grantRevision,
      transport: ingress.transport,
    } as AuthPrincipal;
  };

  const startIngress = async (): Promise<void> => {
    if (ingressHandle) await ingressHandle.close();
    ingressReady = false;
    ingressSecret = randomIngressSecret();
    ingressHandle = await host.startTunnelIngress({
      socketPath: ingressSocket,
      secret: ingressSecret,
      lookup,
    });
    ingressReady = true;
  };

  const lookup = (connectionId: string): Extract<RequestIngress, { kind: "polyth-link" }> | null => {
    if (!lifecycle.ready || !linkHost?.available) return null;
    const principal = connections.get(connectionId);
    if (!principal || principal.kind !== "paired-device") return null;
    if (principal.connectionId !== connectionId) return null;
    const device = store.device(principal.deviceId);
    if (!device || device.pairingState !== "active" || device.revokedAt) {
      connections.delete(connectionId);
      return null;
    }
    return { kind: "polyth-link", connectionId, transport: principal.transport };
  };

  host.attachPairedDeviceResolver(resolvePaired);
  // A disabled tunnel trusts no device, so neither its watches.
  let companionsLive = false;
  const watchCodes = createWatchCodes();
  const companions = companionResolver(store, {
    codes: watchCodes,
    connected: ({ id, userId }) => events.emit("tunnel/watch-connected", { id }, userId),
    released: ({ id, userId }) => events.emit("tunnel/watch-removed", { id }, userId),
  });
  host.attachCompanionResolver({
    resolve: (token) => companionsLive ? companions.resolve(token) : null,
    refresh: (tokenId) => companionsLive ? companions.refresh(tokenId) : null,
    claim: (input) => companionsLive ? companions.claim(input) : null,
    release: (token) => companions.release(token),
  });

  const liveSnapshot = async (userId: string): Promise<TunnelLiveSnapshot> => {
    let fingerprint: string | null = null;
    let identityError: string | undefined;
    let identityAvailable = false;
    let hostPolicy: string | null = null;
    let hostBound: boolean | null = null;
    let relayUrls: string[] | null = null;
    let irohVersion: string | null = null;
    try {
      if (lifecycle.ready && linkHost?.available) {
        const identity = await linkHost.request("identity.status");
        fingerprint = typeof identity.fingerprint === "string" && identity.fingerprint
          ? identity.fingerprint
          : null;
        identityAvailable = Boolean(fingerprint);
        const status = await linkHost.request("status");
        hostBound = Boolean(status.endpointBound);
        hostPolicy = typeof status.activePolicy === "string"
          ? status.activePolicy
          : typeof status.mode === "string" ? status.mode : null;
        relayUrls = Array.isArray(status.relayUrls) ? status.relayUrls.map(String) : [];
        irohVersion = typeof status.irohVersion === "string" ? status.irohVersion : null;
        endpointBound = hostBound;
      }
    } catch (error) {
      identityError = error instanceof Error ? error.message : "host-identity-unavailable";
      lastErrorCode = "host-identity-unavailable";
    }
    const platformSupported = linkHost ? linkHost.platformSupported : true;
    const hostAlive = Boolean(lifecycle.ready && linkHost?.available);
    let directConnections = 0;
    let relayConnections = 0;
    let activeConnections = 0;
    for (const principal of hostAlive ? connections.values() : []) {
      if (principal.kind !== "paired-device" || principalUserId(principal) !== userId) continue;
      activeConnections += 1;
      if (principal.transport === "relay") relayConnections += 1;
      else directConnections += 1;
    }
    const policy = hostPolicy === "direct-preferred" || hostPolicy === "relay-only" || hostPolicy === "air-gapped"
      ? hostPolicy
      : null;
    return {
      platformSupported,
      hostBinaryFound: Boolean(linkHost?.binaryFound),
      hostProcessReady: Boolean(lifecycle.ready && linkHost?.processReady && linkHost.available),
      endpointBound: hostAlive && (hostBound ?? endpointBound),
      ingressReady: hostAlive && ingressReady,
      identityAvailable: hostAlive && identityAvailable,
      hostFingerprint: hostAlive ? fingerprint : null,
      ...(identityError ? { identityError } : {}),
      lastErrorCode: lastErrorCode ?? linkHost?.lastErrorCode,
      activePolicy: hostAlive ? policy : null,
      relayConfigured: hostAlive && Array.isArray(relayUrls) ? relayUrls.length > 0 : false,
      relayUrls: hostAlive ? relayUrls : null,
      irohVersion: hostAlive ? irohVersion : null,
      activeConnections,
      activeDevices: store.trustList(userId).filter((device) => !device.revokedAt).length,
      directConnections,
      relayConnections,
    };
  };

  const eventOwner = (event: Record<string, unknown>): string | undefined => {
    const pairingId = typeof event.pairingId === "string" ? event.pairingId : "";
    if (pairingId) {
      const owner = store.pairingOwner(pairingId) ?? store.deviceByPairing(pairingId)?.ownerUserId;
      if (owner) return owner;
    }
    const deviceId = typeof event.deviceId === "string" ? event.deviceId : "";
    if (deviceId) {
      const owner = store.device(deviceId)?.ownerUserId;
      if (owner) return owner;
    }
    const endpointId = typeof event.endpointId === "string" ? event.endpointId : "";
    return endpointId ? store.deviceByEndpoint(endpointId)?.ownerUserId : undefined;
  };

  const lifecycle = createLinkHostLifecycle({
    start: async () => {
      endpointBound = false;
      ingressReady = false;
      lastErrorCode = undefined;
      linkHost = await startLinkHost({ dataDir: host.storageDir, socketPath: controlSocket });
      return linkHost;
    },
    initialize: async (activeHost) => {
      acceptingCommitTasks = true;
      detachHostEvents = activeHost.onEvent((event) => {
        if (linkHost !== activeHost || !acceptingCommitTasks) return;
        events.emit(
          event.type,
          { ...event, ...(typeof event.deviceId === "string" ? { deviceId: event.deviceId } : {}) },
          eventOwner(event),
        );
        if (event.type === "tunnel/pairing-committing") {
          const pairingId = String(event.pairingId ?? "");
          const endpointId = String(event.endpointId ?? "");
          if (!endpointId || !pairingId) return;
          if (!acceptingCommitTasks || pairingCommits.has(pairingId)) return;
          const task = commitPairingDevice({
            pairingId,
            endpointId,
            label: String(event.label ?? "Mobile device"),
            platform: event.platform ? String(event.platform) : undefined,
            grants: Array.isArray(event.grants) ? event.grants.map(String) : [],
          }, { store, host: activeHost, events, notify: (account, notice) => host.services.get(SERVER_PERSON_NOTICES)?.notify(account, notice) })
            .catch((error) => {
              console.error("[polyth-link] pairing commit failed", error instanceof Error ? error.message : error);
            })
            .finally(() => pairingCommits.delete(pairingId));
          pairingCommits.set(pairingId, task);
        }
        if (event.type === "tunnel/pairing-storage-failed") {
          const pairingId = String(event.pairingId ?? "");
          if (pairingId) store.releasePairingOwner(pairingId);
          const endpointId = String(event.endpointId ?? "");
          const device = endpointId ? store.deviceByEndpoint(endpointId) : undefined;
          if (device) {
            void (async () => {
              store.revoke(device.id);
              for (const [connectionId, principal] of connections) {
                if (principal.kind === "paired-device" && principal.deviceId === device.id) {
                  connections.delete(connectionId);
                }
              }
              host.closePairedDevice(device.id);
              try {
                await activeHost.request("trust.revoke", { deviceId: device.id, endpointId: device.endpointId });
              } catch (error) {
                console.error("[polyth-link] close after storage-failed event failed", error instanceof Error ? error.message : error);
              }
            })();
          }
        }
        if (event.type === "tunnel/connection-opened") {
          const connectionId = String(event.connectionId ?? "");
          const deviceId = String(event.deviceId ?? "");
          const device = store.device(deviceId);
          if (!connectionId || !device || device.pairingState !== "active" || device.revokedAt) return;
          connections.set(connectionId, {
            kind: "paired-device",
            deviceId: device.id,
            deviceEndpointId: device.endpointId,
            connectionId,
            transport: event.transport === "relay" ? "relay" : "direct",
            grants: device.grants,
            grantRevision: device.grantRevision,
            userId: device.ownerUserId,
          } as AuthPrincipal);
          store.touch(device.id, event.transport === "relay" ? "relay" : "direct");
        }
        if (event.type === "tunnel/connection-closed") {
          connections.delete(String(event.connectionId ?? ""));
        }
      });
      try {
        await startIngress();
        await activeHost.request("ingress.configure", { socket: ingressSocket, secret: ingressSecret });
      } catch (error) {
        ingressReady = false;
        throw Object.assign(new Error("Polyth Link ingress configuration failed"), { code: "ingress-configure-failed", cause: error });
      }
      await syncTrust();
      await publishServerName(activeHost, store.serverName() || fallbackName).catch(() => undefined);
      try {
        await activeHost.request("endpoint.start");
        endpointBound = true;
      } catch (error) {
        throw Object.assign(new Error("Polyth Link endpoint did not bind"), { code: "endpoint-bind-failed", cause: error });
      }
    },
    release: async (activeHost) => {
      acceptingCommitTasks = false;
      detachHostEvents?.();
      detachHostEvents = null;
      endpointBound = false;
      ingressReady = false;
      for (const principal of connections.values()) {
        if (principal.kind === "paired-device") host.closePairedDevice(principal.deviceId);
      }
      connections.clear();
      await activeHost.close();
      await Promise.allSettled(pairingCommits.values());
      await ingressHandle?.close();
      ingressHandle = null;
      linkHost = null;
    },
    changed: () => events.emit("tunnel/host-status-changed", { ready: lifecycle.ready }),
    failed: (error) => {
      lastErrorCode = (error as { code?: string })?.code ?? "host-start-failed";
      console.error("[polyth-link] host unavailable", lastErrorCode);
    },
  });

  const handleHost = tunnelRoutes({
    store,
    events,
    host: () => lifecycle.ready ? linkHost : null,
    ensureHost: lifecycle.ensure,
    connections,
    status: async (userId) => buildTunnelStatus(await liveSnapshot(userId)),
    diagnostics: async (userId) => buildTunnelDiagnostics(await liveSnapshot(userId)),
    closeDeviceSockets: (deviceId) => host.closePairedDevice(deviceId),
    fallbackServerName: fallbackName,
    publishServerName: (name) => publishServerName(lifecycle.ready ? linkHost : null, name),
    publicOrigin: () => host.services.get(SERVER_APPLICATION_SURFACE)?.publicOrigin?.() ?? null,
    watchCodes,
    isSpaceMember: (userId, spaceId) => host.services
      .get(serverServiceKey<{ hasAccess(userId: string, spaceId: string): boolean }>("tenancy.membership"))
      ?.hasAccess(userId, spaceId) === true,
  });

  return {
    remoteAccess: TUNNEL_REMOTE_ACCESS,
    settings: settingsPage,
    routes: handleHost,
    onEnable() {
      eventsEnabled = true;
      companionsLive = true;
      for (const ctx of httpContexts) attachEvents(ctx);
      accountRemoval?.dispose();
      accountRemoval = host.services.get(SERVER_ACCOUNT_REMOVAL_BUS)?.subscribe(async ({ userId }) => {
        watchCodes.drop(userId);
        await revokeAccountDevices(userId, {
          store,
          connections,
          closeDeviceSockets: (deviceId) => host.closePairedDevice(deviceId),
          host: lifecycle.ready ? linkHost : null,
          events,
        });
      });
      // Resolved now, not at registration: the joined-servers package may be
      // enabled after this one, or absent.
      void linkContribution?.dispose();
      linkContribution = host.services.get(SERVER_JOINED_TRANSPORTS)?.contribute(linkTransport);
      // Not awaited: the Link host connects while the server starts. It reports
      // its state itself, and a failed start is tried again.
      void lifecycle.enable();
    },
    async onDisable() {
      accountRemoval?.dispose();
      accountRemoval = undefined;
      eventsEnabled = false;
      companionsLive = false;
      watchCodes.clear();
      for (const stop of detachers.values()) stop();
      detachers.clear();
      void linkContribution?.dispose();
      linkContribution = undefined;
      await linkTransport.closeAll();
      await lifecycle.disable();
    },
    stopIngress() {
      void linkContribution?.dispose();
      linkContribution = undefined;
      void linkTransport.closeAll();
      lifecycle.stop();
      eventsEnabled = false;
      companionsLive = false;
      for (const stop of detachers.values()) stop();
      detachers.clear();
    },
  };
}
