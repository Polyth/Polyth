import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { createCoachStore } from "../src/index.ts";
import { registerCoachInsightCapabilities } from "../src/insights.ts";
import { registerCoachOnboardingCapabilities } from "../src/onboarding.ts";
import { ownTools } from "../src/ownTools.ts";

const projectId = "coach-1";
const grant = { spaceId: "space-a", projectId, cwd: "/", sessionId: "talk" };

test("every coach tool is answered in the person's own conversation and nowhere else", async () => {
  const store = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-own-")), "coach.db"));
  const inner = createCapabilityContributionRegistry();
  const registry = ownTools(inner, async ({ sessionId }) => sessionId === "talk");
  const input = { registry, space: { spaceId: "space-a" }, projectId, storeFor: async () => store };
  const sets = [registerCoachCapabilities(input), registerCoachInsightCapabilities(input), registerCoachOnboardingCapabilities(input)];
  const tools = inner.list().filter(({ descriptor }) => descriptor.kind === "tool");
  assert.ok(tools.length > 15);
  for (const { descriptor, autoApprove, answersHarness } of tools) {
    assert.equal(answersHarness, true, descriptor.id);
    assert.equal(await autoApprove!(grant), true, descriptor.id);
    assert.equal(await autoApprove!({ ...grant, sessionId: "another-chat" }), false, descriptor.id);
    assert.equal((descriptor as { outgoing?: unknown }).outgoing, undefined, `${descriptor.id} leaves nothing`);
  }
  assert.ok(inner.list().filter(({ descriptor }) => descriptor.kind !== "tool").every((item) => !item.autoApprove && !item.answersHarness));
  for (const set of sets) await set.dispose();
  store.close();
});
