// Draft a reply: the pure prompt/parse helpers, and the real server route with a
// fake small model (validation, Space scoping, stale handling, no paid calls).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentRuntime, RouteRequest, SessionEvent, SessionProjection, SpaceContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { promptRoutes } from "../src/promptRoutes.ts";
import {
  buildCalloutDraftPrompt, CALLOUT_DRAFT_OUTPUT_MAX_CHARS, lastTurnTranscript, MAX_DRAFT_ITEMS,
  parseCalloutDraftRequest, sanitizeCalloutDraftReply, type CalloutDraftItem,
} from "../src/calloutDraft.ts";
import { CALLOUT_KINDS } from "../src/callouts.ts";

const scratch = resolve(import.meta.dirname, "../../../.scratch/session-assist");
const temporary = (t: { after(fn: () => void): void }) => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "draft-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): SessionEvent =>
  ({ id: `e${seq}`, sessionId: "s1", seq, time: seq, type, data, v: 1 }) as SessionEvent;

const turn = (text: string, asked = "Будь ласка, доведи це до кінця."): SessionEvent[] => [
  ev(1, "user/message", { text: asked }),
  ev(2, "assistant/message", { text }),
  ev(3, "turn/stopped", { reason: "completed" }),
];

const ITEMS: CalloutDraftItem[] = [
  { kind: "decision", quote: "Should I also delete the old route?" },
  { kind: "failed-check", quote: "The typecheck failed in `packages/harness-runtime`." },
  { kind: "credential", quote: "Set the `STRIPE_API_KEY` secret before the webhook works." },
];

