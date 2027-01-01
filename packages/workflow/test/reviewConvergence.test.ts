import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, WorkflowRunDto } from "@polyth/contracts";
import {
  createWorkflowService,
  type RunNodeFn,
  type WorkflowReviewSettled,
  type WorkflowService,
} from "../src/index.ts";

import { after } from "node:test";
import { rmSync } from "node:fs";

const tempDirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(prefix);
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BLOCKER = "- [blocker] src/cache.ts:12 — the cache key ignores the tenant; key it by tenant id";
const DISPUTE = "Disputed: cache key tenant — the key is already tenant-scoped upstream";

function setup(
  reports: Record<string, string[] | ((round: number) => string)>,
  decisionTimeoutMs?: number,
  /** The file another service left behind, as after a restart. */
  restarted?: string,
  gates = ["review"],
) {
  const events: Array<{ type: string; data: JsonObject }> = [];
  const settled: WorkflowReviewSettled[] = [];
  const calls: Array<{ id: string; round: number; prompt: string }> = [];
  const runNode: RunNodeFn = async (context) => {
    const round = context.round ?? 1;
    calls.push({ id: context.node.id, round, prompt: context.prompt });
    const script = reports[context.node.id];
    const output = typeof script === "function" ? script(round) : script?.[round - 1] ?? `${context.node.id} ok (round ${round})`;
    return { sessionId: `s-${context.node.id}`, output };
  };
  let clock = 1_000;
  const file = restarted ?? join(tempDir(join(tmpdir(), "polyth-workflow-convergence-")), "workflows.json");
  const wakes: string[] = [];
  const service = createWorkflowService({
    file,
    append: async (_sessionId, type, data) => { events.push({ type, data }); },
    runNode,
    now: () => clock++,
    onReviewSettled: (event) => settled.push(event),
    onRunAttention: (event) => wakes.push(event.text),
    ...(decisionTimeoutMs !== undefined ? { decisionTimeoutMs } : {}),
  });
  const workflow = service.create({
    projectId: "p", name: "Build + Review",
    nodes: [
      { id: "builder", role: "Builder", prompt: "Build", kind: "worker" },
      ...gates.map((id) => ({ id, role: id === "review" ? "Reviewer" : id, prompt: "Review", kind: "review" as const })),
    ],
    edges: gates.map((id) => ({ id: `e-${id}`, source: "builder", target: id })),
  });
  return { service, workflow, events, settled, calls, wakes, file };
}

async function settle(service: WorkflowService, id: string): Promise<WorkflowRunDto> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const run = service.getRun(id);
    if (run && run.status !== "running") return run;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("workflow run did not settle");
}
async function held(service: WorkflowService, id: string, expectedRound?: number): Promise<WorkflowRunDto> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const run = service.getRun(id);
    const review = run?.nodes.find((node) => node.id === "review");
    if (review?.needsDecision && (expectedRound === undefined || review.round === expectedRound)) return run!;
    if (run && run.status !== "running") throw new Error("run settled without holding the review");
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("workflow run was never held for a decision");
}
const ids = (calls: Array<{ id: string; round: number }>) => calls.map((call) => `${call.id}@${call.round}`);
const reviewOf = (run: WorkflowRunDto) => run.nodes.find((node) => node.id === "review")!;

test("a clean report approves on the first round with one notification and no rework", async () => {
  const h = setup({ review: ["No findings.\n\nVerdict: approved"] });
  const run = await settle(h.service, (await h.service.start(h.workflow.id, "parent", "Task")).id);
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1"]);
  assert.equal(reviewOf(run).verdict, "approved");
  assert.equal(h.settled.length, 1);
  assert.deepEqual(h.settled.map((event) => [event.outcome, event.rounds, event.parentSessionId]), [["approved", 1, "parent"]]);
});

test("notes alone approve early even when the verdict line asks for changes", async () => {
  const h = setup({ review: ["- [note] src/a.ts:3 — consider a clearer name\n- [minor] README.md — typo\n\nVerdict: changes requested"] });
  const run = await settle(h.service, (await h.service.start(h.workflow.id, "parent", "Task")).id);
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1"], "notes never send work back");
  const review = reviewOf(run);
  assert.equal(review.verdict, "approved");
  assert.deepEqual(review.findings?.map((finding) => [finding.severity, finding.path, finding.line]), [["note", "src/a.ts", 3], ["note", "README.md", undefined]]);
  assert.equal(h.settled.length, 1);
});

