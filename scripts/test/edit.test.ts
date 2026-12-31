import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../edit.mjs", import.meta.url));

/** A folder with FILES, and `edit` run in it on what a heredoc would hold. */
function folder(t: TestContext, files: Record<string, string | Buffer>) {
  const base = mkdtempSync(join(tmpdir(), "polyth-edit-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "repo");
  const temp = join(base, "tmp");
  mkdirSync(temp);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return {
    dir,
    read: (path: string) => readFileSync(join(dir, path), "utf8"),
    saved: () => readdirSync(temp),
    edit(input: string, ...args: string[]) {
      const run = spawnSync(process.execPath, [script, ...args], { cwd: dir, input, encoding: "utf8", env: { ...process.env, TMPDIR: temp } });
      return { status: run.status, out: run.stdout + run.stderr };
    },
  };
}

const list = "const a = 1;\nconst b = 2;\nconst c = 3;\n";

test("one call changes several files and reports the lines each block now takes", (t) => {
  const { edit, read } = folder(t, { "a.ts": list, "docs/b.md": "one\ntwo\ntwo\n" });
  const { status, out } = edit(`@ a.ts
<<<
const a = 1;
===
const a = 10;
const aa = 11;
>>>
<<<
const b = 2;
===
>>>
<<< after
const c = 3;
===
const d = 4;
>>>
<<< before
const a = 10;
===
// numbers
>>>
@ docs/b.md
<<< all
two
===
2
>>>
@+ src/new.ts
export const fresh = true;

export const last = 1;
`);
  assert.equal(status, 0, out);
  assert.equal(read("a.ts"), "// numbers\nconst a = 10;\nconst aa = 11;\nconst c = 3;\nconst d = 4;\n");
  assert.equal(read("docs/b.md"), "one\n2\n2\n");
  assert.equal(read("src/new.ts"), "export const fresh = true;\n\nexport const last = 1;\n");
  assert.equal(out, "a.ts 1 2-3 4 5 (+4 -2)\ndocs/b.md 2 3 (+2 -2)\nsrc/new.ts new, 3 lines\n");
});

test("nothing is written when one block does not fit, and only that block is sent again", (t) => {
  const { edit, read, saved } = folder(t, { "a.ts": list, "b.ts": "export function load(path: string) {\n  return path;\n}\n" });
  const first = edit(`@ a.ts
<<<
const a = 1;
===
const a = 5;
>>>
@ b.ts
<<<
export function load(file: string) {
===
export function load(file: URL) {
>>>
`);
  assert.equal(first.status, 1);
  assert.equal(read("a.ts"), list);
  assert.match(first.out, /^nothing written, 1 of 2 did not fit:\nb\.ts block 2: no match for "export function load\(file: string\) \{"; nearest:\n {4}1 export function load\(path: string\) \{\n/);
  const id = /-c ([0-9a-f]{6})/.exec(first.out)?.[1];
  assert.ok(id, first.out);

  const second = edit("@ b.ts\n<<<\nexport function load(path: string) {\n===\nexport function load(path: URL) {\n>>>\n", "-c", id);
  assert.equal(second.status, 0, second.out);
  assert.match(read("a.ts"), /^const a = 5;/);
  assert.match(read("b.ts"), /^export function load\(path: URL\)/);
  assert.deepEqual(saved(), []);
  assert.match(edit("", "-c", id).out, /no saved blocks under/);
});

test("text that stands in several places is refused with its lines", (t) => {
  const { edit, read } = folder(t, { "a.txt": "x\nsame\ny\nsame\n" });
  const { status, out } = edit("@ a.txt\n<<<\nsame\n===\nother\n>>>\n");
  assert.equal(status, 1);
  assert.match(out, /block 1: 2 matches for "same", at lines 2, 4; add a line of context or use "<<< all"/);
  assert.equal(read("a.txt"), "x\nsame\ny\nsame\n");
});

const functions = `function first() {
  if (a) {
    b();
  }
  return 1;
}

function second() {
  return 2;
}
`;

test('a "..." line skips to the line that closes what the first part opened', (t) => {
  const { edit, read } = folder(t, { "a.ts": functions });
  assert.equal(edit("@ a.ts\n<<<\nfunction first() {\n...\n}\n===\nconst first = () => 1;\n>>>\n").status, 0);
  assert.equal(read("a.ts"), "const first = () => 1;\n\nfunction second() {\n  return 2;\n}\n");
});

test('a "..." line in the new text puts the skipped lines back', (t) => {
  const { edit, read } = folder(t, { "a.ts": functions });
  const { status, out } = edit("@ a.ts\n<<<\nfunction first() {\n...\n}\n===\nexport function first() {\n  log();\n...\n}\n>>>\n");
  assert.equal(status, 0, out);
  assert.equal(read("a.ts"), functions.replace("function first() {\n", "export function first() {\n  log();\n"));
});

test('"..." is refused where it could mean two things', (t) => {
  const text = "start\none\nend\ntwo\nend\n";
  const { edit, read } = folder(t, { "a.txt": text, "a.ts": list });
  assert.match(edit("@ a.txt\n<<<\nstart\n...\nend\n===\nx\n>>>\n").out, /"end" after "\.\.\." stands at lines 3 and 5; add a line to it/);
  // An abbreviated new text must not end up in the file as three dots.
  assert.match(edit("@ a.ts\n<<<\nconst a = 1;\n===\nconst a = 2;\n...\n>>>\n").out, /the old text skips nothing to put there/);
  assert.equal(read("a.txt"), text);
  assert.equal(read("a.ts"), list);
});

test("mistakes that would damage a file are refused", (t) => {
  const { edit, read } = folder(t, { "a.ts": list });
  const refused = (blocks: string, reason: RegExp) => {
    const { status, out } = edit(`@ a.ts\n${blocks}`);
    assert.equal(status, 1);
    assert.match(out, reason);
    assert.equal(read("a.ts"), list);
  };
  refused("<<<\nconst a = 1;\n===\nconst a = 2;\n<<<\nconst b = 2;\n===\nconst b = 3;\n>>>\n", /line 6 is "<<<" inside the block; close the block with ">>>" first/);
  refused("<<<\nconst a = 1;\nconst a = 2;\n>>>\n", /no "===" line/);
  refused("<<<\nconst a = 1;\n===\nconst a = 2;\n", /no ">>>" line at its end/);
  refused("<<< after\nconst a = 1;\n===\nconst a = 1;\nconst x = 0;\n>>>\n", /repeats the anchor/);
  refused("<<< after\nconst a = 1;\n===\n>>>\n", /no new text to insert/);
  refused("<<<\nconst a = 1;\n===\nconst a = 1;\n>>>\n", /same as the old text/);
  refused("<<<\n===\nconst x = 0;\n>>>\n", /the old text is empty/);
  refused("const a = 1;\n", /expected "@ path" or "<<<"/);
  refused("@+ a.ts\nnew\n", /already exists/);
});

test("text with the marks themselves takes longer marks", (t) => {
  const conflict = "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n";
  const { edit, read } = folder(t, { "a.txt": `${conflict}rest\n<<<\n` });
  const { status, out } = edit(`@ a.txt\n<<<<\n${conflict}rest\n<<<\n====\nmerged\n===\n>>>>\n`);
  assert.equal(status, 0, out);
  assert.equal(read("a.txt"), "merged\n===\n");
});

test("SEARCH/REPLACE blocks mean the same", (t) => {
  const { edit, read } = folder(t, { "a.ts": list });
  assert.equal(edit("@ a.ts\n<<<<<<< SEARCH\nconst b = 2;\n=======\nconst b = 20;\n>>>>>>> REPLACE\n").status, 0);
  assert.equal(read("a.ts"), list.replace("b = 2", "b = 20"));
});

test("old text with other indentation still fits when it stands in one place", (t) => {
  const { edit, read } = folder(t, { "a.ts": "class A {\n    run() {\n        go();\n    }\n}\n" });
  const { status, out } = edit("@ a.ts\n<<<\nrun() {\n    go();\n}\n===\nrun() {\n    stop();\n}\n>>>\n");
  assert.equal(status, 0, out);
  assert.equal(read("a.ts"), "class A {\n    run() {\n        stop();\n    }\n}\n");
  assert.match(out, /block 1 re-indented/);
});

test("line ends are kept and files that are not text are refused", (t) => {
  const { edit, read } = folder(t, { "dos.txt": "one\r\ntwo\r\n", "image.png": Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x0a]) });
  assert.equal(edit("@ dos.txt\n<<<\none\n===\n1\n1b\n>>>\n").status, 0);
  assert.equal(read("dos.txt"), "1\r\n1b\r\ntwo\r\n");
  assert.match(edit("@ image.png\n<<<\nP\n===\nQ\n>>>\n").out, /is not UTF-8 text/);
});

test("two spellings of one path are one file", (t) => {
  const { edit, read } = folder(t, { "a.ts": list });
  assert.equal(edit("@ a.ts\n<<<\nconst a = 1;\n===\nconst a = 7;\n>>>\n@ ./src/../a.ts\n<<<\nconst c = 3;\n===\nconst c = 9;\n>>>\n").status, 0);
  assert.equal(read("a.ts"), "const a = 7;\nconst b = 2;\nconst c = 9;\n");
});

test("a write that fails puts back the files already written", (t) => {
  const { dir, edit, read } = folder(t, { "a.ts": list, plain: "a file, not a folder\n" });
  const { status, out } = edit("@ a.ts\n<<<\nconst a = 1;\n===\nconst a = 7;\n>>>\n@+ fresh.ts\nnew\n@+ plain/b.ts\nnew\n");
  assert.equal(status, 1);
  assert.match(out, /^nothing written: /);
  assert.equal(read("a.ts"), list);
  assert.equal(existsSync(join(dir, "fresh.ts")), false);
});

test("a wrong path is answered with the tracked file of that name", (t) => {
  const { dir, edit } = folder(t, { "packages/x/src/store.ts": list });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "."], { cwd: dir });
  assert.match(edit("@ src/store.ts\n<<<\na\n===\nb\n>>>\n").out, /src\/store\.ts: no such file; did you mean packages\/x\/src\/store\.ts\?/);
});

test("-n checks the blocks and writes nothing", (t) => {
  const { edit, read } = folder(t, { "a.ts": list });
  const { status, out } = edit("@ a.ts\n<<<\nconst a = 1;\n===\nconst a = 7;\n>>>\n", "-n");
  assert.equal(status, 0);
  assert.match(out, /^a\.ts 1 \(\+1 -1\)\n-n: nothing written\n$/);
  assert.equal(read("a.ts"), list);
});

test("no blocks or an argument it does not know print the format", (t) => {
  const { edit } = folder(t, { "a.ts": list });
  for (const run of [edit(""), edit("", "a.ts")]) {
    assert.equal(run.status, 1);
    assert.match(run.out, /^@ path\/to\/file/m);
  }
  assert.equal(edit("", "-h").status, 0);
});