test("the prompt covers every kind, the language rule, the secret rule and the turn", () => {
  const transcript = "User: Будь ласка, доведи це до кінця.\n\nAssistant: 3 tests failed.";
  const prompt = buildCalloutDraftPrompt(transcript, CALLOUT_KINDS.map((kind) => ({ kind, quote: `Quote for ${kind}.` })));
  for (const kind of CALLOUT_KINDS) {
    assert.match(prompt, new RegExp(`- ${kind}: `), `${kind} has its own instruction`);
    assert.match(prompt, new RegExp(`\\[${kind}\\] Quote for ${kind}\\.`));
  }
  assert.match(prompt, /ONE message the user could send/);
  assert.match(prompt, /Write in the language the user writes in/);
  assert.match(prompt, /Never include a secret value, token, password or key/);
  assert.match(prompt, /Output only the message text/);
  assert.match(prompt, /numbered list/);
  assert.match(prompt, /Plain text only: [^\n]*without backticks/);
  // A step only the person can take is never handed to the agent.
  assert.match(prompt, /- credential: [^\n]*do not ask the agent to do it/);
  assert.match(prompt, /- action: [^\n]*do not ask the agent to do it/);
  // Numbered items, in the order given.
  assert.match(prompt, /1\. \[action\]/);
  assert.match(prompt, /6\. \[credential\]/);
  assert.match(prompt, new RegExp(transcript.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("the prompt never carries a secret value out of the request beyond the quote it shows", () => {
  const prompt = buildCalloutDraftPrompt("User: hi", ITEMS);
  assert.match(prompt, /\[credential\] Set the `STRIPE_API_KEY` secret/);
  assert.match(prompt, /name the variable or the step instead/);
  assert.equal(/sk-[A-Za-z0-9]{20,}/.test(prompt), false);
});

test("a reply loses the inline-code backticks the composer would show raw", () => {
  assert.equal(
    sanitizeCalloutDraftReply("Draft: 1. Видали `packages/old`.\n2. Задам `STRIPE_API_KEY` сам."),
    "1. Видали packages/old.\n2. Задам STRIPE_API_KEY сам.",
  );
  // A lone backtick is not a code span and stays.
  assert.equal(sanitizeCalloutDraftReply("Use the ` key."), "Use the ` key.");
});

test("the request is validated and its quotes are bounded", () => {
  assert.deepEqual(parseCalloutDraftRequest({ atSeq: 2, items: [{ kind: "risk", quote: "  a\n\n risk  " }] }), {
    atSeq: 2, items: [{ kind: "risk", quote: "a risk" }],
  });
  assert.deepEqual(parseCalloutDraftRequest({ items: [{ kind: "decision", quote: "Which one?" }] }).atSeq, undefined);
  const long = parseCalloutDraftRequest({ items: [{ kind: "risk", quote: "x".repeat(1_000) }] }).items[0]!.quote;
  assert.equal(long.length, 400);
  assert.ok(long.endsWith("…"));
  for (const bad of [
    undefined,
    {},
    { items: [] },
    { items: [{ kind: "bogus", quote: "hi" }] },
    { items: [{ kind: "risk" }] },
    { items: [{ kind: "risk", quote: "   " }] },
    { items: Array.from({ length: MAX_DRAFT_ITEMS + 1 }, () => ({ kind: "risk", quote: "x" })) },
    { atSeq: -1, items: [{ kind: "risk", quote: "x" }] },
    { atSeq: 1.5, items: [{ kind: "risk", quote: "x" }] },
  ]) {
    assert.throws(() => parseCalloutDraftRequest(bad), (error: { code?: string }) => error.code === "invalid-input");
  }
});

test("the transcript is the latest completed turn, with the person's own words", () => {
  const { atSeq, transcript } = lastTurnTranscript(turn("The build failed."));
  assert.equal(atSeq, 2);
  assert.match(transcript, /^User: Будь ласка/);
  assert.match(transcript, /Assistant: The build failed\./);
  assert.deepEqual(lastTurnTranscript(turn("x").slice(0, 2)), { atSeq: 0, transcript: "" }, "an unfinished turn has no draft");
});

// ---------------------------------------------------------------- the route

type Call = { path: string; method: string; status: number; payload: unknown; handled: boolean };

function registerHarness(t: { after(fn: () => void): void }) {
  const space = { spaceId: "space-1", userId: "user-1" } as SpaceContext;
  const projection = {
    id: "s1", projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1,
    model: { providerID: "session-provider", modelID: "session-model" },
  } as SessionProjection;
  let events: SessionEvent[] = turn("The typecheck failed.");
  const prompts: string[] = [];
  const models: string[] = [];
  let reply: () => Promise<string> = async () => "1. Перезапущу сервер сам.";
  const host = {
    pluginId: "recap", storageDir: temporary(t),
    forSpace: (ctx: SpaceContext) => ({
      projects: { get: async (id: string) => id === "p1" && ctx.spaceId === "space-1" ? { id, path: "/workspace" } : null },
      sessions: {
        snapshot: async (id: string) => {
          if (id !== "s1" || ctx.spaceId !== "space-1") {
            throw Object.assign(new Error("unknown session"), { code: "not-found" });
          }
          return projection;
        },
      },
    }),
    projects: { get: async () => ({ id: "p1", path: "/workspace" }) },
    store: { latestSeq: async () => 3, events: async () => events, projection: async () => projection },
    services: { require: () => ({ subscribe: () => ({ dispose() {} }) }) },
    runtimes: { forProject: async () => ({}) as AgentRuntime },
    smallModel: () => ({ providerID: "utility-provider", modelID: "utility-model", harnessId: "utility-harness" }),
    smallModelComplete: async (_runtime: AgentRuntime, opts: { prompt: string; model?: { modelID: string } }) => {
      prompts.push(opts.prompt);
      models.push(opts.model?.modelID ?? "default");
      return { text: await reply() };
    },
  } as unknown as ServerPackageHost;
  const packaged = registerPackage(host);
  const call = async (path: string, body: unknown = { atSeq: 2, items: ITEMS }): Promise<Call> => {
    let status = 0;
    let payload: unknown;
    const handled = await packaged.routes({
      space, path, method: "POST", url: new URL(`http://test${path}`),
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as unknown as RouteRequest);
    return { path, method: "POST", status, payload, handled };
  };
  return {
    call, prompts, models,
    setEvents(next: SessionEvent[]) { events = next; },
    setReply(next: () => Promise<string>) { reply = next; },
  };
}

test("the draft route validates the session and body before asking a model", async (t) => {
  const harness = registerHarness(t);
  assert.deepEqual(await harness.call("/api/sessions/nope/assist/callouts/draft"), {
    path: "/api/sessions/nope/assist/callouts/draft", method: "POST", status: 404, handled: true,
    payload: { error: "not-found", message: "unknown session" },
  });
  for (const body of [
    { items: [] },
    { atSeq: 2, items: [{ kind: "bogus", quote: "hi" }] },
    { atSeq: 2, items: [{ kind: "risk", quote: "" }] },
    { atSeq: 2, items: Array.from({ length: MAX_DRAFT_ITEMS + 1 }, () => ({ kind: "risk", quote: "x" })) },
  ]) {
    const invalid = await harness.call("/api/sessions/s1/assist/callouts/draft", body);
    assert.equal(invalid.status, 400);
    assert.equal((invalid.payload as { error: string }).error, "invalid-input");
  }
  assert.deepEqual(harness.prompts, [], "nothing invalid reaches the model");
  assert.equal((await harness.call("/api/sessions/s1/assist/callouts/draft", { atSeq: 2, items: ITEMS })).status, 200);
});

test("the draft route answers with one sanitized message and the same small model as callouts", async (t) => {
  const harness = registerHarness(t);
  harness.setReply(async () => "```\nDraft: 1. Перезапущу сервер сам.\n```");
  const answered = await harness.call("/api/sessions/s1/assist/callouts/draft");
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.payload, { draft: "1. Перезапущу сервер сам.", atSeq: 2 });
  assert.deepEqual(harness.models, ["utility-model"]);
  const prompt = harness.prompts[0]!;
  assert.match(prompt, /\[failed-check\] The typecheck failed/);
  assert.match(prompt, /User: Будь ласка/);
  assert.ok(prompt.length < 20_000);
  assert.ok(CALLOUT_DRAFT_OUTPUT_MAX_CHARS >= 1_000);
});

test("the draft route reports a turn that moved on before or during the call", async (t) => {
  const harness = registerHarness(t);
  // The client's list belongs to another turn.
  const moved = await harness.call("/api/sessions/s1/assist/callouts/draft", { atSeq: 99, items: ITEMS });
  assert.equal(moved.status, 409);
  assert.equal((moved.payload as { error: string }).error, "stale");
  assert.deepEqual(harness.prompts, [], "a stale request never costs a model call");

  // The turn moved while the model was writing.
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  harness.setReply(async () => { started(); await new Promise<void>((resolve) => { release = resolve; }); return "too late"; });
  const pending = harness.call("/api/sessions/s1/assist/callouts/draft");
  await entered;
  const next = turn("A newer answer that failed the build.").map((event) => ({ ...event, seq: event.seq + 10 }));
  harness.setEvents(next as SessionEvent[]);
  release();
  const late = await pending;
  assert.equal(late.status, 409);
  assert.equal((late.payload as { error: string }).error, "stale");

  // No completed turn at all.
  harness.setEvents([ev(1, "user/message", { text: "hi" })]);
  const none = await harness.call("/api/sessions/s1/assist/callouts/draft", { items: ITEMS });
  assert.equal(none.status, 409);
  assert.equal((none.payload as { error: string }).error, "no-completed-turn");
});

test("the route handler refuses an unsupported host and an unfinished turn without a model", async () => {
  const routes = promptRoutes({ projection: async () => ({}) as never });
  let status = 0;
  await routes({
    path: "/api/sessions/s1/assist/callouts/draft", method: "POST", space: {} as never,
    body: async () => ({ items: ITEMS }), json: (code: number) => { status = code; },
  } as never);
  assert.equal(status, 503);

  let generated = 0;
  const stale = promptRoutes({
    projection: async (_space, id) => (id === "s1" ? ({ id } as never) : undefined),
    calloutDraft: async () => { generated += 1; throw Object.assign(new Error("stale"), { code: "stale" }); },
  });
  let payload: unknown;
  await stale({
    path: "/api/sessions/s1/assist/callouts/draft", method: "POST", space: {} as never,
    body: async () => ({ items: ITEMS }), json: (_code: number, body: unknown) => { payload = body; },
  } as never);
  assert.equal(generated, 1);
  assert.deepEqual(payload, { error: "stale", message: "stale" });
});
