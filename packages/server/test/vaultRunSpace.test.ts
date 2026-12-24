// The agent Credential Vault run executes with no HTTP request behind it, so
// no gateway has bound a Space. It must still resolve against the session's
// own Space and acting person — exactly the entries the composer shell sees —
// through the real routed Vault, never the host's legacy root store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "@polyth/session";
import {
  configureSecureSafePersonRouting,
  configureSecureSafeSpaceRouting,
  createSecureSafeService,
  VAULT_RUN_TOOL_ID,
  vaultRunApprovalMetadata,
} from "@polyth/credential-vault";
import type {
  AgentRuntime, JsonObject, Project, ProjectService, RuntimeEvent, SecureSafeApproval, SecureSafeService, SpaceContext,
} from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { secretRunOutput } from "../src/secretRunOutput.ts";
import { createSessionService, type Broadcaster } from "../src/sessions.ts";

// A runtime whose turns start and never finish: enough for a live turn to
// ask for a Vault run, and for Vault runs that need no turn at all.
function idleRuntime(): AgentRuntime {
  const listeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  return {
    harnessId: "opencode",
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: false }),
    models: async () => [],
    agents: async () => [],
    ensureSession: async (c) => `be_${c.sessionId}`,
    sessions: async () => [],
    history: async () => [],
    startTurn: async (req) => {
      for (const listener of listeners) listener(req.sessionId, { type: "turn/started", turnId: "t1" });
    },
    abort: async () => {},
    replyPermission: async () => {},
    replyQuestion: async () => {},
    onEvent(cb) {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
    dispose: async () => {},
  };
}

// Synthetic values only: never real credentials.
const PERSONAL = "synthetic-personal-value";
const SHARED = "synthetic-space-value";
const LEGACY = "synthetic-legacy-root-value";

async function rig(t: test.TestContext, opts: {
  vaultSpace?: boolean;
  permission?: "allow" | "ask";
  approvals?: { deploy?: SecureSafeApproval; shared?: SecureSafeApproval };
  truncated?: boolean;
  /** The platform the fake shell runs on. */
  platform?: NodeJS.Platform;
  /** What the fake shell prints, given the values it received. */
  print?: (env: Readonly<Record<string, string>>) => string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "polyth-vault-run-space-"));
  const store = createStore(join(root, "s.db"));
  t.after(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = (spaceId: string, userId: string): SpaceContext => ({
    spaceId,
    spaceSlug: spaceId,
    userId,
    role: "owner",
    deployment: "server-trusted",
    storageDir: join(root, spaceId),
  });

  // The host's routed facade, its legacy root store, one Space store that
  // resolves its member's personal entries first, and that member's store.
  const alice = createSecureSafeService({ dataDir: join(root, "people", "alice"), localOnly: true });
  const bob = createSecureSafeService({ dataDir: join(root, "people", "bob"), localOnly: true });
  const space = createSecureSafeService({
    dataDir: join(root, "spc_a", "secure-safe"),
    localOnly: true,
    personal: (userId) => (userId === "alice" ? alice : userId === "bob" ? bob : undefined),
  });
  configureSecureSafeSpaceRouting((space_) => (space_.spaceId === "spc_a" ? space : undefined));
  configureSecureSafePersonRouting((space_, userId) =>
    space_.spaceId !== "spc_a" ? undefined : userId === "alice" ? alice : userId === "bob" ? bob : undefined);
  const routed: SecureSafeService = createSecureSafeService({ dataDir: join(root, "legacy-root") });
  await alice.create({
    handle: "DEPLOY", label: "Deploy", kind: "password", value: PERSONAL,
    ...(opts.approvals?.deploy ? { approval: opts.approvals.deploy } : {}),
  });
  await space.create({
    handle: "SHARED", label: "Shared", kind: "token", value: SHARED,
    ...(opts.approvals?.shared ? { approval: opts.approvals.shared } : {}),
  });
  // A same-named handle in the legacy root must never be what a Space run gets.
  await routed.create({ handle: "LEGACY_ONLY", label: "Legacy", kind: "token", value: LEGACY });

  const project: Project = { id: "p1", path: root, name: "p", createdAt: 1, spaceId: "spc_a" };
  const projects: ProjectService = {
    list: async () => [project],
    get: async (id) => (id === "p1" ? project : undefined),
    add: async () => project,
    create: async () => project,
    remove: async () => {},
  };
  const permissions = { evaluate: () => opts.permission ?? "allow", addRule: () => {}, rules: () => [] } as unknown as PermissionService;
  const broadcast: Broadcaster = { event: () => {}, projection: () => {} };
  const runs: Array<Readonly<Record<string, string>> | undefined> = [];
  const shells: Array<string | undefined> = [];
  const spaces: Array<{ spaceId: string | undefined; actorUserId?: string }> = [];
  const runtime = idleRuntime();
  const sessions = createSessionService({
    store, projects, permissions, broadcast, queue: store,
    runtimes: { forProject: async () => runtime },
    secureSafe: routed,
    ...(opts.vaultSpace === false ? {} : {
      vaultSpace: (input: { spaceId: string | undefined; actorUserId?: string }) => {
        spaces.push(input);
        if (!input.spaceId) throw Object.assign(new Error("no Space"), { code: "not-found" });
        if (input.actorUserId && input.actorUserId !== "alice" && input.actorUserId !== "bob") {
          throw Object.assign(new Error("not a member"), { code: "not-found" });
        }
        return ctx(input.spaceId, input.actorUserId ?? "system:polyth-runtime");
      },
    }),
    shell: {
      ...(opts.platform ? { platform: opts.platform } : {}),
      run: async (input: { cmd: string; secureEnv?: Readonly<Record<string, string>>; shellName?: string }) => {
        runs.push(input.secureEnv);
        shells.push(input.shellName);
        if (opts.print) return { output: opts.print(input.secureEnv ?? {}), exitCode: 0, timedOut: false, truncated: opts.truncated ?? false };
        // A careless command that prints every value it was given.
        return { output: `${Object.values(input.secureEnv ?? {}).join(" ")}\n`, exitCode: 0, timedOut: false, truncated: false };
      },
    },
  });
  const { id } = await sessions.create({ projectId: "p1", title: "T" });
  return { sessions, store, id, runs, shells, spaces, root, alice, bob, space };
}

