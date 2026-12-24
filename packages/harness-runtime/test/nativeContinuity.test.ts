import assert from "node:assert/strict";
import test from "node:test";
import { recordedNativeContinuity } from "../src/nativeContinuity.ts";

test("a runtime promises continuity only for a native session Polyth checked or will record from the start", () => {
  assert.equal(recordedNativeContinuity({}, ""), "generation-only", "nothing checked");
  assert.equal(recordedNativeContinuity({ nativeContinuity: { verified: true } }, "n1"), "verified");
  assert.equal(recordedNativeContinuity({ nativeContinuity: { verified: true } }, ""), "verified", "a new chat");
  assert.equal(recordedNativeContinuity({ nativeContinuity: { verified: true }, remote: true }, "n1"), "generation-only", "a remote leg");
  assert.equal(recordedNativeContinuity({ nativeContinuity: { verified: true }, privateSession: true }, "n1"), "generation-only", "a private chat");
  assert.equal(recordedNativeContinuity({ nativeContinuity: { verified: true }, privateSession: true, privateHistoryDir: "/kept" }, "n1"), "verified", "a private chat Polyth keeps");
  const failed = { nativeContinuity: { verified: false as const, nativeSessionId: "old" } };
  assert.equal(recordedNativeContinuity(failed, ""), "generation-only", "before it reopens the session that failed");
  assert.equal(recordedNativeContinuity(failed, "old"), "generation-only", "bound to the session that failed");
  assert.equal(recordedNativeContinuity(failed, "fresh"), "verified", "the new session it started instead");
});
