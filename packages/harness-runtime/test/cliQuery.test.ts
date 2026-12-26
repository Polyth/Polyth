// What an agent program answers (its version, sign-in, models) is asked by the
// small command helper: a start from the server itself holds every chat for
// tens of milliseconds, and one round of checks asks a dozen programs at once.
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bufferedExecHelperReady, closeBufferedExecHelper } from "@polyth/kernel/buffered-exec";
import { harnessStartFailure, queryHarnessCli } from "../src/executableDiscovery.ts";

const posix = { skip: process.platform === "win32" ? "POSIX scripts" : false };
after(() => closeBufferedExecHelper());

const until = async (done: () => boolean): Promise<void> => {
  for (const end = Date.now() + 20_000; !done();) {
    assert.ok(Date.now() < end, "it never happened");
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
};

/** An agent program that runs `body`. */
function program(t: TestContext, body: string): { command: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "polyth-cli-query-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "agent");
  writeFileSync(command, `#!/bin/sh\n${body}\n`);
  chmodSync(command, 0o755);
  return { command, dir };
}

test("a question to an agent program is not asked by the server itself", posix, async (t) => {
  const { command } = program(t, `echo "$PPID $1"`);
  await until(bufferedExecHelperReady);
  const { stdout, stderr } = await queryHarnessCli(command, ["--version"], { timeout: 10_000, env: process.env });
  const [asker, question] = stdout.trim().split(" ");
  assert.equal(question, "--version");
  assert.notEqual(Number(asker), process.pid, "the server started the program");
  assert.equal(stderr, "");
});

test("answers and failures read as from execFile, text included", posix, async (t) => {
  const direct = promisify(execFile);
  const { command, dir } = program(t, `case "$1" in
  ok) echo "1.2.3 — готово"; echo note >&2;;
  signed-out) echo '{"loggedIn":false}'; echo "not signed in" >&2; exit 3;;
  gone) exec "$0-removed";;
  loud) head -c 5000 /dev/zero;;
  slow) sleep 30;;
esac`);
  await until(bufferedExecHelperReady);
  const read = async (ask: Promise<{ stdout: string; stderr: string }>) => ask.then(
    ({ stdout, stderr }) => ({ stdout, stderr }),
    (error: Error & { code?: unknown; killed?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown }) => ({
      failed: harnessStartFailure(error) ?? "the program ran", code: error.code, killed: error.killed ?? false,
      signal: error.signal ?? null, message: error.message, stdout: error.stdout ?? "", stderr: error.stderr ?? "",
    }),
  );
  for (const [file, word, timeout] of [[command, "ok", 10_000], [command, "signed-out", 10_000], [command, "gone", 10_000], [command, "loud", 10_000],
    [command, "slow", 200], [join(dir, "absent"), "ok", 10_000], [dir, "ok", 10_000]] as const) {
    const options = { timeout, maxBuffer: 4096, env: process.env, cwd: dir };
    assert.deepEqual(await read(queryHarnessCli(file, [word], options)), await read(direct(file, [word], options)), `${file} ${word}`);
  }
});

test("a question the helper took with it is asked again", posix, async (t) => {
  const { command, dir } = program(t, `[ -e "$0.asked" ] || { touch "$0.asked"; sleep 30; }\necho 1.2.3`);
  await until(bufferedExecHelperReady);
  const answer = queryHarnessCli(command, ["--version"], { timeout: 60_000, env: process.env });
  await until(() => existsSync(join(dir, "agent.asked")));
  closeBufferedExecHelper();
  assert.equal((await answer).stdout.trim(), "1.2.3");
});

test("no agent package starts its own program to ask it something", () => {
  const packages = new URL("../../", import.meta.url);
  const own: string[] = [];
  for (const name of readdirSync(packages).filter((entry) => entry.startsWith("backend-"))) {
    const src = new URL(`${name}/src/`, packages);
    if (!existsSync(src)) continue;
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((entry) => entry.endsWith(".ts"))) {
      if (readFileSync(new URL(file, src), "utf8").includes("promisify(execFile)")) own.push(`${name}/src/${file}`);
    }
  }
  // Stopping Hermes' gateway changes something, so it must not be asked twice.
  assert.deepEqual(own, ["backend-hermes/src/overlay.ts"]);
});
