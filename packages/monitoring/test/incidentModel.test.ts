import test from "node:test";
import assert from "node:assert/strict";
import type { MonitoringHost, MonitoringIncident, MonitoringPolicy, MonitoringSnapshot } from "../src/contracts.ts";
import { cardStateOf, currentProblems, dayOf, newsOf, openSince } from "../widgets/incidentModel.ts";

const GiB = 1024 ** 3;
const host: MonitoringHost = { projectId: "p1", name: "Polyth", kind: "local", machineId: "local", supported: true, fileTailsAvailable: true,
  hostLogsAvailable: true, canEditPolicy: true, processesAvailable: true };
const policy: MonitoringPolicy = { revision: 1, agentAccess: { metrics: true, services: true, logs: true, processes: false }, serviceUnits: [],
  logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1, diskWarningPercent: 90 };
const disk = (mount: string, percent: number) => {
  const size = 100 * GiB; const used = size * percent / 100;
  return { mount, size, used, available: size - used };
};
const snapshot = (warnings: MonitoringSnapshot["warnings"], over: Partial<MonitoringSnapshot> = {}): MonitoringSnapshot => ({
  host, sampledAt: 0, warnings, services: [], servicesAvailable: true,
  metrics: { hostname: "watcher", platform: "linux", cpuCount: 4, load: [7.82, 7.82, 7.24], memoryTotal: 20 * GiB, memoryAvailable: 10 * GiB, uptimeSeconds: 1 },
  ...over,
});

test("currentProblems names every disk over the limit, fullest first", () => {
  const problems = currentProblems(snapshot(["disk"], { metrics: { ...snapshot([]).metrics, disks: [disk("/", 92), disk("/tmp", 96), disk("/var", 40)] } }), policy);
  assert.deepEqual(problems.map((problem) => problem.key), ["disk:/tmp", "disk:/"], "only the full disks, fullest first");
  assert.deepEqual(problems.map((problem) => problem.value), [96, 92]);
});

test("currentProblems marks a warning with no detail, a load, and a downed service", () => {
  assert.deepEqual(currentProblems(snapshot(["disk"], { metrics: { ...snapshot([]).metrics, disks: [disk("/", 20)] } }), policy).map((problem) => problem.key), ["disk"],
    "a disk warning with no disk over the limit still has a key");
  const load = currentProblems(snapshot(["load"]), undefined);
  assert.deepEqual(load.map((problem) => [problem.key, problem.value]), [["load", 7.82 / 4]], "the 5-minute load per CPU, with the default limit");
  const services = snapshot(["service"], { services: [{ unit: "nginx.service", state: "failed" }, { unit: "cron.service", state: "active" }] });
  assert.deepEqual(currentProblems(services, policy), [{ key: "service:nginx.service", kind: "service", subject: "nginx.service" }]);
});

test("newsOf is what came up after the chat was told, and nothing without a chat", () => {
  const current = currentProblems(snapshot(["load", "disk"], { metrics: { ...snapshot([]).metrics, disks: [disk("/", 95)] } }), policy);
  const incident: MonitoringIncident = { openedAt: 1, agent: { sessionId: "chat-9", projectId: "p1", projectName: "Polyth", status: "idle", startedAt: 1,
    told: { at: 1, keys: ["load"] } } };
  assert.deepEqual(newsOf(incident, current).map((problem) => problem.key), ["disk:/"]);
  assert.deepEqual(newsOf({ openedAt: 1 }, current), [], "no chat was told anything yet");
  assert.deepEqual(newsOf(null, current), []);
  assert.deepEqual(newsOf(incident, []), []);
});

test("cardStateOf picks the one state the card shows", () => {
  const agent = (status: "running" | "waiting" | "idle"): MonitoringIncident["agent"] => ({ sessionId: "chat-9", projectId: "p1", projectName: "Polyth", status,
    startedAt: 1, told: { at: 1, keys: ["load"] } });
  const news = [{ key: "disk:/", kind: "disk" as const, subject: "/", value: 95 }];
  assert.equal(cardStateOf(null, []), "none");
  assert.equal(cardStateOf({ openedAt: 1 }, news), "none", "no chat, even with new problems");
  assert.equal(cardStateOf({ openedAt: 1, agent: agent("running") }, news), "running", "working outranks news");
  assert.equal(cardStateOf({ openedAt: 1, agent: agent("waiting") }, news), "waiting");
  assert.equal(cardStateOf({ openedAt: 1, agent: agent("idle") }, []), "replied");
  assert.equal(cardStateOf({ openedAt: 1, agent: agent("idle") }, news), "news");
});

test("openSince is the earliest problem still open, ignoring cleared ones", () => {
  const incident: MonitoringIncident = { openedAt: 10, problems: [
    { key: "load", kind: "load", since: 200 },
    { key: "disk:/", kind: "disk", subject: "/", since: 100 },
    { key: "disk:/tmp", kind: "disk", subject: "/tmp", since: 50, clearedAt: 150 },
  ] };
  assert.equal(openSince(incident), 100);
  assert.equal(openSince({ openedAt: 10, problems: [{ key: "load", kind: "load", since: 50, clearedAt: 60 }] }), undefined, "all cleared");
  assert.equal(openSince({ openedAt: 10 }), undefined, "an incident without problems");
  assert.equal(openSince(null), undefined);
});

test("dayOf reads calendar days in the reader's own zone, across midnight", () => {
  const now = new Date(2026, 0, 15, 0, 30, 0, 0).getTime();
  assert.equal(dayOf(new Date(2026, 0, 15, 0, 10).getTime(), now), "today");
  assert.equal(dayOf(new Date(2026, 0, 14, 23, 50).getTime(), now), "yesterday");
  assert.equal(dayOf(new Date(2026, 0, 13, 12, 0).getTime(), now), "earlier");
  const noon = new Date(2026, 0, 15, 12, 0).getTime();
  assert.equal(dayOf(new Date(2026, 0, 15, 8, 0).getTime(), noon), "today");
  assert.equal(dayOf(new Date(2026, 0, 14, 8, 0).getTime(), noon), "yesterday");
  assert.equal(dayOf(noon, noon), "today", "the same moment is today");
});