test("a blocker requests changes even when the verdict line approves", async () => {
  const h = setup({ review: [`${BLOCKER}\n\nVerdict: approved`, "No findings.\n\nVerdict: approved"] });
  const run = await settle(h.service, (await h.service.start(h.workflow.id, "parent", "Task")).id);
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1", "builder@2", "review@2"]);
  assert.match(h.calls[2]!.prompt, /Disputed: <finding in a few words>/, "the builder is told how to state a disagreement");
  assert.equal(reviewOf(run).verdict, "approved");
  assert.deepEqual(h.settled.map((event) => [event.outcome, event.rounds]), [["approved", 2]]);
});

test("a persistent blocker holds the run with the builder's reply, and accepting continues", async () => {
  const h = setup({ review: () => `${BLOCKER}\n\nVerdict: changes requested`, builder: (round) => round > 1 ? `Left it.\n\n${DISPUTE}` : "Built." });
  const started = await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 2 }, undefined, "alice");
  const parked = await held(h.service, started.id);
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1", "builder@2", "review@2", "builder@3", "review@3"]);
  const request = reviewOf(parked).needsDecision!;
  assert.equal(request.canAnotherRound, true);
  assert.deepEqual(request.items, [{
    finding: { severity: "blocker", path: "src/cache.ts", line: 12, message: "the cache key ignores the tenant; key it by tenant id" },
    reply: "the key is already tenant-scoped upstream",
  }]);
  assert.deepEqual(h.settled.map((event) => event.outcome), ["needs-decision"], "the person is asked exactly once");
  assert.equal(parked.status, "running");

  await assert.rejects(h.service.decide(started.id, { nodeId: "review", action: "accept" }, "bob"), /only the person who started/);
  await assert.rejects(h.service.decide(started.id, { nodeId: "review", action: "nope" as never }, "alice"), /action/);
  const accepted = await h.service.decide(started.id, { nodeId: "review", action: "accept", clientOperationId: "op-1" }, "alice");
  assert.equal(reviewOf(accepted).decision, "accepted");
  const run = await settle(h.service, started.id);
  assert.equal(run.status, "done");
  assert.equal(reviewOf(run).verdict, "changes-requested", "the review keeps its verdict");
  assert.equal(reviewOf(run).decision, "accepted");
  assert.equal(reviewOf(run).needsDecision, undefined);
  assert.deepEqual(ids(h.calls).length, 6, "accepting starts no further round");
  assert.match(String(h.events.at(-1)?.data.text), /the person accepted the work as it is/);
  assert.deepEqual(h.settled.map((event) => event.outcome), ["needs-decision"], "no approval notice for work nobody approved");
  // Repeating the decision is not an error and changes nothing.
  assert.equal(reviewOf(await h.service.decide(started.id, { nodeId: "review", action: "accept", clientOperationId: "op-1" }, "alice")).decision, "accepted");
  assert.equal(reviewOf(await h.service.decide(started.id, { nodeId: "review", action: "accept" }, "alice")).decision, "accepted");
  await assert.rejects(h.service.decide(started.id, { nodeId: "review", action: "another-round" }, "alice"), /not waiting/);
});

test("another round runs once more with the person's note and finishes when the review approves", async () => {
  const h = setup({ review: (round) => round >= 4 ? "No findings.\n\nVerdict: approved" : `${BLOCKER}\n\nVerdict: changes requested` });
  const started = await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 2 }, undefined, "alice");
  await held(h.service, started.id);
  await h.service.decide(started.id, { nodeId: "review", action: "another-round", note: "Scope the key by tenant id, nothing else." }, "alice");
  const run = await settle(h.service, started.id);
  assert.deepEqual(ids(h.calls).slice(6), ["builder@4", "review@4"]);
  assert.match(h.calls[6]!.prompt, /# Guidance from the person[\s\S]*Scope the key by tenant id/);
  assert.doesNotMatch(h.calls[7]!.prompt, /Guidance from the person/, "only the executors receive the note");
  assert.equal(reviewOf(run).verdict, "approved");
  assert.equal(reviewOf(run).decision, undefined);
  assert.deepEqual(h.settled.map((event) => [event.outcome, event.rounds]), [["needs-decision", 3], ["approved", 4]]);
});

