import assert from "node:assert/strict";
import test from "node:test";
import {
  completeLinesEnd,
  createSkeletonRefIndex,
  decodeSkeletonRecords,
  encodeSkeletonFrame,
  encodeSkeletonRecord,
  rebuildNativeFile,
  rebuildSkeletonFrame,
  resolveSkeletonRef,
  skeletonRefSources,
  type SkeletonFrame,
} from "../src/nativeSkeleton.ts";

/** Synthetic tool output: long, multi-line, with quotes, tabs, a control
 *  character, Cyrillic and an astral emoji, so every escape path runs. */
const output = (label: string, lines = 40): string =>
  Array.from({ length: lines }, (_, index) => `${label} ${index}\t"quoted" \\path\\ Привіт ✓ 😀 \u0001 end`).join("\n");

const jsonl = (...records: unknown[]): Buffer => Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");

/** Python's json.dumps default: every non-ASCII code unit as \uXXXX. */
const pythonLine = (record: unknown): string =>
  JSON.stringify(record).replace(/[\u0080-￿]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

const events = (outputs: Record<number, string>) => Object.entries(outputs).map(([seq, text]) => ({ seq: Number(seq), data: { callId: `call-${seq}`, tool: "bash", output: text } }));

const setup = (outputs: Record<number, string>) => {
  const list = events(outputs);
  const bySeq = new Map(list.map((event) => [event.seq, event.data]));
  const index = createSkeletonRefIndex(skeletonRefSources(list));
  const resolve = (key: string) => resolveSkeletonRef(key, (seq) => bySeq.get(seq));
  return { index, resolve, bySeq };
};

test("a Claude-shaped transcript rebuilds byte for byte with its tool output referenced", () => {
  const first = output("ls");
  const second = output("cat", 120);
  const { index, resolve } = setup({ 11: first, 15: second });
  const native = jsonl(
    { type: "user", message: { role: "user", content: "Покажи файли" }, uuid: "u1" },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "short", signature: "sig-abc" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: first }] }, toolUseResult: { stdout: first, stderr: "", interrupted: false } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: second }] }] } },
  );
  const { frame, stats } = encodeSkeletonFrame(native, 0, index);
  assert.equal(stats.refs, 3, "both copies of the first output and the second output are references");
  assert.equal(stats.unmatchedLines, 0);
  const rebuilt = rebuildSkeletonFrame(frame, resolve);
  assert.ok(rebuilt?.equals(native), "the rebuilt bytes equal the native file");
  assert.ok(JSON.stringify(frame).length < native.length / 3, "the skeleton is a fraction of the native file");
});

test("a Codex-shaped output that wraps the canonical text references only the contained part", () => {
  const text = output("rg", 60);
  const { index, resolve } = setup({ 7: text });
  const native = jsonl({ timestamp: "2026-11-30T07:00:00.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: `Exit code: 0\nWall time: 0.2 seconds\nOutput:\n${text}\n` } });
  const { frame, stats } = encodeSkeletonFrame(native, 0, index);
  assert.equal(stats.refs, 1);
  const line = frame.lines[0];
  assert.ok(Array.isArray(line));
  assert.ok(line.some((part) => typeof part === "string" && part.includes("Exit code: 0")), "the wrapper stays inline");
  assert.ok(rebuildSkeletonFrame(frame, resolve)?.equals(native));
});

test("a Pi-shaped session file and a Python writer's ASCII escapes both rebuild exactly", () => {
  const text = output("read", 50);
  const { index, resolve } = setup({ 3: text });
  const pi = jsonl({ type: "message", id: "m2", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text }] } });
  const python = Buffer.from(`${pythonLine({ role: "tool", tool_call_id: "c1", content: text })}\n`, "utf8");
  for (const [native, esc] of [[pi, "json"], [python, "ascii"]] as const) {
    const { frame, stats } = encodeSkeletonFrame(native, 0, index);
    assert.equal(stats.refs, 1);
    const line = frame.lines[0];
    assert.ok(Array.isArray(line) && line.some((part) => typeof part === "object" && "ref" in part && part.esc === esc));
    assert.ok(rebuildSkeletonFrame(frame, resolve)?.equals(native));
  }
});

test("a line that is not valid UTF-8 survives as base64", () => {
  const { index, resolve } = setup({ 1: output("x") });
  const native = Buffer.concat([Buffer.from("{\"a\":\""), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from("\"}\n"), jsonl({ ok: true })]);
  const { frame, stats } = encodeSkeletonFrame(native, 0, index);
  assert.equal(stats.binaryLines, 1);
  assert.ok(rebuildSkeletonFrame(frame, resolve)?.equals(native));
});

test("a rebuild refuses a transcript whose referenced event changed or is gone", () => {
  const text = output("ls");
  const { index, resolve, bySeq } = setup({ 4: text });
  const native = jsonl({ type: "tool_result", content: text });
  const { frame } = encodeSkeletonFrame(native, 0, index);
  bySeq.set(4, { callId: "call-4", tool: "bash", output: `${text}!` });
  assert.equal(rebuildSkeletonFrame(frame, resolve), undefined, "a changed event fails the checksum");
  bySeq.delete(4);
  assert.equal(rebuildSkeletonFrame(frame, resolve), undefined, "a missing event cannot be resolved");
});

test("a canonical string that would split a surrogate pair is left inline", () => {
  // The canonical string starts with the low half of the emoji's pair.
  const text = `\ude00${"z".repeat(300)}`;
  const { index, resolve } = setup({ 9: text });
  const native = jsonl({ content: `prefix 😀${"z".repeat(300)}` });
  const { frame, stats } = encodeSkeletonFrame(native, 0, index);
  assert.equal(stats.refs, 0);
  assert.ok(rebuildSkeletonFrame(frame, resolve)?.equals(native));
});

test("frames append as records, a torn tail is ignored, and the whole file rebuilds", () => {
  const a = output("one");
  const b = output("two");
  const { index, resolve } = setup({ 1: a, 2: b });
  const file = Buffer.concat([jsonl({ content: a }), jsonl({ content: b }), Buffer.from("{\"partial\":")]);
  const firstEnd = completeLinesEnd(file.subarray(0, jsonl({ content: a }).length + 5));
  const first = encodeSkeletonFrame(file.subarray(0, firstEnd), 0, index).frame;
  const secondEnd = completeLinesEnd(file);
  assert.equal(secondEnd, file.length - "{\"partial\":".length, "an unfinished last line is not captured");
  const second = encodeSkeletonFrame(file.subarray(firstEnd, secondEnd), firstEnd, index).frame;
  const records = Buffer.concat([encodeSkeletonRecord(first), encodeSkeletonRecord(second)]);
  const torn = Buffer.concat([records, encodeSkeletonRecord(first).subarray(0, 9)]);
  const decoded = decodeSkeletonRecords(torn);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.validBytes, records.length);
  assert.ok(rebuildNativeFile(decoded.frames, resolve)?.equals(file.subarray(0, secondEnd)));
  const gap: SkeletonFrame[] = [second];
  assert.equal(rebuildNativeFile(gap, resolve), undefined, "frames must cover the file from offset 0");
});

test("a frame must end at a newline", () => {
  assert.throws(() => encodeSkeletonFrame(Buffer.from("{}"), 0, createSkeletonRefIndex([])), RangeError);
});
