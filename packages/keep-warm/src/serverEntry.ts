// Keep-warm server: the keep-alive controller, the per-Space automatic policy
// and the routes the composer card and settings page use.
//
// State is in memory by design: a restart forgets every armed chat, and the
// next completed turn arms it again. Keep-alive turns fire no completion hook,
// so an automatic period is re-armed only after a real turn.
import { roleAtLeast, sessionFinishedByMerge, type RouteHandler, type SessionEvent, type SpaceContext } from "@polyth/contracts";
import {
  localOnlyRemoteAccess,
  SERVER_TURN_COMPLETION_BUS,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { sessionCacheFacts } from "@polyth/usage/session-cache";
import { autoKeepWarmUntil } from "./autoPolicy.ts";
import { createKeepWarmController, KEEP_ALIVE_PROMPT, KEEP_WARM_MAX_MINUTES } from "./keepWarm.ts";
import { KEEP_WARM_PACKAGE_ID } from "./settings.ts";
import { createKeepWarmSettingsStore } from "./settingsStore.ts";
import { settingsPage } from "./settingsPage.ts";

const TICK_MS = 5_000;

const publicError = (cause: unknown): { status: number; code: string; message: string } => {
  const code = typeof (cause as { code?: unknown })?.code === "string" ? String((cause as { code: string }).code) : "unavailable";
  if (code === "invalid-input") return { status: 400, code, message: cause instanceof Error ? cause.message : "Invalid settings" };
  if (code === "conflict") return { status: 409, code, message: cause instanceof Error ? cause.message : "Settings changed" };
  return { status: 503, code: "unavailable", message: "Keep warm is unavailable" };
};

/** A person's own words open a turn; a delegated, scheduled or judge message does not. */
const lastRealUserMessage = (events: readonly SessionEvent[]): SessionEvent | undefined =>
  events.findLast((event) => event.type === "user/message" && !event.ignorable);

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const settingsStore = createKeepWarmSettingsStore((space) => host.spaceStorage(space));
  /** Whose authority sends each armed chat's keep-alives. */
  const owners = new Map<string, SpaceContext>();
  const spaceOfSession = new Map<string, string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let subscription: { dispose(): void } | undefined;
  let generation = 0;

  const controller = createKeepWarmController({
    now: () => Date.now(),
    async facts(sessionId) {
      const projection = await host.store.projection(sessionId);
      return projection ? sessionCacheFacts(projection, await host.store.events(sessionId)) : null;
    },
    async ready(sessionId) {
      const owner = owners.get(sessionId);
      if (!owner) throw Object.assign(new Error("keep-warm owner missing"), { code: "not-found" });
      const sessions = host.forSpace(owner).sessions;
      const projection = await sessions.snapshot(sessionId);
      // Its work was merged back after the last turn: the chat is done.
      if (sessionFinishedByMerge(projection)) return "finished";
      // A planned limit resend owns the next turn (the server refuses one then).
      if (projection.status !== "idle" || projection.resume) return false;
      return ((await sessions.queueList?.(sessionId)) ?? []).length === 0;
    },
    async send(sessionId) {
      const owner = owners.get(sessionId);
      if (!owner) throw Object.assign(new Error("keep-warm owner missing"), { code: "not-found" });
      await host.forSpace(owner).sessions.send(sessionId, {
        text: KEEP_ALIVE_PROMPT, keepAlive: true, hiddenUserMessage: true, delivery: "normal",
        memory: { read: "off", remember: "off" },
      });
    },
    onStop: (sessionId) => { owners.delete(sessionId); spaceOfSession.delete(sessionId); },
    onError: (error) => console.warn("[keep-warm] keep-alive stopped", error instanceof Error ? error.message : error),
  });

  /** The session as the requester may see it; null hides a foreign one. */
  const visibleSession = async (space: SpaceContext, sessionId: string) => {
    if (!sessionId) return null;
    try {
      return await host.forSpace(space).sessions.snapshot(sessionId);
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: unknown }).code === "not-found") return null;
      throw error;
    }
  };

  /** One completed turn: arm the automatic period when the Space policy and the cache call for it. */
  const onTurnCompleted = async (sessionId: string, admitted: number): Promise<void> => {
    if (admitted !== generation) return;
    const projection = await host.store.projection(sessionId);
    if (!projection?.spaceId) return;
    // Delegated children never wait for a person; a fork is an ordinary chat.
    if (projection.parentId && !projection.forkOf) return;
    const events = await host.store.events(sessionId);
    const last = lastRealUserMessage(events);
    // Delegation, schedules and judges drive their own cadence.
    if ((last?.data as { author?: { via?: unknown } } | undefined)?.author?.via) return;
    const space = host.systemSpaceContext(projection.spaceId);
    const { autoMinutes } = settingsStore.read(space).settings;
    const decision = autoKeepWarmUntil(autoMinutes, sessionCacheFacts(projection, events));
    if (!("until" in decision) || admitted !== generation) return;
    // An auto arm that does not extend a running period leaves it (and its owner) alone.
    const before = controller.status(sessionId);
    controller.start(sessionId, decision.until, "auto");
    const after = controller.status(sessionId);
    if (!before.active || after.until !== before.until || after.origin !== before.origin) {
      if (after.origin === "auto") { owners.set(sessionId, space); spaceOfSession.set(sessionId, projection.spaceId); }
    }
    void controller.tick();
  };

  const routes: RouteHandler = async ({ path, method, json, body, space, url }) => {
    if (path === "/api/keep-warm" && (method === "GET" || method === "POST")) {
      const input = method === "POST" ? await body().catch(() => ({} as Record<string, unknown>)) : {};
      const raw = method === "GET" ? url.searchParams.get("sessionId") : (input as Record<string, unknown>).sessionId;
      const sessionId = typeof raw === "string" ? raw.trim().slice(0, 200) : "";
      const session = await visibleSession(space, sessionId);
      if (!session) {
        json(404, { error: "not-found", message: "session not found" });
        return true;
      }
      const facts = sessionCacheFacts(session, await host.forSpace(space).sessions.events(sessionId));
      const view = () => ({
        ...controller.status(sessionId),
        cache: facts
          ? { lastActivityAt: facts.health.lastActivityAt, ttlMs: facts.health.ttlMs, ttlBasis: facts.health.ttlBasis, cachedTokens: facts.health.cachedTokens }
          : null,
        auto: { minutes: settingsStore.read(space).settings.autoMinutes },
      });
      if (method === "GET") {
        json(200, view());
        return true;
      }
      const minutes = (input as Record<string, unknown>).minutes;
      if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0 || minutes > KEEP_WARM_MAX_MINUTES) {
        json(400, { error: "invalid-input", message: `minutes must be 0–${KEEP_WARM_MAX_MINUTES}` });
        return true;
      }
      if (minutes === 0) {
        controller.cancel(sessionId);
        json(200, view());
        return true;
      }
      // A chat whose work was merged back takes no keep-alive (the server refuses it).
      if (sessionFinishedByMerge(session)) {
        json(409, { error: "finished", message: "this chat's work was merged back; it is finished" });
        return true;
      }
      // Only a cache with a known lifetime can be kept warm on time.
      if (!facts || facts.health.ttlMs === null) {
        json(409, { error: facts ? "unknown-ttl" : "no-cache", message: "this chat's prompt cache cannot be kept warm" });
        return true;
      }
      // Manual sends act as the requesting person.
      owners.set(sessionId, space);
      spaceOfSession.set(sessionId, space.spaceId);
      controller.start(sessionId, Date.now() + Math.round(minutes) * 60_000, "manual");
      void controller.tick();
      json(200, view());
      return true;
    }

    if (path === "/api/keep-warm/settings" && (method === "GET" || method === "PUT")) {
      try {
        if (method === "GET") {
          json(200, settingsStore.read(space));
          return true;
        }
        // The policy spends the Space's provider quota for every chat: admins decide it.
        if (!roleAtLeast(space.role, "admin")) {
          json(403, { error: "forbidden", message: "Only a Space admin can change automatic keep-warm" });
          return true;
        }
        const payload = await body();
        const input = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
        const saved = settingsStore.save(space, input.settings, Number(input.expectedRevision));
        // Turning the policy off ends this Space's automatic periods.
        if (saved.settings.autoMinutes === 0) controller.cancelAuto((id) => spaceOfSession.get(id) === space.spaceId);
        json(200, saved);
      } catch (cause) {
        const error = publicError(cause);
        json(error.status, { error: error.code, message: error.message });
      }
      return true;
    }
    return false;
  };

  return {
    remoteAccess: localOnlyRemoteAccess([KEEP_WARM_PACKAGE_ID]),
    routes,
    settings: settingsPage,
    onEnable() {
      generation++;
      const admitted = generation;
      subscription?.dispose();
      subscription = host.services.get(SERVER_TURN_COMPLETION_BUS)?.subscribe(({ sessionId }) => {
        return onTurnCompleted(sessionId, admitted).catch((error) => {
          console.warn("[keep-warm] automatic keep-warm skipped", error instanceof Error ? error.message : error);
        });
      });
      timer ??= setInterval(() => { void controller.tick(); }, TICK_MS);
      timer.unref?.();
    },
    onDisable() {
      generation++;
      subscription?.dispose();
      subscription = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
      controller.clear();
      owners.clear();
      spaceOfSession.clear();
    },
  };
}
