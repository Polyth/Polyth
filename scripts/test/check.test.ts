// scripts/check.mjs and scripts/check-reporter.mjs, run as an agent runs them.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check.mjs", import.meta.url));
const tsconfig = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ["es2022"], target: "es2022", module: "nodenext", moduleResolution: "nodenext" }, include: ["src"] });
const testOf = (name: string, body: string, imports = "") =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${imports}test("${name}", ${body});\n`;
const importLimit = 'import { limit } from "../src/store.ts";\n';

/** A committed repository with one package, and `check` run in it. */
function repository(t: TestContext, files: Record<string, string> = {}) {
  const base = mkdtempSync(join(tmpdir(), "polyth-check-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "repo");
  const temp = join(base, "tmp");
  mkdirSync(temp);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const [path, text] of Object.entries({
    ".gitignore": "node_modules\n",
    "packages/alpha/tsconfig.json": tsconfig,
    "packages/alpha/src/store.ts": "export const limit: number = 3;\n",
    "packages/alpha/test/store.test.ts": testOf("limit is small", "() => assert.ok(limit < 5)", importLimit),
    ...files,
  })) write(path, text);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const commit = (message: string) => {
    git("add", "-A");
    git("-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message);
  };
  git("init", "-q", "-b", "main");
  commit("base");
  // Its own test slots and lock; the runner does not start inside a test otherwise.
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const env = { ...inherited, TMPDIR: temp, POLYTH_TEST_SLOT_DIR: join(base, "slots") };
  return {
    dir,
    env,
    write,
    git,
    commit,
    slots: join(base, "slots"),
    left: () => readdirSync(temp).filter((name) => name.startsWith("polyth-")),
    check(args: string[] = [], extra: Record<string, string> = {}) {
      const run = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", env: { ...env, ...extra } });
      return { status: run.status, out: run.stdout + run.stderr };
    },
  };
}

test("a change runs the tests that name the changed file and its type check", (t) => {
  const { check, write, left } = repository(t, {
    "packages/alpha/test/other.test.ts": testOf("other", "() => {}"),
    "packages/beta/src/store.ts": "export const limit = 9;\n",
    "packages/beta/test/beta.test.ts": testOf("beta", "() => assert.equal(limit, 9)", importLimit),
  });
  write("packages/alpha/src/store.ts", "export const limit: number = 4;\n");
  assert.equal(check(["-n"]).out, "packages/alpha/test/store.test.ts\n1 test file\ntsc packages/alpha\n");
  const { status, out } = check();
  assert.equal(status, 0, out);
  assert.match(out, /^✓ tests: 1 passed in 1 file · \d+ s\n✓ tsc packages\/alpha · \d+ s\n$/);
  assert.deepEqual(left(), []);
});

test("without a change it says so and how to check the branch", (t) => {
  const { check, git, write, commit } = repository(t);
  git("branch", "devel");
  write("packages/alpha/src/store.ts", "export const limit: number = 4;\n");
  commit("work");
  const { status, out } = check();
  assert.equal(status, 0);
  assert.match(out, /^nothing changed since HEAD; "-r devel" also takes/);
  assert.match(check(["-n", "-r", "devel"]).out, /^packages\/alpha\/test\/store\.test\.ts\n/);
});

test("a failure is shown with its place, its reason and a log", (t) => {
  const { check, write, left, dir } = repository(t);
  write("packages/alpha/src/store.ts", "export const limit: number = 7;\n");
  write("packages/alpha/test/store.test.ts", testOf("limit is small", '() => assert.equal(limit < 5, true, "too big")', importLimit));
  const { status, out } = check(["--tests"]);
  assert.equal(status, 1);
  assert.match(out, /^✖ packages\/alpha\/test\/store\.test\.ts:4 limit is small\n {4}too big\n(?: {4}[^\n]*(?:true|false)[^\n]*\n)+ {4}at packages\/alpha\/test\/store\.test\.ts:4\n✖ tests: 1 failed, 0 passed in 1 file · \d+ s\n {4}full log: \S+tests\.log\n$/);
  assert.equal(out.includes(dir), false, "paths are relative");
  const log = /full log: (\S+)/.exec(out)?.[1] ?? "";
  assert.match(readFileSync(log, "utf8"), /too big/);
  assert.equal(left().length, 1);
});

test("a failure the base has too is named but does not fail the check", (t) => {
  const old = testOf("budget", "() => assert.equal(limit, 2)", importLimit);
  const { check, write, left } = repository(t, { "packages/alpha/test/budget.test.ts": old });
  write("packages/alpha/src/other.ts", "export const other = 1;\n");
  write("packages/alpha/test/budget.test.ts", `${old}// store.ts other.ts\n`);
  // The change's own test is never called old.
  assert.equal(check(["--tests"]).status, 1);
  write("packages/alpha/test/budget.test.ts", old);

  write("packages/alpha/src/store.ts", "export const limit: number = 3; // same\n");
  const same = check(["--tests"]);
  assert.equal(same.status, 0, same.out);
  assert.match(same.out, /^✓ tests: 1 passed in 2 files · \d+ s\n! 1 failure not from your change, the same on HEAD: packages\/alpha\/test\/budget\.test\.ts:4\n/);
  assert.equal(left().length, 1, "only the first run failed and kept its log");

  // The same test, failing in another way, is the change's failure.
  write("packages/alpha/src/store.ts", "export const limit: number = 4;\n");
  const worse = check(["--tests"]);
  assert.equal(worse.status, 1);
  assert.match(worse.out, /^✖ packages\/alpha\/test\/budget\.test\.ts:4 budget\n[^]*4 !== 2/);
});

