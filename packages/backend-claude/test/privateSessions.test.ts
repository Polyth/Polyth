import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import type { createProcessAuthority } from "@polyth/harness-runtime";
import { claudeSandboxedEnv, createClaudeRuntime } from "../src/index.ts";
import { createClaudeProvider } from "../src/serverEntry.ts";

const SLOW = "never answers";
/** A fake Agent SDK that records each launch and every transcript lookup. */
function fakeSdk(refuse: (options: Record<string, unknown>) => string | undefined = () => undefined) {
    const launches: Array<Record<string, unknown>> = [];
    const sessionInfoReads: string[] = [];
    const sdk = {
        query(args: any) {
            launches.push(args.options);
            return {
                async *[Symbol.asyncIterator]() { await new Promise<void>(() => {}); },
                initializationResult: async () => { const said = refuse(args.options); if (said === SLOW) await new Promise(() => {}); if (said) throw new Error(said); return {}; },
                supportedModels: async () => [],
                interrupt: async () => {},
                close() {},
            } as any;
        },
        getSessionInfo: async (id: string) => { sessionInfoReads.push(id); return undefined as any; },
    };
    const receipts: Record<string, string> = {};
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts,
        releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => {},
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    return { sdk, authority, launches, sessionInfoReads };
}

const base: HarnessContext = { spaceId: "s", projectId: "p", cwd: "/tmp", sessionId: "canonical" };

test("a private session launches Claude Code without session persistence", async () => {
    const f = fakeSdk();
    const runtime = await createClaudeRuntime({ ...base, privateSession: true }, f.sdk, f.authority);
    const created = await runtime.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    assert.equal(created.kind, "confirmed");
    assert.equal(f.launches[0]?.persistSession, false);
    // There is no transcript to title or resume from: nothing reads one.
    await runtime.sessions();
    assert.deepEqual(f.sessionInfoReads, []);
});

