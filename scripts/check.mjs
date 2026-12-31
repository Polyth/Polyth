#!/usr/bin/env node
// Runs the tests and type checks a change needs and prints only what failed.
//
// It picks them itself: the changed tests, the tests that name a changed file,
// the repository guards for that kind of file, and the tsc project of every
// changed TypeScript file. A test the change did not touch is run again on a
// clean copy of the base when it fails; if it fails there with the same words,
// it is reported as an old failure and does not fail the check.
//
// Every limit is inside: test files take the host's test slots
// (scripts/run-tests.mjs), one type check runs at a time on the host, tsc has a
// heap cap, and the whole check ends on its own before a harness would kill it.
// `node scripts/check.mjs -h` prints the options.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_RED } from "./ci/typecheck.mjs";
import { acquireSlot, listHolders, prepareSlotDir, slotCount, slotDir, yieldCpu } from "./test-slots.mjs";

/** Test files beyond this many are left out unless --all: the closest ones
 *  find most of what a change breaks, and a run stays about a minute. */
const CLOSEST = 60;
/** Polyth and most harnesses stop a command after 10 minutes. */
const SECONDS = Number(process.env.POLYTH_CHECK_SECONDS) || 570;
/** A type check or a comparison with the base is not started with less left. */
const MIN_SECONDS = Math.min(45, SECONDS / 4);
const TEST_SECONDS = 120;
const HEAP_MB = 4096;
const MAX_FAILURES = 8;
const MAX_TYPE_ERRORS = 12;
const MAX_BASE_FILES = 8;
const TEMP_PREFIX = "polyth-checkrun-";
const TEMP_HOURS = 24;

const HELP = `node scripts/check.mjs [PATH|PACKAGE ...] [-t NAME] [-r REF] [--tests|--tsc] [--all] [-n]
  no path    your uncommitted change: the tests and the type checks it needs
  -r REF     everything since the branch left REF, committed or not
  PATH       a test file: only that. A source file or a folder: its tests and types
  PACKAGE    a folder under packages/, for example usage
  -t NAME    only tests whose name matches this regular expression
  --tests    no type checks; --tsc: no tests
  --all      every test that names a changed file, not only the ${CLOSEST} closest
  -n         print the plan and stop
Prints one line per part; for a failure file:line, the reason and our own stack
frames. Exit 1 when something fails that does not fail without the change.
Ends on its own after ${Math.round(SECONDS / 6) / 10} minutes (POLYTH_CHECK_SECONDS).`;

const TEST = /\.test\.[cm]?[jt]sx?$/;
const TYPED = /\.[cm]?tsx?$/;
const CODE = /\.([cm]?[jt]sx?|css|rs|swift|kt|java|sh)$/;
const GUIDES = /^([A-Z]+\.md$|docs\/agents\/|\.agents\/|\.claude\/skills\/|\.cursor\/)/;
/** Every package builds on these, so both shells are type-checked as well. */
const SHARED = /^packages\/(contracts|web-sdk|plugins)\/(?!test\/)/;
const SHELLS = ["apps/web", "packages/server"];
/** Tests that scan files instead of naming them, by the files they scan. */
const GUARDS = [
  [/\.css$/, /^apps\/web\/test\/(style|css)[A-Z]/],
  [/(^|\/)i18n\//, /^apps\/web\/test\/i18n/],
  [/^(packages\/[^/]+|apps\/web)\/(src|widgets|package\.json)/, /^apps\/web\/test\/packageContainment\./],
  [/\/test\//, /^scripts\/test\/tempHygiene\./],
  [/^\.github\/workflows\//, /^scripts\/test\/workflowPins\./],
];

const scripts = dirname(fileURLToPath(import.meta.url));
const started = Date.now();
const secondsSince = (time) => Math.round((Date.now() - time) / 1000);
const remaining = () => SECONDS - (Date.now() - started) / 1000;
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const some = (list, max = 4) => `${list.slice(0, max).join(", ")}${list.length > max ? ` and ${list.length - max} more` : ""}`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "-n") options.dry = true;
    else if (arg === "--all") options.all = true;
    else if (arg === "--tests" || arg === "--tsc") options.only = arg.slice(2);
    else if (arg === "-t" || arg === "-r") {
      const value = argv[++i];
      if (!value) throw new UsageError(`${arg} needs a value`);
      options[arg === "-t" ? "name" : "ref"] = value;
    } else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else options.paths.push(arg);
  }
  return options;
}

