// The project's agents on its status mark: each agent counts once, under the
// state its navigator row shows; a quiet check counts nothing.
import test from "node:test";
import assert from "node:assert/strict";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { agentProjectStatus, withAgentMatters } from "../widgets/agentProjectStatus.ts";

const now = Date.now();
const HOUR = 60 * 60_000;
const run = (over: Partial<ScheduleRunDto> & { runId: string; ago: number }): ScheduleRunDto => {
  const { ago, ...rest } = over;
  return { startedAt: now - ago, finishedAt: now - ago + 60_000, status: "ok", trigger: "schedule", sessionId: `ses-${over.runId}`, ...rest };
};
let next = 0;
const agent = (over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id: `agent-${next += 1}`, projectId: "p1", title: "Agent", prompt: "x", kind: "cron",
  cadence: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" },
  enabled: true, createdAt: 1, updatedAt: 1, runs: 1, lastRunAt: now - HOUR,
  target: { mode: "dedicated-session" }, seenAt: now - 5 * HOUR, history: [], ...over,
} as ScheduleTaskDto);
const running = (extra: Partial<ScheduleRunDto> = {}) => run({ runId: `run-${next += 1}`, ago: 1000, status: "running", finishedAt: undefined, ...extra });

test("working, waiting, stopped, alert and unread agents each count once in their project", () => {
  const status = agentProjectStatus([
    agent({ history: [running()] }),
    agent({ history: [running({ waiting: [{ requestId: "q", kind: "question", title: "?", since: now }] })] }),
    agent({ history: [running({ waiting: [{ requestId: "p", kind: "permission", title: "ok?", since: now }, { requestId: "q", kind: "question", title: "?", since: now }] })] }),
    agent({ tripped: { reason: "failures", message: "three failures", at: now } }),
    agent({ history: [run({ runId: "a", ago: HOUR, signal: "alert", summary: "broken" })] }),
    agent({ history: [run({ runId: "u", ago: HOUR, signal: "update", summary: "done" })] }),
    agent({ projectId: "p2", history: [run({ runId: "u2", ago: HOUR, summary: "done" })] }),
  ]);
  assert.deepEqual(status.get("p1"), { working: 1, permissions: 1, questions: 1, failed: 2, results: 1 });
  assert.deepEqual(status.get("p2"), { working: 0, permissions: 0, questions: 0, failed: 0, results: 1 });
});

test("quiet checks, read reports, paused agents and scheduled messages add nothing", () => {
  const status = agentProjectStatus([
    agent({ history: [run({ runId: "q1", ago: HOUR, trigger: "heartbeat", signal: "quiet" })] }),
    agent({ history: [run({ runId: "old", ago: 10 * HOUR, summary: "seen" })] }),
    agent({ enabled: false, runs: 3 }),
    agent({ target: { mode: "existing-session" }, sessionId: "chat", history: [running()] } as Partial<ScheduleTaskDto>),
  ]);
  assert.equal(status.size, 0);
});

test("an agent's matters are counted by what their chats do, beside the agents themselves", () => {
  const chat = (id: string, over: Record<string, unknown>) => ({ id, projectId: "p1", title: id, status: "idle", purpose: "agents.matter", ...over }) as never;
  const agents = new Map([["p1", { working: 1, permissions: 0, questions: 0, failed: 0, results: 2 }]]);
  const status = withAgentMatters(agents, [
    chat("asks", { status: "waiting", attention: { questions: 1, permissions: 0 } }),
    chat("allow", { status: "waiting", attention: { questions: 0, permissions: 1 } }),
    chat("works", { status: "working" }),
    chat("broke", { status: "failed" }),
    chat("rests", {}),
    chat("put away", { status: "archived", attention: { questions: 1, permissions: 0 } }),
    chat("a run", { purpose: "agents.run", status: "working" }),
    chat("elsewhere", { projectId: "p2", status: "working" }),
  ]);
  assert.deepEqual(status.get("p1"), { working: 2, permissions: 1, questions: 1, failed: 1, results: 2 });
  assert.deepEqual(status.get("p2"), { working: 1, permissions: 0, questions: 0, failed: 0, results: 0 });
  assert.equal(agents.get("p1")!.working, 1);
});
