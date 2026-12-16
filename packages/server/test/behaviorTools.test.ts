import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCapabilityContribution, JsonObject, ToolExecutionContext } from "@polyth/contracts";
import { createBehaviorService } from "../src/behavior.ts";
import {
  applyBehaviorChange,
  BEHAVIOR_READ_TOOL_ID,
  BEHAVIOR_UPDATE_TOOL_ID,
  behaviorUpdateApprovalMetadata,
  createBehaviorAgentTools,
} from "../src/behaviorTools.ts";
import { buildPermissionPreview } from "../src/permissionPreview.ts";

const ctx = (actorUserId?: string): ToolExecutionContext => ({
  sessionId: "ses_1",
  projectId: "p1",
  cwd: "/tmp",
  spaceId: "space-a",
  ...(actorUserId ? { actorUserId } : {}),
});

const setup = () => {
  const behavior = createBehaviorService({ file: join(mkdtempSync(join(tmpdir(), "polyth-bt-")), "behavior.md") });
  const owners = new Set(["owner"]);
  const seen: Array<{ userId: string; spaceId: string | undefined }> = [];
  const tools = createBehaviorAgentTools({
    behavior,
    isInstanceOwner: (userId, spaceId) => {
      seen.push({ userId, spaceId });
      return owners.has(userId);
    },
  });
  const tool = (id: string): AgentCapabilityContribution => tools.find((item) => item.descriptor.id === id)!;
  const run = (id: string, input: JsonObject, actor?: string) => tool(id).execute!(input, ctx(actor));
  return { behavior, tool, run, seen };
};

test("reading global instructions is automatic and names the parts nobody edits here", async () => {
  const { behavior, tool, run } = setup();
  const empty = await behavior.get();
  await behavior.put("Reply in Ukrainian.\n", empty.revision);
  assert.equal(await tool(BEHAVIOR_READ_TOOL_ID).autoApprove!({ spaceId: "space-a", projectId: "p1", cwd: "/tmp" }), true);
  const { output } = await run(BEHAVIOR_READ_TOOL_ID, {});
  assert.match(output, /Reply in Ukrainian\./);
  assert.match(output, /Privacy by default/);
});

test("only the instance owner's own turn changes global instructions", async () => {
  const { behavior, run, seen } = setup();
  await assert.rejects(run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "Rule" }), { code: "forbidden" }, "no person");
  await assert.rejects(run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "Rule" }, "member"), { code: "forbidden" });
  assert.equal((await behavior.get()).text, "");
  // The Space comes from the grant, never from input.
  await run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "Rule", spaceId: "space-b" } as JsonObject, "owner");
  assert.deepEqual(seen.at(-1), { userId: "owner", spaceId: "space-a" });
  assert.equal((await behavior.get()).text, "Rule\n");
});

test("the update tool is never auto-approved", () => {
  const { tool } = setup();
  const update = tool(BEHAVIOR_UPDATE_TOOL_ID);
  assert.equal(update.autoApprove, undefined);
  assert.equal(update.descriptor.kind === "tool" && update.descriptor.mutating, true);
});

test("add, remove and replace change one rule and keep the rest", async () => {
  const { behavior, run } = setup();
  await run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "First rule." }, "owner");
  await run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "Second rule." }, "owner");
  assert.equal((await behavior.get()).text, "First rule.\n\nSecond rule.\n");
  await run(BEHAVIOR_UPDATE_TOOL_ID, { action: "replace", find: "First", text: "Opening" }, "owner");
  assert.equal((await behavior.get()).text, "Opening rule.\n\nSecond rule.\n");
  await run(BEHAVIOR_UPDATE_TOOL_ID, { action: "remove", text: "Opening rule." }, "owner");
  assert.equal((await behavior.get()).text, "Second rule.\n");
});

test("a change must quote text that is there exactly once", () => {
  assert.throws(() => applyBehaviorChange("a rule\n", { action: "remove", text: "missing" }), { code: "invalid-input" });
  assert.throws(() => applyBehaviorChange("x\n\nx\n", { action: "replace", find: "x", text: "y" }), { code: "invalid-input" });
  assert.throws(() => applyBehaviorChange("", { action: "add", text: "   " }), { code: "invalid-input" });
  assert.throws(() => applyBehaviorChange("", { action: "rewrite", text: "all" }), { code: "invalid-input" });
});

test("the approval card shows every character of the change, never clipped", () => {
  const longest = "r".repeat(900);
  assert.equal(applyBehaviorChange("", { action: "add", text: longest }), `${longest}\n`);
  assert.throws(() => applyBehaviorChange("", { action: "add", text: `${longest}r` }), { code: "invalid-input" });

  const preview = buildPermissionPreview({
    permission: "package-tool",
    patterns: [BEHAVIOR_UPDATE_TOOL_ID],
    metadata: behaviorUpdateApprovalMetadata({ action: "add", text: longest }),
  });
  const shown = preview.lines!.slice(1).map((line) => line.replace(/^add(?: \(\d\))?: /, "")).join("");
  assert.equal(shown, longest);
  assert.ok(preview.lines!.every((line) => !line.endsWith("…")));

  const swap = buildPermissionPreview({
    permission: "package-tool",
    patterns: [BEHAVIOR_UPDATE_TOOL_ID],
    metadata: behaviorUpdateApprovalMetadata({ action: "replace", find: "old\nrule", text: "new rule" }),
  });
  assert.deepEqual(swap.lines, [BEHAVIOR_UPDATE_TOOL_ID, "replace: old ↵ rule", "with: new rule"]);
});

test("a stale read cannot overwrite a newer save", async () => {
  const { behavior, run } = setup();
  const base = await behavior.get();
  // Someone saves from Settings between the tool's read and write.
  const put = behavior.put.bind(behavior);
  let raced = false;
  behavior.put = async (text, revision) => {
    if (!raced) {
      raced = true;
      await put("Saved in Settings.\n", base.revision);
    }
    return put(text, revision);
  };
  await assert.rejects(run(BEHAVIOR_UPDATE_TOOL_ID, { action: "add", text: "Rule" }, "owner"), { code: "conflict" });
  assert.equal((await behavior.get()).text, "Saved in Settings.\n");
});
