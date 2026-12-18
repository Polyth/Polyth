import assert from "node:assert/strict";
import { test } from "node:test";
import { createAcpRuntime } from "@polyth/backend-acp";
import { fakeRpc } from "../../harness-runtime/test/rpcPeer.ts";
import { classifyCursorPromptFailure } from "../src/failures.ts";
import { createCursorProfile } from "../src/serverEntry.ts";

const context = { spaceId: "s", projectId: "p", cwd: "/tmp", sessionId: "canonical" };

async function rejection(remoteMessage: string | undefined, rpcCode = -32603) {
    const f = fakeRpc();
    f.handle(async (method) => {
        if (method === "session/new") return { sessionId: "native" };
        if (method === "session/prompt") {
            throw Object.assign(new Error("runtime rejected"), { code: "runtime-rejected", rpcCode, ...(remoteMessage === undefined ? {} : { remoteMessage }) });
        }
        return {};
    });
    const rt = createAcpRuntime(context, f.rpc, "cursor", undefined, "Grok", { classifyPromptFailure: classifyCursorPromptFailure });
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const outcome = await rt.startTurnOperation!({ sessionId: "canonical", text: "hi" }, "turn");
    await rt.dispose();
    return outcome;
}

test("the Cursor profile wires the classifier", () => {
    assert.equal(createCursorProfile().classifyPromptFailure, classifyCursorPromptFailure);
});

test("an auth refusal is auth with the agent's reason", async () => {
    const outcome = await rejection("[unauthenticated] Please log in again");
    assert.equal(outcome.kind, "rejected");
    assert.equal((outcome as { code: string }).code, "auth");
    assert.match((outcome as { message: string }).message, /Please log in again/);
});

test("quota, rate, model and context refusals are classified and keep the reason", () => {
    const cases: Array<[string, string, string | undefined]> = [
        ["You have reached your usage limit", "quota-exhausted", "quota"],
        ["429 Too Many Requests", "rate-limited", "rate"],
        ["Model grok-4.7 is not available for your plan", "model-unavailable", undefined],
        ["Prompt is too long for the context window", "context-full", undefined],
    ];
    for (const [text, code, scope] of cases) {
        const failure = classifyCursorPromptFailure({ rpcCode: -32603, message: text });
        assert.equal(failure?.code, code, text);
        assert.equal(failure?.admitted, false, text);
        assert.ok(failure?.message.includes(text), text);
        assert.equal(failure?.retry?.scope, scope, text);
    }
});

test("a model the account is not entitled to reads as a model access problem", async () => {
    // Cursor Agent's real answer when the account's rollout lacks Grok Build.
    const text = "Invalid params: Permission Denied: Grok Build isn't available for this account yet.";
    const failure = classifyCursorPromptFailure({ rpcCode: -32602, message: text });
    assert.equal(failure?.code, "model-unavailable");
    assert.equal(failure?.admitted, false);
    assert.match(failure!.message, /^This Cursor account has no access to the selected model; pick another model: /);
    assert.ok(failure!.message.includes("Grok Build isn't available for this account yet."));
    const outcome = await rejection(text, -32602) as { kind: string; message: string };
    assert.equal(outcome.kind, "rejected");
    assert.doesNotMatch(outcome.message, /refused the prompt/);
    assert.match(outcome.message, /no access to the selected model/);
});

test("an unclassified reason is preserved, truncated and redacted instead of the generic message", async () => {
    const outcome = await rejection("Something odd happened with Bearer abcdef1234567890abcdef " + "x".repeat(600));
    assert.equal(outcome.kind, "rejected");
    const { code, message } = outcome as { code: string; message: string };
    assert.equal(code, "runtime-rejected");
    assert.notEqual(message, "ACP rejected the prompt");
    assert.match(message, /Something odd happened/);
    assert.ok(!message.includes("abcdef1234567890"));
    assert.ok(message.length < 480);
});

test("only the agent's own words mark a turn admitted", () => {
    assert.equal(classifyCursorPromptFailure({ message: "turn failed: boom" })?.admitted, true);
    assert.equal(classifyCursorPromptFailure({ message: "boom" })?.admitted, false);
});

test("an empty reason falls back to the generic rejection", async () => {
    assert.equal(classifyCursorPromptFailure({ message: "   " }), undefined);
    assert.deepEqual(await rejection(""), { kind: "rejected", code: "runtime-rejected", message: "ACP rejected the prompt" });
    assert.deepEqual(await rejection(undefined), { kind: "rejected", code: "runtime-rejected", message: "ACP rejected the prompt" });
});

async function rejectionWithData(rpcData: unknown, remoteMessage = "Invalid params") {
    const f = fakeRpc();
    f.handle(async (method) => {
        if (method === "session/new") return { sessionId: "native" };
        if (method === "session/prompt") {
            throw Object.assign(new Error("runtime rejected"), { code: "runtime-rejected", rpcCode: -32602, remoteMessage, ...(rpcData === undefined ? {} : { rpcData }) });
        }
        return {};
    });
    const rt = createAcpRuntime(context, f.rpc, "cursor", undefined, "Grok", { classifyPromptFailure: classifyCursorPromptFailure });
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const outcome = await rt.startTurnOperation!({ sessionId: "canonical", text: "hi" }, "turn");
    await rt.dispose();
    return outcome as { kind: string; code: string; message: string };
}

test("an opaque Invalid params keeps the field detail from error.data", async () => {
    const outcome = await rejectionWithData({ prompt: { 0: { text: { _errors: ["Invalid input: expected string, received undefined"] } } } });
    assert.equal(outcome.kind, "rejected");
    assert.equal(outcome.code, "runtime-rejected");
    assert.equal(outcome.message, "Cursor Agent refused the prompt: Invalid params: prompt[0].text: Invalid input: expected string, received undefined");
});

test("error.data detail is redacted and the message stays bounded", async () => {
    const secret = await rejectionWithData({ prompt: { _errors: ["bad Bearer abcdef1234567890abcdef and sk-abcdefghijklmnop1234"] } });
    assert.ok(!secret.message.includes("abcdef1234567890"));
    assert.ok(!secret.message.includes("sk-abcdefghijklmnop"));
    assert.match(secret.message, /prompt: bad/);
    const huge = await rejectionWithData({ prompt: { _errors: ["x".repeat(5000)] }, other: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, { _errors: ["e".repeat(100)] }])) });
    assert.ok(huge.message.length < 480, String(huge.message.length));
});

test("without error.data the opaque message is unchanged and -32602 is not classified", async () => {
    const outcome = await rejectionWithData(undefined);
    assert.equal(outcome.message, "Cursor Agent refused the prompt: Invalid params");
    const failure = classifyCursorPromptFailure({ rpcCode: -32602, message: "Invalid params", data: { model: { _errors: ["unknown model"] } } });
    assert.equal(failure?.code, undefined);
    assert.equal(failure?.admitted, false);
    assert.match(failure!.message, /model: unknown model/);
});
