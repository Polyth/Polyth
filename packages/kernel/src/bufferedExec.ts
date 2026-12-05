// Short buffered commands (git and the like) run through one small helper
// process instead of being forked from the server itself.
//
// Why: Node starts a child with fork(), and fork() copies the caller's page
// tables on the calling thread. From a server holding 1.3 GB that measured
// ~70 ms per child (2-3 ms from a small process), during which the whole event
// loop stands still: every chat's stream, every socket. A turn start alone runs
// about ten git commands in a row. The helper stays small, so its forks stay
// cheap, and the server only writes to a pipe.
//
// Scope: commands whose whole output is collected and returned (`execFile`
// semantics). Long-lived or streaming children (harness runtimes, terminals)
// keep their own owners and never come through here.
//
// Dependency-free (Node built-ins only). Erasable TS only.

import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export interface BufferedExecOptions {
  cwd?: string;
  /** The child's whole environment, as for `execFile`. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Written to the child's stdin, which is then closed. */
  input?: string | Uint8Array;
  /** Largest stdout or stderr in bytes; `execFile`'s default when omitted. */
  maxBuffer?: number;
  /** Milliseconds before the child is killed. */
  timeout?: number;
  killSignal?: NodeJS.Signals | number;
  signal?: AbortSignal;
  windowsHide?: boolean;
}

export interface BufferedExecResult {
  stdout: Buffer;
  stderr: Buffer;
}

/** A failed command, with the fields `execFile` puts on its error. */
export interface BufferedExecError extends Error {
  /** Exit status, or a string such as `ENOENT`, `ABORT_ERR` or `EXEC_HELPER_LOST`. */
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  /** Node refused to start the child at all (a `cwd` that is not a directory,
   *  an invalid argument). `execFile` throws these instead of calling back, so
   *  a caller that tolerates a failing command must still treat them as thrown. */
  spawnThrew: boolean;
  stdout: Buffer;
  stderr: Buffer;
}

/** `code` of a command whose helper went away before it answered. Whether the
 *  command ran is unknown: never repeat a mutation on this error. */
export const EXEC_HELPER_LOST = "EXEC_HELPER_LOST";

interface WireError {
  message: string;
  name?: string;
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  threw?: boolean;
}

interface WireRequest {
  id: number;
  file: string;
  args: readonly string[];
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    maxBuffer?: number;
    timeout?: number;
    killSignal?: NodeJS.Signals | number;
    windowsHide?: boolean;
  };
  input?: string | Uint8Array;
}

type WireReply =
  | { ready: true }
  | { id: number; stdout: Uint8Array; stderr: Uint8Array; error?: WireError };

// The helper, as plain CommonJS handed to `node -e`: no file to locate, so it
// works the same from source, from a bundle and inside the Desktop app. It
// uses `execFile` itself, which keeps timeout, maxBuffer, kill and error
// behaviour identical to a direct call.
const HELPER_SOURCE = `
"use strict";
const { execFile } = require("node:child_process");
const running = new Map();
const empty = Buffer.alloc(0);
const stop = () => { for (const ac of running.values()) ac.abort(); process.exit(0); };
process.on("disconnect", stop);
process.on("message", (m) => {
  if (m.abort !== undefined) { const ac = running.get(m.abort); if (ac) ac.abort(); return; }
  const ac = new AbortController();
  running.set(m.id, ac);
  const done = (error, stdout, stderr, threw) => {
    if (!running.delete(m.id) || !process.connected) return;
    process.send({
      id: m.id,
      stdout: stdout || empty,
      stderr: stderr || empty,
      error: error
        ? { message: String(error.message), name: error.name, code: error.code, killed: error.killed, signal: error.signal, threw }
        : undefined,
    }, () => {});
  };
  let child;
  try {
    child = execFile(m.file, m.args, { ...m.options, encoding: "buffer", signal: ac.signal }, done);
  } catch (error) {
    done(error, empty, empty, true);
    return;
  }
  if (m.input !== undefined && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(m.input);
  }
});
process.send({ ready: true }, () => {});
`;

interface Pending {
  resolve(result: BufferedExecResult): void;
  reject(error: BufferedExecError): void;
  release(): void;
}

interface Helper {
  child: ChildProcess;
  ready: boolean;
  startedAt: number;
  pending: Map<number, Pending>;
}

/** After a helper that never became ready, or died young, run directly for a while. */
const RETRY_AFTER_MS = 30_000;
const YOUNG_MS = 2_000;

let helper: Helper | undefined;
let retryAt = 0;
let nextId = 0;

const asBuffer = (value: unknown): Buffer => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.alloc(0);
};

const execError = (wire: WireError, stdout: Buffer, stderr: Buffer): BufferedExecError => {
  const error = new Error(wire.message) as BufferedExecError;
  if (wire.name) error.name = wire.name;
  error.code = wire.code;
  error.killed = wire.killed ?? false;
  error.signal = wire.signal ?? null;
  error.spawnThrew = wire.threw === true;
  error.stdout = stdout;
  error.stderr = stderr;
  return error;
};

const abortError = (): BufferedExecError =>
  execError({ message: "The operation was aborted", name: "AbortError", code: "ABORT_ERR" }, Buffer.alloc(0), Buffer.alloc(0));

const helperDisabled = (): boolean => {
  const flag = process.env.POLYTH_EXEC_HELPER;
  return flag === "0" || flag === "off";
};

