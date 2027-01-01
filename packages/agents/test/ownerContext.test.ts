import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessSelection, JsonObject, SessionEvent } from "@polyth/contracts";
import { RUNTIME_SYSTEM_PRINCIPAL_ID, SESSION_ATTENTION_SERVICE, TURN_CONTEXT, serverServiceKey, type TurnContextContributor } from "@polyth/plugins";
import type { ScheduleService } from "../src/index.ts";
import registerPackage from "../src/serverEntry.ts";

// A schedule's runs act as its owner: create/send go through the owner's own
// Space context, so the owner's private assistant account works and someone
// else's is refused by the same session facade a person would hit.
async function harness(t: { after(fn: () => void): void }, members: Record<string, string[]>, reply?: string) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-schedule-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { id: "prj", path: dir, name: "P", createdAt: 1, spaceId: "spc" };
  const logs = new Map<string, SessionEvent[]>();
  /** What a chat's projection says beside the usual. */
  const chats = new Map<string, JsonObject>();
  const contributors = new Set<TurnContextContributor>();
  const calls: Array<{ op: string; as: string; harness?: string; author?: string; via?: string }> = [];
  const append = (sessionId: string, type: string, data: JsonObject): SessionEvent => {
    const log = logs.get(sessionId) ?? [];
    logs.set(sessionId, log);
    const event = { id: `${sessionId}-${log.length + 1}`, seq: log.length + 1, sessionId, type, data, time: Date.now() } as unknown as SessionEvent;
    log.push(event);
    return event;
  };
  // The session facade for one context: the owner's private login is usable
  // only by that owner (as accountPermissions.ts enforces on the server).
  const sessionsFor = (ctx: { userId: string }) => {
    const check = (selection?: HarnessSelection) => {
      if (selection?.mode === "pinned" && selection.harnessId === "claude-ida" && ctx.userId !== "u-ida") {
        throw Object.assign(new Error("This assistant account belongs to someone else"), { code: "forbidden" });
      }
    };
    return {
      async create(input: { harness?: HarnessSelection }) {
        check(input.harness);
        const id = `ses${logs.size + 1}`;
        logs.set(id, []);
        calls.push({ op: "create", as: ctx.userId, ...(input.harness?.mode === "pinned" ? { harness: input.harness.harnessId } : {}) });
        return { id };
      },
      async snapshot(id: string) { return { id, projectId: "prj" }; },
      async send(sessionId: string, input: { harness?: HarnessSelection }, admission?: { author?: { userId: string; via?: string } }) {
        check(input.harness);
        calls.push({
          op: "send", as: ctx.userId,
          ...(admission?.author ? { author: admission.author.userId, ...(admission.author.via ? { via: admission.author.via } : {}) } : {}),
        });
        append(sessionId, "turn/started", {});
        if (reply) append(sessionId, "assistant/message", { text: reply });
        append(sessionId, "turn/stopped", { reason: "completed" });
        return { turnId: "t" };
      },
    };
  };
  const timerGuards = new Set<(timer: JsonObject) => string | undefined>();
  const services = new Map<string, unknown>([[TURN_CONTEXT.id, {
    register(contributor: TurnContextContributor) {
      contributors.add(contributor);
      return { dispose: () => { contributors.delete(contributor); } };
    },
  }], [serverServiceKey("wait.conditions").id, {
    guardTimers(guard: (timer: JsonObject) => string | undefined) {
      timerGuards.add(guard);
      return { dispose: () => { timerGuards.delete(guard); } };
    },
  }]]);
  const host = {
    pluginId: "agents",
    deployment: "local-trusted",
    storageDir: join(dir, "shared"),
    projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined },
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: RUNTIME_SYSTEM_PRINCIPAL_ID, storageDir: join(dir, spaceId) }),
    personSpaceContext: (userId: string, spaceId: string) => members[spaceId]?.includes(userId)
      ? { spaceId, userId, storageDir: join(dir, spaceId) }
      : undefined,
    spaceStorage: (ctx: { spaceId: string }) => ({
      root: join(dir, ctx.spaceId),
      packageDir: (id: string) => join(dir, ctx.spaceId, "packages", id),
      path: (relative: string) => join(dir, ctx.spaceId, relative),
    }),
    forSpace: (ctx: { userId: string }) => ({ projects: host.projects, sessions: sessionsFor(ctx) }),
    store: {
      projection: async (id: string) => logs.has(id) ? { id, projectId: "prj", status: "idle", title: "Agent session", ...chats.get(id) } : undefined,
      events: async (id: string, afterSeq = 0) => (logs.get(id) ?? []).filter((event) => event.seq > afterSeq),
    },
    events: { append: async (id: string, type: string, data: JsonObject) => append(id, type, data) },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
    },
  };
  const pkg = registerPackage(host as never, { untoldCheckMs: 5 });
  await pkg.onEnable!();
  t.after(async () => { await pkg.onDisable!(); assert.equal(contributors.size + timerGuards.size, 0); });
  const agents = services.get(serverServiceKey<ScheduleService>("agents").id) as ScheduleService;
  const settled = async (id: string) => {
    for (let i = 0; i < 100 && agents.runsOf(id)[0]?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setImmediate(resolve));
  };
  /** The blocks a turn of this chat begins with. */
  const context = async (sessionId: string, spaceId = "spc") => (await Promise.all([...contributors].map((contribute) =>
    contribute({ space: { spaceId, userId: "u-ida", storageDir: join(dir, spaceId) }, sessionId, projectId: "prj", userId: "u-ida", worktreePath: undefined } as never)))).filter(Boolean).join("\n");
  /** What a chat's agent hears when it sets an hour's timer after `earlier` ones. */
  const timer = (sessionId: string, earlier: number[], spaceId = "spc") => [...timerGuards].map((guard) =>
    guard({ seconds: 3600, earlier, context: { sessionId, projectId: "prj", spaceId, actorUserId: "u-ida", cwd: dir } })).find(Boolean);
  return { agents, calls, settled, chats, context, timer, provide: (id: string, value: unknown) => services.set(id, value) };
}

