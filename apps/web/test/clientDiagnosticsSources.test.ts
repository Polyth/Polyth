import test from "node:test";
import assert from "node:assert/strict";
import { clientDiagnosticEvents, resetClientDiagnosticsForTest } from "../src/clientDiagnostics/ring.ts";
import { installGlobalCaptures, type DiagnosticsGlobal } from "../src/clientDiagnostics/sources.ts";

function fakeGlobal(fetchImpl?: typeof fetch) {
  const target = new EventTarget();
  const doc = new EventTarget() as EventTarget & { visibilityState: string };
  doc.visibilityState = "hidden";
  const printed: unknown[][] = [];
  const g: DiagnosticsGlobal = {
    console: { warn: (...args) => printed.push(args), error: (...args) => printed.push(args) },
    addEventListener: (type, listener) => target.addEventListener(type, listener),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    document: doc,
  };
  return { g, target, doc, printed };
}

test("installing twice wraps console once", () => {
  resetClientDiagnosticsForTest();
  const { g, printed } = fakeGlobal();
  installGlobalCaptures(g);
  installGlobalCaptures(g);
  g.console.warn("x");
  assert.equal(clientDiagnosticEvents().length, 1);
  assert.deepEqual(printed, [["x"]]);
});

test("console errors are redacted before the ring", () => {
  resetClientDiagnosticsForTest();
  const { g } = fakeGlobal();
  installGlobalCaptures(g);
  g.console.error("auth failed", "Bearer abc.def", new Error("at /home/serhii/x"));
  const [event] = clientDiagnosticEvents();
  assert.equal(event?.kind, "console");
  assert.equal(event?.name, "error");
  assert.equal(event?.data?.["text"], "auth failed Bearer [redacted] Error: at ~/x");
});

test("failed fetches record method, path without query, status; the response is returned as is", async () => {
  resetClientDiagnosticsForTest();
  const response = new Response("nope", { status: 503 });
  const { g } = fakeGlobal(async () => response);
  installGlobalCaptures(g, () => 100);
  const got = await g.fetch!("/api/x?token=1", { method: "post" });
  assert.equal(got, response);
  const [event] = clientDiagnosticEvents();
  assert.deepEqual({ kind: event?.kind, name: event?.name, data: event?.data }, {
    kind: "http",
    name: "fail",
    data: { method: "POST", path: "/api/x", status: 503, ms: 0 },
  });
});

test("ok fetches and aborted fetches are not recorded; network errors are", async () => {
  resetClientDiagnosticsForTest();
  let mode: "ok" | "abort" | "net" = "ok";
  const { g } = fakeGlobal(async () => {
    if (mode === "abort") throw new DOMException("aborted", "AbortError");
    if (mode === "net") throw new TypeError("Load failed");
    return new Response("{}", { status: 200 });
  });
  installGlobalCaptures(g);
  await g.fetch!(new URL("https://h.example/api/ok"));
  mode = "abort";
  await assert.rejects(g.fetch!("/api/a"));
  mode = "net";
  await assert.rejects(g.fetch!("/api/n#x"));
  const events = clientDiagnosticEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.data?.["path"], "/api/n");
  assert.equal(events[0]?.data?.["status"], null);
  assert.equal(events[0]?.data?.["error"], "Load failed");
});

test("lifecycle, uncaught errors and rejections are recorded", () => {
  resetClientDiagnosticsForTest();
  const { g, target, doc } = fakeGlobal();
  installGlobalCaptures(g);
  target.dispatchEvent(new Event("pagehide"));
  doc.dispatchEvent(new Event("visibilitychange"));
  const error = Object.assign(new Event("error"), {
    error: new Error("boom"),
    filename: "https://h.example/a.js?v=1",
    lineno: 3,
    colno: 7,
  });
  target.dispatchEvent(error);
  target.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "plain" }));
  const events = clientDiagnosticEvents();
  assert.deepEqual(events.map((event) => `${event.kind}/${event.name}`), [
    "lifecycle/pagehide",
    "lifecycle/visibility",
    "error/window",
    "error/rejection",
  ]);
  assert.equal(events[1]?.data?.["state"], "hidden");
  assert.equal(events[2]?.data?.["message"], "Error: boom");
  assert.equal(events[2]?.data?.["source"], "https://h.example/a.js");
  assert.equal(events[2]?.data?.["line"], 3);
  assert.equal(events[3]?.data?.["message"], "plain");
});