test("the agent Vault run resolves the actor's own and the session Space's entries and redacts both", async (t) => {
  const { sessions, id, runs, spaces } = await rig(t);
  const result = await sessions.runVaultCommand({
    sessionId: id,
    command: "deploy \"$POLYTH_SAFE_DEPLOY\" \"$POLYTH_SAFE_SHARED\"",
    purpose: "Publish",
    actorUserId: "alice",
    timeoutMs: 60_000,
  });
  assert.deepEqual(spaces, [{ spaceId: "spc_a", actorUserId: "alice" }]);
  assert.equal(runs[0]?.POLYTH_SAFE_DEPLOY, PERSONAL);
  assert.equal(runs[0]?.POLYTH_SAFE_SHARED, SHARED);
  assert.deepEqual([...result.handles].sort(), ["DEPLOY", "SHARED"]);
  assert.equal(result.output, "[redacted] [redacted]\n");
  assert.doesNotMatch(JSON.stringify(result), /synthetic-/);
});

test("the agent Vault run never falls back to the host's legacy root store", async (t) => {
  const { sessions, id, runs } = await rig(t);
  await assert.rejects(
    sessions.runVaultCommand({
      sessionId: id,
      command: "echo \"$POLYTH_SAFE_LEGACY_ONLY\"",
      purpose: "x",
      actorUserId: "alice",
      timeoutMs: 60_000,
    }),
    (error: { code?: string }) => error.code === "not-found",
  );
  assert.equal(runs.length, 0);
});

test("system work resolves only the session Space's entries, never a person's", async (t) => {
  const { sessions, id, runs } = await rig(t);
  const shared = await sessions.runVaultCommand({
    sessionId: id, command: "echo \"$POLYTH_SAFE_SHARED\"", purpose: "x", timeoutMs: 60_000,
  });
  assert.equal(runs[0]?.POLYTH_SAFE_SHARED, SHARED);
  assert.equal(shared.output, "[redacted]\n");
  await assert.rejects(
    sessions.runVaultCommand({ sessionId: id, command: "echo \"$POLYTH_SAFE_DEPLOY\"", purpose: "x", timeoutMs: 60_000 }),
    (error: { code?: string }) => error.code === "not-found",
  );
  assert.equal(runs.length, 1);
});

