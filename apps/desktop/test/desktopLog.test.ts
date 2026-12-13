import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDesktopLog } from "../src/desktopLog.ts";

const LOG = "/data/desktop/polyth-desktop.log";
const FALLBACK = `${LOG}.fallback`;

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: write failed`), { code });

/** An in-memory file system whose files can be made to fail. */
function fakeFiles() {
  const files = new Map<string, string>();
  const failing = new Map<string, string>();
  const warnings: { message: string; error: unknown }[] = [];
  return {
    files,
    warnings,
    fail: (path: string, code: string) => failing.set(path, code),
    heal: (path: string) => failing.delete(path),
    options: {
      path: LOG,
      appendFile: (path: string, data: string) => {
        const code = failing.get(path);
        if (code) throw errno(code);
        files.set(path, (files.get(path) ?? "") + data);
      },
      mkdir: () => {},
      now: () => new Date("2026-12-13T10:28:00.000Z"),
      warn: (message: string, error: unknown) => { warnings.push({ message, error }); },
    },
  };
}

test("a failed write goes to the fallback file and warns once for the run of failures", () => {
  const fs = fakeFiles();
  const log = createDesktopLog(fs.options);
  log.write("before\n");
  fs.fail(LOG, "ENOSPC");
  log.write("one\n");
  log.write("two\n");
  log.write("three\n");

  assert.equal(log.fallbackPath, FALLBACK);
  assert.equal(fs.files.get(LOG), "before\n");
  assert.equal(fs.files.get(FALLBACK), "one\ntwo\nthree\n");
  assert.equal(fs.warnings.length, 1);
  assert.match(fs.warnings[0]!.message, /polyth-desktop\.log\.fallback/);
  assert.equal((fs.warnings[0]!.error as NodeJS.ErrnoException).code, "ENOSPC");
});

test("every line tries the main file again and goes back there once it works", () => {
  const fs = fakeFiles();
  const log = createDesktopLog(fs.options);
  fs.fail(LOG, "EBUSY");
  log.write("held\n");
  fs.heal(LOG);
  log.write("back\n");
  log.write("after\n");

  const main = fs.files.get(LOG) ?? "";
  assert.match(main, /could not be written from 2026-12-13T10:28:00\.000Z \(EBUSY\): 1 line\(s\) in polyth-desktop\.log\.fallback\n/);
  assert.ok(main.endsWith("back\nafter\n"));
  assert.equal(fs.files.get(FALLBACK), "held\n", "the fallback keeps what it caught");

  // A new run of failures is reported again.
  fs.fail(LOG, "ENOSPC");
  log.write("again\n");
  assert.equal(fs.warnings.length, 2);
  assert.equal(fs.files.get(FALLBACK), "held\nagain\n");
});

test("when neither file can be written it warns once, never throws, and counts the lost lines", () => {
  const fs = fakeFiles();
  const log = createDesktopLog(fs.options);
  fs.fail(LOG, "ENOSPC");
  fs.fail(FALLBACK, "ENOSPC");
  for (let index = 0; index < 50; index += 1) log.write(`line ${index}\n`);
  assert.equal(fs.warnings.length, 1);
  assert.equal(fs.files.size, 0);

  fs.heal(LOG);
  log.write("recovered\n");
  assert.match(fs.files.get(LOG) ?? "", /0 line\(s\) in polyth-desktop\.log\.fallback, 50 lost\nrecovered\n$/);
});

test("a throwing warn does not break logging", () => {
  const fs = fakeFiles();
  const log = createDesktopLog({ ...fs.options, warn: () => { throw new Error("console closed"); } });
  fs.fail(LOG, "EPIPE");
  assert.doesNotThrow(() => log.write("kept\n"));
  assert.equal(fs.files.get(FALLBACK), "kept\n");
});

test("on a real disk, a main path that cannot be appended to falls back and recovers", () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-desktop-log-"));
  const path = join(root, "desktop", "polyth-desktop.log");
  const warnings: unknown[] = [];
  try {
    const log = createDesktopLog({
      path,
      appendFile: (target, data) => appendFileSync(target, data, { encoding: "utf8", mode: 0o600 }),
      mkdir: (dir) => mkdirSync(dir, { recursive: true }),
      warn: (_message, error) => { warnings.push(error); },
    });
    // A directory where the log file should be: appendFileSync throws EISDIR.
    mkdirSync(path, { recursive: true });
    log.write("while broken\n");
    log.write("still broken\n");
    assert.equal(readFileSync(`${path}.fallback`, "utf8"), "while broken\nstill broken\n");
    assert.equal(warnings.length, 1);

    rmSync(path, { recursive: true });
    log.write("fixed\n");
    const main = readFileSync(path, "utf8");
    assert.match(main, /2 line\(s\) in polyth-desktop\.log\.fallback\nfixed\n$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