// ------------------------------------------------------------ what to run

function git(args, options = {}) {
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "pipe"], ...options });
  } catch (error) {
    if (error.stderr) error.message = error.stderr.trim();
    throw error;
  }
}
const gitLines = (args, options) => git(args, options).split("\n").filter(Boolean);
const listed = (...paths) => gitLines(["ls-files", "-co", "--exclude-standard", "--", ...paths]).filter((file) => existsSync(file));

/** The package, app or folder a file belongs to. */
const owner = (file) => /^((?:packages|apps)\/[^/]+|scripts)\//.exec(file)?.[1] ?? (file.includes("/") ? undefined : "scripts");
const stem = (file) => basename(file).replace(/\..*$/, "").toLowerCase();

/** Whether the path a test mentions means `file`. A relative path is the file
 *  it resolves to; any other one is the end of a path, which counts outside
 *  the file's own package only when it is long enough to name the package. */
function means(test, mention, file) {
  let path = mention;
  if (path.startsWith(".")) {
    const target = posix.normalize(posix.join(posix.dirname(test), path));
    if (target === file) return true;
    if (existsSync(target)) return false;
    path = path.replace(/^(\.\.?\/)+/, "");
  }
  if (file === path && path.includes("/")) return true;
  return (file === path || file.endsWith(`/${path}`)) && (owner(test) === owner(file) || path.split("/").length > 2);
}

/** The tests that name one of the changed `files`, closest first: a test
 *  counts more for a file few tests name, and most when it is named after it. */
function pickTests(files, allTests) {
  const byName = new Map();
  for (const file of files) byName.set(basename(file), [...(byName.get(basename(file)) ?? []), file]);
  let mentioning = [];
  try {
    if (files.length) mentioning = gitLines(["grep", "-l", "-F", "--untracked", "-f", "-", "--", "*.test.*"], { input: [...byName.keys()].join("\n") });
  } catch (error) {
    // 1 means that no test names any of them.
    if (error.status !== 1) throw error;
  }
  const picked = new Map(files.map((file) => [file, new Set()]));
  for (const test of mentioning.filter((file) => TEST.test(file))) {
    const text = readFileSync(test, "utf8");
    for (const [name, same] of byName) {
      for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
        if (/\w/.test(text[at + name.length] ?? "")) continue;
        const mention = /[\w@$.\-/]*$/.exec(text.slice(Math.max(0, at - 200), at))[0] + name;
        for (const file of same) if (means(test, mention, file)) picked.get(file).add(test);
      }
    }
  }
  const score = new Map();
  for (const file of files) {
    const own = stem(file);
    const tests = picked.get(file);
    if (own.length > 3 && !/^(index|types|package|tsconfig)$/.test(own)) {
      const folders = [`${owner(file)}/test`, ...(owner(file) === "scripts" ? [] : ["apps/web/test"])];
      for (const test of allTests) if (stem(test).startsWith(own) && folders.includes(posix.dirname(test))) tests.add(test);
    }
    for (const test of tests) {
      const named = stem(test) === own ? 2 : stem(test).startsWith(own) ? 1 : 0;
      score.set(test, (score.get(test) ?? 0) + 1 / tests.size + named);
    }
  }
  return {
    near: [...score].sort((a, b) => b[1] - a[1]).map(([test]) => test),
    unnamed: files.filter((file) => CODE.test(file) && existsSync(file) && !picked.get(file).size),
  };
}

/** The nearest folder above a file that has a tsconfig.json. */
function projectOf(file) {
  let folder = posix.dirname(file);
  while (folder !== "." && !existsSync(join(folder, "tsconfig.json"))) folder = posix.dirname(folder);
  return folder === "." ? undefined : folder;
}