test("an actor the session's Space does not admit gets nothing and runs nothing", async (t) => {
  const { sessions, id, runs } = await rig(t);
  await assert.rejects(
    sessions.runVaultCommand({
      sessionId: id, command: "echo \"$POLYTH_SAFE_SHARED\"", purpose: "x", actorUserId: "mallory", timeoutMs: 60_000,
    }),
    (error: { code?: string }) => error.code === "not-found",
  );
  assert.equal(runs.length, 0);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

/** Alice's running turn asks for a Vault run of `refs`; returns the decision
 *  and the package-tool card, if the server left one for a person. */
async function askVaultRun(r: Awaited<ReturnType<typeof rig>>, refs: string[], input?: JsonObject, userId = "alice") {
  await r.sessions.send(r.id, { text: "use the vault" }, { author: { userId } });
  await flush();
  const cwd = r.root;
  const pending = r.sessions.requestAgentToolPermission({
    spaceId: "spc_a",
    projectId: "p1",
    cwd,
    toolId: VAULT_RUN_TOOL_ID,
    toolName: "polyth_credential_vault_run",
    owner: "secure-safe",
    metadata: input
      ? vaultRunApprovalMetadata(input, cwd, "win32")
      : { command: `deploy ${refs.map((ref) => `$${ref}`).join(" ")}`, handles: refs, purpose: "Publish", cwd },
  });
  await flush();
  const card = (await r.store.events(r.id)).find((event) => event.type === "permission/requested"
    && (event.data as { permission?: string }).permission === "package-tool");
  return { pending, card: card?.data as { requestId: string; metadata?: { handles?: string[] }; preview?: { lines: string[] } } | undefined };
}

test("a run's approval level comes from the keys in the session's own Space", async (t) => {
  // Alice made her own key fully safe: no card, even at Ask.
  const r = await rig(t, { permission: "ask", approvals: { deploy: "safe" } });
  const { pending, card } = await askVaultRun(r, ["POLYTH_SAFE_DEPLOY"]);
  assert.equal(card, undefined);
  assert.equal(await pending, "allow");
});

test("a card the keys leave for a person names them by handle", async (t) => {
  const r = await rig(t, { permission: "ask", approvals: { deploy: "safe", shared: "always" } });
  const { pending, card } = await askVaultRun(r, ["POLYTH_SAFE_DEPLOY", "POLYTH_SAFE_SHARED"]);
  assert.ok(card, "the Space key that always asks leaves a card");
  assert.deepEqual(card.metadata?.handles, ["DEPLOY", "SHARED"]);
  await r.sessions.replyPermission(r.id, card.requestId, "reject");
  assert.equal(await pending, "deny");
});

test("a ref given only in `refs` resolves, audits and redacts like one in the command", async (t) => {
  const { sessions, id, runs } = await rig(t);
  const result = await sessions.runVaultCommand({
    sessionId: id, command: "node deploy.js \"$POLYTH_SAFE_DEPLOY\"", refs: ["POLYTH_SAFE_SHARED"],
    purpose: "x", actorUserId: "alice", timeoutMs: 60_000,
  });
  assert.deepEqual(runs, [{ POLYTH_SAFE_DEPLOY: PERSONAL, POLYTH_SAFE_SHARED: SHARED }]);
  assert.deepEqual([...result.handles].sort(), ["DEPLOY", "SHARED"]);
  assert.equal(result.output, "[redacted] [redacted]\n");
});

test("an unknown or malformed name in `refs` is refused by name and runs nothing", async (t) => {
  const { sessions, id, runs } = await rig(t);
  const run = (refs: string[]) => sessions.runVaultCommand({
    sessionId: id, command: "node deploy.js", refs, purpose: "x", actorUserId: "alice", timeoutMs: 60_000,
  });
  await assert.rejects(run(["POLYTH_SAFE_NOPE"]), (error: { code?: string; message?: string }) =>
    error.code === "not-found" && /POLYTH_SAFE_NOPE/.test(error.message ?? ""));
  await assert.rejects(run(["PATH"]), { code: "invalid-input" });
  await assert.rejects(run([]), { code: "invalid-input" });
  assert.equal(runs.length, 0);
});

test("the strictest key decides and the card's text names it when it is only in `refs`", async (t) => {
  const r = await rig(t, { permission: "ask", approvals: { deploy: "safe", shared: "always" } });
  const { pending, card } = await askVaultRun(r, [], {
    command: `deploy $POLYTH_SAFE_DEPLOY ${"x".repeat(400)}`, refs: ["POLYTH_SAFE_SHARED"], purpose: "Publish", shell: "bash",
  });
  assert.ok(card, "the refs-only key that always asks leaves a card");
  assert.deepEqual(card.metadata?.handles, ["DEPLOY", "SHARED"]);
  const lines = card.preview?.lines ?? [];
  assert.ok(lines.includes("vault keys: DEPLOY, SHARED"), lines.join("\n"));
  assert.ok(lines.includes("shell: bash"), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("cwd: ")), "nothing else was pushed off the card");
  assert.doesNotMatch(JSON.stringify(card), /synthetic-/);
  await r.sessions.replyPermission(r.id, card.requestId, "reject");
  assert.equal(await pending, "deny");
});

test("a value split by escape codes is redacted and no control sequence is left", async (t) => {
  const split = (value: string) => `${value.slice(0, 9)}\u001b[0m${value.slice(9)}`;
  const { sessions, id } = await rig(t, {
    print: (env) => `\u001b[32mok\u001b[0m ${split(env.POLYTH_SAFE_SHARED!)}\r\u001b]0;t\u0007${env.POLYTH_SAFE_SHARED}\rend ${split(env.POLYTH_SAFE_SHARED!)}\n`,
  });
  const result = await sessions.runVaultCommand({
    sessionId: id, command: "deploy", refs: ["POLYTH_SAFE_SHARED"], purpose: "x", actorUserId: "alice", timeoutMs: 60_000,
  });
  assert.equal(result.output, "end [redacted]\n");
});

test("the chosen shell reaches the bounded executor by name", async (t) => {
  const windows = await rig(t, { platform: "win32" });
  const run = ({ sessions, id }: typeof windows, shell?: "pwsh") => sessions.runVaultCommand({
    sessionId: id, command: "deploy", refs: ["POLYTH_SAFE_SHARED"], purpose: "x", actorUserId: "alice", timeoutMs: 60_000, ...(shell ? { shell } : {}),
  });
  await run(windows, "pwsh");
  await run(windows);
  assert.deepEqual(windows.shells, ["pwsh", undefined]);
  // Off Windows the server refuses it too, whoever calls.
  const linux = await rig(t, { platform: "linux" });
  await assert.rejects(run(linux, "pwsh"), { code: "invalid-input" });
  assert.deepEqual(linux.shells, []);
});

test("a `!` command without refs keeps its colours and passes no secret or shell", async (t) => {
  const { sessions, store, id, runs, shells } = await rig(t, { print: () => "\u001b[32mgreen\u001b[0m 10%\r20%\n" });
  await sessions.runShell(id, "ls --color", { userId: "alice" } as never);
  const done = (await store.events(id)).findLast((event) => event.type === "tool/result");
  assert.match(JSON.stringify(done?.data), /\\u001b\[32mgreen\\u001b\[0m 10%\\r20%/);
  assert.deepEqual(runs, [undefined]);
  assert.deepEqual(shells, [undefined]);
});

test("a run's own values stay redacted when the Vault no longer knows them, before any line is rewritten", () => {
  const env = { POLYTH_SAFE_A: "fake-a-value", POLYTH_SAFE_PEM: "fake-begin\r\nfake-end" };
  const forgot = (text: string) => text;
  assert.equal(secretRunOutput("fake-a-value\rX\n", env, forgot), "X\n");
  assert.equal(secretRunOutput("a=fake-\u001b[1ma-value;", env, forgot), "a=[redacted];");
  assert.equal(secretRunOutput("fake-begin\nfake-end\n", env, forgot), "[redacted]\n");
  // A value the Vault knows but this run did not carry.
  assert.equal(secretRunOutput("other-\u001b[0mvalue", env, (text) => text.replaceAll("other-value", "[redacted]")), "[redacted]");
});

test("the level and the card follow the entry this project resolves, not a namesake from another project", async (t) => {
  const scoped = async (approvals: { personal: SecureSafeApproval; space: SecureSafeApproval }, scopes: { personal: string; space?: string }) => {
    const r = await rig(t, { permission: "ask" });
    const entry = (approval: SecureSafeApproval, value: string, projectId?: string) => ({
      kind: "token" as const, value, approval,
      ...(projectId ? { scope: "project" as const, projectId } : {}),
    });
    await r.alice.create({ handle: "twin-key", label: "Mine", ...entry(approvals.personal, "synthetic-mine", scopes.personal) });
    await r.space.create({ handle: "TWIN_KEY", label: "Shared", ...entry(approvals.space, "synthetic-shared", scopes.space) });
    const { pending, card } = await askVaultRun(r, ["POLYTH_SAFE_TWIN_KEY"]);
    if (card) await r.sessions.replyPermission(r.id, card.requestId, "reject");
    const verdict = await pending;
    await r.sessions.runVaultCommand({ sessionId: r.id, command: "x $POLYTH_SAFE_TWIN_KEY", purpose: "x", actorUserId: "alice", timeoutMs: 60_000 });
    return { verdict, names: card?.metadata?.handles, value: r.runs[0]?.POLYTH_SAFE_TWIN_KEY };
  };
  // Project p1 runs. Alice's own key belongs to another project.
  assert.deepEqual(await scoped({ personal: "safe", space: "always" }, { personal: "p2" }),
    { verdict: "deny", names: ["TWIN_KEY"], value: "synthetic-shared" });
  assert.deepEqual(await scoped({ personal: "always", space: "safe" }, { personal: "p2", space: "p1" }),
    { verdict: "allow", names: undefined, value: "synthetic-shared" });
  // And her own key wins where it does belong.
  assert.deepEqual(await scoped({ personal: "always", space: "safe" }, { personal: "p1" }),
    { verdict: "deny", names: ["twin-key"], value: "synthetic-mine" });
});

test("two people in one Space are each judged by the entry they resolve", async (t) => {
  for (const [userId, verdict, value] of [["alice", "allow", "synthetic-alice"], ["bob", "deny", "synthetic-bob"]] as const) {
    const r = await rig(t, { permission: "ask" });
    const entry = { handle: "OWN", label: "Own", kind: "token" as const };
    await r.alice.create({ ...entry, value: "synthetic-alice", approval: "safe" });
    await r.bob.create({ ...entry, value: "synthetic-bob", approval: "always" });
    const { pending, card } = await askVaultRun(r, ["POLYTH_SAFE_OWN"], undefined, userId);
    if (card) await r.sessions.replyPermission(r.id, card.requestId, "reject");
    assert.equal(await pending, verdict);
    await r.sessions.runVaultCommand({ sessionId: r.id, command: "x $POLYTH_SAFE_OWN", purpose: "x", actorUserId: userId, timeoutMs: 60_000 });
    assert.equal(r.runs[0]?.POLYTH_SAFE_OWN, value);
  }
});

test("a key of another project and one that does not exist leave the same card", async (t) => {
  const r = await rig(t, { permission: "ask" });
  await r.space.create({ handle: "ELSEWHERE", label: "x", kind: "token", value: "synthetic-x", approval: "safe", scope: "project", projectId: "p2" });
  const { pending, card } = await askVaultRun(r, ["POLYTH_SAFE_ELSEWHERE", "POLYTH_SAFE_NOWHERE"]);
  assert.deepEqual(card?.metadata?.handles, ["POLYTH_SAFE_ELSEWHERE", "POLYTH_SAFE_NOWHERE"]);
  await r.sessions.replyPermission(r.id, card!.requestId, "reject");
  assert.equal(await pending, "deny");
});

test("no remainder of a value cut by truncation is left, wherever the cut falls", () => {
  const value = "q7w8e9r0t1y2";
  const env = { POLYTH_SAFE_A: value, POLYTH_SAFE_B: "zz" };
  const clean = (raw: string) => secretRunOutput(raw, env, (text) => text, true);
  const forms = [
    value,
    [...value].join("\u001b[1;31m"),
    `${value.slice(0, 4)}\u001b]8;;https://example.test/abc\u0007${value.slice(4)}`,
    `${value.slice(0, 4)}\u001b]0;title\u001b\\${value.slice(4)}`,
  ];
  // Followed by a line break, by none, and by the same value again.
  for (const form of forms) for (const after of [" tail\nthe last line of the output\n", " and some more text on a single line until the end", `${form}${form} end-of-the-output`]) {
    for (let cut = 1; cut < form.length; cut++) {
      const output = clean((form + after).slice(cut));
      assert.doesNotMatch(output, /[0-9]/, `${JSON.stringify(form)} cut at ${cut}: ${output}`);
      assert.match(output, /(output\n| end|output)$/, "the rest of the output is kept");
    }
  }
  // The first line goes whole when it covers the longest value.
  assert.equal(clean("a long enough first line\nsecond\n"), "second\n");
  // A whole escape code right after the cut is not mistaken for part of a cut one.
  assert.equal(clean("\u001b[1;31m9r0t1y2\u001b[0m, then the rest"), "en the rest");
  // An output that was not cut, or carries no value, loses nothing.
  assert.equal(secretRunOutput("abc\nsecond\n", env, (text) => text), "abc\nsecond\n");
});

test("a truncated run tells the output cleaner that its start was cut", async (t) => {
  const { sessions, id } = await rig(t, { print: (env) => `${env.POLYTH_SAFE_SHARED!.slice(4)} and more\nkept\n`, truncated: true });
  const result = await sessions.runVaultCommand({ sessionId: id, command: "x $POLYTH_SAFE_SHARED", purpose: "x", actorUserId: "alice", timeoutMs: 60_000 });
  assert.equal(result.output, "kept\n\n[earlier output truncated]");
});
