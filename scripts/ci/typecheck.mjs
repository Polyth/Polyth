#!/usr/bin/env node
// Typechecks every tracked tsconfig.json with `tsc --noEmit -p`, so the strict
// flags in tsconfig.base.json (noUnusedLocals, noUnusedParameters, ...) guard all
// code. Run on its own: `node scripts/ci/typecheck.mjs [project-dir ...]`.
//
// Env: POLYTH_TYPECHECK_CONCURRENCY (default min(3, CPUs)),
//      POLYTH_TYPECHECK_HEAP_MB (per tsc process, default 4096).
// Generated i18n files must exist first (`npm run i18n:generate`, part of build:web).
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { yieldCpu } from "../test-slots.mjs";

// Projects that cannot be made green yet, each with the reason. A project that
// turns green fails the run until it is removed here, so the list only shrinks.
export const KNOWN_RED = {
  scripts:
    "test files import untyped .mjs scripts (TS7016 and the implicit-any fallout) and strict-null errors in tests; needs declaration files or JSDoc types, a judgment call",
};

export function projectDirs(tsconfigPaths) {
  return tsconfigPaths
    .filter((p) => p === "tsconfig.json" || p.endsWith("/tsconfig.json"))
    .map((p) => (p === "tsconfig.json" ? "." : p.slice(0, -"/tsconfig.json".length)))
    .sort();
}

// Removable feature packages may be deleted from a checkout; their projects go
// with them. A project of a package that still exists is always checked.
export function isPresent(dir, exists) {
  const id = /^packages\/([^/]+)/.exec(dir)?.[1];
  return !id || exists(`packages/${id}/package.json`);
}

export function concurrency(env = process.env, cpus = availableParallelism()) {
  const raw = Number.parseInt(env.POLYTH_TYPECHECK_CONCURRENCY ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? raw : Math.max(1, Math.min(3, cpus));
}

// results: [{ dir, ok }]. Returns the failures and the ratchet violations.
export function evaluate(results, knownRed = KNOWN_RED) {
  const failures = [];
  const ratchet = [];
  for (const { dir, ok } of results) {
    const red = Object.hasOwn(knownRed, dir);
    if (!ok && !red) failures.push(dir);
    if (ok && red) ratchet.push(dir);
  }
  const names = new Set(results.map((r) => r.dir));
  const stale = Object.keys(knownRed).filter((dir) => !names.has(dir));
  return { failures, ratchet, stale };
}

function runProject(root, dir, heapMb) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${heapMb}`, join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", dir],
      { cwd: root, env: process.env },
    );
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (e) => {
      output += String(e);
      resolve({ dir, ok: false, ms: Date.now() - started, output });
    });
    child.on("close", (code) => resolve({ dir, ok: code === 0, ms: Date.now() - started, output }));
  });
}

async function main() {
  yieldCpu();
  const root = process.cwd();
  const only = process.argv.slice(2).map((a) => a.replace(/\/$/, ""));
  const tracked = execFileSync("git", ["ls-files", "--", "tsconfig.json", "*/tsconfig.json"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
  const exists = (rel) => existsSync(join(root, rel));
  let dirs = projectDirs(tracked).filter((dir) => {
    if (!exists(join(dir, "tsconfig.json"))) return false;
    if (isPresent(dir, exists)) return true;
    console.log(`typecheck: skipping ${dir} (package is not installed)`);
    return false;
  });
  if (only.length) dirs = dirs.filter((d) => only.includes(d));
  const limit = concurrency();
  const heapMb = Number.parseInt(process.env.POLYTH_TYPECHECK_HEAP_MB ?? "", 10) || 4096;
  console.log(`typecheck: ${dirs.length} projects, concurrency ${limit}, heap ${heapMb} MB each`);

  const t0 = Date.now();
  const results = [];
  const queue = [...dirs];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length) {
        const dir = queue.shift();
        const r = await runProject(root, dir, heapMb);
        results.push(r);
        const red = Object.hasOwn(KNOWN_RED, dir) ? " (known red)" : "";
        console.log(`${r.ok ? "PASS" : "FAIL"} ${dir} ${(r.ms / 1000).toFixed(1)}s${red}`);
      }
    }),
  );

  const { failures, ratchet, stale } = evaluate(results);
  for (const r of results.filter((x) => !x.ok && failures.includes(x.dir))) {
    console.error(`\n--- ${r.dir} ---\n${r.output.split("\n").slice(0, 40).join("\n")}`);
  }
  const ms = Date.now() - t0;
  console.log(`\ntypecheck: ${results.filter((r) => r.ok).length}/${results.length} green in ${(ms / 1000).toFixed(0)}s`);
  const slow = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log(`slowest: ${slow.map((r) => `${r.dir} ${(r.ms / 1000).toFixed(0)}s`).join(", ")}`);
  for (const dir of ratchet) console.error(`typecheck: ${dir} is green now: remove ${dir} from KNOWN_RED`);
  if (!only.length) {
    for (const dir of stale) console.error(`typecheck: KNOWN_RED names ${dir}, which is not a checked project: remove ${dir} from KNOWN_RED`);
  }
  const bad = failures.length + ratchet.length + (only.length ? 0 : stale.length);
  if (failures.length) console.error(`typecheck: failed: ${failures.join(", ")}`);
  process.exit(bad ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
