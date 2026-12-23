// Session-lifetime chat media preservation. A chat image is a project-relative
// path resolved against the session's current execution root; when an isolated
// session is merged/discarded its worktree is deleted, so a referenced file
// that only lived there must be carried into the destination checkout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@polyth/contracts";
import { createFileService } from "../src/index.ts";
import { createSessionMediaService } from "../src/serverEntry.ts";
import {
  mediaPathsInDataFile,
  preserveSessionMedia,
  referencedSessionMediaPaths,
} from "../src/sessionMedia.ts";

const event = (type: string, data: Record<string, unknown>, seq: number): SessionEvent => ({
  id: `e${seq}`,
  sessionId: "s1",
  seq,
  time: seq,
  type,
  data: data as SessionEvent["data"],
  v: 1,
});

test("referencedSessionMediaPaths reads ui block rows, options, markdown and attachments", () => {
  const text = [
    "Here is the result.",
    "```ui",
    "media SSH server page: before / after",
    "- .scratch/pi-remote-config/before.png | Before",
    "- .scratch/pi-remote-config/after.png | After",
    "```",
    "",
    "```ui",
    "cards Shops image=assets/logo.webp",
    "- https://example.com/a.jpg | Remote | stays | $1",
    "```",
    "",
    "![inline](./docs/diagram.png)",
  ].join("\n");
  const paths = referencedSessionMediaPaths([
    event("assistant/message", { partId: "p", text }, 1),
    event("user/message", { text: "look", attachments: [{ id: "a", name: "shot.png", mime: "image/png", size: 3, kind: "image", path: "_inbox/a-shot.png" }] }, 2),
    event("tool/result", { callId: "c", tool: "t", output: "ignore .scratch/not-referenced.png" }, 3),
  ]);
  // Order within one message follows the scan (markdown, then fences), so
  // assert the set and the de-duplication instead of a brittle global order.
  assert.deepEqual([...paths].sort(), [
    ".scratch/pi-remote-config/after.png",
    ".scratch/pi-remote-config/before.png",
    "_inbox/a-shot.png",
    "assets/logo.webp",
    "docs/diagram.png",
  ]);
  assert.equal(new Set(paths).size, paths.length);
  // The unreferenced tool output never contributes a path.
  assert.ok(!paths.includes(".scratch/not-referenced.png"));
});

test("referencedSessionMediaPaths keeps the from= data file a block renders", () => {
  const text = [
    "```ui",
    "cards Big · from=.scratch/data.json",
    "```",
    "```ui",
    "cards Chart from=", // unterminated option is not a path
    "```",
  ].join("\n");
  assert.deepEqual(
    referencedSessionMediaPaths([event("assistant/message", { partId: "p", text }, 1)]),
    [".scratch/data.json"],
  );
});

test("referencedSessionMediaPaths keeps the pictures a matter brought as its result", () => {
  const call = (tool: string, input: unknown, seq: number) => event("tool/call", { callId: `c${seq}`, tool, input, status: "running" }, seq);
  assert.deepEqual(referencedSessionMediaPaths([
    call("agent_matter_result", { kind: "picture", value: { images: [{ path: "art/sign one.png" }, { path: "./art/sign.png", alt: "" }, { path: "../out.png" }, { url: "https://example.test/a.png" }] } }, 1),
    call("read_file", { value: { images: [{ path: "art/other.png" }] } }, 2),
  ]), ["art/sign one.png", "art/sign.png"]);
});

test("mediaPathsInDataFile reads bounded top-level image fields", () => {
  assert.deepEqual(mediaPathsInDataFile(JSON.stringify([
    { image: "img/a.png", title: "A" },
    { photo: "./img/b.webp" },
    { title: "no image" },
    "img/c.jpg",
    ["img/d.gif", "D"],
    { image: "https://host/e.png", title: "remote" },
  ]), "json"), ["img/a.png", "img/b.webp", "img/c.jpg", "img/d.gif"]);
  assert.deepEqual(mediaPathsInDataFile(JSON.stringify({ rows: [{ image: "img/a.png" }] }), "json"), ["img/a.png"]);
  assert.deepEqual(mediaPathsInDataFile(JSON.stringify({ image: "img/one.png" }), "json"), ["img/one.png"]);
  assert.deepEqual(mediaPathsInDataFile("{\"image\":\"img/a.png\"}\nnot json\n{\"image\":\"img/b.png\"}\n", "jsonl"), ["img/a.png", "img/b.png"]);
  assert.deepEqual(mediaPathsInDataFile("title,image\nA,img/a.png\nB,img/b.png\n", "csv"), ["img/a.png", "img/b.png"]);
  assert.deepEqual(mediaPathsInDataFile("image,title\nimg/a.png,A\n", "csv"), ["img/a.png"]);
  assert.deepEqual(mediaPathsInDataFile("", "json"), []);
});

test("referencedSessionMediaPaths rejects traversal, absolute, URL and non-image tokens", () => {
  const text = [
    "```ui",
    "- ../secret.png | escape",
    "- /etc/passwd | absolute",
    "- https://host/x.png | remote",
    "- src/app.ts | not media",
    "- a/../../b.png | traversal",
    "```",
    "![proto](javascript:alert(1))",
  ].join("\n");
  assert.deepEqual(referencedSessionMediaPaths([event("assistant/message", { partId: "p", text }, 1)]), []);
});