function makePlan(options, here) {
  const base = gitLines(options.ref ? ["merge-base", "HEAD", options.ref] : ["rev-parse", "HEAD"])[0];
  // Deleted files count too: their tests and their project may still need them.
  const changed = [...new Set([...gitLines(["diff", "--name-only", "--no-renames", base]), ...gitLines(["ls-files", "-o", "--exclude-standard"])])];
  const plan = { base, baseName: options.ref ?? "HEAD", changed, files: changed, named: [], tests: [], leftOut: 0, unnamed: [], projects: [], guides: false };
  const folderFiles = [];
  if (options.paths.length) {
    plan.files = [];
    for (const path of options.paths) {
      const found = [resolve(here, path), resolve(path), resolve("packages", path)].find((candidate) => existsSync(candidate));
      if (!found) throw new UsageError(`no such file or package: ${path}`);
      const file = relative(process.cwd(), found).split(sep).join("/") || ".";
      const inside = statSync(found).isDirectory() ? listed(file) : [file];
      // A folder with its own tests: those are its tests.
      if (inside.length > 1 && inside.some((name) => TEST.test(name))) folderFiles.push(...inside);
      else plan.files.push(...inside);
    }
    plan.named = plan.files.filter((file) => TEST.test(file));
  }
  if (options.only !== "tsc") {
    const allTests = listed("*.test.*").filter((file) => TEST.test(file));
    const own = [...plan.files, ...folderFiles].filter((file) => TEST.test(file) && existsSync(file));
    const { near, unnamed } = pickTests(plan.files.filter((file) => !TEST.test(file)), allTests);
    const guards = options.paths.length ? [] : allTests.filter((test) => GUARDS.some(([when, guard]) => guard.test(test) && plan.files.some((file) => when.test(file))));
    const others = near.filter((test) => !own.includes(test) && !guards.includes(test));
    const closest = options.all ? others : others.slice(0, CLOSEST);
    plan.tests = [...new Set([...own, ...closest, ...guards])];
    plan.leftOut = others.length - closest.length;
    plan.unnamed = unnamed;
    plan.guides = !options.name && existsSync("scripts/agent-kit.mjs") && plan.files.some((file) => GUIDES.test(file));
  }
  if (options.only !== "tests" && !options.name) {
    // A test named on the command line is run, not type-checked.
    const typed = [...plan.files, ...folderFiles].filter((file) => TYPED.test(file) && (options.only === "tsc" || !plan.named.includes(file)));
    const shells = typed.some((file) => SHARED.test(file)) ? SHELLS.filter((project) => existsSync(join(project, "tsconfig.json"))) : [];
    plan.projects = [...new Set([...typed.map(projectOf).filter(Boolean), ...shells])];
  }
  return plan;
}

// ----------------------------------------------------------- running things

/** This run's folder: logs, and the copy of the base while it is needed. */
let temp;
let keepTemp = false;
/** What runs now, for the messages about a long and about a stopped run. */
let doing = "nothing yet";
let child;
let stopped;

/** Folders of runs that were killed or that failed a day ago. */
function sweepTemp() {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(tmpdir(), name);
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory() && Date.now() - stat.mtimeMs > TEMP_HOURS * 3_600_000) rmSync(path, { recursive: true, force: true });
    } catch {
      // Another run removed it, or it belongs to another user.
    }
  }
}

function stopChild() {
  const { pid } = child ?? {};
  child?.kill("SIGTERM");
  setTimeout(() => child?.pid === pid && child?.kill("SIGKILL"), 5000).unref();
}

/** Runs a node program until the time of the whole check is over. */
function run(args, cwd = process.cwd()) {
  return new Promise((done) => {
    const own = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child = own;
    let out = "";
    let err = "";
    let late = false;
    own.stdout.setEncoding("utf8").on("data", (data) => (out += data));
    own.stderr.setEncoding("utf8").on("data", (data) => (err += data));
    const timer = setTimeout(() => {
      late = true;
      stopChild();
    }, Math.max(1, remaining()) * 1000);
    const end = (code) => {
      clearTimeout(timer);
      if (child === own) child = undefined;
      own.stdout.destroy();
      own.stderr.destroy();
      done({ code, out, err, late });
    };
    own.on("error", (error) => {
      err += error.message;
      end(1);
    });
    // A process ended by a signal has no exit code. That is never a pass.
    own.on("close", (code, signal) => end(code ?? signal));
    // Something it started may keep its output open after it is gone.
    own.on("exit", (code, signal) => setTimeout(end, 2000, code ?? signal).unref());
  });
}