const ida = { mode: "pinned", harnessId: "claude-ida" } as const;

test("the owner's words straight into an agent's conversation come with what it still waits for, and nobody else's do", async (t) => {
  const { agents, settled, context } = await harness(t, { spc: ["u-ida"] }, "Asks you: Create the January drafts? — Both | No\nReport: update — Drafts?");
  const create = (ownerUserId: string) => agents.create({ projectId: "prj", spaceId: "spc", ownerUserId, prompt: "Keep the invoices.", kind: "every", everyMinutes: 60, target: { mode: "dedicated-session" } });
  const agent = create("u-ida");
  await agents.runNow(agent.id);
  await settled(agent.id);
  const told = await context("ses1");
  assert.match(told, /^<polyth-agent-requests>\n[^]*\n- Create the January drafts\? \(since [\d-]+; what the user wrote now may answer it\)\n[^]*"Not resolved: <the same words>"[^]*\n<\/polyth-agent-requests>$/);
  assert.ok(Buffer.byteLength(told) <= 1_200, "it leaves room for the other blocks of the turn");
  assert.equal(await context("ses1", "elsewhere"), "");

  agents.setNeedDone(agent.id, agents.runsOf(agent.id)[0]!.runId, 0, true);
  assert.equal(await context("ses1"), "", "nothing waits any more");

  const others = create("u-bob");
  await agents.runNow(others.id);
  await settled(others.id);
  assert.equal(await context(agents.runsOf(others.id)[0]!.sessionId!), "", "someone else's agent keeps its requests to its owner");
});

test("a schedule pinned to its owner's private profile runs as the owner", async (t) => {
  const { agents, calls, settled } = await harness(t, { spc: ["u-ida", "u-bob"] });
  const agent = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", prompt: "Check the build.", kind: "every", everyMinutes: 60, harness: ida });
  await agents.runNow(agent.id);
  await settled(agent.id);
  assert.equal(agents.runsOf(agent.id)[0]!.status, "ok");
  assert.deepEqual(calls, [
    { op: "create", as: "u-ida", harness: "claude-ida" },
    { op: "send", as: "u-ida", author: "u-ida", via: "schedule" },
  ]);
});

test("a schedule pinned to someone else's private profile fails", async (t) => {
  const { agents, calls, settled } = await harness(t, { spc: ["u-ida", "u-bob"] });
  const agent = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-bob", prompt: "x", kind: "every", everyMinutes: 60, harness: ida });
  await agents.runNow(agent.id);
  await settled(agent.id);
  const run = agents.runsOf(agent.id)[0]!;
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /belongs to someone else/);
  assert.deepEqual(calls, []);
});

test("an owner who left the Space refuses the run with a recorded error; ownerless tasks keep the system context", async (t) => {
  const { agents, calls, settled } = await harness(t, { spc: ["u-bob"] });
  const departed = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", prompt: "x", kind: "every", everyMinutes: 60 });
  await agents.runNow(departed.id);
  await settled(departed.id);
  const run = agents.runsOf(departed.id)[0]!;
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /no longer a member of this Space/);
  assert.deepEqual(calls, [], "nothing was created or sent");

  const system = agents.create({ projectId: "prj", spaceId: "spc", prompt: "x", kind: "every", everyMinutes: 60 });
  await agents.runNow(system.id);
  await settled(system.id);
  assert.equal(agents.runsOf(system.id)[0]!.status, "ok");
  assert.deepEqual(calls, [{ op: "create", as: RUNTIME_SYSTEM_PRINCIPAL_ID }, { op: "send", as: RUNTIME_SYSTEM_PRINCIPAL_ID }]);
});

