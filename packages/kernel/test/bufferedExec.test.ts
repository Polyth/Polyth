import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  bufferedExecHelperReady,
  closeBufferedExecHelper,
  EXEC_HELPER_LOST,
  execFileBuffered,
} from "../src/bufferedExec.ts";
import type { BufferedExecError } from "../src/bufferedExec.ts";

const node = process.execPath;
const script = (source: string): string[] => ["-e", source];

/** The helper answers asynchronously; commands run directly until it does. */
const helperReady = async (): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!bufferedExecHelperReady()) {
    if (Date.now() > deadline) throw new Error("the command helper did not become ready");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const failure = async (run: Promise<unknown>): Promise<BufferedExecError> => {
  try {
    await run;
  } catch (error) {
    return error as BufferedExecError;
  }
  throw new Error("the command was expected to fail");
};

after(() => closeBufferedExecHelper());

// Every behaviour is checked twice: through the helper and on the direct path
// a missing helper falls back to. Callers must not be able to tell them apart.
for (const mode of ["helper", "direct"] as const) {
  const prepare = async (): Promise<void> => {
    if (mode === "helper") {
      delete process.env.POLYTH_EXEC_HELPER;
      await helperReady();
    } else {
      process.env.POLYTH_EXEC_HELPER = "0";
      assert.equal(bufferedExecHelperReady(), false);
    }
  };

  test(`${mode}: returns stdout and stderr as buffers`, async () => {
    await prepare();
    const result = await execFileBuffered(node, script("process.stdout.write('out'); process.stderr.write('err')"));
    assert.ok(Buffer.isBuffer(result.stdout) && Buffer.isBuffer(result.stderr));
    assert.equal(result.stdout.toString(), "out");
    assert.equal(result.stderr.toString(), "err");
  });

  test(`${mode}: passes cwd, the given environment only, and stdin`, async () => {
    await prepare();
    process.env.POLYTH_BUFFERED_EXEC_PARENT_ONLY = "leak";
    try {
      const result = await execFileBuffered(
        node,
        script(`
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; });
          process.stdin.on("end", () => process.stdout.write(JSON.stringify({
            cwd: process.cwd(), given: process.env.GIVEN, parentOnly: process.env.POLYTH_BUFFERED_EXEC_PARENT_ONLY ?? null,
            runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, input,
          })));
        `),
        { cwd: "/", env: { PATH: process.env.PATH, GIVEN: "yes" }, input: "from stdin" },
      );
      assert.deepEqual(JSON.parse(result.stdout.toString()), {
        cwd: "/", given: "yes", parentOnly: null, runAsNode: null, input: "from stdin",
      });
    } finally {
      delete process.env.POLYTH_BUFFERED_EXEC_PARENT_ONLY;
    }
  });

  test(`${mode}: without an environment the command inherits this process's current one`, async () => {
    await prepare();
    process.env.POLYTH_BUFFERED_EXEC_INHERITED = "set after the helper started";
    try {
      const result = await execFileBuffered(node, script(
        "process.stdout.write(JSON.stringify([process.env.POLYTH_BUFFERED_EXEC_INHERITED, typeof process.env.PATH, process.env.ELECTRON_RUN_AS_NODE ?? null]))",
      ));
      assert.deepEqual(JSON.parse(result.stdout.toString()), ["set after the helper started", "string", null]);
    } finally {
      delete process.env.POLYTH_BUFFERED_EXEC_INHERITED;
    }
  });

  test(`${mode}: binary output survives unchanged`, async () => {
    await prepare();
    const result = await execFileBuffered(node, script("process.stdout.write(Buffer.from([0, 255, 10, 13, 128]))"));
    assert.deepEqual([...result.stdout], [0, 255, 10, 13, 128]);
  });

  test(`${mode}: a failing command rejects with its exit status and output`, async () => {
    await prepare();
    const error = await failure(execFileBuffered(node, script("process.stdout.write('partial'); process.stderr.write('why'); process.exit(3)")));
    assert.equal(error.code, 3);
    assert.equal(error.killed, false);
    assert.equal(error.stdout.toString(), "partial");
    assert.equal(error.stderr.toString(), "why");
  });

  test(`${mode}: a missing executable rejects with ENOENT`, async () => {
    await prepare();
    const error = await failure(execFileBuffered("/nonexistent/polyth-buffered-exec", []));
    assert.equal(error.code, "ENOENT");
  });

  test(`${mode}: a start Node refuses outright is marked, a missing executable is not`, async () => {
    await prepare();
    // `execFile` throws for a cwd that is not a directory; callers that
    // tolerate a failing command relied on that throw.
    const refused = await failure(execFileBuffered(node, script("process.exit(0)"), { cwd: fileURLToPath(import.meta.url) }));
    assert.equal(refused.code, "ENOTDIR");
    assert.equal(refused.spawnThrew, true);
    const missing = await failure(execFileBuffered("/nonexistent/polyth-buffered-exec", []));
    assert.equal(missing.spawnThrew, false);
    const failed = await failure(execFileBuffered(node, script("process.exit(2)")));
    assert.equal(failed.spawnThrew, false);
  });

  test(`${mode}: a timeout kills the command`, async () => {
    await prepare();
    const started = Date.now();
    const error = await failure(execFileBuffered(node, script("setTimeout(() => {}, 30000)"), { timeout: 200 }));
    assert.equal(error.killed, true);
    assert.ok(Date.now() - started < 10_000);
  });

  test(`${mode}: aborting kills the command`, async () => {
    await prepare();
    const controller = new AbortController();
    const run = failure(execFileBuffered(node, script("setTimeout(() => {}, 30000)"), { signal: controller.signal }));
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const error = await run;
    assert.equal(error.code, "ABORT_ERR");
    assert.equal(error.name, "AbortError");
    assert.ok(Date.now() - started < 10_000);
  });

  test(`${mode}: an already aborted signal never starts the command`, async () => {
    await prepare();
    const error = await failure(execFileBuffered(node, script("process.exit(0)"), { signal: AbortSignal.abort() }));
    assert.equal(error.code, "ABORT_ERR");
  });

  test(`${mode}: output over maxBuffer rejects`, async () => {
    await prepare();
    const error = await failure(execFileBuffered(node, script("process.stdout.write('x'.repeat(5000))"), { maxBuffer: 100 }));
    assert.equal(error.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  test(`${mode}: commands run concurrently and answer their own caller`, async () => {
    await prepare();
    const results = await Promise.all([40, 0, 20].map((delay, index) =>
      execFileBuffered(node, script(`setTimeout(() => process.stdout.write(String(${index})), ${delay})`))));
    assert.deepEqual(results.map((result) => result.stdout.toString()), ["0", "1", "2"]);
  });
}

test("a command whose helper stops rejects as lost, and the next command still runs", async () => {
  delete process.env.POLYTH_EXEC_HELPER;
  await helperReady();
  const run = failure(execFileBuffered(node, script("setTimeout(() => {}, 30000)")));
  closeBufferedExecHelper();
  assert.equal((await run).code, EXEC_HELPER_LOST);
  const result = await execFileBuffered(node, script("process.stdout.write('again')"));
  assert.equal(result.stdout.toString(), "again");
  await helperReady();
});

test("commands go through the helper once it is ready, and it is not a child of every command", async () => {
  delete process.env.POLYTH_EXEC_HELPER;
  await helperReady();
  const result = await execFileBuffered(node, script("process.stdout.write(String(process.ppid))"));
  assert.notEqual(Number(result.stdout.toString()), process.pid, "the command was started by the helper, not by this process");
});