async function runTests(files, { name, log, cwd }) {
  const events = `${log}.jsonl`;
  const result = await run([
    join(scripts, "run-tests.mjs"),
    `--test-reporter=${new URL("./check-reporter.mjs", import.meta.url).href}`, `--test-reporter-destination=${events}`,
    "--test-reporter=spec", `--test-reporter-destination=${log}`,
    `--test-timeout=${TEST_SECONDS * 1000}`,
    ...(name ? [`--test-name-pattern=${name}`] : []),
    ...files,
  ], cwd);
  const report = { ...result, failures: [], done: new Set() };
  for (const line of existsSync(events) ? readFileSync(events, "utf8").split("\n") : []) {
    try {
      const event = JSON.parse(line);
      if (event.fail) report.failures.push(event.fail);
      else if (event.done) report.done.add(event.done);
      else Object.assign(report, event);
    } catch {
      // The last line of a run that was stopped.
    }
  }
  rmSync(events, { force: true });
  return report;
}

// ------------------------------------------------------------ old failures

/** The installed packages for a copy of the repository. The workspace's own
 *  packages have to be the copy's, not ours. */
function linkModules(folder, root, copy) {
  mkdirSync(join(copy, folder), { recursive: true });
  for (const name of readdirSync(join(root, folder))) {
    if (name === ".cache") continue;
    const from = join(root, folder, name);
    try {
      if (name.startsWith("@") && !lstatSync(from).isSymbolicLink()) linkModules(join(folder, name), root, copy);
      else {
        const real = realpathSync(from);
        const inside = relative(root, real);
        symlinkSync(/^(packages|apps)[\\/][^\\/]+$/.test(inside) ? join(copy, inside) : real, join(copy, folder, name));
      }
    } catch {
      // A broken link: the package is missing here as well.
    }
  }
}

const sameFailure = (failure) => [failure.file, failure.name, failure.key].join("\n");

/** Which failures the base has too, or why that was not looked at. Only tests
 *  the change did not touch are compared: a changed test is the change's own. */
