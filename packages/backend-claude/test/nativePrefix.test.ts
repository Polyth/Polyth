import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import type { createProcessAuthority } from "@polyth/harness-runtime";
import { claudeProjectDir, claudeForkPoint } from "../src/history.ts";
import { createClaudeRuntime } from "../src/index.ts";

const SRC = "11111111-1111-4111-8111-111111111111";
const FORK1 = "22222222-2222-4222-8222-222222222222";
const FORK2 = "33333333-3333-4333-8333-333333333333";
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const entry = (uuid: string, parentUuid: string | null, extra: Record<string, unknown> = {}) => line({ type: "user", uuid, parentUuid, ...extra });

async function fixture(files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-prefix-"));
    const cwd = join(root, "workspace");
    const projectsDir = join(root, "projects");
    const dir = claudeProjectDir(cwd, projectsDir);
    await mkdir(dir, { recursive: true });
    for (const [id, body] of Object.entries(files)) await writeFile(join(dir, `${id}.jsonl`), body);
    return { root, cwd, projectsDir };
}

test("claudeForkPoint returns the parent of the prompt entry", async () => {
    const f = await fixture({ [SRC]: entry("a", null) + entry("b", "a") + entry("p2", "b") + entry("c", "p2") });
    try {
        assert.equal(await claudeForkPoint({ cwd: f.cwd, sessionId: SRC, beforeTurnId: "p2", projectsDir: f.projectsDir }), "b");
    } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("claudeForkPoint has no cut for the first prompt, an unknown turn or a broken chain", async () => {
    const f = await fixture({ [SRC]: entry("a", null) + entry("b", "a") + entry("orphan", "missing") });
    try {
        const ask = (beforeTurnId: string, sessionId = SRC) => claudeForkPoint({ cwd: f.cwd, sessionId, beforeTurnId, projectsDir: f.projectsDir });
        assert.equal(await ask("a"), undefined);
        assert.equal(await ask("nope"), undefined);
        assert.equal(await ask("orphan"), undefined);
        assert.equal(await ask("b", FORK1), undefined);
    } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("claudeForkPoint ignores sidechain entries", async () => {
    const f = await fixture({ [SRC]: entry("a", null) + entry("side", "a", { isSidechain: true }) + entry("b", "a") });
    try {
        assert.equal(await claudeForkPoint({ cwd: f.cwd, sessionId: SRC, beforeTurnId: "side", projectsDir: f.projectsDir }), undefined);
    } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("claudeForkPoint walks one and two levels of fork lineage", async () => {
    const from = (sessionId: string, messageUuid: string) => ({ forkedFrom: { sessionId, messageUuid } });
    const f = await fixture({
        [SRC]: entry("a", null) + entry("b", "a") + entry("p2", "b") + entry("c", "p2"),
        [FORK1]: entry("a1", null, from(SRC, "a")) + entry("b1", "a1", from(SRC, "b")) + entry("p21", "b1", from(SRC, "p2")) + entry("c1", "p21", from(SRC, "c")),
        [FORK2]: entry("a2", null, from(FORK1, "a1")) + entry("b2", "a2", from(FORK1, "b1")) + entry("p22", "b2", from(FORK1, "p21")),
    });
    try {
        const ask = (sessionId: string) => claudeForkPoint({ cwd: f.cwd, sessionId, beforeTurnId: "p2", projectsDir: f.projectsDir });
        assert.equal(await ask(SRC), "b");
        assert.equal(await ask(FORK1), "b1");
        assert.equal(await ask(FORK2), "b2");
    } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("claudeForkPoint refuses a session id that is not a UUID", async () => {
    const f = await fixture({ [SRC]: entry("a", null) + entry("b", "a") });
    try {
        assert.equal(await claudeForkPoint({ cwd: f.cwd, sessionId: "../" + SRC, beforeTurnId: "b", projectsDir: f.projectsDir }), undefined);
    } finally { await rm(f.root, { recursive: true, force: true }); }
});

function fakeSdk() {
    const launches: Array<Record<string, unknown>> = [];
    const forks: Array<{ id: string; options: any }> = [];
    const sdk = {
        query(args: any) {
            launches.push(args.options);
            return {
                async *[Symbol.asyncIterator]() { await new Promise<void>(() => {}); },
                initializationResult: async () => ({}),
                supportedModels: async () => [],
                interrupt: async () => {},
                close() {},
            } as any;
        },
        getSessionInfo: async () => ({ customTitle: "Source title" }) as any,
        forkSession: async (id: string, options: any) => { forks.push({ id, options }); return { sessionId: FORK1 }; },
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
    return { sdk, authority, launches, forks };
}

async function withRuntime(files: Record<string, string>, privateSession: boolean, run: (f: ReturnType<typeof fakeSdk>, cwd: string, runtime: Awaited<ReturnType<typeof createClaudeRuntime>>) => Promise<void>) {
    const fx = await fixture({});
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(fx.root, "config");
    try {
        const cwd = join(fx.root, "workspace");
        const dir = claudeProjectDir(cwd, join(fx.root, "config", "projects"));
        await mkdir(dir, { recursive: true });
        for (const [id, body] of Object.entries(files)) await writeFile(join(dir, `${id}.jsonl`), body);
        const f = fakeSdk();
        const context: HarnessContext = { spaceId: "s", projectId: "p", cwd, sessionId: "canonical", ...(privateSession ? { privateSession: true } : {}) };
        await run(f, cwd, await createClaudeRuntime(context, f.sdk, f.authority));
    } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
        await rm(fx.root, { recursive: true, force: true });
    }
}

const transcript = { [SRC]: entry("a", null) + entry("b", "a") + entry("op-2", "b") };
const request = (cwd: string, beforeTurnId: string) => ({ target: { projectId: "p", sessionId: "canonical", title: "Polyth title", cwd }, sourceBackendSessionId: SRC, beforeTurnId });

test("a prefix creation forks the native session at the parent entry and resumes the fork", async () => {
    await withRuntime(transcript, false, async (f, cwd, runtime) => {
        const outcome = await runtime.createSessionFromPrefixOperation!(request(cwd, "op-2"), "prefix-1");
        assert.equal(outcome.kind, "confirmed");
        assert.equal((outcome as any).value.backendSessionId, FORK1);
        assert.equal(f.forks.length, 1);
        assert.equal(f.forks[0]!.id, SRC);
        assert.deepEqual(f.forks[0]!.options, { dir: cwd, upToMessageId: "b", title: "Source title" });
        assert.equal(f.launches[0]?.resume, FORK1);
        assert.equal(f.launches[0]?.sessionId, undefined);
    });
});

test("a retried prefix operation does not fork twice", async () => {
    await withRuntime(transcript, false, async (f, cwd, runtime) => {
        await runtime.createSessionFromPrefixOperation!(request(cwd, "op-2"), "prefix-1");
        const again = await runtime.createSessionFromPrefixOperation!(request(cwd, "op-2"), "prefix-1");
        assert.equal(again.kind, "confirmed");
        assert.equal((again as any).value.backendSessionId, FORK1);
        assert.equal(f.forks.length, 1);
    });
});

test("a turn missing from the transcript is a history mismatch and starts nothing", async () => {
    await withRuntime(transcript, false, async (f, cwd, runtime) => {
        const outcome = await runtime.createSessionFromPrefixOperation!(request(cwd, "ghost"), "prefix-2");
        assert.equal(outcome.kind, "rejected");
        assert.equal((outcome as any).code, "history-mismatch");
        assert.equal(f.forks.length, 0);
        assert.equal(f.launches.length, 0);
    });
});

test("a private session cannot be created from a prefix", async () => {
    await withRuntime(transcript, true, async (f, cwd, runtime) => {
        const outcome = await runtime.createSessionFromPrefixOperation!(request(cwd, "op-2"), "prefix-3");
        assert.equal(outcome.kind, "rejected");
        assert.equal((outcome as any).code, "unsupported");
        assert.equal(f.forks.length, 0);
        assert.equal(f.launches.length, 0);
    });
});
