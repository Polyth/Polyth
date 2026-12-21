import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentCapabilityContributionRegistry, AuthPrincipal, Disposable, RemoteAccessPolicy, RouteHandler } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import {
  allowWsCapability,
  claimWsUpgrade,
  closeWs,
  defaultWsIdentity,
  denyUpgrade,
  liveWsPrincipal,
  serverServiceKey,
  type HttpServerContext,
  type ServerPackage,
  type ServerPackageHost,
  type WsAttachAuth,
} from "@polyth/plugins";
import { createDeviceDebugTool } from "./agentTool.ts";
import { deviceKeyOf, principalKeyOf } from "./deviceKey.ts";
import { GRANT_MS, createDeviceDebugHub, type DeviceDebugHub, type Owner, type TicketBinding } from "./hub.ts";
import { MAX_FRAME_BYTES, parseClientFrame, type ServerFrame } from "./protocol.ts";

const TICKETS_PER_MINUTE = 10;
const MAX_FRAMES_PER_SECOND = 50;
const REFRESH_INTERVAL_MS = 30_000;
const REFRESH_ON_FRAME_MS = 5_000;
const SWEEP_INTERVAL_MS = 30_000;
const TAB_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const DEVICE_DEBUG_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: ["device-debug"],
  http: [
    { methods: ["POST"], path: "/api/device-debug/ticket", capability: REMOTE_CAPABILITY.clientDiagnosticsShare, mutation: true },
    { methods: ["POST"], path: "/api/device-debug/stop", capability: REMOTE_CAPABILITY.clientDiagnosticsShare, mutation: true },
  ],
  websocket: [
    { path: "/ws/device-debug", capability: REMOTE_CAPABILITY.clientDiagnosticsShare },
  ],
};

export function deviceDebugRoutes(deps: { hub: DeviceDebugHub; now?: () => number }): RouteHandler {
  const now = deps.now ?? Date.now;
  const recent = new Map<string, number[]>();
  const limited = (principalKey: string): boolean => {
    const t = now();
    const hits = (recent.get(principalKey) ?? []).filter((at) => at > t - 60_000);
    if (hits.length >= TICKETS_PER_MINUTE) {
      recent.set(principalKey, hits);
      return true;
    }
    hits.push(t);
    recent.set(principalKey, hits);
    if (recent.size > 1000) {
      for (const [key, list] of recent) if (list.every((at) => at <= t - 60_000)) recent.delete(key);
    }
    return false;
  };
  const resolveCaller = (rc: Parameters<RouteHandler>[0]): { owner: Owner; deviceKey: string; principalKey: string } | null => {
    const space = rc.space;
    if (!space?.spaceId || !space.userId) return null;
    const deviceKey = deviceKeyOf(rc.principal, rc.ingress);
    if (!deviceKey) return null;
    return { owner: { spaceId: space.spaceId, userId: space.userId }, deviceKey, principalKey: principalKeyOf(rc.principal) };
  };

  return async (rc) => {
    if (rc.method !== "POST") return false;
    if (rc.path !== "/api/device-debug/ticket" && rc.path !== "/api/device-debug/stop") return false;
    const caller = resolveCaller(rc);
    if (!caller) {
      rc.json(403, { error: "forbidden" });
      return true;
    }
    if (rc.path === "/api/device-debug/stop") {
      await rc.body();
      deps.hub.stop(caller.owner, caller.deviceKey);
      rc.json(200, { ok: true });
      return true;
    }
    // Defense in depth: do not rely only on the host route table.
    if (!allowWsCapability(rc.principal, REMOTE_CAPABILITY.clientDiagnosticsShare)) {
      rc.json(403, { error: "forbidden" });
      return true;
    }
    if (limited(caller.principalKey)) {
      rc.json(429, { error: "rate-limited" });
      return true;
    }
    const input = await rc.body();
    const tabId = typeof input.tabId === "string" && TAB_ID.test(input.tabId) ? input.tabId : null;
    if (!tabId) {
      rc.json(400, { error: "invalid-tab" });
      return true;
    }
    const issued = deps.hub.issueTicket({ ...caller, tabId, fresh: input.fresh === true });
    if (!issued.ok) {
      rc.json(409, { error: issued.reason });
      return true;
    }
    rc.json(200, { ticket: issued.ticket, expiresAt: issued.expiresAt, grantMs: GRANT_MS });
    return true;
  };
}

interface Bound { principal: AuthPrincipal; checkedAt: number; frames: number; windowStart: number }