test("a private session reattached on a new runtime starts fresh without looking for a transcript", async () => {
    const f = fakeSdk();
    const runtime = await createClaudeRuntime({ ...base, privateSession: true }, f.sdk, f.authority);
    await runtime.ensureSession({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp", backendSessionId: "native-1" });
    assert.deepEqual(f.sessionInfoReads, []);
    assert.equal(f.launches[0]?.persistSession, false);
    assert.equal(f.launches[0]?.sessionId, "native-1");
    assert.equal(f.launches[0]?.resume, undefined);
});

test("an ordinary session keeps Claude Code's own transcript", async () => {
    const f = fakeSdk();
    const runtime = await createClaudeRuntime(base, f.sdk, f.authority);
    await runtime.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    assert.equal("persistSession" in f.launches[0]!, false);
});

test("a sandboxed launch names the account folder, the plugin and the MCP config files; none without a sandbox", () => {
    const sandbox = { policy: { enforcer: "bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
    const carried = { POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox), CLAUDE_CONFIG_DIR: "/host/claude" };
    const named = claudeSandboxedEnv(carried, "/data/claude-accounts/a", [{ path: "/data/plugin" }], ["/data/mcp/1.json"]);
    const parsed = JSON.parse(named.POLYTH_LAUNCH_SANDBOX!);
    assert.deepEqual(parsed.readWrite, ["/data/claude-accounts/a"]);
    assert.deepEqual(parsed.readOnly, ["/data/plugin", "/data/mcp/1.json"]);
    assert.equal(named.CLAUDE_CONFIG_DIR, "/host/claude");
    // The default harness keeps the host's login: its folder is named, not dropped.
    const defaults = claudeSandboxedEnv(carried, undefined, undefined, []);
    assert.equal(defaults.CLAUDE_CONFIG_DIR, "/host/claude");
    assert.deepEqual(JSON.parse(defaults.POLYTH_LAUNCH_SANDBOX!).readWrite, ["/host/claude"]);
    const { CLAUDE_CONFIG_DIR: _unset, ...bare } = carried;
    assert.match(JSON.parse(claudeSandboxedEnv(bare, undefined, undefined, []).POLYTH_LAUNCH_SANDBOX!).readWrite[0], /[\\/]\.claude$/);
    const plain = { CLAUDE_CONFIG_DIR: "/host/claude" };
    // A private chat's own folder is the only one of Polyth's it may write.
    const kept = JSON.parse(claudeSandboxedEnv(carried, undefined, undefined, [], "/data/native-private/ses_1/claude").POLYTH_LAUNCH_SANDBOX!);
    assert.deepEqual(kept.readWrite, ["/host/claude", "/data/native-private/ses_1/claude"]);
    assert.equal(claudeSandboxedEnv(plain, "/x", [{ path: "/y" }], ["/z"]), plain);
    assert.equal("POLYTH_LAUNCH_SANDBOX" in plain, false);
});

test("Claude and each of its accounts ask for a longer retelling after a runtime recovery", () => {
    const host = { on: () => ({ dispose() {} }), services: { get: () => undefined } } as never;
    const account = { harnessId: "claude-work", dir: "/nonexistent" } as never;
    for (const provider of [createClaudeProvider(host), createClaudeProvider(host, account)])
        assert.deepEqual(provider.recoveryLimits, { maxMessages: 200, maxChars: 80_000 }, provider.descriptor.id);
});

const there = (path: string) => stat(path).then(() => true, () => false);
/** A private chat Polyth keeps, with a Claude Code folder of its own. */
async function kept(t: TestContext, over: Partial<HarnessContext> = {}, refuse?: Parameters<typeof fakeSdk>[0], options: { resumeTimeoutMs?: number } = {}) {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-private-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, "kept");
    await mkdir(dir);
    const f = fakeSdk(refuse);
    const context: HarnessContext = { ...base, cwd: root, privateSession: true, privateHistoryDir: dir, nativeContinuity: { verified: true }, ...over };
    const start = () => createClaudeRuntime(context, f.sdk, f.authority, { accountDir: join(root, "config"), ...options });
    return { ...f, root, dir, start };
}
const NATIVE = "11111111-2222-4333-8444-555555555555";
const create = { projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" };

test("a private chat Polyth keeps is written to Polyth's file from the first byte", async (t) => {
    const f = await kept(t);
    const runtime = await f.start();
    const created = await runtime.createSessionOperation!(create, "create");
    assert.equal(created.kind, "confirmed");
    const id = (created as { receipt: string }).receipt;
    const file = join(f.dir, `${id}.jsonl`);
    assert.equal(f.launches[0]?.resume, file);
    assert.equal("persistSession" in f.launches[0]!, false);
    assert.equal("sessionId" in f.launches[0]!, false);
    assert.equal((await readFile(file, "utf8")).split("\n").length, 2);
    assert.equal((await runtime.endpoint!()).continuity, "verified");
    // Large outputs Claude Code left in its own folder come to the chat.
    const side = join(f.root, "config", "projects", "-w", id, "tool-results");
    await mkdir(side, { recursive: true });
    await writeFile(join(side, "a.txt"), "large");
    await runtime.dispose();
    assert.equal(await there(side), false);
    assert.equal(await readFile(join(f.dir, id, "-w", "tool-results", "a.txt"), "utf8"), "large");
});

test("a file Claude Code refuses means today's private mode before any turn, with one log line", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const f = await kept(t, {}, (options) => options.resume ? "No conversation found with session ID" : undefined);
    const runtime = await f.start();
    const created = await runtime.createSessionOperation!(create, "create");
    assert.equal(created.kind, "confirmed");
    assert.equal(f.launches.length, 2);
    assert.equal(f.launches[1]?.persistSession, false);
    assert.equal(f.launches[1]?.resume, undefined);
    assert.equal(f.launches[1]?.sessionId, (created as { receipt: string }).receipt);
    assert.equal((await runtime.endpoint!()).continuity, "generation-only");
    assert.equal(await there(join(f.dir, `${(created as { receipt: string }).receipt}.jsonl`)), false);
    const lines = warn.mock.calls.map((call) => call.arguments.join(" "));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes(f.root), false, "no path in the log");
});

test("another start failure is not taken for a refusal", async (t) => {
    const f = await kept(t, {}, () => "Invalid API key");
    const runtime = await f.start();
    const created = await runtime.createSessionOperation!(create, "create").then((value) => value.kind, () => "threw");
    assert.notEqual(created, "confirmed");
    assert.equal(f.launches.length, 1);
    assert.deepEqual(await readdir(f.dir), [], "nothing is left of a chat that never started");
});

test("a checked file continues by its path, with its side files back in place", async (t) => {
    const f = await kept(t);
    await writeFile(join(f.dir, `${NATIVE}.jsonl`), "{}\n");
    const home = join(f.dir, NATIVE, "-w", "tool-results");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "a.txt"), "large");
    const runtime = await f.start();
    await runtime.ensureSession({ ...create, backendSessionId: NATIVE });
    assert.equal(f.launches[0]?.resume, join(f.dir, `${NATIVE}.jsonl`));
    assert.equal(await readFile(join(f.root, "config", "projects", "-w", NATIVE, "tool-results", "a.txt"), "utf8"), "large");
    assert.deepEqual(f.sessionInfoReads, []);
});