test("the base is tested with its own packages, not with the changed ones", (t) => {
  const { check, write, dir } = repository(t, {
    "packages/alpha/package.json": JSON.stringify({ name: "@polyth/alpha", type: "module" }),
    "packages/beta/test/uses.test.ts": testOf("uses alpha", "() => assert.equal(limit, 3)", 'import { limit } from "@polyth/alpha/src/store.ts";\n// ../../alpha/src/store.ts\n'),
  });
  mkdirSync(join(dir, "node_modules/@polyth"), { recursive: true });
  symlinkSync("../../packages/alpha", join(dir, "node_modules/@polyth/alpha"));
  write("packages/alpha/src/store.ts", "export const limit: number = 4;\n");
  const { status, out } = check(["--tests"]);
  assert.equal(status, 1, out);
  assert.match(out, /^✖ packages\/beta\/test\/uses\.test\.ts:5 uses alpha\n/);
  assert.doesNotMatch(out, /not from your change/);
});

test("a test asked for by its path runs alone and is shown in full", (t) => {
  const { check, write } = repository(t, { "packages/alpha/test/budget.test.ts": testOf("budget", "() => assert.equal(limit, 2)", importLimit) });
  write("packages/alpha/src/store.ts", "export const limit: number = 3; // same\n");
  const { status, out } = check(["packages/alpha/test/budget.test.ts"]);
  assert.equal(status, 1);
  assert.match(out, /^✖ packages\/alpha\/test\/budget\.test\.ts:4 budget\n/);
  assert.match(out, /\n! 1 failure not from your change, the same on HEAD: /);
  assert.doesNotMatch(out, /tsc/);
  assert.match(check(["-n", "alpha"]).out, /^packages\/alpha\/test\/budget\.test\.ts\npackages\/alpha\/test\/store\.test\.ts\n2 test files\ntsc packages\/alpha\n$/);
  assert.equal(check(["no/such.test.ts"]).status, 2);
});

test("a test file that cannot start is a failure with the cause", (t) => {
  const { check } = repository(t, { "packages/alpha/test/broken.test.ts": 'import "../src/gone.ts";\n' });
  const { status, out } = check(["packages/alpha/test/broken.test.ts"]);
  assert.equal(status, 1);
  assert.match(out, /^✖ packages\/alpha\/test\/broken\.test\.ts \(the file did not run\)\n[^]*Cannot find module/);
  assert.match(out, /\n {4}HEAD fails too: nothing changed since it\./);
});

test("-t runs tests by name, and a name no test has is not a pass", (t) => {
  const { check } = repository(t);
  assert.match(check(["-t", "small", "alpha"]).out, /^✓ tests: 1 passed in 1 file/);
  const { status, out } = check(["-t", "no such name", "alpha"]);
  assert.equal(status, 1);
  assert.match(out, /^✖ tests: no test has a name that matches no such name\n/);
});

test("type errors come with their place, the changed files first", (t) => {
  const { check, write } = repository(t, { "packages/alpha/src/a.ts": 'import { limit } from "./store.js";\nexport const a: number = limit;\n' });
  assert.equal(check(["--tsc", "alpha"]).status, 0);
  write("packages/alpha/src/store.ts", 'export const limit = "4";\nexport const n: { id: { x: number } } = { id: { x: "1" } };\n');
  const { status, out } = check(["--tsc"]);
  assert.equal(status, 1);
  assert.match(out, /^✖ packages\/alpha\/src\/store\.ts:2:\d+ TS2322 [^\n]+\n✖ packages\/alpha\/src\/a\.ts:2:14 TS2322 [^\n]+\n✖ tsc packages\/alpha: 2 errors · \d+ s\n$/);
});

