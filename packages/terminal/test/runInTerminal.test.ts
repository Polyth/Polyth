import test from "node:test";
import assert from "node:assert/strict";
import {
  hasTypeRequest, requestTypeIntoTerminal, shellBlockFromFence, shellCommandFromBlock, takeTypeRequest, typedBytes,
} from "../widgets/typeIntoTerminal.ts";
import { encodePaste } from "../widgets/terminal/keymap.ts";

test("shell blocks yield one command; console prompts are stripped", () => {
  assert.equal(shellCommandFromBlock("bash", "npm test\n"), "npm test");
  assert.equal(shellCommandFromBlock("console", "$ git status\nOn branch main\n"), "git status");
  assert.equal(shellCommandFromBlock("console", "> dir"), "dir");
  assert.equal(shellCommandFromBlock("sh", "docker run \\\n  -it ubuntu\n"), "docker run -it ubuntu");
  assert.equal(shellCommandFromBlock("zsh", "$ not a prompt strip"), "$ not a prompt strip");
  assert.equal(shellCommandFromBlock("fish", "\n\nls\n\n"), "ls", "blank edges are trimmed");
});

test("non-shell, empty and unsafe blocks are not offered", () => {
  assert.equal(shellBlockFromFence("python", "print(1)"), null);
  assert.equal(shellBlockFromFence("bash", "  \n"), null);
  assert.equal(shellBlockFromFence("bash", "echo \u001b[2Jhi"), null, "control characters are refused");
  assert.equal(shellBlockFromFence("bash", "ls\n".repeat(201)), null, "too many lines to type");
  assert.equal(shellBlockFromFence("bash", "x".repeat(16_001)), null, "too long to type");
});

test("a multi-command block is offered: pasted whole, or chained when that is the same script", () => {
  const commit = shellBlockFromFence("bash", [
    "git diff --cached --stat",
    "git commit -S -m \"fix(runner): harden listener rollout\"",
    "git push -u origin feature/listener",
  ].join("\n"));
  assert.ok(commit);
  assert.equal(commit.multiline, true);
  assert.equal(commit.script.split("\n").length, 3);
  assert.equal(commit.oneLine, "git diff --cached --stat && git commit -S -m \"fix(runner): harden listener rollout\" && git push -u origin feature/listener");

  assert.equal(shellBlockFromFence("bash", "# install\ncd app;\nnpm i\n")?.oneLine, "cd app && npm i", "comment lines drop, trailing ; goes");
  assert.equal(shellBlockFromFence("pwsh", "cd app\nnpm i")?.oneLine, "cd app; npm i");
  assert.equal(shellBlockFromFence("console", "$ cd app\n$ npm i\nadded 3 packages")?.oneLine, "cd app && npm i");

  for (const script of [
    "for f in *.ts; do\n  echo $f\ndone",
    "cat > a.txt <<EOF\nhi\nEOF",
    "npm run dev &\ncurl localhost",
    "ls | \ngrep x",
    "echo 'open\nquote'",
    "make # build\nmake test",
    "if true; then echo 1; fi\nls",
  ]) {
    const block = shellBlockFromFence("bash", script);
    assert.ok(block?.multiline, script);
    assert.equal(block.oneLine, null, `not chainable: ${JSON.stringify(script)}`);
  }
});

test("typed bytes never carry a bare Enter", () => {
  const single = shellBlockFromFence("bash", "ls -la")!;
  assert.equal(typedBytes(single, false, encodePaste), "ls -la");
  assert.equal(typedBytes(single, true, encodePaste), "ls -la");

  const many = shellBlockFromFence("bash", "cd app\nnpm i")!;
  assert.equal(typedBytes(many, true, encodePaste), "\x1b[200~cd app\rnpm i\x1b[201~", "inside one bracketed paste");
  assert.equal(typedBytes(many, false, encodePaste), "cd app && npm i", "one line without bracketed paste");

  const loop = shellBlockFromFence("bash", "for f in *; do\necho $f\ndone")!;
  assert.equal(typedBytes(loop, false, encodePaste), null, "refused rather than run line by line");
});

test("a type request is taken once; a single command with Enter is refused", () => {
  requestTypeIntoTerminal("s1", { script: "ls\n", multiline: false, oneLine: "ls\n" });
  assert.equal(hasTypeRequest("s1"), false, "text with Enter is refused");
  requestTypeIntoTerminal("s1", shellBlockFromFence("bash", "ls -la")!);
  assert.equal(hasTypeRequest("s1"), true);
  assert.equal(hasTypeRequest("s2"), false);
  assert.equal(takeTypeRequest("s1")?.block.script, "ls -la");
  assert.equal(takeTypeRequest("s1"), undefined);
  requestTypeIntoTerminal("s1", shellBlockFromFence("bash", "cd app\nnpm i")!);
  assert.equal(takeTypeRequest("s1")?.block.multiline, true);
});