test("a file that failed its check, or is gone, is neither continued nor touched", async (t) => {
    const f = await kept(t, { nativeContinuity: { verified: false, nativeSessionId: NATIVE } });
    await writeFile(join(f.dir, `${NATIVE}.jsonl`), "changed\n");
    const runtime = await f.start();
    await runtime.ensureSession({ ...create, backendSessionId: NATIVE });
    assert.equal(f.launches[0]?.resume, undefined);
    assert.equal(f.launches[0]?.persistSession, false);
    assert.equal(await readFile(join(f.dir, `${NATIVE}.jsonl`), "utf8"), "changed\n");
    // Gone after the check passed: a refusal, never an empty conversation.
    let ended = 0;
    const gone = await kept(t, { nativeContinuity: { verified: true, endProof: async () => { ended += 1; } } });
    await assert.rejects((await gone.start()).ensureSession({ ...create, backendSessionId: NATIVE }), { nativeResume: "refused" });
    assert.equal(gone.launches.length, 0);
    assert.equal(ended, 1);
    assert.equal(await there(join(gone.dir, `${NATIVE}.jsonl`)), false);
});

/** A checked file and a Claude Code that fails its resume with `said`. */
async function failingResume(t: TestContext, said: string, options: Parameters<typeof kept>[3] = {}, endProof = async () => {}) {
    let ended = 0;
    const f = await kept(t, { nativeContinuity: { verified: true, endProof: async () => { ended += 1; await endProof(); } } }, () => said, options);
    await writeFile(join(f.dir, `${NATIVE}.jsonl`), "{}\n");
    const error = await (await f.start()).ensureSession({ ...create, backendSessionId: NATIVE }).then(() => undefined, (value: unknown) => value as Error & { nativeResume?: string });
    assert.equal(f.launches.length, 1, "no second conversation is started");
    assert.equal(await readFile(join(f.dir, `${NATIVE}.jsonl`), "utf8"), "{}\n");
    return { error, ended };
}

test("a checked file Claude Code refuses ends its proof and starts nothing in its place", async (t) => {
    const { error, ended } = await failingResume(t, `No conversation found with session ID: ${NATIVE}`);
    assert.equal(error?.nativeResume, "refused");
    assert.equal(ended, 1);
    const older = await failingResume(t, 'Error: --resume requires a valid session ID or session title when used with --print. Provided value "/x.jsonl" is not a UUID');
    assert.equal(older.error?.nativeResume, "refused", "a CLI that does not take a path");
    const unsaved = await failingResume(t, `No conversation found with session ID: ${NATIVE}`, {}, async () => { throw new Error("disk full"); });
    assert.equal(unsaved.error?.nativeResume, "refused");
    assert.match(unsaved.error!.message, /No conversation found/);
});

test("any other failed resume keeps the proof, whatever words the error holds", async (t) => {
    for (const said of [
        "Invalid API key · Please run /login",
        "getaddrinfo ENOTFOUND api.anthropic.com",
        "spawn claude ENOENT",
        "Claude usage limit reached",
        "Could not refresh the token for session ID 42",
        "error: unknown option; see --resume in claude --help",
    ]) {
        const { error, ended } = await failingResume(t, said);
        assert.equal(error?.nativeResume, "not-started", said);
        assert.equal(ended, 0, said);
    }
});

test("a resume that is only slow is given up without ending the proof", async (t) => {
    const { error, ended } = await failingResume(t, SLOW, { resumeTimeoutMs: 20 });
    assert.equal(error?.nativeResume, "not-started");
    assert.equal(ended, 0);
});