test("preserveSessionMedia copies only referenced files missing at the destination", async () => {
  const source = new Map<string, Uint8Array>([
    [".scratch/a.png", new Uint8Array([1, 2, 3])],
    [".scratch/b.png", new Uint8Array([4, 5, 6])],
  ]);
  const destination = new Map<string, Uint8Array>([
    [".scratch/b.png", new Uint8Array([9])],
  ]);
  const result = await preserveSessionMedia({
    paths: [".scratch/a.png", ".scratch/b.png", ".scratch/gone.png"],
    sourceRoot: "wt",
    destinationRoot: "root",
    exists: async (root, rel) => (root === "wt" ? source : destination).has(rel),
    copy: async (rel) => { destination.set(rel, source.get(rel)!); },
  });
  assert.deepEqual(result.copied, [".scratch/a.png"]);
  assert.deepEqual(result.skipped, [".scratch/b.png"]);
  assert.deepEqual(result.missing, [".scratch/gone.png"]);
  // The destination's newer bytes are never overwritten.
  assert.deepEqual([...destination.get(".scratch/b.png")!], [9]);
  assert.deepEqual([...destination.get(".scratch/a.png")!], [1, 2, 3]);
});

test("preserveSessionMedia refuses traversal and unreadable files without throwing", async () => {
  const seen: string[] = [];
  const result = await preserveSessionMedia({
    paths: ["../escape.png", "gone.png", "boom.png"],
    sourceRoot: "wt",
    destinationRoot: "root",
    exists: async (root, rel) => root === "wt" && rel !== "gone.png",
    copy: async (rel) => {
      if (rel === "boom.png") throw new Error("EIO");
      seen.push(rel);
    },
  });
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.missing, ["../escape.png", "gone.png", "boom.png"]);
  assert.deepEqual(seen, []);
});

test("preserveSessionMedia copies only the paths Git reports ignored", async () => {
  const copied: string[] = [];
  const result = await preserveSessionMedia({
    paths: ["docs/shot.png", ".scratch/shot.png"],
    sourceRoot: "wt",
    destinationRoot: "root",
    // Only the worktree holds the files; an existing destination is skipped.
    exists: async (root) => root === "wt",
    copy: async (rel) => { copied.push(rel); },
    ignored: async (paths) => paths.filter((rel) => rel.startsWith(".scratch/")),
  });
  assert.deepEqual(copied, [".scratch/shot.png"]);
  assert.deepEqual(result.copied, [".scratch/shot.png"]);
  assert.deepEqual(result.notIgnored, ["docs/shot.png"]);
});

