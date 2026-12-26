// The session of a light check that found nothing is deleted, which cannot be
// undone: only when its run and its own log both say nothing else is in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionDeleteOptions, SessionEvent, SessionProjection } from "@polyth/contracts";
import { deleteLightSession, leavesNothing } from "../src/agentArchive.ts";
import { AGENT_SESSION_PURPOSE } from "../src/agentSession.ts";
import type { ScheduleRunRecord, ScheduleTask } from "../src/index.ts";
import { runRecords } from "../src/runEntries.ts";

const START = Date.UTC(2026, 11, 26, 19, 46);
const quiet = (over: Partial<ScheduleRunRecord> = {}): ScheduleRunRecord => ({
  runId: "r1", sessionId: "s1", startedAt: START, finishedAt: START + 1_000, status: "ok", trigger: "heartbeat", light: true, signal: "quiet", ...over,
});
const agent = (run: ScheduleRunRecord, over: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "a1", projectId: "p", prompt: "Watch.", target: { mode: "dedicated-session" }, lastSessionId: "rolling", history: [run], ...over,
} as ScheduleTask);
const event = (seq: number, type: string, data: Record<string, unknown> = {}) => ({ id: `e${seq}`, seq, sessionId: "s1", type, data, time: START }) as unknown as SessionEvent;
const log = () => [
  event(1, "session/created"), event(2, "schedule/run-started", { taskId: "a1", runId: "r1" }),
  event(3, "user/message", { text: "charter" }), event(4, "turn/stopped"),
];

function session(over: { projection?: Partial<SessionProjection>; events?: SessionEvent[]; others?: Partial<SessionProjection>[]; queued?: unknown[]; fail?: () => unknown } = {}) {
  const projection = {
    id: "s1", projectId: "p", purpose: AGENT_SESSION_PURPOSE, status: "idle", createdAt: START + 1, updatedAt: START + 900, ...over.projection,
  } as SessionProjection;
  const deleted: Array<[string, SessionDeleteOptions | undefined]> = [];
  let asked = 0;
  const service = {
    events: async () => over.events ?? log(),
    queueList: async () => over.queued ?? [],
    snapshot: async () => projection,
    list: async () => [projection, ...(over.others ?? [])],
    delete: async (id: string, options?: SessionDeleteOptions) => {
      asked += 1;
      const error = over.fail?.();
      if (error) throw error;
      deleted.push([id, options]);
    },
  };
  const remove = (run = quiet(), task = agent(run)) => deleteLightSession(task, run, async () => projection, async () => service as never);
  return { deleted, remove, service, asked: () => asked };
}

test("a quiet light check's own session is deleted, unless it changed since it was looked at", async () => {
  const kit = session();
  assert.equal(await kit.remove(), true);
  assert.deepEqual(kit.deleted, [["s1", { expectedLastEventSeq: 4, expectedUpdatedAt: START + 900 }]]);

  let conflicts = 1;
  const moved = session({ fail: () => (conflicts-- > 0 ? Object.assign(new Error("changed"), { code: "conflict" }) : undefined) });
  assert.equal(await moved.remove(), true, "looked at again");
  assert.equal(moved.asked(), 2);
  const always = session({ fail: () => Object.assign(new Error("changed"), { code: "conflict" }) });
  await assert.rejects(always.remove(), /changed/);
  assert.equal(always.asked(), 3);
  const refused = session({ fail: () => new Error("no") });
  await assert.rejects(refused.remove(), /no/);
  assert.equal(refused.asked(), 1);
});

test("a run that is anything but a quiet light check of its own keeps its session", async () => {
  const kept: Record<string, Partial<ScheduleRunRecord>> = {
    "not light": { light: undefined }, "not a beat": { trigger: "schedule" }, news: { signal: "update" }, alert: { signal: "alert" }, "no signal": { signal: undefined },
    failed: { status: "failed" }, running: { status: "running" }, stopped: { stopped: true }, "late report": { lateReport: "watch" },
    "asked again": { repeat: { of: "r0", signal: "update" } as ScheduleRunRecord["repeat"] }, needs: { needs: [{ text: "Which?" }] as ScheduleRunRecord["needs"] },
    "the person's words": { input: "Look" }, steered: { steered: true }, "their request": { carried: [{ id: "n", text: "Check", at: 1, by: "user" }] },
    continued: { continued: true }, "no session": { sessionId: undefined },
  };
  for (const [name, over] of Object.entries(kept)) {
    const kit = session();
    assert.equal(await kit.remove(quiet(over)), false, name);
    assert.deepEqual(kit.deleted, [], name);
  }
  const run = quiet();
  assert.equal(leavesNothing(agent(run), run), true);
  assert.equal(leavesNothing(agent(run, { lastSessionId: "s1" }), run), false, "the ongoing conversation");
  assert.equal(leavesNothing(agent(run, { target: { mode: "existing-session", sessionId: "s1" } }), run), false, "a chosen chat");
  assert.equal(leavesNothing(agent(run, { history: [run, quiet({ runId: "r0" })] }), run), false, "another run is in it");
});

test("a session that holds anything else, or is not surely this run's, is kept", async () => {
  const kept: Record<string, Parameters<typeof session>[0]> = {
    "older than the run": { projection: { createdAt: START - 1 } }, "of unknown age": { projection: { createdAt: undefined } },
    "another project": { projection: { projectId: "q" } }, "a person's chat": { projection: { purpose: undefined } },
    working: { projection: { status: "working" } }, pinned: { projection: { pinned: { position: 1 } } }, queued: { queued: [{}] }, draft: { projection: { draft: "Hm" } },
    "a child": { projection: { parentId: "s0" } }, "files of its own": { projection: { worktreePath: "/w" } },
    "has a child": { others: [{ id: "s2", parentId: "s1" }] }, "has a fork": { others: [{ id: "s2", forkOf: "s1" }] },
    "another agent's": { events: [event(1, "schedule/run-started", { taskId: "a2", runId: "r1" })] },
    "another run's": { events: [event(1, "schedule/run-started", { taskId: "a1", runId: "r0" })] },
    "two runs'": { events: [...log(), event(5, "schedule/run-started", { taskId: "a1", runId: "r2" })] },
    "the person wrote": { events: [...log(), event(5, "user/message", { text: "And?" })] },
    "written before the run": { events: [event(0, "user/message", { text: "Hi" }), ...log()] },
  };
  for (const [name, over] of Object.entries(kept)) {
    const kit = session(over);
    assert.equal(await kit.remove(), false, name);
    assert.deepEqual(kit.deleted, [], name);
  }
  const resumed = session({ events: [...log(), event(5, "user/message", { text: "go on", hiddenUserMessage: true })] });
  assert.equal(await resumed.remove(), true, "Polyth's own words are not the person's");
});

test("without a way to delete, the session is not touched", async () => {
  const kit = session();
  Object.assign(kit.service, { delete: undefined });
  assert.equal(await kit.remove(), false);
});

test("a quiet run stands in the journal as a plain line that names no conversation", () => {
  const [entry, ...others] = runRecords(quiet({ sessionId: undefined }));
  assert.deepEqual([entry!.kind, others.length], ["quiet", 0]);
  assert.deepEqual(entry!.data, { runId: "r1", startedAt: START, endedAt: START + 1_000, trigger: "heartbeat" });
});
