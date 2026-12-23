import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { artifactCandidates } from "../src/sessionArtifacts.ts";

const ROOTS = ["/work/app", "/work/isolate/one"];

function eventLog(rows: Array<[type: string, data: JsonObject]>): SessionEvent[] {
  return rows.map(([type, data], index) => ({
    id: `e${index + 1}`, sessionId: "s", seq: index + 1, time: 1, type, data, v: 1,
  }));
}
const user = (text = "go", ...paths: string[]): [string, JsonObject] =>
  ["user/message", { text, attachments: paths.map((path) => ({ path })) }];
const answer = (text: string): [string, JsonObject] => ["assistant/message", { text }];
const call = (tool: string, input: JsonObject): [string, JsonObject] => ["tool/call", { callId: `${tool}-${JSON.stringify(input).length}`, tool, input }];
const found = (rows: Array<[string, JsonObject]>) =>
  artifactCandidates(eventLog(rows), ROOTS).map(({ path, seq, from }) => `${from} ${seq} ${path}`).sort();

test("anything the agent puts in _inbox is an artifact, whatever its type and even unmentioned", () => {
  assert.deepEqual(found([
    user(),
    call("Bash", { command: "cp build/out.bin _inbox/out.bin && python gen.py > '_inbox/Звіт за грудень.json'" }),
    call("Write", { file_path: "/work/isolate/one/_inbox/tool.ts", content: "see _inbox/not-made.txt" }),
    answer("Done."),
  ]), ["agent 4 _inbox/out.bin", "agent 4 _inbox/tool.ts", "agent 4 _inbox/Звіт за грудень.json"]);
});

test("listing or reading _inbox never makes someone else's file an artifact", () => {
  assert.deepEqual(found([
    user(),
    call("Bash", { command: "ls _inbox/ && cat _inbox/*.txt" }),
    ["tool/result", { callId: "x", output: "_inbox/private-of-another-chat.pdf" }],
    call("Read", { file_path: "_inbox/private-of-another-chat.pdf" }),
    call("Grep", { path: "_inbox/private-of-another-chat.pdf", pattern: "a" }),
    answer("Nothing there."),
  ]), []);
});

test("a picture, document or archive counts when the answer shows or names it", () => {
  assert.deepEqual(found([
    user(),
    call("Write", { file_path: "/work/app/out/plan.pdf", content: "" }),
    call("Write", { file_path: "/work/app/out/draft.png", content: "" }),
    answer("![Before](shots/before.png)\n\n```ui\nmedia Shots\n- shots/after.png | After\n```\nSee `plan.pdf` and [all](./out/all%20files.zip)."),
  ]), ["agent 4 out/all files.zip", "agent 4 out/plan.pdf", "agent 4 shots/after.png", "agent 4 shots/before.png"]);
});

test("code, config and tests never count; texts wait for the git check", () => {
  const list = artifactCandidates(eventLog([
    user(),
    call("Edit", { file_path: "/work/app/src/a.ts", old_string: "a", new_string: "b" }),
    answer("Changed `src/a.ts`, `package.json`, `test/a.test.ts:12` and `docs/ui.md:40`; report in `notes/report.html`."),
  ]), ROOTS);
  assert.deepEqual(list.map(({ path, needsIgnored }) => [path, needsIgnored]), [["docs/ui.md", true], ["notes/report.html", true]]);
});

test("links, other folders and traversal are refused", () => {
  assert.deepEqual(found([
    user(),
    answer("https://example.com/a.png //host/b.png /etc/c.pdf ../d.png `/work/application/e.png` _inbox/../../f.png"),
  ]), []);
});

test("the person's attachments stay theirs unless the agent writes over them", () => {
  assert.deepEqual(found([
    user("look", "_inbox/1-photo.png", "_inbox/2-table.xlsx"),
    call("Bash", { command: "file _inbox/1-photo.png" }),
    call("Write", { file_path: "_inbox/2-table.xlsx", content: "" }),
    answer("On `_inbox/1-photo.png` I see a cat."),
  ]), ["agent 4 _inbox/2-table.xlsx", "person 1 _inbox/1-photo.png", "person 1 _inbox/2-table.xlsx"]);
});

test("each turn owns its files: a steer keeps them for the answer, a later mention counts again", () => {
  assert.deepEqual(found([
    user(),
    call("Bash", { command: "cp a _inbox/a.bin" }),
    user("also b"),
    answer("Working on it."),
    answer("Here is `out/b.png`."),
    user(),
    answer("Again `out/b.png`."),
    call("Bash", { command: "cp c _inbox/c.bin" }),
  ]), ["agent 5 _inbox/a.bin", "agent 5 out/b.png", "agent 7 _inbox/c.bin", "agent 7 out/b.png"]);
});
