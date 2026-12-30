// Start: every person's starting point. One Polyth Agent per person per Space
// (named Start, compass glyph) that lives in their private folder (the
// Personal project, else their "Only me" room of the project they opened),
// with layered instruction files read on demand; the handbook and What's new
// that packages contribute through PACKAGE_GUIDES; and a weekly digest whose
// wake a free sandboxed script skips when there is nothing to say.
//
// Token budget, by design: the charter is a ~300-token router; runs start
// fresh (no growing rolling history); each wake reads one instruction file;
// the guide is never read whole; visual guides (modal, marks, spotlight) are
// drawn by the interface and cost no model tokens at all.
import { join } from "node:path";
import type { Disposable, JsonObject, Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import {
  AGENT_EVENT_SOURCES,
  PACKAGE_GUIDES,
  SERVER_ACCOUNT_REMOVAL_BUS,
  atomicWriteSync,
  localOnlyRemoteAccess,
  packageDataDir,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { RELEASE_GRACE_MS, tuneDue, weeklyDue } from "./clock.ts";
import {
  CHARTER_REVISION,
  START_FILES,
  START_WAKE_SCRIPT,
  digestEveryOf,
  startCharter,
  startDescription,
  startName,
  startProfileFiles,
} from "./content.ts";
import { readStartFile, syncStartFiles } from "./files.ts";
import { createGuideRegistry, guideFiles, newsItems, newsKey } from "./guide.ts";
import { startGuide } from "./ownGuide.ts";
import { readJson, type PersonState, type SpaceState } from "./state.ts";

export const START_PACKAGE_ID = "start";
export const START_EVENT_SOURCE = "start";
export const START_TRIGGER_ID = "start-wakes";
const CLOCK_MS = 15 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/** The slice of the Agents service Start uses (resolved lazily by key). */
interface AgentsLike {
  get(id: string): { id: string; ownerUserId?: string; projectId: string; prompt: string } | undefined;
  create(input: JsonObject & { projectId: string }): { id: string };
  update(id: string, patch: JsonObject): unknown;
}
const AGENTS = serverServiceKey<AgentsLike>("agents");

const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

const isPerson = (space: SpaceContext): boolean =>
  Boolean(space.userId) && !space.userId.startsWith("system:")
  && (space as { authority?: { kind?: unknown } }).authority?.kind !== "system";

const validZone = (zone: unknown): string => {
  if (typeof zone !== "string" || !zone || zone.length > 64) return "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return "UTC"; }
};
const validLocale = (locale: unknown): string =>
  typeof locale === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(locale) ? locale : "en";

/** The package, plus its clock for tests that pin an instant. */
export interface StartServerPackage extends ServerPackage {
  tick(now?: number): Promise<number>;
}

export default function registerPackage(host: ServerPackageHost): StartServerPackage {
  const pluginId = host.pluginId ?? START_PACKAGE_ID;
  const indexFile = (): string => join(packageDataDir(host), "people.json");
  const spaceFile = (spaceId: string): string =>
    join(host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(pluginId), "people.json");

  const loadSpace = (spaceId: string): SpaceState => readJson<SpaceState>(spaceFile(spaceId), { people: {} });
  const saveSpace = (spaceId: string, state: SpaceState): void => atomicWriteSync(spaceFile(spaceId), JSON.stringify(state));
  /** Every (Space, person) Start serves, for the clock. Deployment-wide index
   *  of ids only; the state itself stays in each Space. */
  const loadIndex = (): Array<{ spaceId: string; userId: string }> => readJson(indexFile(), [] as Array<{ spaceId: string; userId: string }>);
  const remember = (spaceId: string, userId: string): void => {
    const index = loadIndex();
    if (index.some((e) => e.spaceId === spaceId && e.userId === userId)) return;
    index.push({ spaceId, userId });
    atomicWriteSync(indexFile(), JSON.stringify(index));
  };

  let enabled = false;
  const disposables: Disposable[] = [];
  let clock: ReturnType<typeof setInterval> | null = null;

  // ---- handbook --------------------------------------------------------------
  let refreshQueued = false;
  const registry = createGuideRegistry(() => {
    // Contributions arrive while packages enable: refresh files once, later.
    if (refreshQueued || !enabled) return;
    refreshQueued = true;
    setTimeout(() => { refreshQueued = false; refreshAll(); }, 2_000).unref?.();
  });
  // Provided at registration, like the agents' event sources, so a package
  // that enables before Start still finds it.
  host.services.provide(PACKAGE_GUIDES, registry);
  registry.register(startGuide);


  /** The person's folder (Personal project or private room), as they see it. */
  const placeFor = async (space: SpaceContext, hint: unknown): Promise<Project> => {
    const projects = host.forSpace(space).projects;
    const all = await projects.list();
    const personal = all.find((p) => p.personal && !p.remote);
    if (personal) return personal;
    const hintId = typeof hint === "string" ? hint : "";
    const parent = hintId ? await projects.get(hintId) : undefined;
    if (!parent || parent.remote || parent.people) throw fail(409, "conflict", "Open a local project to meet Start.");
    if (parent.parentProjectId) return parent;
    if (!projects.ensurePrivateRoom) throw fail(503, "unavailable", "Private rooms are not available here.");
    try {
      return await projects.ensurePrivateRoom(parent.id);
    } catch (error) {
      // A project already private to its owner is a fine home.
      if ((error as { code?: string }).code === "conflict") return parent;
      throw error;
    }
  };

  /** Write managed layers, guide and news; profile once. */
  const syncFiles = (person: PersonState, folder: string): void => {
    const managed = { ...START_FILES, ...guideFiles(registry.list(), person.locale, new Set(person.newsSeen)) };
    syncStartFiles(folder, managed, startProfileFiles(person.locale), person.files);
  };

  const folderOf = async (spaceId: string, person: PersonState): Promise<string | undefined> => {
    if (!person.projectId || !host.personSpaceContext) return undefined;
    const ctx = host.personSpaceContext(person.userId, spaceId);
    if (!ctx) return undefined;
    const project = await host.forSpace(ctx).projects.get(person.projectId).catch(() => undefined);
    return project && !project.remote ? project.path : undefined;
  };

  const refreshAll = (): void => {
    void (async () => {
      for (const { spaceId, userId } of loadIndex()) {
        try {
          const state = loadSpace(spaceId);
          const person = state.people[userId];
          if (!person?.agentId) continue;
          const folder = await folderOf(spaceId, person);
          if (!folder) continue;
          syncFiles(person, folder);
          saveSpace(spaceId, state);
        } catch { /* one person's folder must not stop the rest */ }
      }
    })();
  };

  const unseenNews = (person: PersonState) =>
    newsItems(registry.list(), person.locale, new Set(person.newsSeen)).filter((item) => !item.seen);

  // One provisioning per person at a time: two tabs must not make two agents.
  const ensuring = new Map<string, Promise<unknown>>();
  const ensure = (space: SpaceContext, input: Record<string, unknown>) => {
    const key = `${space.spaceId}\u0000${space.userId}`;
    const run = (ensuring.get(key) ?? Promise.resolve()).catch(() => {}).then(() => ensureNow(space, input));
    ensuring.set(key, run);
    void run.finally(() => { if (ensuring.get(key) === run) ensuring.delete(key); }).catch(() => {});
    return run;
  };

  const ensureNow = async (space: SpaceContext, input: Record<string, unknown>) => {
    if (!isPerson(space)) throw fail(403, "forbidden", "Start belongs to a person.");
    if (space.role === "viewer") throw fail(403, "forbidden", "Viewers can't have agents.");
    const agents = host.services.get(AGENTS);
    if (!agents) throw fail(503, "unavailable", "The Agents package is not enabled.");
    const state = loadSpace(space.spaceId);
    const prior = state.people[space.userId];
    const locale = validLocale(input.locale ?? prior?.locale);
    const timeZone = validZone(input.timeZone ?? prior?.timeZone);
    const person: PersonState = prior ?? {
      userId: space.userId, locale, timeZone, createdAt: Date.now(), newsSeen: [], digests: 0, files: {},
    };
    person.locale = locale;
    person.timeZone = timeZone;
    const existing = person.agentId ? agents.get(person.agentId) : undefined;
    if (person.agentId && !existing) {
      // The person deleted Start: respect it until they ask again.
      if (input.recreate !== true) {
        person.declined = true;
        delete person.agentId;
      } else delete person.declined;
    }
    if (person.declined && input.recreate !== true) {
      state.people[space.userId] = person;
      saveSpace(space.spaceId, state);
      return { declined: true };
    }
    delete person.declined;
    let project: Project | undefined;
    if (existing) project = await host.forSpace(space).projects.get(existing.projectId);
    project ??= await placeFor(space, input.projectId);
    if (project.remote) throw fail(409, "conflict", "Start needs a local folder.");
    person.projectId = project.id;
    let created = false;
    if (!existing) {
      const agent = agents.create({
        projectId: project.id,
        spaceId: space.spaceId,
        ownerUserId: space.userId,
        title: startName(locale),
        description: startDescription(locale),
        icon: "compass",
        color: "blue",
        prompt: startCharter(locale),
        cadence: { kind: "cron", expression: "0 10 * * 1", timeZone },
        manualOnly: true,
        // Every run starts fresh: no history that grows with each digest.
        target: { mode: "new-session-per-run" },
        // Said, so the default for a person's new agent does not make it continue.
        conversations: "manual",
        budget: { runsPerDay: 6 },
        notify: "updates",
        eventTriggers: [{
          id: START_TRIGGER_ID,
          kind: "integration",
          source: START_EVENT_SOURCE,
          on: ["weekly", "release"],
          pace: { quietMs: 60_000, coalesce: "latest", maxPerHour: 2 },
          script: START_WAKE_SCRIPT,
        }],
      });
      person.agentId = agent.id;
      person.charterRevision = CHARTER_REVISION;
      created = true;
    } else if (person.charterRevision !== CHARTER_REVISION && existing.prompt.startsWith("You are Start")) {
      // Only a charter the person never rewrote follows the package.
      agents.update(existing.id, { prompt: startCharter(locale), spaceId: space.spaceId });
      person.charterRevision = CHARTER_REVISION;
    }
    if (!project.remote) syncFiles(person, project.path);
    state.people[space.userId] = person;
    saveSpace(space.spaceId, state);
    remember(space.spaceId, space.userId);
    return { agentId: person.agentId, projectId: project.id, created };
  };

  /** Clock: weekly digests and late release nudges, as targeted events. */
  const tick = async (now = Date.now()): Promise<number> => {
    const sources = host.services.get(AGENT_EVENT_SOURCES);
    if (!sources || !enabled) return 0;
    let published = 0;
    for (const { spaceId, userId } of loadIndex()) {
      try {
        const state = loadSpace(spaceId);
        const person = state.people[userId];
        if (!person?.agentId) continue;
        const folder = await folderOf(spaceId, person);
        const every = digestEveryOf(folder ? readStartFile(folder, "profile/tuning.md") : undefined);
        const unseen = unseenNews(person);
        const target = { agentId: person.agentId, triggerId: START_TRIGGER_ID };
        const week = weeklyDue({ now, timeZone: person.timeZone, every, lastWeek: person.lastWeek, createdAt: person.createdAt });
        if (week !== undefined) {
          person.lastWeek = week;
          person.digests += 1;
          const chats = await chatsThisWeek(spaceId, person, now);
          sources.publish({
            source: START_EVENT_SOURCE, type: "weekly", spaceId, target,
            title: "Weekly digest",
            fields: {
              chats: String(chats),
              newsUnseen: String(unseen.length),
              newsIds: unseen.slice(0, 5).map((n) => n.key).join(", "),
              tune: tuneDue(person.digests) ? "yes" : "no",
              digest: every === 0 ? "off" : `every-${every}`,
            },
          });
          published += 1;
        }
        // News the modal showed days ago and the person still has not opened.
        // One for a single kind of device may never have been offered to them.
        const stale = unseen.filter((item) => {
          if (item.device) return false;
          const shown = person.newsShownAt?.[item.key];
          return shown !== undefined && now - shown >= RELEASE_GRACE_MS && !person.releaseWoken?.includes(item.key);
        });
        if (stale.length) {
          person.releaseWoken = [...(person.releaseWoken ?? []), ...stale.map((n) => n.key)].slice(-200);
          sources.publish({
            source: START_EVENT_SOURCE, type: "release", spaceId, target,
            title: "New features",
            fields: { newsUnseen: String(stale.length), newsIds: stale.slice(0, 5).map((n) => n.key).join(", ") },
          });
          published += 1;
        }
        if (folder) syncFiles(person, folder);
        saveSpace(spaceId, state);
      } catch { /* keep the clock going for everyone else */ }
    }
    return published;
  };

  /** The person's chats touched this week, Start's own runs excluded. */
  const chatsThisWeek = async (spaceId: string, person: PersonState, now: number): Promise<number> => {
    const ctx = host.personSpaceContext?.(person.userId, spaceId);
    const sessions = ctx ? host.forSpace(ctx).sessions : undefined;
    if (!sessions?.summaries) return 0;
    try {
      const page = await sessions.summaries({ limit: 200 });
      return page.sessions.filter((s) => (s.updatedAt ?? 0) >= now - WEEK_MS && s.projectId !== person.projectId).length;
    } catch {
      return 0;
    }
  };

  const routes = async (rc: RouteRequest): Promise<boolean> => {
    if (!rc.path.startsWith("/api/start/")) return false;
    const reply = (status: number, body: unknown) => { rc.json(status, body as JsonObject); return true; };
    try {
      if (!isPerson(rc.space)) return reply(403, { error: "forbidden", message: "Start belongs to a person." });
      if (rc.path === "/api/start/ensure" && rc.method === "POST") {
        return reply(200, await ensure(rc.space, await rc.body()));
      }
      const state = loadSpace(rc.space.spaceId);
      const person = state.people[rc.space.userId];
      if (rc.path === "/api/start/news" && rc.method === "GET") {
        const locale = validLocale(rc.url.searchParams.get("locale") ?? person?.locale);
        const items = newsItems(registry.list(), locale, new Set(person?.newsSeen ?? []));
        if (person) {
          // Remember when the modal first showed each unseen item: a late
          // release nudge waits RELEASE_GRACE_MS after that.
          const shown = person.newsShownAt ?? {};
          let changed = false;
          for (const item of items) if (!item.seen && shown[item.key] === undefined) { shown[item.key] = Date.now(); changed = true; }
          if (changed) { person.newsShownAt = shown; saveSpace(rc.space.spaceId, state); }
        }
        return reply(200, {
          items, agentId: person?.agentId ?? null, declined: person?.declined === true, metAt: person?.createdAt ?? null,
        });
      }
      if (rc.path === "/api/start/news/seen" && rc.method === "POST") {
        const body = await rc.body();
        const known = new Set(newsItems(registry.list(), "en", new Set()).map((n) => n.key));
        const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string" && known.has(k)) : [];
        if (!person) return reply(200, { ok: true, seen: keys.length });
        person.newsSeen = [...new Set([...person.newsSeen, ...keys])].slice(-500);
        saveSpace(rc.space.spaceId, state);
        return reply(200, { ok: true, seen: keys.length });
      }
      return reply(404, { error: "not-found", message: "unknown Start route" });
    } catch (error) {
      const e = error as { status?: number; code?: string; message?: string };
      return reply(e.status ?? 500, { error: e.code ?? "internal", message: e.message ?? "Start failed" });
    }
  };

  return {
    remoteAccess: localOnlyRemoteAccess([START_PACKAGE_ID]),
    routes: async (rc) => (enabled ? routes(rc) : false),
    onEnable() {
      if (enabled) return;
      enabled = true;
      const sources = host.services.get(AGENT_EVENT_SOURCES);
      if (sources) {
        disposables.push(sources.register({
          id: START_EVENT_SOURCE,
          label: "Start",
          types: [
            { id: "weekly", label: "Weekly digest" },
            { id: "release", label: "New features nobody opened yet" },
          ],
          fields: [
            { id: "chats", label: "Chats this week" },
            { id: "newsUnseen", label: "Unseen news" },
            { id: "tune", label: "Self-tuning due" },
          ],
        }));
      }
      const removal = host.services.get(SERVER_ACCOUNT_REMOVAL_BUS);
      if (removal) {
        disposables.push(removal.subscribe(({ userId }) => {
          const index = loadIndex();
          for (const entry of index.filter((e) => e.userId === userId)) {
            const state = loadSpace(entry.spaceId);
            delete state.people[userId];
            saveSpace(entry.spaceId, state);
          }
          atomicWriteSync(indexFile(), JSON.stringify(index.filter((e) => e.userId !== userId)));
        }));
      }
      clock = setInterval(() => { void tick(); }, CLOCK_MS);
      clock.unref?.();
    },
    async onDisable() {
      enabled = false;
      if (clock) clearInterval(clock);
      clock = null;
      for (const d of disposables.splice(0).toReversed()) await d.dispose();
    },
    tick,
  };
}

export { newsKey };