test("a project known to be red shows the errors in changed files and does not fail", (t) => {
  const { check, write } = repository(t, { "scripts/tsconfig.json": tsconfig, "scripts/src/old.ts": 'export const a: number = "old";\n' });
  write("scripts/src/fresh.ts", 'export const b: number = "new";\n');
  const { status, out } = check(["--tsc"]);
  assert.equal(status, 0, out);
  assert.match(out, /^! scripts\/src\/fresh\.ts:1:14 TS2322 [^\n]+\n! tsc scripts is red already [^\n]*; 1 error in your files/);
  assert.doesNotMatch(out, /old\.ts/);
});

test("a type check that never got its turn is not a pass", (t) => {
  const { check, slots } = repository(t);
  mkdirSync(`${slots}-tsc`, { recursive: true });
  writeFileSync(join(`${slots}-tsc`, "slot-0"), JSON.stringify({ pid: process.pid, since: new Date().toISOString(), cwd: "/another/checkout" }));
  const { status, out } = check(["--tsc", "alpha"], { POLYTH_CHECK_SECONDS: "2" });
  assert.equal(status, 1);
  assert.match(out, /^✖ tsc packages\/alpha did not run: another type check ran all the time, in \/another\/checkout\n$/);
});

test("the tests of a deleted file still run", (t) => {
  const { check, dir } = repository(t);
  rmSync(join(dir, "packages/alpha/src/store.ts"));
  const { status, out } = check(["--tests"]);
  assert.equal(status, 1);
  assert.match(out, /Cannot find module/);
});

test("only the closest tests run by default, and the output says how many did not", (t) => {
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`packages/alpha/test/far${i}.test.ts`, "// ../src/store.ts\n"]));
  const { check, write } = repository(t, many);
  write("packages/alpha/src/store.ts", "export const limit: number = 4;\n");
  const { out } = check(["-n", "--tests"]);
  assert.match(out, /^packages\/alpha\/test\/store\.test\.ts\n/, "the test named after the file is first");
  assert.match(out, /\n11 more left out; --all runs every one\n60 test files\n$/);
  assert.match(check(["-n", "--tests", "--all"]).out, /\n71 test files\n$/);
});

test("a changed file that no test names is reported", (t) => {
  const { check, write } = repository(t);
  write("packages/alpha/src/lonely.ts", "export const lonely = 1;\n");
  assert.match(check(["--tests"]).out, /^! no test names packages\/alpha\/src\/lonely\.ts\nnothing to run for packages\/alpha\/src\/lonely\.ts\n$/);
});

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A test that writes its process id to `started` and then hangs. */
const hanging = `import { writeFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("hangs", async () => {\n  writeFileSync(process.env.STARTED, String(process.pid));\n  await new Promise((done) => setTimeout(done, 60_000));\n});\n`;

test("a check out of time stops the tests and names the ones not finished", (t) => {
  const { check, dir } = repository(t, { "packages/alpha/test/hangs.test.ts": hanging });
  const started = join(dir, "node_modules-started");
  const { status, out } = check(["alpha"], { STARTED: started, POLYTH_CHECK_SECONDS: "4" });
  assert.equal(status, 1);
  assert.match(out, /✖ tests: stopped after \d s, 1 of 2 files finished; not finished: packages\/alpha\/test\/hangs\.test\.ts\n/);
  assert.match(out, /✖ tsc packages\/alpha did not run/);
  assert.equal(alive(Number(readFileSync(started, "utf8"))), false, "the hanging test was stopped");
});

test("a stopped check says so, stops the tests and leaves nothing behind", async (t) => {
  const { dir, env, left } = repository(t, { "packages/alpha/test/hangs.test.ts": hanging });
  const started = join(dir, "node_modules-started");
  const child = spawn(process.execPath, [script, "packages/alpha/test/hangs.test.ts"], { cwd: dir, env: { ...env, STARTED: started }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (data) => (out += data));
  for (let i = 0; i < 200 && !existsSync(started); i++) await new Promise((done) => setTimeout(done, 50));
  child.kill("SIGTERM");
  const [code] = await once(child, "close");
  assert.equal(code, 143);
  assert.equal(out, "✖ stopped by SIGTERM during 1 test file: the check is not complete\n");
  assert.equal(alive(Number(readFileSync(started, "utf8"))), false, "the hanging test was stopped");
  assert.deepEqual(left(), []);
});
