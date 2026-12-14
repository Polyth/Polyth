import assert from "node:assert/strict";
import { test } from "node:test";
import { acpRejectionMessage } from "../src/index.ts";

test("an agent's sign-in refusal reads as a sign-in problem", () => {
    // Grok Build 2.x answers session/new this way until it is signed in.
    const message = acpRejectionMessage("Grok Build", { code: "runtime-rejected", rpcCode: -32000, remoteMessage: "Authentication required" });
    assert.match(message, /^Grok Build is not signed in \(Authentication required\)/);
    assert.match(message, /Settings → Harnesses/);
});

test("other refusals keep the agent's reason", () => {
    assert.equal(acpRejectionMessage("Cursor", { remoteMessage: "Invalid cwd" }), "ACP agent rejected the request: Invalid cwd");
});

test("a refusal without a reason keeps the generic message", () => {
    assert.equal(acpRejectionMessage("Cursor", { code: "runtime-rejected" }), "ACP agent rejected the request");
    assert.equal(acpRejectionMessage("Cursor", undefined), "ACP agent rejected the request");
});

test("a long reason is bounded", () => {
    assert.ok(acpRejectionMessage("X", { remoteMessage: "e".repeat(5000) }).length < 400);
});