async function compareWithBase(failures, plan, name) {
  const files = [...new Set(failures.map((failure) => failure.file))].filter((file) => !plan.changed.includes(file));
  if (!files.length || stopped) return { old: new Set() };
  if (!plan.changed.length) return { old: new Set(), note: `${plan.baseName} fails too: nothing changed since it. -r devel compares with the start of the branch` };
  if (files.length > MAX_BASE_FILES) return { old: new Set(), note: `not compared with ${plan.baseName}: ${files.length} files failed` };
  if (remaining() < MIN_SECONDS) return { old: new Set(), note: `not compared with ${plan.baseName}: no time left` };
  doing = `a second run of the failed tests on ${plan.baseName}`;
  const copy = join(temp, "base");
  const root = process.cwd();
  try {
    git(["clone", "-q", "--shared", "--no-checkout", root, copy]);
    git(["-C", copy, "checkout", "-q", "--detach", plan.base]);
    const members = ["packages", "apps"].flatMap((group) => (existsSync(group) ? readdirSync(group).map((member) => join(group, member)) : []));
    for (const folder of [".", ...members].map((member) => join(member, "node_modules"))) if (existsSync(folder)) linkModules(folder, root, copy);
    const before = await runTests(files, { name, log: join(temp, "base.log"), cwd: copy });
    const known = new Set(before.failures.map(sameFailure));
    return { old: new Set(failures.filter((failure) => known.has(sameFailure(failure)))) };
  } catch (error) {
    return { old: new Set(), note: `not compared with ${plan.baseName}: ${cut(error.message, 160)}` };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------- the parts

const place = (failure) => (failure.line ? `${failure.file}:${failure.line}` : failure.file);

function printFailures(failures) {
  const kinds = new Map();
  for (const failure of failures) {
    const kind = failure.lines[0].replace(/\d+/g, "0") + (failure.line ? "" : failure.file);
    kinds.set(kind, [...(kinds.get(kind) ?? []), failure]);
  }
  for (const [first, ...same] of [...kinds.values()].slice(0, MAX_FAILURES)) {
    console.log(`✖ ${place(first)} ${cut(first.name, 140)}\n${first.lines.map((line) => `    ${line}`).join("\n")}`);
    if (same.length) console.log(`    the same in ${same.length} more: ${cut(same.map((failure) => (failure.file === first.file ? `:${failure.line}` : place(failure))).join(" "), 200)}`);
  }
  if (kinds.size > MAX_FAILURES) console.log(`… ${kinds.size - MAX_FAILURES} more kinds of failure are in the log`);
}

async function checkTests(plan, name) {
  const begin = Date.now();
  const log = join(temp, "tests.log");
  const { failures, done, pass, skip, files, code, late, err } = await runTests(plan.tests, { name, log });
  if (stopped) return false;
  const seconds = secondsSince(begin);
  const { old, note } = await compareWithBase(failures, plan, name);
  // A test someone asked for by its path is shown in full either way.
  const own = failures.filter((failure) => !old.has(failure) || plan.named.includes(failure.file));
  printFailures(own);

  let problem;
  if (late) {
    const open = plan.tests.filter((file) => !done.has(file));
    problem = `stopped after ${seconds} s, ${done.size} of ${plan.tests.length} files finished; not finished: ${some(open)}`;
  } else if (pass === undefined || (code !== 0 && !failures.length)) problem = `did not finish (exit ${code})`;
  else if (!pass && !skip && !failures.length) problem = name ? `no test has a name that matches ${name}` : "there is no test in these files";
  const counts = [own.length ? `${own.length} failed` : "", `${pass} passed`, skip ? `${skip} skipped` : ""].filter(Boolean).join(", ");
  const ok = !problem && !own.length;
  console.log(`${ok ? "✓" : "✖"} tests: ${problem ?? `${counts} in ${plural(files, "file")} · ${seconds} s`}`);
  if (!ok) {
    const notices = err.split("\n").filter((line) => line.startsWith("[run-tests]") && (late || !line.includes("sharing the host")));
    const last = problem && !late && !notices.length ? err.trim().split("\n").slice(-3) : [];
    for (const line of new Set([...notices, ...last])) if (line.trim()) console.log(`    ${cut(line, 300)}`);
    if (note) console.log(`    ${note}`);
    console.log(`    full log: ${log}`);
    keepTemp = true;
  }
  if (old.size) {
    const byFile = new Map();
    for (const { file, line } of old) byFile.set(file, [...(byFile.get(file) ?? []), line].filter(Boolean));
    const places = [...byFile].map(([file, lines]) => (lines.length ? `${file}:${lines.join(",")}` : file));
    console.log(`! ${plural(old.size, "failure")} not from your change, the same on ${plan.baseName}: ${some(places, MAX_FAILURES)}`);
  }
  if (plan.leftOut) console.log(`! ${plural(plan.leftOut, "more test file")} that ${plan.leftOut === 1 ? "names" : "name"} a changed file did not run; --all runs every one`);
  return ok;
}

/** One type check at a time on the host: each may take gigabytes. */
async function lockTypes() {
  const folder = `${slotDir()}-tsc`;
  if (!slotCount() || !prepareSlotDir(folder)) return { release() {} };
  const lock = await acquireSlot({
    dir: folder,
    slots: 1,
    record: { cwd: process.cwd() },
    onWait: () => {
      if (stopped || remaining() < MIN_SECONDS) throw new Error(`another type check ran all the time, in ${listHolders(folder)[0]?.cwd ?? "another checkout"}`);
    },
  });
  return { folder, release: () => lock.release() };
}

/** tsc's memory of a project's last check, which makes the next one several
 *  times faster. A worktree starts from the last check of another one with the
 *  same layout; tsc compares every file by its hash. */
function typeCache(project, tsc, shared) {
  const name = project.replaceAll("/", "-");
  const own = resolve("node_modules/.cache/polyth-check", `${name}.tsbuildinfo`);
  const layout = createHash("sha256").update(relative(process.cwd(), tsc)).digest("hex").slice(0, 8);
  const common = shared && join(shared, `${name}-${layout}.tsbuildinfo`);
  return {
    own,
    load() {
      mkdirSync(dirname(own), { recursive: true });
      if (!existsSync(own) && common && existsSync(common)) copyFileSync(common, own);
    },
    keep() {
      if (!common || !existsSync(own)) return;
      copyFileSync(own, `${common}.new`);
      renameSync(`${common}.new`, common);
    },
    drop: () => rmSync(own, { force: true }),
  };
}

/** Errors printed already: a file belongs to every project that imports it. */
const printed = new Set();

/** tsc's errors as "file:line:column TS1234 reason", changed files first. */
function typeErrors(output, changed) {
  const errors = [];
  for (const line of output.split("\n")) {
    const found = /^(?:(.+?)\((\d+),(\d+)\): )?error (TS\d+): (.*)$/.exec(line);
    if (found) errors.push({ file: found[1], text: `${found[1] ? `${found[1]}:${found[2]}:${found[3]} ` : ""}${found[4]} ${found[5]}` });
    // The last indented line under an error is its innermost reason.
    else if (errors.length && /^\s+\S/.test(line)) errors.at(-1).detail = line.trim();
  }
  return errors
    .map((error) => ({ ...error, own: changed.includes(error.file) }))
    .sort((a, b) => Number(b.own) - Number(a.own));
}

async function checkProject(project, plan, tsc, shared) {
  if (remaining() < MIN_SECONDS) {
    console.log(`✖ tsc ${project} did not run: no time left; run it alone with "--tsc ${project}"`);
    return false;
  }
  const begin = Date.now();
  const cache = typeCache(project, tsc, shared);
  cache.load();
  const { code, out, err, late } = await run([`--max-old-space-size=${HEAP_MB}`, tsc, "--noEmit", "--pretty", "false", "--incremental", "--tsBuildInfoFile", cache.own, "-p", project]);
  if (stopped) {
    cache.drop();
    return false;
  }
  const errors = typeErrors(out, plan.changed);
  if (late || (code !== 0 && !errors.length)) {
    cache.drop();
    console.log(`✖ tsc ${project} ${late ? `was stopped after ${secondsSince(begin)} s` : `did not finish (exit ${code})`}: ${cut((err || out).trim().split("\n").at(-1), 200)}`);
    return false;
  }
  cache.keep();
  const red = Object.hasOwn(KNOWN_RED, project);
  const counted = red ? errors.filter((error) => error.own) : errors;
  const shown = counted.filter((error) => !printed.has(error.text));
  for (const { text, detail } of shown.slice(0, MAX_TYPE_ERRORS)) {
    printed.add(text);
    console.log(`${red ? "!" : "✖"} ${cut(text, 260)}${detail ? ` … ${cut(detail, 160)}` : ""}`);
  }
  let more = shown.length < counted.length ? `, ${counted.length - shown.length} of them above` : "";
  if (shown.length > MAX_TYPE_ERRORS) {
    const log = join(temp, `tsc-${project.replaceAll("/", "-")}.log`);
    writeFileSync(log, out);
    keepTemp = true;
    more += ` · full log: ${log}`;
  }
  const seconds = secondsSince(begin);
  if (!errors.length) console.log(`✓ tsc ${project} · ${seconds} s`);
  else if (red) console.log(`! tsc ${project} is red already (scripts/ci/typecheck.mjs), so it does not count; ${plural(counted.length, "error")} in your files · ${seconds} s${more}`);
  else console.log(`✖ tsc ${project}: ${plural(errors.length, "error")} · ${seconds} s${more}`);
  return red || !errors.length;
}

async function checkTypes(plan) {
  doing = `the wait for another type check, then tsc ${plan.projects.join(", ")}`;
  let lock;
  try {
    const tsc = realpathSync(createRequire(import.meta.url).resolve("typescript/bin/tsc"));
    lock = await lockTypes();
    let ok = true;
    for (const [index, project] of plan.projects.entries()) {
      if (stopped) break;
      doing = `tsc ${plan.projects.slice(index).join(", ")}`;
      ok = (await checkProject(project, plan, tsc, lock.folder)) && ok;
    }
    return ok;
  } catch (error) {
    if (!stopped) console.log(`✖ tsc ${some(plan.projects)} did not run: ${error.message}`);
    return false;
  } finally {
    lock?.release();
  }
}

async function checkGuides() {
  doing = "the agent docs";
  const { code, out, err } = await run(["scripts/agent-kit.mjs", "check"]);
  if (stopped) return false;
  if (code === 0) console.log("✓ agent docs");
  else console.log(`✖ agent docs: node scripts/agent-kit.mjs check\n${(out + err).trim().split("\n").slice(0, 12).map((line) => `    ${cut(line, 220)}`).join("\n")}`);
  return code === 0;
}

// --------------------------------------------------------------------- main

/** Results are about another checkout's code when the workspace links lead there. */
function warnAboutLinks() {
  const link = "node_modules/@polyth/contracts";
  if (!existsSync(link)) return;
  const real = realpathSync(link);
  if (relative(realpathSync(process.cwd()), real).startsWith("..")) console.log(`! @polyth/* resolves to ${dirname(dirname(real))}, not to this checkout: the results are about that code`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return console.log(HELP);
  yieldCpu();
  // Set by a git hook, they would point git at this repository inside the copy.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete process.env[name];
  const here = process.cwd();
  process.chdir(gitLines(["rev-parse", "--show-toplevel"])[0]);
  const plan = makePlan(options, here);
  if (!plan.files.length && !options.paths.length) {
    return console.log(`nothing changed since ${plan.baseName}; "-r devel" also takes what the branch committed, a PATH or PACKAGE runs its tests`);
  }
  const parts = [
    plan.tests.length && [plural(plan.tests.length, "test file"), () => checkTests(plan, options.name)],
    plan.guides && ["the agent docs", checkGuides],
    plan.projects.length && [`tsc ${plan.projects.join(", ")}`, () => checkTypes(plan)],
  ].filter(Boolean);
  if (options.dry) {
    if (plan.tests.length) console.log(plan.tests.join("\n"));
    if (plan.leftOut) console.log(`${plan.leftOut} more left out; --all runs every one`);
    for (const [label] of parts) console.log(label);
    if (!parts.length) console.log(`nothing to run for ${some(plan.files)}`);
    return;
  }

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (stopped) return;
      stopped = signal;
      stopChild();
    });
  }
  sweepTemp();
  temp = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  let ok = true;
  try {
    warnAboutLinks();
    for (const [index, [label, check]] of parts.entries()) {
      if (stopped) break;
      doing = label;
      // Harnesses show the output of a long command while it runs.
      const notice = setTimeout(() => console.log(`… still running ${doing}${parts[index + 1] ? `, then ${parts.slice(index + 1).map(([next]) => next).join(", ")}` : ""}`), 60_000).unref();
      ok = (await check()) && ok;
      clearTimeout(notice);
    }
  } finally {
    if (!keepTemp || stopped) rmSync(temp, { recursive: true, force: true });
  }
  if (stopped) {
    console.log(`✖ stopped by ${stopped} during ${doing}: the check is not complete`);
    process.exitCode = 128 + constants.signals[stopped];
    return;
  }
  if (plan.unnamed.length && !options.name) console.log(`! no test names ${some(plan.unnamed)}`);
  if (!parts.length) console.log(`nothing to run for ${some(plan.files)}`);
  process.exitCode = ok ? 0 : 1;
}

try {
  await main();
} catch (error) {
  console.log(`✖ ${error.message}${error instanceof UsageError ? `\n${HELP}` : ""}`);
  process.exitCode = 2;
}