test("a person can grant at most two extra rounds, then only accepting is offered", async () => {
  const h = setup({ review: () => `${BLOCKER}\n\nVerdict: changes requested` });
  const started = await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 1 }, undefined, "alice");
  let parked = await held(h.service, started.id, 2);
  assert.equal(reviewOf(parked).needsDecision?.canAnotherRound, true);
  assert.equal(reviewOf(parked).roundLimit, 2);
  await h.service.decide(started.id, { nodeId: "review", action: "another-round" }, "alice");
  parked = await held(h.service, started.id, 3);
  assert.equal(reviewOf(parked).roundLimit, 3);
  await h.service.decide(started.id, { nodeId: "review", action: "another-round" }, "alice");
  parked = await held(h.service, started.id, 4);
  assert.equal(reviewOf(parked).needsDecision?.canAnotherRound, false);
  await assert.rejects(h.service.decide(started.id, { nodeId: "review", action: "another-round" }, "alice"), /no more extra rounds/);
  await h.service.decide(started.id, { nodeId: "review", action: "accept" }, "alice");
  const run = await settle(h.service, started.id);
  assert.equal(run.status, "done");
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1", "builder@2", "review@2", "builder@3", "review@3", "builder@4", "review@4"]);
});

test("a held review moves on at its deadline and records that nobody decided", async () => {
  const h = setup({ review: () => `${BLOCKER}\n\nVerdict: changes requested` }, 15);
  const run = await settle(h.service, (await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 1 }, undefined, "alice")).id);
  assert.equal(run.status, "done");
  assert.equal(reviewOf(run).decision, "timed-out");
  assert.equal(reviewOf(run).needsDecision, undefined);
  assert.equal(reviewOf(run).verdict, "changes-requested");
  assert.match(String(h.events.at(-1)?.data.text), /still requested changes after the allowed rework rounds; the result below is not approved/);
});

test("a review held for a person waits on after a restart, asks nobody twice and continues on accept", async () => {
  const reports = { review: () => `${BLOCKER}\n\nVerdict: changes requested`, builder: () => DISPUTE };
  const before = setup(reports);
  const started = await before.service.start(before.workflow.id, "parent", "Task", { reviewRounds: 1 }, undefined, "alice");
  const parked = await held(before.service, started.id);

  const after = setup(reports, undefined, before.file);
  // The answer may be the very request that starts the service again.
  await assert.rejects(after.service.decide(started.id, { nodeId: "review", action: "accept" }, "bob"), /only the person who started/);
  const standing = after.service.getRun(started.id)!;
  assert.equal(standing.status, "running");
  assert.deepEqual(reviewOf(standing).needsDecision, reviewOf(parked).needsDecision);
  const accepted = await after.service.decide(started.id, { nodeId: "review", action: "accept" }, "alice");
  assert.equal(reviewOf(accepted).decision, "accepted");
  const run = await settle(after.service, started.id);
  assert.equal(run.status, "done");
  assert.equal(run.interrupted, undefined);
  assert.deepEqual(after.calls, [], "no unit runs again");
  assert.deepEqual(after.settled, [], "the person was asked before the restart");
  assert.equal(after.events.filter((event) => event.type === "workflow/node-progress").length, 1, "only the decision is news to the chat");
  assert.equal(after.events.filter((event) => event.type === "workflow/run-completed").length, 1);
});

test("rounds granted before a restart stay counted, and the next one takes the person's note", async () => {
  const reports = { review: () => `${BLOCKER}\n\nVerdict: changes requested` };
  const before = setup(reports);
  const started = await before.service.start(before.workflow.id, "parent", "Task", { reviewRounds: 1 }, { wake: true });
  await held(before.service, started.id, 2);
  await before.service.decide(started.id, { nodeId: "review", action: "another-round" });
  await held(before.service, started.id, 3);
  assert.equal(before.wakes.length, 2);

  const after = setup(reports, undefined, before.file);
  await after.service.decide(started.id, { nodeId: "review", action: "another-round", note: "Key it by tenant." });
  const last = await held(after.service, started.id, 4);
  assert.deepEqual(ids(after.calls), ["builder@4", "review@4"]);
  assert.match(after.calls[0]!.prompt, /Key it by tenant\./);
  assert.equal(reviewOf(last).needsDecision?.canAnotherRound, false, "two extra rounds at most, over both processes");
  assert.match(after.wakes[0]!, /\(run [^)]+\): still waits after a server restart: review unit review/);
  assert.doesNotMatch(after.wakes[1]!, /restart/);
  await after.service.decide(started.id, { nodeId: "review", action: "accept" });
  assert.equal((await settle(after.service, started.id)).status, "done");
});

