import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { dropEarlyReads, startEarlyReads, takeEarlyRead } from "../src/earlyReads.ts";
import { fetchWithReadRetry } from "../src/transportRetry.ts";

afterEach(() => { dropEarlyReads(); });

interface Sent { path: string; answer(body: unknown, status?: number): void; fail(error?: unknown): void }

/** A server that answers when told to; `sent` lists the requests in order. */
function server(): { sent: Sent[]; fetch: typeof fetch } {
  const sent: Sent[] = [];
  const impl = (input: RequestInfo | URL): Promise<Response> => new Promise((resolve, reject) => {
    sent.push({
      path: String(input),
      answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })),
      fail: (error = new TypeError("Load failed")) => reject(error),
    });
  });
  return { sent, fetch: impl as typeof fetch };
}
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
const paths = (sent: readonly Sent[]): string[] => sent.map((request) => request.path);

test("the code that needs a read takes the one already on its way, once", async () => {
  const early = server();
  const later = server();
  startEarlyReads([{ path: "/api/projects?iconRefs=1" }], { fetch: early.fetch });
  const read = fetchWithReadRetry(later.fetch, "/api/projects?iconRefs=1");
  early.sent[0]!.answer([{ id: "p1" }]);
  assert.deepEqual(await (await read).json(), [{ id: "p1" }]);
  assert.deepEqual(paths(later.sent), [], "nothing is asked for twice");

  // A refresh is a new question: it must not get the launch's answer.
  void fetchWithReadRetry(later.fetch, "/api/projects?iconRefs=1");
  await settled();
  assert.deepEqual(paths(later.sent), ["/api/projects?iconRefs=1"]);
});

test("a read several parts of the launch repeat answers each of them, for a moment", async () => {
  const early = server();
  const later = server();
  startEarlyReads([{ path: "/api/spaces", shared: true }], { fetch: early.fetch, sharedMs: 20 });
  const readers = [fetchWithReadRetry(later.fetch, "/api/spaces"), fetchWithReadRetry(later.fetch, "/api/spaces")];
  early.sent[0]!.answer({ active: "s1" });
  for (const reader of readers) assert.deepEqual(await (await reader).json(), { active: "s1" });
  assert.deepEqual(await (await fetchWithReadRetry(later.fetch, "/api/spaces")).json(), { active: "s1" });
  assert.equal(later.sent.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  void fetchWithReadRetry(later.fetch, "/api/spaces");
  await settled();
  assert.equal(later.sent.length, 1, "after that a read is a read again");
});

test("a refused or failed early read is not the caller's problem: its own request goes out", async () => {
  for (const spoil of [
    (request: Sent) => request.answer({ error: "unauthorized" }, 401),
    (request: Sent) => request.answer({ error: "starting" }, 503),
    (request: Sent) => request.fail(),
  ]) {
    dropEarlyReads();
    const early = server();
    const later = server();
    startEarlyReads([{ path: "/api/settings/client" }], { fetch: early.fetch });
    const read = fetchWithReadRetry(later.fetch, "/api/settings/client");
    spoil(early.sent[0]!);
    await settled();
    assert.deepEqual(paths(later.sent), ["/api/settings/client"]);
    later.sent[0]!.answer({ rev: 3 });
    assert.deepEqual(await (await read).json(), { rev: 3 });
  }
});

test("only so many go out at once, in order; one asked for meanwhile is left to its caller", async () => {
  const early = server();
  const later = server();
  startEarlyReads(["/api/a", "/api/b", "/api/c", "/api/d"].map((path) => ({ path })), { fetch: early.fetch, lanes: 2 });
  assert.deepEqual(paths(early.sent), ["/api/a", "/api/b"]);
  void fetchWithReadRetry(later.fetch, "/api/c");
  await settled();
  assert.deepEqual(paths(later.sent), ["/api/c"], "not sent yet, so waiting for it would only be slower");
  early.sent[0]!.answer({});
  await settled();
  assert.deepEqual(paths(early.sent), ["/api/a", "/api/b", "/api/d"], "and it is not sent a second time");
});

test("a change drops what was read before it, and nothing else", async () => {
  const early = server();
  const later = server();
  startEarlyReads([{ path: "/api/settings/client" }, { path: "/api/projects?iconRefs=1" }], { fetch: early.fetch });
  for (const request of early.sent) request.answer({ old: true });
  void fetchWithReadRetry(later.fetch, "/api/settings/client", { method: "PUT", body: "{}" });
  void fetchWithReadRetry(later.fetch, "/api/settings/client");
  const projects = await fetchWithReadRetry(later.fetch, "/api/projects?iconRefs=1");
  assert.deepEqual(await projects.json(), { old: true });
  assert.deepEqual(paths(later.sent), ["/api/settings/client", "/api/settings/client"]);
});

test("a caller's own deadline ends its wait for an early read", async () => {
  const early = server();
  startEarlyReads([{ path: "/api/sessions/s1" }], { fetch: early.fetch });
  const controller = new AbortController();
  const read = fetchWithReadRetry(server().fetch, "/api/sessions/s1", { signal: controller.signal });
  controller.abort(new Error("too slow"));
  await assert.rejects(read, /too slow/);
});

test("a request that asks for more than the address says is never answered by an early read", async () => {
  const early = server();
  const later = server();
  startEarlyReads([{ path: "/api/spaces" }], { fetch: early.fetch });
  void fetchWithReadRetry(later.fetch, "/api/spaces", { headers: { "x-space": "other" } });
  await settled();
  assert.deepEqual(paths(later.sent), ["/api/spaces"]);
});

test("an early read nobody asked for is forgotten", async () => {
  const early = server();
  startEarlyReads([{ path: "/api/sessions/s1" }], { fetch: early.fetch, keepMs: 10 });
  early.sent[0]!.answer({ id: "s1" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(takeEarlyRead("/api/sessions/s1"), undefined);
});
