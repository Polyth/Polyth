import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { createCoachStore, COACH_ABOUT_TOPICS } from "../src/index.ts";

const projectId = "__polyth_pkg_0123456789abcdef0123456789abcdef";
const baseCtx = { sessionId: "s1", spaceId: "space-a", projectId, cwd: "/tmp/x" };

function setup() {
  const clock = { t: Date.parse("2030-01-01T08:00:00Z") };
  const store = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-about-tools-")), "coach.db"), { now: () => clock.t });
  const registry = createCapabilityContributionRegistry();
  const set = registerCoachCapabilities({
    registry,
    space: { spaceId: "space-a" },
    projectId,
    storeFor: async () => store,
    now: () => clock.t,
  });
  const item = (name: string) => registry.resolve(baseCtx).find((entry) => entry.kind === "tool" && entry.name === name)!;
  const run = async (name: string, input: JsonObject = {}) => {
    const tool = item(name);
    const result = await registry.executor(tool.id)!(input, { ...baseCtx });
    return { tool, result, value: JSON.parse(result.output) as any };
  };
  return { store, registry, set, clock, item, run };
}

test("the about tools are registered as mutating with the topic ids listed in the description", async () => {
  const h = setup();
  for (const name of ["coach_remember_about", "coach_forget_about", "coach_ask_about"]) {
    const tool = h.item(name) as { mutating?: boolean; inputSchema?: { properties?: Record<string, { description?: string }> } };
    assert.equal(tool.mutating, true, name);
    if (name !== "coach_forget_about") {
      const description = tool.inputSchema?.properties?.topic?.description ?? "";
      for (const topic of COACH_ABOUT_TOPICS) assert.ok(description.includes(topic), `${name} lists ${topic}`);
      assert.ok(description.includes("conditions (ongoing conditions and illnesses"));
    }
  }
  await h.set.dispose();
  h.store.close();
});

test("coach_remember_about saves the person's words, updates duplicates and replaces a corrected fact", async () => {
  const h = setup();
  const created = await h.run("coach_remember_about", {
    topic: "injuries", text: "Болить праве коліно", avoid: "без стрибків", since: "з весни",
  });
  const fact = created.value as { id: string; topic: string; text: string; avoid?: string; since?: string; source: string; sessionId?: string; state: string };
  assert.equal(fact.topic, "injuries");
  assert.equal(fact.text, "Болить праве коліно");
  assert.equal(fact.avoid, "без стрибків");
  assert.equal(fact.since, "з весни");
  assert.equal(fact.source, "talk");
  assert.equal(fact.sessionId, "s1");
  assert.equal(fact.state, "now");

  const duplicate = await h.run("coach_remember_about", { topic: "injuries", text: "БОЛИТЬ  праве коліно", avoid: "можна плавати" });
  assert.equal(duplicate.value.id, fact.id);
  assert.equal(duplicate.value.avoid, "можна плавати");
  assert.equal(h.store.listAbout().length, 1);

  const replaced = await h.run("coach_remember_about", {
    topic: "injuries", text: "Болить ліве коліно", replaces: fact.id,
  });
  assert.notEqual(replaced.value.id, fact.id);
  assert.equal(h.store.getAbout(fact.id), undefined, "the corrected fact is gone");
  assert.equal(h.store.listAbout().length, 1);
  assert.equal(h.store.listAbout()[0]?.text, "Болить ліве коліно");

  await h.run("coach_forget_about", { id: replaced.value.id });
  assert.deepEqual(h.store.listAbout(), []);
  await assert.rejects(
    () => h.run("coach_forget_about", { id: replaced.value.id }),
    (error: { code?: string }) => error.code === "not-found",
  );
  await assert.rejects(
    () => h.run("coach_remember_about", { topic: "not-a-topic", text: "x" }),
    (error: { code?: string }) => error.code === "invalid-input",
  );
  await assert.rejects(
    () => h.run("coach_remember_about", { topic: "conditions", text: "x".repeat(301) }),
    (error: { code?: string }) => error.code === "invalid-input",
  );
  await assert.rejects(
    () => h.run("coach_remember_about", { topic: "conditions", text: "x", replaces: "missing" }),
    (error: { code?: string }) => error.code === "not-found",
  );
  await h.set.dispose();
  h.store.close();
});

