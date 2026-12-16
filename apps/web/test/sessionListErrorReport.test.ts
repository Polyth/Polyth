import test from "node:test";
import assert from "node:assert/strict";
import { failureNotice } from "../src/errorReport.ts";

test("a failed session mutation keeps the friendly text and a full copyable report", () => {
  const error = Object.assign(new Error("boom: unconfirmed"), {
    status: 502,
    code: "outcome-unknown",
    details: "runtime did not confirm",
    requestId: "req-42",
  });
  const shown = "Polyth didn't get a confirmation that this finished";
  const notice = failureNotice(shown, error, "Delete chat");
  assert.equal(notice.message, shown);
  const report = notice.action.report ?? "";
  for (const line of [
    "Action: Delete chat",
    `Shown: ${shown}`,
    "Error: Error: boom: unconfirmed",
    "HTTP status: 502",
    "Code: outcome-unknown",
    "Request id: req-42",
    "Details: runtime did not confirm",
  ]) assert.ok(report.includes(line), line);
});
