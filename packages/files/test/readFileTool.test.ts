import assert from "node:assert/strict";
import test from "node:test";
import { SessionOutputCache } from "@polyth/session/output-cache";
import {
  createReadFileAgentTool,
  FILES_PACKAGE_ID,
  isOutputCachePath,
  READ_FILE_DEFAULT_CHARS,
  READ_FILE_DEFAULT_LINES,
  READ_FILE_MAX_CHARS,
  READ_FILE_MAX_LINES,
} from "../src/readFileTool.ts";

const lines = (count: number, width = 40): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1} ${"x".repeat(width)}`).join("\n");

const tool = (cache: SessionOutputCache | undefined) => {
  const contribution = createReadFileAgentTool(cache ? { outputCache: () => cache } : {});
  return { descriptor: contribution.descriptor, execute: contribution.execute! };
};

const context = (sessionId: string, cwd = process.cwd()) => ({
  sessionId,
  projectId: "p1",
  cwd,
});

test("the paging tool reads a cached log by exact line range", async () => {
  const cache = new SessionOutputCache();
  const raw = lines(1200);
  const { uri } = cache.store("s1", raw, { tool: "run_tests" });
  const result = await tool(cache).execute({ path: uri, start_line: 100, end_line: 150 }, context("s1"));
  assert.match(result.output, /lines 100-150 of 1200/);
  const body = result.output.slice(result.output.indexOf("\n\n") + 2);
  assert.deepEqual(body.split("\n"), raw.split("\n").slice(99, 150));
  assert.equal((result.metadata as { source?: string }).source, "output-cache");
  assert.equal((result.metadata as { totalLines?: number }).totalLines, 1200);
  // The slice the model asked for must not be re-paged out from under it.
  assert.ok(result.output.length < 16_000);
});

test("the paging tool points at the next range when more remains", async () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(1200));
  const result = await tool(cache).execute({ path: uri, start_line: 1, end_line: 10 }, context("s1"));
  assert.match(result.output, /read_file with start_line 11 for more/);
});

test("an unbounded cache read returns one default window, not the whole entry", async () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(20_000));
  const result = await tool(cache).execute({ path: uri }, context("s1"));
  assert.match(result.output, new RegExp(`lines 1-${READ_FILE_DEFAULT_LINES} of 20000`));
  const late = await tool(cache).execute({ path: uri, start_line: 6000, end_line: 19_000 }, context("s1"));
  assert.match(late.output, new RegExp(`lines 6000-${6000 + READ_FILE_MAX_LINES - 1} of 20000`));
});

test("a small entry read without bounds returns all of it", async () => {
  const cache = new SessionOutputCache();
  const raw = lines(40);
  const { uri } = cache.store("s1", raw);
  const result = await tool(cache).execute({ path: uri }, context("s1"));
  assert.match(result.output, /lines 1-40 of 40/);
  assert.ok(result.output.endsWith(raw));
});

test("one giant line is clipped instead of bypassing the pager", async () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", "y".repeat(READ_FILE_MAX_CHARS * 4));
  const result = await tool(cache).execute({ path: uri }, context("s1"));
  assert.ok(result.output.length < READ_FILE_MAX_CHARS + 500);
  assert.equal((result.metadata as { clipped?: boolean }).clipped, true);
  // A narrower line range cannot help with one line: the note says how to go on.
  assert.match(result.output, new RegExp(`Output clipped at ${READ_FILE_MAX_CHARS} characters: continue with char_offset ${READ_FILE_MAX_CHARS},`));
  assert.doesNotMatch(result.output, /start_line \d+ for more/);
  assert.equal((result.metadata as { nextCharOffset?: number }).nextCharOffset, READ_FILE_MAX_CHARS);
});

/** The shape of the `polyth` tool's `session.messages` before it wrote one
 *  message per line: `JSON.stringify`, so the whole result is a single line. */
const MARK = "THE-MESSAGE-TO-FIND";
const singleLineMessages = (count: number, charsEach: number, markAt: number): string => JSON.stringify({
  session: { id: "chat-1", title: "t", status: "idle" },
  messages: Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    role: index % 2 ? "assistant" : "user",
    text: `${index === markAt ? `${MARK}\n` : ""}${"a line of the message\n".repeat(Math.ceil(charsEach / 22))}`,
  })),
});

test("a single-line result is readable to its end by following the notes", async () => {
  const cache = new SessionOutputCache();
  const raw = singleLineMessages(20, 5_000, 15);
  assert.equal(raw.includes("\n"), false);
  // The message sits past what one line read can return.
  assert.ok(raw.indexOf(MARK) > READ_FILE_MAX_CHARS, `marker at ${raw.indexOf(MARK)}`);
  const paged = cache.page("s1", raw, { tool: "polyth" });
  assert.equal(paged.paged, true);
  assert.equal(paged.output.includes(MARK), false);
  const execute = tool(cache).execute;
  // Act only on what the model is told: the preview's note, then each result's note.
  assert.match(paged.output, /read_file tool \(its harness may prefix the name\) with char_offset and max_chars/);
  const uri = /cached at (polyth:\/\/cache\/\S+)\./.exec(paged.output)![1]!;
  const parts: string[] = [];
  let offset: number | undefined = 0;
  let reads = 0;
  while (offset !== undefined) {
    const result = await execute({ path: uri, char_offset: offset }, context("s1"));
    const [header, note] = result.output.split("\n");
    assert.equal(header, `${uri} lines 1-1 of 1`);
    parts.push(result.output.slice(result.output.indexOf("\n\n") + 2));
    const more = /with char_offset (\d+) for more\./.exec(note!);
    if (!more) assert.match(note!, / End of output\.$/);
    offset = more ? Number(more[1]) : undefined;
    reads += 1;
    assert.ok(reads < 50, "the notes must lead to the end");
  }
  assert.equal(parts.join(""), raw);
  assert.equal(reads, Math.ceil(raw.length / READ_FILE_DEFAULT_CHARS));
  assert.ok(parts.some((part) => part.includes(MARK)));
});

test("a clipped line read continues exactly where it stopped", async () => {
  const cache = new SessionOutputCache();
  const raw = singleLineMessages(20, 5_000, 15);
  const { uri } = cache.store("s1", raw);
  const execute = tool(cache).execute;
  const first = await execute({ path: uri, start_line: 1, end_line: 1 }, context("s1"));
  const next = Number(/continue with char_offset (\d+),/.exec(first.output)![1]);
  assert.equal(next, READ_FILE_MAX_CHARS);
  const rest = await execute({ path: uri, char_offset: next, max_chars: READ_FILE_MAX_CHARS }, context("s1"));
  assert.match(rest.output, new RegExp(` Characters ${next}-${raw.length - 1} of ${raw.length}\\. End of output\\.`));
  const body = (output: string): string => output.slice(output.indexOf("\n\n") + 2);
  assert.equal(body(first.output) + body(rest.output), raw);
  assert.ok(body(rest.output).includes(MARK));
});

test("a clipped range in the middle of a log continues from the right character", async () => {
  const cache = new SessionOutputCache();
  const raw = lines(3_000, 100);
  const { uri } = cache.store("s1", raw);
  const execute = tool(cache).execute;
  const first = await execute({ path: uri, start_line: 1_000, end_line: 2_500 }, context("s1"));
  assert.equal((first.metadata as { clipped?: boolean }).clipped, true);
  const next = (first.metadata as { nextCharOffset: number }).nextCharOffset;
  const body = first.output.slice(first.output.indexOf("\n\n") + 2);
  // The offset is absolute in the cached text, not relative to the range.
  assert.equal(raw.slice(next - body.length, next), body);
  const rest = await execute({ path: uri, char_offset: next, max_chars: 200 }, context("s1"));
  assert.ok(rest.output.endsWith(raw.slice(next, next + 200)));
  assert.match(rest.output, /lines \d+-\d+ of 3000\n Characters \d+-\d+ of \d+\. Use read_file with char_offset \d+ for more\./);
});

test("max_chars bounds a line range and sizes a character window", async () => {
  const cache = new SessionOutputCache();
  const raw = lines(1200);
  const { uri } = cache.store("s1", raw);
  const execute = tool(cache).execute;
  const range = await execute({ path: uri, max_chars: 300 }, context("s1"));
  assert.ok(range.output.endsWith(raw.slice(0, 300)));
  assert.match(range.output, /Output clipped at 300 characters: continue with char_offset 300,/);
  const sized = await execute({ path: uri, char_offset: 300, max_chars: 50 }, context("s1"));
  assert.ok(sized.output.endsWith(`\n\n${raw.slice(300, 350)}`));
  assert.deepEqual(
    [(sized.metadata as { startChar?: number }).startChar, (sized.metadata as { endChar?: number }).endChar],
    [300, 350],
  );
  // Unsized, a window is one default budget; a request above the ceiling is held to it.
  const unsized = await execute({ path: uri, char_offset: 0 }, context("s1"));
  assert.equal((unsized.metadata as { endChar?: number }).endChar, READ_FILE_DEFAULT_CHARS);
  const greedy = await execute({ path: uri, char_offset: 0, max_chars: READ_FILE_MAX_CHARS * 10 }, context("s1"));
  assert.equal((greedy.metadata as { endChar?: number }).endChar, Math.min(raw.length, READ_FILE_MAX_CHARS));
});

test("a character window names the lines it touches and reports an offset past the end", async () => {
  const cache = new SessionOutputCache();
  const raw = lines(40);
  const { uri } = cache.store("s1", raw);
  const execute = tool(cache).execute;
  const lineLength = raw.indexOf("\n") + 1;
  const window = await execute({ path: uri, char_offset: lineLength * 9, max_chars: lineLength * 2 }, context("s1"));
  assert.match(window.output, /^polyth:\/\/cache\/\S+ lines 10-11 of 40\n/);
  const past = await execute({ path: uri, char_offset: raw.length + 5 }, context("s1"));
  assert.match(past.output, new RegExp(` No characters at char_offset ${raw.length + 5}: the output has ${raw.length} characters\\.`));
  assert.equal((past.metadata as { empty?: boolean }).empty, true);
});

test("a character window obeys the same session and expiry rules as a line read", async () => {
  const cache = new SessionOutputCache({ ttlTurns: 1 });
  const { uri } = cache.store("s1", lines(40));
  const execute = tool(cache).execute;
  await assert.rejects(
    () => execute({ path: uri, char_offset: 0 }, context("s2")),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
  cache.advanceTurn("s1");
  await assert.rejects(
    () => execute({ path: uri, char_offset: 0 }, context("s1")),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
  await assert.rejects(
    () => tool(undefined).execute({ path: "polyth://cache/tool_abc", char_offset: 0 }, context("s1")),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
});

test("a cache URI from another session is reported as missing", async () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(40));
  await assert.rejects(
    () => tool(cache).execute({ path: uri, start_line: 1, end_line: 5 }, context("s2")),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "not-found");
      return true;
    },
  );
});

test("an expired cache URI is reported the same way as a foreign one", async () => {
  const cache = new SessionOutputCache({ ttlTurns: 1 });
  const { uri } = cache.store("s1", lines(40));
  cache.advanceTurn("s1");
  await assert.rejects(
    () => tool(cache).execute({ path: uri }, context("s1")),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
});

test("an unavailable cache never silently falls back to the filesystem", async () => {
  await assert.rejects(
    () => tool(undefined).execute({ path: "polyth://cache/tool_abc" }, context("s1")),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
});

test("filesystem paths are refused, absolute or relative", async () => {
  const execute = tool(new SessionOutputCache()).execute;
  for (const path of ["/etc/passwd", "package.json", "../../../etc/passwd", "tmp/x"]) {
    await assert.rejects(
      () => execute({ path }, context("s1")),
      (error: Error & { code?: string }) => error.code === "invalid-input",
      path,
    );
  }
});

test("line bounds are validated rather than silently coerced", async () => {
  const cache = new SessionOutputCache();
  const { uri } = cache.store("s1", lines(40));
  const execute = tool(cache).execute;
  const ctx = context("s1");
  await assert.rejects(() => execute({ path: uri, start_line: 0 }, ctx), /start_line must be a positive integer/);
  await assert.rejects(() => execute({ path: uri, end_line: 1.5 }, ctx), /end_line must be a positive integer/);
  await assert.rejects(
    () => execute({ path: uri, start_line: 10, end_line: 2 }, ctx),
    /end_line must be greater than or equal to start_line/,
  );
  await assert.rejects(() => execute({ path: "   " }, ctx), /path is required/);
  await assert.rejects(() => execute({ path: uri, char_offset: -1 }, ctx), /char_offset must be zero or a positive integer/);
  await assert.rejects(() => execute({ path: uri, char_offset: 1.5 }, ctx), /char_offset must be zero or a positive integer/);
  await assert.rejects(() => execute({ path: uri, char_offset: 0, max_chars: 0 }, ctx), /max_chars must be a positive integer/);
  // Two ways of naming a region in one call would have to guess which one wins.
  await assert.rejects(
    () => execute({ path: uri, char_offset: 0, start_line: 1 }, ctx),
    (error: Error & { code?: string }) => error.code === "invalid-input" && /either start_line\/end_line or char_offset/.test(error.message),
  );
  await assert.rejects(() => execute({ path: uri, char_offset: 0, end_line: 3 }, ctx), /either start_line\/end_line or char_offset/);
});

test("the cache scheme is recognised only for polyth cache URIs", () => {
  assert.equal(isOutputCachePath("polyth://cache/tool_abc"), true);
  assert.equal(isOutputCachePath("polyth://pair?v=1"), false);
  assert.equal(isOutputCachePath("src/index.ts"), false);
});

test("the tool descriptor is a project-scoped read-only tool", () => {
  const descriptor = tool(new SessionOutputCache()).descriptor;
  assert.equal(descriptor.kind, "tool");
  if (descriptor.kind !== "tool") return;
  assert.equal(descriptor.owner, FILES_PACKAGE_ID);
  assert.equal(descriptor.name, "read_file");
  assert.equal(descriptor.mutating, false);
  assert.equal(descriptor.trust, "workspace");
  assert.deepEqual(descriptor.inputSchema.required, ["path"]);
  // Both ways of paging are in the schema: a harness that validates arguments
  // against it would otherwise refuse the character window.
  assert.deepEqual(
    Object.keys(descriptor.inputSchema.properties as object),
    ["path", "start_line", "end_line", "char_offset", "max_chars"],
  );
  assert.match(descriptor.description, /char_offset\/max_chars/);
});