test("coach_ask_about succeeds once and tells the model to end the reply without repeating the question", async () => {
  const h = setup();
  const asked = await h.run("coach_ask_about", {
    topic: "sleep", question: "  Коли   ви лягаєте? ", answers: [" о 22 ", "пізніше"],
  });
  assert.equal(asked.value.ask.topic, "sleep");
  assert.equal(asked.value.ask.question, "Коли ви лягаєте?");
  assert.deepEqual(asked.value.ask.answers, ["о 22", "пізніше"]);
  assert.equal(asked.value.ask.state, "open");
  assert.equal(asked.value.ask.sessionId, "s1");
  assert.equal(asked.value.endReplyNow, true);
  assert.ok(/End the reply now/i.test(asked.value.instruction));
  assert.ok(/Do not repeat the question/i.test(asked.value.instruction));
  assert.equal(h.store.openAsk()?.id, asked.value.ask.id);
  await h.set.dispose();
  h.store.close();
});

test("coach_ask_about refuses: another open ask, asked in the last 20 hours, closed topic, same topic in 14 days", async () => {
  // Another ask is open.
  {
    const h = setup();
    await h.run("coach_ask_about", { topic: "sleep", question: "Коли лягаєте?" });
    await assert.rejects(
      () => h.run("coach_ask_about", { topic: "food", question: "Що їсте вранці?" }),
      (error: { code?: string; message?: string }) => error.code === "conflict" && /already waiting|already open/i.test(error.message ?? ""),
    );
    // Asked in the last 20 hours, even after the open ask was answered.
    const open = h.store.openAsk()!;
    h.store.closeAsk(open.id, "answered");
    h.clock.t += 60 * 60_000;
    await assert.rejects(
      () => h.run("coach_ask_about", { topic: "food", question: "Що їсте вранці?" }),
      (error: { code?: string; message?: string }) => error.code === "conflict" && /20 hours/i.test(error.message ?? ""),
    );
    // After 20 hours another topic is allowed.
    h.clock.t += 20 * 60 * 60_000;
    const next = await h.run("coach_ask_about", { topic: "food", question: "Що їсте вранці?" });
    assert.equal(next.value.ask.topic, "food");
    await h.set.dispose();
    h.store.close();
  }
  // The same topic within 14 days.
  {
    const h = setup();
    const first = await h.run("coach_ask_about", { topic: "sleep", question: "Коли лягаєте?" });
    h.store.closeAsk(first.value.ask.id, "answered");
    h.clock.t += 21 * 60 * 60_000;
    await assert.rejects(
      () => h.run("coach_ask_about", { topic: "sleep", question: "Скільки спите?" }),
      (error: { code?: string; message?: string }) => error.code === "conflict" && /14 days/i.test(error.message ?? ""),
    );
    // Still allowed on a different topic after 20 hours.
    const mind = await h.run("coach_ask_about", { topic: "mind", question: "Як настрій?" });
    assert.equal(mind.value.ask.topic, "mind");
    h.store.closeAsk(mind.value.ask.id, "passed");
    h.clock.t += 14 * 24 * 60 * 60_000;
    assert.equal((await h.run("coach_ask_about", { topic: "sleep", question: "Скільки спите?" })).value.ask.topic, "sleep");
    await h.set.dispose();
    h.store.close();
  }
  // The topic is nothing or never.
  for (const state of ["nothing", "never"] as const) {
    const h = setup();
    h.store.setAboutTopic("medicines", state);
    await assert.rejects(
      () => h.run("coach_ask_about", { topic: "medicines", question: "Які ліки приймаєте?" }),
      (error: { code?: string; message?: string }) => error.code === "conflict" && (error.message ?? "").includes(state),
    );
    assert.equal(h.store.openAsk(), undefined);
    await h.set.dispose();
    h.store.close();
  }
});

test("coach_ask_about validates the question and answers", async () => {
  const h = setup();
  const bad: JsonObject[] = [
    { topic: "sleep", question: "x".repeat(301) },
    { topic: "sleep", question: "" },
    { topic: "sleep", question: "Коли?", answers: ["один"] },
    { topic: "sleep", question: "Коли?", answers: ["a", "b", "c", "d", "e"] },
    { topic: "sleep", question: "Коли?", answers: ["ок", "x".repeat(41)] },
    { topic: "nope", question: "Коли?" },
  ];
  for (const input of bad) {
    await assert.rejects(
      () => h.run("coach_ask_about", input),
      (error: { code?: string }) => error.code === "invalid-input",
    );
  }
  assert.equal(h.store.openAsk(), undefined);
  await h.set.dispose();
  h.store.close();
});