test("an alert reaches the agent's owner: the run's session has no owner of its own", async (t) => {
  const { agents, settled, provide } = await harness(t, { spc: ["u-ida"] }, "Disk is at 94%.\nReport: alert — disk / at 94%");
  const notified: Array<{ sessionId: string; input: unknown }> = [];
  provide(SESSION_ATTENTION_SERVICE.id, { waitingForPerson() {}, notify: (sessionId: string, input: unknown) => notified.push({ sessionId, input }) });
  const owned = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", title: "Night watch", prompt: "Watch the disk.", kind: "every", everyMinutes: 60 });
  await agents.runNow(owned.id);
  await settled(owned.id);
  const run = agents.runsOf(owned.id)[0]!;
  assert.equal(run.signal, "alert");
  assert.deepEqual(notified, [{
    sessionId: run.sessionId,
    input: { kind: "completed", statusText: "disk / at 94%", key: run.runId, title: "Night watch", recipient: { userId: "u-ida" } },
  }]);

  // An ownerless (system) agent names nobody; the host keeps whatever owner the session has.
  notified.length = 0;
  const system = agents.create({ projectId: "prj", spaceId: "spc", prompt: "Watch the disk.", kind: "every", everyMinutes: 60 });
  await agents.runNow(system.id);
  await settled(system.id);
  assert.equal(notified.length, 1);
  assert.equal((notified[0]!.input as { recipient?: unknown }).recipient, undefined);
});

test("an agent that ended its turn to wait is told of when nothing will wake it any more", async (t) => {
  const { agents, settled, chats, context, provide } = await harness(t, { spc: ["u-ida"] }, "Pushed. I will report once CI finishes.");
  const notified: string[] = [];
  provide(SESSION_ATTENTION_SERVICE.id, { waitingForPerson() {}, notify: (_sessionId: string, input: { statusText: string }) => notified.push(input.statusText) });
  const agent = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", title: "Release captain", prompt: "Ship it.", kind: "every", everyMinutes: 60, notify: "updates" });
  const checked = () => new Promise((resolve) => setTimeout(resolve, 40));
  chats.set("ses1", { waits: [{ id: "w1", kind: "ci", since: 1 }] });
  await agents.runNow(agent.id);
  await settled(agent.id);
  await checked();
  assert.deepEqual(notified, [], "its CI watch will wake it");
  assert.match(await context("ses1"), /^<polyth-agent-run>[^]*Report: quiet\|update\|alert/, "the turn that goes on is told what it owes");
  assert.equal(await context("ses1", "elsewhere"), "");
  assert.equal(await context("someone-elses"), "");

  chats.set("ses1", {});
  await agents.tick();
  await checked();
  assert.deepEqual(notified, ["Pushed. I will report once CI finishes."]);
  assert.equal(await context("ses1"), "", "nothing is owed any more");

  // Work the harness itself runs counts too, unless it was lost with its process.
  for (const [chat, told] of [
    [{ nativeBackgroundTasks: { tasks: [{ id: "b1" }] } }, false], [{ status: "working" }, false],
    [{ nativeBackgroundTasks: { tasks: [{ id: "b1" }], lost: { at: 1 } } }, true], [{ status: "idle" }, true],
  ] as Array<[JsonObject, boolean]>) {
    notified.length = 0;
    const other = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", prompt: "x", kind: "every", everyMinutes: 60, notify: "updates" });
    for (let id = 1; id <= 12; id += 1) chats.set(`ses${id}`, chat);
    await agents.runNow(other.id);
    await settled(other.id);
    await checked();
    assert.equal(notified.length, told ? 1 : 0, JSON.stringify(chat));
  }
});

test("only an agent's own conversation is sent to the agent's clock", async (t) => {
  const { agents, settled, timer } = await harness(t, { spc: ["u-ida"] }, "Nothing new.\nReport: quiet");
  const watch = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", title: "Release watch", prompt: "Watch the releases.", kind: "every", everyMinutes: 60 });
  await agents.runNow(watch.id);
  await settled(watch.id);
  const { sessionId } = agents.runsOf(watch.id)[0]!;
  assert.equal(timer(sessionId!, [3600]), undefined);
  assert.match(timer(sessionId!, [3600, 3600])!, /“Release watch”.*every 60 min/);
  assert.equal(timer(sessionId!, [3600, 3600], "elsewhere"), undefined);
  assert.equal(timer("someones-chat", [3600, 3600]), undefined);
  // The person's own chat a scheduled message is posted into keeps its timers.
  const note = agents.create({ projectId: "prj", spaceId: "spc", ownerUserId: "u-ida", prompt: "Say hello.", kind: "every", everyMinutes: 60, sessionId: "their-chat", target: { mode: "existing-session" } });
  assert.equal(agents.agentForSession("their-chat")?.agentId ?? note.id, note.id);
  assert.equal(timer("their-chat", [3600, 3600]), undefined);
});