const dropHelper = (lost: Helper): void => {
  if (helper === lost) {
    helper = undefined;
    if (!lost.ready || Date.now() - lost.startedAt < YOUNG_MS) retryAt = Date.now() + RETRY_AFTER_MS;
  }
  const waiting = [...lost.pending.values()];
  lost.pending.clear();
  for (const pending of waiting) {
    pending.release();
    pending.reject(execError(
      { message: "the command helper stopped before this command answered", code: EXEC_HELPER_LOST },
      Buffer.alloc(0),
      Buffer.alloc(0),
    ));
  }
};

const startHelper = (): Helper | undefined => {
  let child: ChildProcess;
  try {
    // The helper only relays: each command carries its own environment.
    // NODE_OPTIONS would load the server's preloads into it for nothing.
    const { NODE_OPTIONS: _nodeOptions, ...env } = process.env;
    child = spawn(process.execPath, ["-e", HELPER_SOURCE], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      serialization: "advanced",
      windowsHide: true,
      // In the Desktop app `process.execPath` is the app binary, which runs a
      // script as Node only with this flag.
      env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    });
  } catch {
    retryAt = Date.now() + RETRY_AFTER_MS;
    return undefined;
  }
  const started: Helper = { child, ready: false, startedAt: Date.now(), pending: new Map() };
  // An idle helper never keeps the process alive; a waiting command does.
  child.unref();
  child.channel?.unref();
  child.on("message", (raw) => {
    const reply = raw as WireReply;
    if ("ready" in reply) {
      started.ready = true;
      return;
    }
    const pending = started.pending.get(reply.id);
    if (!pending) return;
    started.pending.delete(reply.id);
    if (started.pending.size === 0) child.channel?.unref();
    pending.release();
    const stdout = asBuffer(reply.stdout);
    const stderr = asBuffer(reply.stderr);
    if (reply.error) pending.reject(execError(reply.error, stdout, stderr));
    else pending.resolve({ stdout, stderr });
  });
  child.on("error", () => dropHelper(started));
  child.on("exit", () => dropHelper(started));
  child.on("disconnect", () => dropHelper(started));
  return started;
};

/** The helper once it has answered; `undefined` while it starts or is off, so
 *  a helper that cannot start never holds a command. */
const readyHelper = (): Helper | undefined => {
  if (helperDisabled()) return undefined;
  if (!helper && Date.now() >= retryAt) helper = startHelper();
  return helper?.ready && helper.child.connected ? helper : undefined;
};

const runDirect = (
  file: string,
  args: readonly string[],
  options: BufferedExecOptions,
): Promise<BufferedExecResult> =>
  new Promise((resolve, reject) => {
    const done = (error: (Error & WireError) | null, stdout: unknown, stderr: unknown, threw = false): void => {
      const out = asBuffer(stdout);
      const err = asBuffer(stderr);
      if (error) reject(execError(threw ? { message: error.message, name: error.name, code: error.code, threw } : error, out, err));
      else resolve({ stdout: out, stderr: err });
    };
    let child: ChildProcess;
    try {
      child = execFile(file, [...args], {
        cwd: options.cwd,
        env: options.env,
        maxBuffer: options.maxBuffer,
        timeout: options.timeout,
        killSignal: options.killSignal,
        signal: options.signal,
        windowsHide: options.windowsHide,
        encoding: "buffer",
      }, done);
    } catch (error) {
      done(error as Error & WireError, undefined, undefined, true);
      return;
    }
    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }
  });

/** Run `file` with `args` and collect its output: `execFile` with a promise.
 *  Rejects with a {@link BufferedExecError} when the command fails, is killed
 *  or cannot start. */
export function execFileBuffered(
  file: string,
  args: readonly string[],
  options: BufferedExecOptions = {},
): Promise<BufferedExecResult> {
  if (options.signal?.aborted) return Promise.reject(abortError());
  const via = readyHelper();
  if (!via) return runDirect(file, args, options);
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const onAbort = (): void => {
      if (via.child.connected) via.child.send({ abort: id }, () => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    via.pending.set(id, {
      resolve,
      reject,
      release: () => options.signal?.removeEventListener("abort", onAbort),
    });
    via.child.channel?.ref();
    const request: WireRequest = {
      id,
      file,
      args: [...args],
      options: {
        cwd: options.cwd,
        // A plain copy: `process.env` itself is not an ordinary object to serialize.
        env: { ...(options.env ?? process.env) },
        maxBuffer: options.maxBuffer,
        timeout: options.timeout,
        killSignal: options.killSignal,
        windowsHide: options.windowsHide,
      },
      ...(options.input !== undefined ? { input: options.input } : {}),
    };
    // A request that never left this process has not run: do it here instead.
    const undelivered = (): void => {
      const pending = via.pending.get(id);
      if (!pending) return;
      via.pending.delete(id);
      if (via.pending.size === 0) via.child.channel?.unref();
      pending.release();
      runDirect(file, args, options).then(resolve, reject);
    };
    try {
      via.child.send(request, (error) => {
        if (error) undelivered();
      });
    } catch {
      undelivered();
    }
  });
}

/** Stop the helper. Commands still waiting reject with `EXEC_HELPER_LOST`;
 *  the next command starts a new one. For shutdown and tests. */
export function closeBufferedExecHelper(): void {
  const current = helper;
  if (!current) return;
  helper = undefined;
  current.child.removeAllListeners("exit");
  current.child.removeAllListeners("disconnect");
  current.child.removeAllListeners("error");
  current.child.on("error", () => undefined);
  dropHelper(current);
  retryAt = 0;
  if (current.child.connected) current.child.disconnect();
  current.child.kill();
}

/** Whether commands currently go through the helper (diagnostics and tests). */
export function bufferedExecHelperReady(): boolean {
  return readyHelper() !== undefined;
}