test("a round granted while another review of the stage still waits outlives a restart with its note", async () => {
  const blocked = () => `${BLOCKER}\n\nVerdict: changes requested`;
  const gates = ["review", "audit"];
  const reports = { review: blocked, audit: (round: number) => round < 3 ? blocked() : "Verdict: approved" };
  const before = setup(reports, undefined, undefined, gates);
  const started = await before.service.start(before.workflow.id, "parent", "Task", { reviewRounds: 1 }, { wake: true });
  const waiting = (service: WorkflowService) => service.getRun(started.id)!.nodes.filter((node) => node.needsDecision).map((node) => node.id);
  for (let attempt = 0; attempt < 400 && waiting(before.service).length < 2; attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(waiting(before.service), gates);
  await before.service.decide(started.id, { nodeId: "review", action: "another-round", note: "Key it by tenant." });

  const after = setup(reports, undefined, before.file, gates);
  // The one still open can be answered as soon as the run is back.
  await after.service.decide(started.id, { nodeId: "audit", action: "accept" });
  const asked = await held(after.service, started.id, 3);
  assert.deepEqual(ids(after.calls).sort(), ["audit@3", "builder@3", "review@3"], "the granted round runs, and nobody is asked for it again");
  assert.match(after.calls[0]!.prompt, /Key it by tenant\./);
  assert.equal(after.settled.length, 1, "the next question is the one after the granted round");
  assert.equal(reviewOf(asked).decisionNote, undefined, "a note is for one round");
  assert.equal(reviewOf(asked).needsDecision?.canAnotherRound, true);
  await after.service.decide(started.id, { nodeId: "review", action: "another-round" });
  await held(after.service, started.id, 4);
  assert.doesNotMatch(after.calls.find((call) => call.id === "builder" && call.round === 4)!.prompt, /Key it by tenant\./);
  await after.service.decide(started.id, { nodeId: "review", action: "accept" });
  assert.equal((await settle(after.service, started.id)).status, "done");
});

test("a run continued after a restart can be stopped, and a unit in flight still fences the run", async () => {
  const reports = { review: () => `${BLOCKER}\n\nVerdict: changes requested` };
  const before = setup(reports);
  const started = await before.service.start(before.workflow.id, "parent", "Task", { reviewRounds: 1 });
  await held(before.service, started.id);
  const state = JSON.parse(readFileSync(before.file, "utf8")) as { runs: WorkflowRunDto[] };

  const after = setup(reports, undefined, before.file);
  const stopped = await after.service.stop(started.id);
  assert.equal(stopped.status, "stopped");
  assert.equal(reviewOf(stopped).decision, undefined);

  state.runs[0]!.nodes.find((node) => node.id === "builder")!.status = "running";
  writeFileSync(before.file, JSON.stringify(state));
  const fenced = setup(reports, undefined, before.file).service.getRun(started.id)!;
  assert.equal(fenced.status, "stopped");
  assert.equal(fenced.interrupted, true);
  assert.equal(reviewOf(fenced).needsDecision, undefined);
});

test("stopping a held run releases the hold without a decision", async () => {
  const h = setup({ review: () => `${BLOCKER}\n\nVerdict: changes requested` });
  const started = await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 1 }, undefined, "alice");
  await held(h.service, started.id);
  const stopped = await h.service.stop(started.id);
  assert.equal(stopped.status, "stopped");
  await assert.rejects(h.service.decide(started.id, { nodeId: "review", action: "accept" }, "alice"), /not waiting/);
});

test("zero review rounds never hold a run", async () => {
  const h = setup({ review: () => `${BLOCKER}\n\nVerdict: changes requested` });
  const run = await settle(h.service, (await h.service.start(h.workflow.id, "parent", "Task", { reviewRounds: 0 })).id);
  assert.deepEqual(ids(h.calls), ["builder@1", "review@1"]);
  assert.equal(run.status, "done");
});
