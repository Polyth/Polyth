// Soniox recognition with a fake socket and a stubbed fetch; no live call.
import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSonioxSttAdapter, DICTATION_FORMAT, DictationError, recordingModelFor } from "@polyth/dictation";
import { sonioxLanguage } from "../src/soniox.ts";

class FakeSocket extends EventEmitter {
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  closedWith: number | undefined;
  send(data: string | Uint8Array, callback?: (error?: Error) => void): void {
    this.sent.push(data);
    callback?.();
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.closedWith = code;
    queueMicrotask(() => this.emit("close", code, Buffer.from(reason)));
  }
  open(): void {
    this.readyState = 1;
    this.emit("open");
  }
  receive(message: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const rejectsWith = (code: string) => (error: unknown) => error instanceof DictationError && error.code === code;

function live(options: { language?: string; context?: Parameters<ReturnType<typeof createSonioxSttAdapter>["createStream"]>[0]["context"]; keepAliveMs?: number; finalTimeoutMs?: number } = {}) {
  const socket = new FakeSocket();
  const seen = { url: "", headers: {} as Record<string, string> };
  const adapter = createSonioxSttAdapter({
    apiKey: "soniox-secret",
    ...(options.keepAliveMs ? { keepAliveMs: options.keepAliveMs } : {}),
    ...(options.finalTimeoutMs ? { finalTimeoutMs: options.finalTimeoutMs } : {}),
    connect(url, headers) {
      seen.url = url;
      seen.headers = headers;
      return socket as never;
    },
  });
  const stream = adapter.createStream({
    format: DICTATION_FORMAT,
    ...(options.language ? { language: options.language } : {}),
    ...(options.context ? { context: options.context } : {}),
  });
  return { socket, stream, seen };
}

const config = (socket: FakeSocket) => JSON.parse(String(socket.sent[0])) as Record<string, unknown>;

test("Soniox language codes cover Ukrainian and reject unlisted languages", () => {
  assert.equal(sonioxLanguage("uk-UA"), "uk");
  assert.equal(sonioxLanguage("en_US"), "en");
  assert.equal(sonioxLanguage("nb-NO"), "no");
  assert.equal(sonioxLanguage("fil-PH"), "tl");
  assert.equal(sonioxLanguage("xx-XX"), undefined);
  assert.equal(sonioxLanguage("auto"), undefined);
});

test("Soniox starts a stream at its fixed host with header auth, raw PCM and a language hint", async () => {
  const { socket, stream, seen } = live({
    language: "uk-UA",
    context: { language: "uk-UA", keywords: ["Polyth"], glossary: { harness: "agent harness" }, lexicalContext: "secret repository text" },
  });
  assert.equal(seen.url, "wss://stt-rt.soniox.com/transcribe-websocket");
  assert.equal(seen.headers.Authorization, "Bearer soniox-secret");
  assert.equal(seen.url.includes("soniox-secret"), false);
  socket.open();
  await tick();
  assert.deepEqual(config(socket), {
    model: "stt-rt-v6",
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    language_hints: ["uk"],
    context: { terms: ["Polyth", "harness", "agent harness"] },
  });
  stream.cancel?.();
});

test("Soniox auto turns language identification on, hinted by the expected locales", async () => {
  const hinted = live({ language: "auto", context: { language: "auto", localeHints: ["uk-UA", "en-US", "xx"] } });
  hinted.socket.open();
  await tick();
  assert.equal(config(hinted.socket).enable_language_identification, true);
  assert.deepEqual(config(hinted.socket).language_hints, ["uk", "en"]);
  assert.equal("context" in config(hinted.socket), false, "no words, no context");
  hinted.stream.cancel?.();

  const open = live();
  open.socket.open();
  await tick();
  assert.equal(config(open.socket).enable_language_identification, true);
  assert.equal("language_hints" in config(open.socket), false);
  open.stream.cancel?.();
});

test("Soniox tokens become partial and final text; an empty text frame ends the stream", async () => {
  const { socket, stream } = live({ language: "uk" });
  socket.open();
  await stream.push(new Uint8Array([1, 0, 2, 0]));
  assert.deepEqual([...(socket.sent[1] as Uint8Array)], [1, 0, 2, 0]);

  socket.receive({ tokens: [{ text: "При", is_final: false }] });
  assert.equal(stream.partial?.(), "При");
  socket.receive({ tokens: [{ text: "Привіт", is_final: true }, { text: " сві", is_final: false }] });
  assert.equal(stream.partial?.(), "Привіт сві", "the non-final tail is replaced, not appended");

  const final = stream.finalize();
  await tick();
  assert.equal(socket.sent.at(-1), "");
  socket.receive({ tokens: [{ text: " світе", is_final: true }, { text: "<fin>", is_final: true }] });
  socket.receive({ tokens: [], finished: true });
  assert.equal(await final, "Привіт світе");
  assert.equal(socket.closedWith, 1000);
});

test("Soniox splits oversized audio messages and keeps a quiet stream alive", async () => {
  const { socket, stream } = live({ keepAliveMs: 5 });
  socket.open();
  await stream.push(new Uint8Array(2_097_144 + 10));
  assert.deepEqual(socket.sent.slice(1, 3).map((part) => (part as Uint8Array).byteLength), [2_097_144, 10]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(socket.sent.includes(JSON.stringify({ type: "keepalive" })));
  stream.cancel?.();
  const count = socket.sent.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(socket.sent.length, count, "cancel stops the keepalive");
});

test("Soniox maps stream errors to dictation codes", async () => {
  const cases: [number, string, string, string][] = [
    [401, "unauthenticated", "Invalid API key.", "invalid_credentials"],
    [403, "permission_denied", "No access.", "invalid_credentials"],
    [429, "limit_exceeded", "Rate limit exceeded.", "rate_limited"],
    [402, "organization_balance_exhausted", "Balance exhausted.", "rate_limited"],
    [400, "invalid_request", "Invalid language hint.", "unsupported_language"],
    [503, "service_unavailable", "Try again.", "provider_unavailable"],
  ];
  for (const [error_code, error_type, error_message, expected] of cases) {
    const { socket, stream } = live();
    socket.open();
    await tick();
    socket.receive({ tokens: [], error_code, error_type, error_message });
    await assert.rejects(Promise.resolve(stream.push(new Uint8Array(2))), rejectsWith(expected), error_type);
  }
});

test("Soniox connection failures, early closes, timeouts and cancel end the run", async () => {
  const down = live();
  down.socket.emit("error", new Error("getaddrinfo ENOTFOUND"));
  await assert.rejects(Promise.resolve(down.stream.push(new Uint8Array(2))), rejectsWith("network_error"));

  const refused = live();
  refused.socket.emit("error", new Error("Unexpected server response: 401"));
  await assert.rejects(Promise.resolve(refused.stream.push(new Uint8Array(2))), rejectsWith("invalid_credentials"));

  const dropped = live();
  dropped.socket.open();
  await tick();
  const pending = dropped.stream.finalize();
  await tick();
  dropped.socket.close(1006, "");
  await assert.rejects(pending, rejectsWith("network_error"));

  const silent = live({ finalTimeoutMs: 10 });
  silent.socket.open();
  const timer = setTimeout(() => {}, 1_000);
  await assert.rejects(silent.stream.finalize(), /Timed out/);
  clearTimeout(timer);

  const cancelled = live();
  cancelled.socket.open();
  await tick();
  const waiting = cancelled.stream.finalize();
  await tick();
  cancelled.stream.cancel?.();
  await assert.rejects(waiting, rejectsWith("session_expired"));
  assert.equal(cancelled.socket.closedWith, 1000);

  const early = live();
  early.stream.cancel?.();
  await assert.rejects(Promise.resolve(early.stream.push(new Uint8Array(2))), rejectsWith("session_expired"));
});

interface Call { method: string; url: string; auth: string | undefined; body: unknown; signal: AbortSignal | undefined }

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function files(statuses: unknown[], overrides: Record<string, () => Response> = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url).replace("https://api.soniox.com/v1", "");
    calls.push({
      method, url: String(url), auth: (init?.headers as Record<string, string>).Authorization,
      body: init?.body, signal: init?.signal ?? undefined,
    });
    const override = overrides[`${method} ${path}`];
    if (override) return override();
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/files") return json({ id: "file-1" }, 201);
    if (path === "/transcriptions") return json({ id: "job-1" }, 201);
    if (path === "/transcriptions/job-1/transcript") return json({ text: " Привіт світе " });
    return json(statuses.shift() ?? { status: "processing" });
  }) as typeof fetch;
  return { calls, adapter: createSonioxSttAdapter({ apiKey: "soniox-secret", fetchFn, pollIntervalMs: 1 }) };
}

