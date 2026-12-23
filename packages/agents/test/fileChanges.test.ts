// What a run changed in a file is shown on the file as it is now.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fragmentFromReplace, type EditFragment } from "@polyth/git/edit-fragments";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { changedLines, filePieces, runEdits } from "../widgets/fileChanges.ts";

const replaced = (before: string, after: string): EditFragment => fragmentFromReplace(before, after)!;
const marked = (content: string, ...edits: EditFragment[]): string[] => {
  const lines = content.split("\n");
  return [...changedLines(content, edits)].sort((a, b) => a - b).map((index) => lines[index]!);
};

test("only the lines the run wrote are marked, also when the edit began inside a line", () => {
  const now = "# Plan\n\nMon: budget\nThu: meeting at 11:00\nTake the plan\n";
  assert.deepEqual(marked(now, replaced("Mon: budget\n", "Mon: budget\nThu: meeting at 11:00\nTake the plan\n")), ["Thu: meeting at 11:00", "Take the plan"]);
  assert.deepEqual(marked(now, replaced("at 10:00", "at 11:00")), ["Thu: meeting at 11:00"]);
});

test("what was changed again since is found line by line; what is gone is not marked", () => {
  const edit: EditFragment = { text: "First line here\nSecond line here\nThird line here", written: null, removed: [] };
  assert.deepEqual(marked("Kept above\nFirst line here\nSecond line, rewritten\nThird line here\n", edit), ["First line here", "Third line here"]);
  assert.deepEqual(marked("Something else entirely\n", edit), []);
});

test("a file written whole has no marks: everything in it would be one", () => {
  assert.deepEqual(marked("# New\n\nAll of it\n", { text: "# New\n\nAll of it\n", written: null, removed: [] }), []);
});

test("a text is cut between paragraphs and list items, never inside a fence", () => {
  const text = "Intro\n\n- one\n- two\n- three\n\n```\na\n\nb\n```\n\nEnd";
  const { pieces, cut } = filePieces(text, new Set([3, 8]), true);
  assert.equal(cut, false);
  assert.deepEqual(pieces.map(({ text: words, changed }) => [words, changed]), [
    ["Intro\n\n- one", false], ["- two", true], ["- three\n", false], ["```\na\n\nb\n```\n", true], ["End", false],
  ]);
  assert.equal(pieces.map(({ text: words }) => words).join("\n"), text);
});

test("a long file is shown from shortly before its first change", () => {
  const text = Array.from({ length: 1000 }, (_, index) => `line ${index}`).join("\n");
  const { pieces, cut } = filePieces(text, new Set([500]), false);
  assert.equal(cut, true);
  assert.equal(pieces[0]!.from, 494);
  assert.deepEqual(pieces.map(({ changed }) => changed), [false, true, false]);
  assert.equal(pieces.map(({ text: words }) => words).join("\n").split("\n").length, 240);
});

test("the edits of the run itself are read, not of the chat's other turns or files", async () => {
  const real = globalThis.fetch;
  const asked: string[] = [];
  const call = (seq: number, time: number, file: string, words: string) => ({ callId: `c${seq}`, seq, time, tool: "edit", input: { file_path: file, old_string: "x", new_string: words }, changedFiles: [file] });
  const pages = [
    { sources: [{ sessionId: "other", viewer: false, calls: [call(1, 150, "/work/notes/plan.md", "peer")] }, { sessionId: "s", viewer: true, more: true, cursor: 5, calls: [call(2, 50, "/work/notes/plan.md", "earlier"), call(3, 150, "/work/notes/plan.md", "mine")] }] },
    { sources: [{ sessionId: "s", viewer: true, more: false, cursor: 9, calls: [call(6, 180, "notes/plan.md", "mine too"), call(7, 180, "old-notes/plan.md", "another file"), call(8, 300, "notes/plan.md", "later")] }] },
  ];
  globalThis.fetch = (async (url: string) => { asked.push(String(url)); return Response.json(pages[asked.length - 1]); }) as typeof fetch;
  try {
    const run = { runId: "r", sessionId: "s", startedAt: 100, finishedAt: 200, status: "ok" } as ScheduleRunDto;
    assert.deepEqual((await runEdits("p", run, "notes/plan.md")).map(({ text }) => text), ["mine", "mine too"]);
    assert.equal(asked.length, 2);
    assert.match(asked[1]!, /cursors=s%3A5/);
    const { sessionId: _none, ...alone } = run;
    assert.deepEqual(await runEdits("p", alone as ScheduleRunDto, "notes/plan.md"), []);
  } finally { globalThis.fetch = real; }
});
