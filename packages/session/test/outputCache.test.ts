import assert from "node:assert/strict";
import test from "node:test";
import {
  CACHE_TTL_TURNS,
  clipEnd,
  isOutputCacheUri,
  OUTPUT_CACHE_SCHEME,
  parseOutputCacheUri,
  SessionOutputCache,
} from "../src/outputCache.ts";

const lines = (count: number, width = 40): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1} ${"x".repeat(width)}`).join("\n");

test("a small output passes through byte-identical", () => {
  const cache = new SessionOutputCache();
  const result = cache.page("s1", "short output");
  assert.equal(result.paged, false);
  assert.equal(result.output, "short output");
  assert.equal("uri" in result, false);
});

test("a 50k-char output becomes a bounded preview plus a virtual URI", () => {
  const cache = new SessionOutputCache();
  const raw = lines(1200);
  assert.ok(raw.length > 50_000);
  const paged = cache.page("s1", raw, { tool: "run_tests" });
  assert.equal(paged.paged, true);
  // ~2k head + ~1k tail + the guidance note, not 50k.
  assert.ok(paged.output.length < 4_000, `payload was ${paged.output.length}`);
  assert.ok(paged.output.startsWith(raw.slice(0, 100)));
  assert.ok(paged.output.includes(raw.slice(-100)));
  assert.ok(isOutputCacheUri(paged.uri!));
  assert.match(
    paged.output,
    new RegExp(
      `Output truncated\\. Full output \\(${paged.totalLines} lines, ${raw.length} characters\\) cached at ${OUTPUT_CACHE_SCHEME}`,
    ),
  );
  assert.match(paged.output, /Polyth's read_file tool \(its harness may prefix the name\) with start_line and end_line/);
  // A log pages by line; nothing sends the model to character windows.
  assert.doesNotMatch(paged.output, /char_offset/);
  // The omitted span is stated, not silently swallowed.
  assert.match(paged.output, /characters omitted/);
});

/** What a tool that answers with `JSON.stringify(...)` returns: one line. */
const singleLineJson = (rows: number, width = 400): string =>
  JSON.stringify({ rows: Array.from({ length: rows }, (_, index) => ({ seq: index + 1, text: `row ${index + 1}\n${"x".repeat(width)}` })) });

test("one long line is sent to character windows, not to line ranges", () => {
  const cache = new SessionOutputCache();
  const raw = singleLineJson(200);
  assert.equal(raw.includes("\n"), false);
  const paged = cache.page("s1", raw);
  assert.equal(paged.paged, true);
  assert.match(paged.output, new RegExp(`Full output \\(1 line, ${raw.length} characters\\) cached at ${OUTPUT_CACHE_SCHEME}`));
  assert.match(paged.output, /It is one line, so read it in character windows using Polyth's read_file tool \(its harness may prefix the name\) with char_offset and max_chars/);
  // A line range would return the same line again: the note must not offer it.
  assert.doesNotMatch(paged.output, /start_line/);
  // The preview's own span is stated, so the first window can start after it.
  assert.match(paged.output, /This preview is characters 0-1999 and the last 1000\./);
});

test("a long record among ordinary lines keeps the line hint and adds the character one", () => {
  const cache = new SessionOutputCache();
  const raw = ["header", "y".repeat(40_000), ...Array.from({ length: 50 }, (_, index) => `row ${index}`)].join("\n");
  const paged = cache.page("s1", raw);
  assert.match(paged.output, /\(52 lines, \d+ characters\)/);
  assert.match(paged.output, /with start_line and end_line\. Its longest line has 40000 characters: read such a line in character windows with char_offset and max_chars\./);
});

test("read_file returns the exact requested line slice", () => {
  const cache = new SessionOutputCache();
  const raw = lines(1200);
  const { uri } = cache.store("s1", raw);
  const slice = cache.read("s1", uri, { startLine: 100, endLine: 150 });
  assert.ok(slice);
  assert.equal(slice.lines.length, 51);
  assert.equal(slice.startLine, 100);
  assert.equal(slice.endLine, 150);
  assert.equal(slice.totalLines, 1200);
  assert.deepEqual(slice.lines, raw.split("\n").slice(99, 150));
  // The slice says where it starts, so a clipped read can continue by character.
  assert.equal(slice.startChar, raw.split("\n").slice(0, 99).join("\n").length + 1);
  assert.equal(raw.slice(slice.startChar, slice.startChar + slice.lines[0]!.length), slice.lines[0]);
  assert.equal(cache.read("s1", uri)!.startChar, 0);
});

/** Deterministic pseudo-random numbers: a failing case must be reproducible. */
const sequence = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

test("a character window is exactly the requested characters, with the lines it touches", () => {
  const next = sequence(7);
  const pick = (max: number): number => Math.floor(next() * (max + 1));
  for (let round = 0; round < 60; round += 1) {
    // Empty lines, long lines, a trailing newline or none: every line shape.
    const raw = Array.from({ length: 1 + pick(8) }, () => "ab".repeat(pick(6))).join("\n");
    const cache = new SessionOutputCache();
    const { uri } = cache.store("s1", raw);
    for (let probe = 0; probe < 40; probe += 1) {
      const offset = pick(raw.length + 2);
      const maxChars = 1 + pick(raw.length + 2);
      const window = cache.readChars("s1", uri, { offset, maxChars })!;
      const start = Math.min(offset, raw.length);
      const label = `${JSON.stringify(raw)} offset ${offset} max ${maxChars}`;
      assert.equal(window.text, raw.slice(start, start + maxChars), label);
      assert.equal(window.startChar, start, label);
      assert.equal(window.endChar, start + window.text.length, label);
      assert.equal(window.totalChars, raw.length, label);
      assert.equal(window.totalLines, raw.split("\n").length, label);
      // A newline belongs to the line it ends; an offset at the very end to the last line.
      const lineAt = (position: number): number => raw.slice(0, Math.min(position, raw.length)).split("\n").length;
      assert.equal(window.startLine, lineAt(start), label);
      assert.equal(window.endLine, window.text ? lineAt(window.endChar - 1) : lineAt(start), label);
    }
  }
});

test("character windows walk a megabyte single line to its end", () => {
  const cache = new SessionOutputCache();
  const raw = singleLineJson(2_500);
  assert.ok(raw.length > 1_000_000, `fixture was only ${raw.length} chars`);
  const { uri } = cache.store("s1", raw);
  const parts: string[] = [];
  let offset = 0;
  let reads = 0;
  while (offset < raw.length) {
    const window = cache.readChars("s1", uri, { offset, maxChars: 64_000 })!;
    assert.ok(window.text.length > 0 && window.text.length <= 64_000);
    assert.deepEqual([window.startLine, window.endLine, window.totalLines], [1, 1, 1]);
    parts.push(window.text);
    offset = window.endChar;
    reads += 1;
  }
  assert.equal(parts.join(""), raw);
  assert.equal(reads, Math.ceil(raw.length / 64_000));
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("a window never splits a surrogate pair and always moves forward", () => {
  const cache = new SessionOutputCache();
  const raw = "a😀b😀😀c".repeat(40);
  const { uri } = cache.store("s1", raw);
  for (const maxChars of [1, 2, 3, 4, 7]) {
    const parts: string[] = [];
    let offset = 0;
    while (offset < raw.length) {
      const window = cache.readChars("s1", uri, { offset, maxChars })!;
      assert.doesNotMatch(window.text, LONE_SURROGATE, `max ${maxChars} at ${offset}`);
      assert.ok(window.endChar > offset, `max ${maxChars} stalled at ${offset}`);
      parts.push(window.text);
      offset = window.endChar;
    }
    assert.equal(parts.join(""), raw, `max ${maxChars}`);
  }
  // An offset a caller made up, in the middle of a pair, takes the whole pair.
  const middle = cache.readChars("s1", uri, { offset: 2, maxChars: 3 })!;
  assert.equal(middle.startChar, 1);
  assert.equal(middle.text, "😀b");
});

test("clipEnd keeps a cut off the middle of a pair", () => {
  assert.equal(clipEnd("abc", 10), 3);
  assert.equal(clipEnd("abc", 2), 2);
  assert.equal(clipEnd("a😀b", 2), 1);
  assert.equal(clipEnd("a😀b", 3), 3);
  // Nothing would be left: the pair is kept whole rather than returning no progress.
  assert.equal(clipEnd("😀b", 1), 2);
  assert.equal(clipEnd("abc", 0), 0);
});

test("an offset past the end is an empty window; a foreign URI is no window at all", () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", "one\ntwo");
  const past = cache.readChars("s1", uri, { offset: 500, maxChars: 10 })!;
  assert.equal(past.text, "");
  assert.deepEqual([past.startChar, past.endChar, past.startLine, past.endLine], [7, 7, 2, 2]);
  // Unbounded reads the rest; a nonsense offset reads from the start.
  assert.equal(cache.readChars("s1", uri, { offset: 4 })!.text, "two");
  assert.equal(cache.readChars("s1", uri, { offset: -3, maxChars: 3 })!.text, "one");
  assert.equal(cache.readChars("s2", uri), undefined);
  assert.equal(cache.readChars("s1", `${OUTPUT_CACHE_SCHEME}tool_missing`), undefined);
});

test("line bounds are clamped and never empty by accident", () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(10));
  assert.deepEqual(cache.read("s1", uri)!.lines.length, 10);
  assert.equal(cache.read("s1", uri, { startLine: 500 })!.lines.length, 1);
  assert.equal(cache.read("s1", uri, { startLine: 5, endLine: 1 })!.startLine, 5);
  // A nonsense bound falls back to the first line rather than throwing.
  assert.equal(cache.read("s1", uri, { startLine: 0 })!.startLine, 1);
});

test("a URI is only resolvable by the session it was minted for", () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(50));
  assert.ok(cache.has("s1", uri));
  assert.equal(cache.has("s2", uri), false);
  assert.equal(cache.read("s2", uri), undefined);
});

test("entries expire after exactly the TTL turn budget", () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(50));
  for (let turn = 1; turn < CACHE_TTL_TURNS; turn += 1) {
    cache.advanceTurn("s1");
    assert.equal(cache.has("s1", uri), true, `evicted early on turn ${turn}`);
  }
  cache.advanceTurn("s1");
  assert.equal(cache.has("s1", uri), false);
  assert.equal(cache.count("s1"), 0);
  assert.equal(cache.bytes("s1"), 0);
});

test("a turn only ages the session it belongs to", () => {
  const cache = new SessionOutputCache();
  const mine = cache.store("s1", lines(50));
  const other = cache.store("s2", lines(50));
  for (let turn = 0; turn < CACHE_TTL_TURNS; turn += 1) cache.advanceTurn("s1");
  assert.equal(cache.has("s1", mine.uri), false);
  assert.equal(cache.has("s2", other.uri), true);
});

test("the per-session byte ceiling evicts oldest first", () => {
  const entry = lines(20);
  // Room for exactly two entries (accounted as UTF-16): the third must push out the first.
  const budget = entry.length * 2 * 2 + 1;
  const cache = new SessionOutputCache({ maxBytes: budget });
  const first = cache.store("s1", entry);
  const second = cache.store("s1", entry);
  assert.equal(cache.count("s1"), 2);
  const third = cache.store("s1", entry);
  assert.equal(cache.has("s1", first.uri), false, "oldest entry should be evicted first");
  assert.equal(cache.has("s1", second.uri), true, "second entry must survive");
  assert.equal(cache.has("s1", third.uri), true, "newest entry must always survive");
  assert.ok(cache.bytes("s1") <= budget);
});

test("the process-wide byte ceiling evicts the oldest entry of any session", () => {
  const entry = lines(20);
  const cache = new SessionOutputCache({ maxTotalBytes: entry.length * 2 * 2 + 1 });
  const first = cache.store("s1", entry);
  const second = cache.store("s2", entry);
  const third = cache.store("s3", entry);
  assert.equal(cache.has("s1", first.uri), false, "idle sessions must not pin memory forever");
  assert.equal(cache.has("s2", second.uri), true);
  assert.equal(cache.has("s3", third.uri), true);
  assert.equal(cache.bytes("s1"), 0);
});

test("clearing a session releases its entries", () => {
  const cache = new SessionOutputCache();
  const mine = cache.store("s1", lines(50));
  const other = cache.store("s2", lines(50));
  cache.clear("s1");
  assert.equal(cache.has("s1", mine.uri), false);
  assert.equal(cache.bytes("s1"), 0);
  assert.equal(cache.has("s2", other.uri), true);
  cache.clearAll();
  assert.equal(cache.has("s2", other.uri), false);
});

test("URI parsing accepts the scheme and rejects look-alikes", () => {
  assert.equal(parseOutputCacheUri(`${OUTPUT_CACHE_SCHEME}tool_abc`), "tool_abc");
  assert.equal(parseOutputCacheUri(`${OUTPUT_CACHE_SCHEME}tool_abc/`), "tool_abc");
  assert.equal(isOutputCacheUri(`${OUTPUT_CACHE_SCHEME}anything`), true);
  assert.equal(parseOutputCacheUri(OUTPUT_CACHE_SCHEME), undefined);
  assert.equal(parseOutputCacheUri("polyth://pair?v=1"), undefined);
  assert.equal(parseOutputCacheUri("polyth/cache/tool_abc"), undefined);
  assert.equal(parseOutputCacheUri("/etc/passwd"), undefined);
});

test("store returns a unique URI per call", () => {
  const cache = new SessionOutputCache();
  const uris = new Set(Array.from({ length: 32 }, () => cache.store("s1", lines(3)).uri));
  assert.equal(uris.size, 32);
});