const recording = { audio: new Uint8Array(3200), format: DICTATION_FORMAT };

test("Soniox transcribes a recording through files and transcriptions, then deletes both", async () => {
  const { calls, adapter } = files([{ status: "queued" }, { status: "completed" }]);
  const text = await adapter.transcribe!({
    ...recording, language: "auto", context: { language: "auto", localeHints: ["uk-UA"], keywords: ["Polyth"] },
  });
  assert.equal(text, "Привіт світе");
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url.replace("https://api.soniox.com/v1", "")}`), [
    "POST /files", "POST /transcriptions", "GET /transcriptions/job-1", "GET /transcriptions/job-1",
    "GET /transcriptions/job-1/transcript", "DELETE /transcriptions/job-1", "DELETE /files/file-1",
  ]);
  assert.ok(calls.every((call) => call.auth === "Bearer soniox-secret" && !call.url.includes("soniox-secret")));
  const file = (calls[0]!.body as FormData).get("file") as Blob;
  assert.equal(file.type, "audio/wav");
  assert.equal(file.size, 44 + 3200);
  assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
    model: "stt-async-v6", file_id: "file-1", enable_language_identification: true,
    language_hints: ["uk"], context: { terms: ["Polyth"] },
  });
});

test("Soniox file errors map to dictation codes and still clean up", async () => {
  const failed = files([{ status: "error", error_type: "invalid_request", error_message: "Invalid language hint." }]);
  await assert.rejects(failed.adapter.transcribe!(recording), rejectsWith("unsupported_language"));
  assert.equal(failed.calls.filter((call) => call.method === "DELETE").length, 2);

  for (const [status, type, expected] of [
    [401, "unauthenticated", "invalid_credentials"],
    [429, "limit_exceeded", "rate_limited"],
    [500, "internal_error", "provider_unavailable"],
  ] as const) {
    const { adapter } = files([], { "POST /files": () => json({ error_type: type, message: type }, status) });
    await assert.rejects(adapter.transcribe!(recording), rejectsWith(expected), type);
  }

  const proxy = files([], { "POST /files": () => new Response("<html>", { status: 401 }) });
  await assert.rejects(proxy.adapter.transcribe!(recording), rejectsWith("invalid_credentials"));

  const offline = createSonioxSttAdapter({ apiKey: "k", fetchFn: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  await assert.rejects(offline.transcribe!(recording), rejectsWith("network_error"));

  const unlisted = files([]);
  await assert.rejects(unlisted.adapter.transcribe!({ ...recording, language: "xx-XX" }), rejectsWith("unsupported_language"));
  assert.equal(unlisted.calls.length, 0, "refused before anything leaves");
  assert.throws(() => unlisted.adapter.createStream({ format: DICTATION_FORMAT, language: "xx" }), rejectsWith("unsupported_language"));
});

test("Soniox aborting a recording stops polling and still deletes what was uploaded", async () => {
  const controller = new AbortController();
  const { calls, adapter } = files([]);
  const timer = setTimeout(() => controller.abort(new DictationError("session_expired", "cancelled")), 15);
  await assert.rejects(adapter.transcribe!({ ...recording, signal: controller.signal }), rejectsWith("session_expired"));
  clearTimeout(timer);
  const deletes = calls.filter((call) => call.method === "DELETE");
  assert.equal(deletes.length, 2);
  assert.ok(deletes.every((call) => call.signal && !call.signal.aborted), "cleanup does not use the aborted signal");
});

test("a realtime model id maps to the file model for recordings", () => {
  assert.equal(recordingModelFor("soniox"), "stt-async-v6");
  assert.equal(recordingModelFor("soniox", "stt-rt-v6"), "stt-async-v6");
  assert.equal(recordingModelFor("soniox", "stt-rt-v5"), "stt-async-v6");
  assert.equal(recordingModelFor("soniox", "stt-async-v5"), "stt-async-v5");
});
