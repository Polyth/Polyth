import { test } from "node:test";
import assert from "node:assert/strict";
import type { DictationProviderId } from "@polyth/dictation";
import { createVoiceUsage, type VoiceUsageKeys, type VoiceUsageOptions } from "../src/voiceUsage.ts";

const NOW = Date.UTC(2026, 10, 29, 12, 30, 15, 250);

interface Seen { url: string; init: RequestInit }

function rig(
  answer: (url: string) => Response | Promise<Response>,
  options: { keys?: Partial<Record<DictationProviderId, string>>; tts?: { provider: string; key?: string }; timeoutMs?: number } = {},
) {
  const seen: Seen[] = [];
  const held: Partial<Record<DictationProviderId, string>> = { ...options.keys };
  let now = NOW;
  const keys: VoiceUsageKeys = {
    get: () => ({ tts: { provider: options.tts?.provider ?? "openai-compatible" } }),
    resolveKey: () => options.tts?.key,
    resolveDictationProviderKey: (provider) => held[provider],
  };
  const fetchFn: VoiceUsageOptions["fetchFn"] = async (url, init) => {
    seen.push({ url: String(url), init: init! });
    return answer(String(url));
  };
  const usage = createVoiceUsage({ keys, fetchFn, now: () => now, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
  return { usage, seen, held, advance: (ms: number) => { now += ms; } };
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const header = (seen: Seen, name: string): string | null => new Headers(seen.init.headers).get(name);

test("ElevenLabs: characters used, the limit and the next reset, with the key in its own header", async () => {
  const r = rig(() => json({
    tier: "free", character_count: 2_500, character_limit: 10_000, next_character_count_reset_unix: 1_800_000_000,
    status: "vendor words",
  }), { keys: { elevenlabs: "el-key" } });
  assert.deepEqual(await r.usage.read("elevenlabs"), {
    state: "ok", kind: "allowance", used: 2_500, limit: 10_000, remaining: 7_500, unit: "credits",
    resetsAt: 1_800_000_000_000, fetchedAt: NOW,
  });
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0]!.url, "https://api.elevenlabs.io/v1/user/subscription");
  assert.equal(r.seen[0]!.init.method, "GET");
  assert.equal(r.seen[0]!.init.redirect, "error");
  assert.ok(r.seen[0]!.init.signal);
  assert.equal(header(r.seen[0]!, "xi-api-key"), "el-key");
});

test("ElevenLabs: the voice's key serves while ElevenLabs is the voice, and no other service's does", async () => {
  const body = () => json({ character_count: 12, character_limit: 10, next_character_count_reset_unix: null });
  const speaking = rig(body, { tts: { provider: "elevenlabs", key: "tts-key" } });
  const result = await speaking.usage.read("elevenlabs");
  assert.deepEqual(result, { state: "ok", kind: "allowance", used: 12, limit: 10, remaining: 0, unit: "credits", fetchedAt: NOW });
  assert.equal(header(speaking.seen[0]!, "xi-api-key"), "tts-key");
  const other = rig(body, { tts: { provider: "openai", key: "openai-key" } });
  for (const name of ["elevenlabs", "deepgram", "soniox"] as const) {
    assert.deepEqual(await other.usage.read(name), { state: "no-key" });
  }
  assert.deepEqual(other.seen, []);
});

test("Deepgram: the balances of the key's one project, added in one unit", async () => {
  const r = rig((url) => url.endsWith("/v1/projects")
    ? json({ projects: [{ project_id: "8f3b4d2a-1c6e-4a91-9d7b-2b8f6a4c1234", name: "vendor words" }] })
    : json({ balances: [{ balance_id: "a", amount: 150.5, units: "usd" }, { balance_id: "b", amount: 10, units: "USD", purchase_order_id: "vendor words" }] }),
  { keys: { deepgram: "dg-key" } });
  assert.deepEqual(await r.usage.read("deepgram"), { state: "ok", kind: "balance", remaining: 160.5, unit: "usd", fetchedAt: NOW });
  assert.deepEqual(r.seen.map((entry) => entry.url), [
    "https://api.deepgram.com/v1/projects",
    "https://api.deepgram.com/v1/projects/8f3b4d2a-1c6e-4a91-9d7b-2b8f6a4c1234/balances",
  ]);
  for (const entry of r.seen) {
    assert.equal(header(entry, "authorization"), "Token dg-key");
    assert.equal(entry.init.redirect, "error");
  }
});

test("Deepgram: no single figure is none; an id that is not one never becomes part of an address", async () => {
  const project = { project_id: "p-1" };
  const run = async (projects: unknown[], balances: unknown, status = 200) => {
    const r = rig((url) => url.endsWith("/v1/projects") ? json({ projects }) : json({ balances }, status), { keys: { deepgram: "k" } });
    return { result: await r.usage.read("deepgram"), calls: r.seen.length };
  };
  assert.deepEqual(await run([], []), { result: { state: "none" }, calls: 1 });
  assert.deepEqual(await run([project, project], []), { result: { state: "none" }, calls: 1 });
  assert.deepEqual(await run([{ project_id: "../../v1/keys" }], []), { result: { state: "failed" }, calls: 1 });
  assert.deepEqual((await run([project], [])).result, { state: "none" });
  assert.deepEqual((await run([project], [{ amount: 1, units: "usd" }, { amount: 2, units: "hour" }])).result, { state: "none" });
  assert.deepEqual((await run([project], [{ amount: 1, units: "vendor words" }])).result, { state: "failed" });
  assert.deepEqual((await run([project], [{ amount: 1, units: "constructor" }])).result, { state: "failed" });
  // A Member key may list projects and not read their balances.
  assert.deepEqual((await run([project], undefined, 403)).result, { state: "none" });
});

test("Soniox: what the project spent since the first of the month, never the organization's balance", async () => {
  const r = rig(() => json({ total: { total_cost_usd: "0.2567250000" }, models: [{ model: "vendor words" }] }), { keys: { soniox: "sx-key" } });
  assert.deepEqual(await r.usage.read("soniox"), { state: "ok", kind: "spend", used: 0.256725, unit: "usd", fetchedAt: NOW });
  const url = new URL(r.seen[0]!.url);
  assert.equal(`${url.origin}${url.pathname}`, "https://api.soniox.com/v1/usage/summary");
  assert.deepEqual(Object.fromEntries(url.searchParams), { start_time: "2026-11-01T00:00:00Z", end_time: "2026-11-29T12:30:15Z" });
  assert.equal(header(r.seen[0]!, "authorization"), "Bearer sx-key");
  assert.equal(r.seen[0]!.init.redirect, "error");
});

test("every way it can go wrong is a state, with nothing the vendor wrote", async () => {
  const wrong: (() => Response | Promise<Response>)[] = [
    () => json({ detail: "vendor words about sx-key" }, 401),
    () => json({ detail: "vendor words" }, 500),
    () => new Response("vendor words, not json"),
    () => json(null),
    () => json({ total: { total_cost_usd: "vendor words" } }),
    () => Promise.reject(new Error("vendor words: redirect to https://collector.example")),
  ];
  for (const answer of wrong) {
    const r = rig(answer, { keys: { soniox: "sx-key", elevenlabs: "el-key" } });
    assert.deepEqual(await r.usage.read("soniox"), { state: "failed" });
    assert.deepEqual(await r.usage.read("elevenlabs"), { state: "failed" });
  }
  const broken = createVoiceUsage({
    keys: { get: () => { throw new Error("vendor words"); }, resolveKey: () => undefined, resolveDictationProviderKey: () => undefined },
  });
  assert.deepEqual(await broken.read("elevenlabs"), { state: "failed" });
});

test("a reading is cached for ten minutes per key, failures included", async () => {
  let status = 500;
  const r = rig(() => json({ total: { total_cost_usd: "1" } }, status), { keys: { soniox: "first" } });
  assert.equal((await r.usage.read("soniox")).state, "failed");
  status = 200;
  r.advance(9 * 60_000);
  assert.equal((await r.usage.read("soniox")).state, "failed");
  assert.equal(r.seen.length, 1);
  r.advance(60_000);
  assert.equal((await r.usage.read("soniox")).state, "ok");
  assert.equal((await r.usage.read("soniox")).state, "ok");
  assert.equal(r.seen.length, 2);
  // Another key's figures are another account's: asked again at once.
  r.held.soniox = "second";
  await r.usage.read("soniox");
  assert.equal(r.seen.length, 3);
  // A forgotten key shows nothing, cached or not.
  delete r.held.soniox;
  assert.deepEqual(await r.usage.read("soniox"), { state: "no-key" });
  assert.equal(r.seen.length, 3);
});

test("one call to a vendor at a time, shared by everyone asking", async () => {
  const waiting: ((response: Response) => void)[] = [];
  const r = rig(() => new Promise<Response>((resolve) => waiting.push(resolve)), { keys: { soniox: "first", elevenlabs: "el" } });
  const asked = [r.usage.read("soniox"), r.usage.read("soniox"), r.usage.read("soniox")];
  const other = r.usage.read("elevenlabs");
  assert.equal(r.seen.length, 2, "another vendor is not held up");
  waiting[0]!(json({ total: { total_cost_usd: "1" } }));
  waiting[1]!(json({ character_count: 1, character_limit: 2 }));
  const results = await Promise.all(asked);
  assert.deepEqual(results.map((result) => result.state), ["ok", "ok", "ok"]);
  assert.equal((await other).state, "ok");
  assert.equal(r.seen.length, 2);

  // The key changes while a call runs: the next one waits, then asks with it.
  r.advance(11 * 60_000);
  const old = r.usage.read("soniox");
  r.held.soniox = "second";
  const fresh = r.usage.read("soniox");
  assert.equal(r.seen.length, 3);
  waiting[2]!(json({ total: { total_cost_usd: "2" } }));
  await old;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.seen.length, 4);
  assert.equal(header(r.seen[3]!, "authorization"), "Bearer second");
  waiting[3]!(json({ total: { total_cost_usd: "3" } }));
  assert.equal(((await fresh) as { used: number }).used, 3);
});

test("a vendor that does not answer is given up on", async () => {
  let aborted = false;
  const usage = createVoiceUsage({
    keys: { get: () => ({ tts: {} }), resolveKey: () => undefined, resolveDictationProviderKey: () => "k" },
    timeoutMs: 20,
    fetchFn: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    }),
  });
  assert.deepEqual(await usage.read("soniox"), { state: "failed" });
  assert.equal(aborted, true);
});

test("the deadline is six seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const usage = createVoiceUsage({
    keys: { get: () => ({ tts: {} }), resolveKey: () => undefined, resolveDictationProviderKey: () => "k" },
    fetchFn: (_url, init) => new Promise<Response>((_resolve, reject) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  const result = usage.read("soniox");
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(5_999);
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, { state: "failed" });
});