test("createSessionMediaService carries history-referenced media between real checkouts", async () => {
  const base = mkdtempSync(join(tmpdir(), "polyth-session-media-"));
  try {
    const worktree = join(base, "worktree");
    const root = join(base, "project");
    mkdirSync(join(worktree, ".scratch"), { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(worktree, ".scratch", "after.png"), "png-bytes");
    // A second referenced file the destination already holds (a committed file):
    // it must be left untouched, never overwritten by the worktree copy.
    writeFileSync(join(worktree, ".scratch", "tracked.png"), "worktree-version");
    mkdirSync(join(root, ".scratch"), { recursive: true });
    writeFileSync(join(root, ".scratch", "tracked.png"), "root-version");

    const files = createFileService();
    const events: SessionEvent[] = [{
      id: "e1",
      sessionId: "s1",
      seq: 1,
      time: 1,
      type: "assistant/message",
      data: {
        partId: "p",
        text: [
          "```ui",
          "media Shots",
          "- .scratch/after.png | After",
          "- .scratch/tracked.png | Tracked",
          "```",
        ].join("\n"),
      } as SessionEvent["data"],
      v: 1,
    }];
    const service = createSessionMediaService(async () => files, async () => events);
    const result = await service.preserve({ sessionIds: ["s1"], projectId: "p", sourceRoot: worktree, destinationRoot: root });
    assert.deepEqual(result.copied, [".scratch/after.png"]);
    assert.deepEqual(result.skipped, [".scratch/tracked.png"]);
    assert.equal(readFileSync(join(root, ".scratch", "after.png"), "utf8"), "png-bytes");
    assert.equal(readFileSync(join(root, ".scratch", "tracked.png"), "utf8"), "root-version");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("createSessionMediaService expands from= rows and unions parent + child history", async () => {
  const base = mkdtempSync(join(tmpdir(), "polyth-session-media-from-"));
  try {
    const worktree = join(base, "worktree");
    const root = join(base, "project");
    mkdirSync(join(worktree, ".scratch", "img"), { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(worktree, ".scratch", "data.json"), JSON.stringify([
      { image: ".scratch/img/a.png", title: "A" },
      { image: ".scratch/img/b.png", title: "B" },
    ]));
    for (const name of ["a.png", "b.png", "child.png"]) {
      writeFileSync(join(worktree, ".scratch", "img", name), "png");
    }
    // Parent history: the block renders from the data file; child history: its
    // own screenshot. Both ran in this checkout and rebind to the destination.
    const parent: SessionEvent[] = [{
      id: "p1", sessionId: "parent", seq: 1, time: 1, type: "assistant/message",
      data: { partId: "p", text: "```ui\ncards Big · from=.scratch/data.json\n```" } as SessionEvent["data"],
      v: 1,
    }];
    const child: SessionEvent[] = [{
      id: "c1", sessionId: "child", seq: 1, time: 1, type: "assistant/message",
      data: { partId: "c", text: "```ui\nmedia Child\n- .scratch/img/child.png | Child\n```" } as SessionEvent["data"],
      v: 1,
    }];
    const files = createFileService();
    const service = createSessionMediaService(
      async () => files,
      async (sessionId) => sessionId === "parent" ? parent : child,
    );
    const result = await service.preserve({ sessionIds: ["parent", "child"], projectId: "p", sourceRoot: worktree, destinationRoot: root });
    assert.deepEqual(result.copied.slice().sort(), [
      ".scratch/data.json",
      ".scratch/img/a.png",
      ".scratch/img/b.png",
      ".scratch/img/child.png",
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("createSessionMediaService keeps what the agent left in _inbox, any type and size, without dirtying the project", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "polyth-session-inbox-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = join(base, "worktree");
  const root = join(base, "project");
  mkdirSync(join(worktree, "_inbox"), { recursive: true });
  mkdirSync(join(worktree, "out"), { recursive: true });
  mkdirSync(root);
  const big = 64 * 1024 * 1024 + 1;
  writeFileSync(join(worktree, "_inbox", "build.bin"), "");
  truncateSync(join(worktree, "_inbox", "build.bin"), big);
  writeFileSync(join(worktree, "_inbox", "draft.txt"), "never named");
  writeFileSync(join(worktree, "out", "report.pdf"), "pdf");
  writeFileSync(join(worktree, "out", "notes.md"), "tracked");
  const event = (seq: number, type: string, data: object): SessionEvent =>
    ({ id: `e${seq}`, sessionId: "s1", seq, time: 1, type, data, v: 1 }) as SessionEvent;
  const service = createSessionMediaService(async () => createFileService(), async () => [
    event(1, "tool/call", { callId: "a", tool: "Bash", input: { command: `make && cp a.out ${worktree}/_inbox/build.bin` } }),
    event(2, "assistant/message", { text: "`out/report.pdf` and `out/notes.md`" }),
  ]);
  const result = await service.preserve({
    sessionIds: ["s1"], projectId: "p", sourceRoot: worktree, destinationRoot: root,
    // The project has no `_inbox` yet, so its Git knows no rule for it.
    ignored: async (paths) => paths.filter((rel) => rel === "out/report.pdf"),
  });
  assert.deepEqual(result.copied.sort(), ["_inbox/build.bin", "out/report.pdf"]);
  assert.deepEqual(result.notIgnored, ["out/notes.md"]);
  assert.equal(statSync(join(root, "_inbox", "build.bin")).size, big);
  assert.ok(existsSync(join(root, "_inbox", ".gitignore")));
  assert.equal(existsSync(join(root, "_inbox", "draft.txt")), false, "a file this chat never named stays unlisted");
});

test("createSessionMediaService never drops an _inbox file because another chat has its name", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "polyth-session-taken-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = join(base, "worktree");
  const root = join(base, "project");
  for (const folder of [worktree, root]) mkdirSync(join(folder, "_inbox"), { recursive: true });
  writeFileSync(join(root, "_inbox", "report.pdf"), "another chat's");
  writeFileSync(join(worktree, "_inbox", "report.pdf"), "mine");
  // The person's own upload is the same file in both places.
  for (const folder of [worktree, root]) writeFileSync(join(folder, "_inbox", "upload.png"), "photo");
  const event = (seq: number, type: string, data: object): SessionEvent =>
    ({ id: `e${seq}`, sessionId: "s1", seq, time: 1, type, data, v: 1 }) as SessionEvent;
  const service = createSessionMediaService(async () => createFileService(), async () => [
    event(1, "user/message", { text: "go", attachments: [{ path: "_inbox/upload.png" }] }),
    event(2, "tool/call", { callId: "a", tool: "Bash", input: { command: "cp out.pdf _inbox/report.pdf" } }),
    event(3, "assistant/message", { text: "Done." }),
  ]);
  const preserve = () => service.preserve({ sessionIds: ["s1"], projectId: "p", sourceRoot: worktree, destinationRoot: root });
  const result = await preserve();
  assert.deepEqual([result.copied, result.skipped], [["_inbox/s1-report.pdf"], ["_inbox/upload.png", "_inbox/report.pdf"]]);
  assert.equal(readFileSync(join(root, "_inbox", "report.pdf"), "utf8"), "another chat's");
  assert.equal(readFileSync(join(root, "_inbox", "s1-report.pdf"), "utf8"), "mine");
  assert.deepEqual((await preserve()).copied, [], "a repeated cleanup adds nothing");
});