export function attachDeviceDebugWs(server: Server, deps: WsAttachAuth & {
  hub: DeviceDebugHub;
  now?: () => number;
}): () => void {
  const now = deps.now ?? Date.now;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const sockets = new Map<WebSocket, Bound>();
  const accepted = new WeakMap<IncomingMessage, { binding: TicketBinding; principal: AuthPrincipal }>();

  wss.on("connection", (socket, request: IncomingMessage) => {
    const grant = accepted.get(request);
    if (!grant) { socket.close(1008, "unauthorized"); return; }
    const handle = {
      send(frame: ServerFrame) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame)); },
      close(code: number, reason: string) { socket.close(code, reason); },
    };
    const ingress = deps.hub.attach(grant.binding, handle);
    if ("error" in ingress) {
      if (ingress.error === "expired") handle.send({ type: "expired" });
      socket.close(ingress.error === "expired" ? 1000 : 1013, ingress.error);
      return;
    }
    // The device learns when its grant ends from the server's clock, not its own.
    const streamId = `${grant.binding.deviceKey}:${grant.binding.tabId}`;
    const left = deps.hub.devices(grant.binding.owner).find((row) => row.streamId === streamId)?.msLeft ?? 0;
    handle.send({ type: "welcome", expiresAt: now() + left });
    const bound: Bound = { principal: grant.principal, checkedAt: now(), frames: 0, windowStart: now() };
    sockets.set(socket, bound);
    deps.pairedSockets?.bind(socket, grant.principal, () => closeWs(socket));
    const recheck = (): boolean => {
      const live = liveWsPrincipal(bound.principal, deps.refreshPrincipal);
      if (!live || !allowWsCapability(live, REMOTE_CAPABILITY.clientDiagnosticsShare)) {
        closeWs(socket, 1008, "revoked");
        return false;
      }
      bound.principal = live;
      bound.checkedAt = now();
      return true;
    };
    const interval = setInterval(recheck, REFRESH_INTERVAL_MS);
    interval.unref?.();
    const cleanup = () => {
      clearInterval(interval);
      ingress.detach();
      deps.pairedSockets?.unbind(socket);
      sockets.delete(socket);
    };
    socket.on("message", (raw) => {
      const t = now();
      if (t - bound.windowStart >= 1000) { bound.windowStart = t; bound.frames = 0; }
      if (++bound.frames > MAX_FRAMES_PER_SECOND) { socket.close(1008, "rate"); return; }
      if (t - bound.checkedAt >= REFRESH_ON_FRAME_MS && !recheck()) return;
      const frame = parseClientFrame(String(raw));
      if (!frame) { socket.close(1003, "invalid frame"); return; }
      switch (frame.type) {
        case "hello": ingress.hello(frame); break;
        case "events": ingress.events(frame.events, frame.priorPage); break;
        case "snapshot": ingress.snapshot(frame.snapshot); break;
        case "stop": deps.hub.stop(grant.binding.owner, grant.binding.deviceKey); break;
      }
    });
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  const stopClaim = claimWsUpgrade(server, (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://x");
    if (url.pathname !== "/ws/device-debug") return false;
    // 1. authorize + identity, exactly as the terminal does.
    const resolution = defaultWsIdentity(deps, request);
    if (deps.authorize ? !deps.authorize(request) : !resolution.authenticated) {
      denyUpgrade(socket, 401);
      return true;
    }
    // 2. The host does not enforce `remoteAccess.websocket`: this is the gate.
    if (!allowWsCapability(resolution.principal, REMOTE_CAPABILITY.clientDiagnosticsShare)) {
      denyUpgrade(socket, 403);
      return true;
    }
    // 3. Single-use ticket, bound to this principal.
    const binding = deps.hub.consumeTicket(url.searchParams.get("ticket") ?? "", principalKeyOf(resolution.principal));
    if (!binding) {
      denyUpgrade(socket, 403);
      return true;
    }
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      accepted.set(request, { binding, principal: resolution.principal });
      wss.emit("connection", webSocket, request);
    });
    return true;
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    server.off("close", stop);
    stopClaim();
    for (const [socket] of sockets) closeWs(socket, 1001, "shutdown");
    sockets.clear();
    wss.close();
  };
  server.on("close", stop);
  return stop;
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const hub = createDeviceDebugHub({ now: Date.now });
  host.services.provide(serverServiceKey<DeviceDebugHub>("device-debug"), hub);
  const httpContexts = new Set<HttpServerContext>();
  const detachers = new Map<Server, () => void>();
  let enabled = false;
  let sweeper: ReturnType<typeof setInterval> | undefined;
  const attachTo = (ctx: HttpServerContext) => {
    detachers.get(ctx.server)?.();
    detachers.set(ctx.server, attachDeviceDebugWs(ctx.server, {
      hub,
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
    if (enabled) attachTo(ctx);
  });
  const stopIngress = () => {
    enabled = false;
    if (sweeper) clearInterval(sweeper);
    sweeper = undefined;
    for (const stop of detachers.values()) stop();
    detachers.clear();
    hub.clear();
  };
  const routes = deviceDebugRoutes({ hub });
  let capability: Disposable | undefined;
  return {
    remoteAccess: DEVICE_DEBUG_REMOTE_ACCESS,
    routes: async (request) => enabled ? routes(request) : false,
    onEnable() {
      enabled = true;
      // Host services are resolved here, never during registration.
      const registry = host.services.get?.(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
      if (registry && !capability) {
        capability = registry.register("device-debug", createDeviceDebugTool({
          hub,
          sessionPrivacy: (spaceId, sessionId) => host.sessionPrivacy?.(spaceId, sessionId),
          // No person context for the actor means no read: the call throws and is refused.
          sessionSnapshot: async (ctx, sessionId) => {
            const space = ctx.spaceId && ctx.actorUserId ? host.personSpaceContext?.(ctx.actorUserId, ctx.spaceId) : undefined;
            return space ? host.forSpace(space).sessions.snapshot(sessionId) : undefined;
          },
        }));
      }
      sweeper ??= setInterval(() => hub.sweep(), SWEEP_INTERVAL_MS);
      sweeper.unref?.();
      for (const ctx of httpContexts) attachTo(ctx);
    },
    async onDisable() {
      await capability?.dispose();
      capability = undefined;
      stopIngress();
    },
    stopIngress,
  };
}
