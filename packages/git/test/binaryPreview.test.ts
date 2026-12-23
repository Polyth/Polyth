import { test } from "node:test";
import { register } from "node:module";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitService } from "../src/index.ts";
import { isBlobRevision, previewMediaOf } from "../src/previewMedia.ts";

register("./tsxHooks.mjs", import.meta.url);
const { binaryPatchSides, diffBlobUrl } = await import("../widgets/BinaryPreview.tsx");

test("blob reads the worktree, index and commits, and never leaves the checkout", async () => {
  const base = mkdtempSync(join(tmpdir(), "git-blob-"));
  const root = join(base, "repo");
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
    execFileSync("git", ["init", "-q", root]);
    git("config", "user.email", "t@example.test");
    git("config", "user.name", "t");
    const bytes = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, n]);
    writeFileSync(join(root, "a.png"), bytes(1));
    git("add", "a.png");
    git("commit", "-qm", "one");
    writeFileSync(join(root, "a.png"), bytes(2));
    git("add", "a.png");
    git("commit", "-qm", "two");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(root, "a.png"), bytes(3));
    git("add", "a.png");
    writeFileSync(join(root, "a.png"), bytes(4));
    writeFileSync(join(base, "secret.png"), bytes(9));
    symlinkSync(join(base, "secret.png"), join(root, "link.png"));
    symlinkSync(base, join(root, "out"));

    const service = createGitService();
    assert.deepEqual(await service.blob(root, "a.png", "worktree"), bytes(4));
    assert.deepEqual(await service.blob(root, "a.png", "index"), bytes(3));
    assert.deepEqual(await service.blob(root, "a.png", "HEAD"), bytes(2));
    assert.deepEqual(await service.blob(root, "a.png", head), bytes(2));
    assert.deepEqual(await service.blob(root, "a.png", `${head}^`), bytes(1));
    await assert.rejects(service.blob(root, "missing.png", "HEAD"), { code: "not-found" });
    await assert.rejects(service.blob(root, "link.png", "worktree"), { code: "not-found" });
    await assert.rejects(service.blob(root, "out/secret.png", "worktree"), { code: "invalid-input" });
    await assert.rejects(service.blob(root, "a.png", "HEAD~1"), { code: "invalid-input" });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("only previewable media and plain revisions are accepted", () => {
  assert.equal(previewMediaOf("shots/A.PNG")?.mime, "image/png");
  for (const path of ["a.zip", "a.svg", ".env", "png", "x.constructor"]) assert.equal(previewMediaOf(path), null, path);
  for (const rev of ["--output=x", "HEAD:secret", "main", ""]) assert.equal(isBlobRevision(rev), false, rev);
});

test("a binary patch names the sides that exist", () => {
  assert.equal(binaryPatchSides("@@ -1 +1 @@\n-Binary files a and b differ\n+x", "a.txt"), null);
  assert.deepEqual(binaryPatchSides("new file mode 100644\nindex 000..abc\nBinary files /dev/null and b/a.png differ\n", "a.png"),
    { beforePath: null, afterPath: "a.png", version: "000..abc" });
  assert.equal(binaryPatchSides("Binary files a/a.png and /dev/null differ", "a.png")?.afterPath, null);
  assert.equal(binaryPatchSides("rename from old.png\nrename to new.png\nBinary files a/old.png and b/new.png differ", "new.png")?.beforePath, "old.png");
  assert.equal(diffBlobUrl({ before: "index", after: "worktree", projectId: "p 1", sessionId: "s" }, "before", "a b.png"),
    "/api/git/blob?projectId=p+1&path=a+b.png&rev=index&sessionId=s");
});
