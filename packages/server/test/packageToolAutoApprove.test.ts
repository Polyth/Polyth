import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCapabilityDescriptor } from "@polyth/contracts";
import { createSpaceStorage } from "@polyth/tenancy";
import { authorizePackageToolAfterPermissions, packageAnswersHarness, summarizeToolInput } from "../src/agentTools.ts";

const browserTool = {
  id: "browser.polyth-browser",
  kind: "tool",
  owner: "browser",
  scope: "project",
  revision: "1",
  name: "polyth_browser",
  description: "browser",
  inputSchema: { type: "object", properties: {} },
  trust: "device",
  mutating: true,
} as Extract<AgentCapabilityDescriptor, { kind: "tool" }>;

const grant = {
  spaceId: "space-a",
  projectId: "project-a",
  cwd: "/workspace/a",
  sessionId: "session-a",
};

test("package-tool authorization keeps deny ahead of auto-approve", async () => {
  let prompted = false;
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "deny",
    contribution: { autoApprove: async () => true },
    requestPermission: async () => {
      prompted = true;
      return "allow";
    },
  }), "deny");
  assert.equal(prompted, false);
});

test("package-tool authorization uses explicit allow before auto-approve", async () => {
  let autoApproved = false;
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "allow",
    contribution: {
      autoApprove: async () => {
        autoApproved = true;
        return true;
      },
    },
  }), "allow");
  assert.equal(autoApproved, false);
});

test("package-tool auto-approve ON skips the permission prompt", async () => {
  let prompted = false;
  const storage = createSpaceStorage(mkdtempSync(join(tmpdir(), "auto-approve-on-")));
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "ask",
    storage,
    contribution: { autoApprove: async () => true },
    requestPermission: async () => {
      prompted = true;
      return "allow";
    },
  }), "allow");
  assert.equal(prompted, false);
});

test("package-tool auto-approve OFF falls through to the permission prompt", async () => {
  let prompted = false;
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "ask",
    contribution: { autoApprove: async () => false },
    requestPermission: async () => {
      prompted = true;
      return "allow";
    },
  }), "allow");
  assert.equal(prompted, true);
});

test("package-tool without autoApprove still asks", async () => {
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "ask",
  }), "permission-required");
});

test("the permission card gets a bounded argument summary without credential fields", async () => {
  assert.deepEqual(summarizeToolInput({
    action: "send",
    to: ["ada@example.com", "bob@example.com"],
    body: "x".repeat(500),
    accessToken: "ya29.secret",
    event: { summary: "nested objects are not shown" },
    draft: true,
  }), {
    draft: "true",
    action: "send",
    to: "ada@example.com, bob@example.com",
    body: `${"x".repeat(200)}…`,
  });
  assert.equal(summarizeToolInput({ event: {} }), undefined);
  assert.deepEqual(summarizeToolInput({ action: "browser.run", parameters: { steps: [
    { action: "browser.open", parameters: { url: "https://example.com" } },
    { action: "browser.type", parameters: { value: "typed text" } },
    { action: "browser.type", parameters: { value: "more" } }, null, { action: 7 },
  ] } }), { action: "browser.run", steps: "open, type" }, "a call of several steps names them and nothing they were given");
  let metadata: unknown;
  await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "ask",
    metadata: { action: "browser.open" },
    requestPermission: async (input) => { metadata = input.metadata; return "deny"; },
  });
  assert.deepEqual(metadata, { action: "browser.open" });
});

test("package-tool auto-approve failure fails closed to ask", async () => {
  assert.equal(await authorizePackageToolAfterPermissions({
    tool: browserTool,
    grant,
    permissionVerdict: "ask",
    contribution: {
      autoApprove: async () => {
        throw new Error("storage unavailable");
      },
    },
  }), "permission-required");
});

test("only a tool that says so answers the harness, and never an outgoing one", async () => {
  const answers = (tool: Partial<typeof browserTool>, contribution: object, name = "polyth_browser") => {
    const descriptor = { ...browserTool, ...tool } as typeof browserTool;
    return packageAnswersHarness({
      resolve: () => [descriptor],
      contribution: () => ({ descriptor, ...contribution }),
    }, name, grant);
  };
  const yes = async () => true;
  assert.equal(await answers({}, { autoApprove: yes, answersHarness: true }), true);
  assert.equal(await answers({}, { autoApprove: yes }), false, "autoApprove alone stays with the bridge");
  assert.equal(await answers({}, { answersHarness: true }), false);
  assert.equal(await answers({}, { autoApprove: async () => false, answersHarness: true }), false);
  assert.equal(await answers({}, { autoApprove: async () => { throw new Error("store"); }, answersHarness: true }), false);
  assert.equal(await answers({ outgoing: { service: "mail" } as never }, { autoApprove: yes, answersHarness: true }), false);
  assert.equal(await answers({}, { autoApprove: yes, answersHarness: true }, "other"), false);
});
