import type { ChildProcess } from "node:child_process";
import {
  createHarnessProcessAuthority,
  type HarnessProcessAuthority,
} from "@polyth/harness-runtime/process-authority";

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Pi reads its model catalog under a file lock while it starts and again when
 * it replaces its session. A lock left by a killed Pi (any process on this
 * account, the person's own terminal included) goes stale only after 30 s, and
 * Pi answers nothing until then. The limit must be past that wait, or a Pi
 * that is about to answer is reported as an uncertain start. */
export const PI_LOCK_WAIT_MS = 45_000;
/** How long a closing Pi may take to finish on its own before it is killed. */
const EXIT_GRACE_MS = 2_000;
const BLOCKING_EXTENSION_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

export interface PiRpcState {
  model?: PiRpcModel | null;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  messageCount?: number;
  pendingMessageCount?: number;
}

export interface PiRpcModel {
  provider?: string;
  id?: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  [key: string]: unknown;
}

export interface PiRpcSessionStats {
  sessionFile?: string;
  sessionId?: string;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number | null;
    percent?: number | null;
  };
  [key: string]: unknown;
}

export type PiRpcEvent = Record<string, unknown> & { type?: string };

type Pending = {
  command: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
};

export interface PiRpc {
  readonly authorityId: string;
  readonly generation: number;
  readonly receipts: Readonly<Record<string, string>>;
  readonly releasedAuthorities: readonly { authorityId: string; generation: number }[];
  request<T = unknown>(command: Record<string, unknown> & { type: string }, timeoutMs?: number): Promise<T>;
  receipt(operationId: string, nativeId: string): Promise<void>;
  onEvent(callback: (event: PiRpcEvent) => void): { dispose(): void };
  onClose(callback: () => void): { dispose(): void };
  close(): Promise<void>;
}

const safeMessage = (value: unknown): string => {
  if (typeof value !== "string") return "Pi rejected the request";
  const text = value
    .replace(/((?:authorization|cookie|credential|password|secret|token|api[-_ ]?key)\s*[=:]\s*)\S+/gi, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 500) : "Pi rejected the request";
};

const waitForSpawn = (child: ChildProcess): Promise<void> => new Promise((resolve, reject) => {
  child.once("spawn", resolve);
  child.once("error", reject);
});

export async function createPiRpc(options: {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  args?: string[];
  workerPath?: string;
  bootstrapPath?: string;
  extensionPath?: string;
  toolBridge?: { url: string; token: string; capabilityIds: string[] };
  stateFile?: string;
  stableAuthority?: boolean;
  /** Replaces the plain local launch, e.g. Pi running on a remote host. */
  launch?: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };
}): Promise<PiRpc> {
  const authority: HarnessProcessAuthority = await createHarnessProcessAuthority(
    options.stateFile,
    options.stableAuthority,
  );
  let child: ChildProcess;
  try {
    const projected = Boolean(options.workerPath && options.bootstrapPath && options.extensionPath && options.toolBridge);
    child = options.launch
      ? authority.spawn(options.launch.command, options.launch.args, { cwd: options.launch.cwd, env: options.launch.env })
      : projected
      ? authority.spawn(process.execPath, [options.workerPath!], {
          cwd: options.cwd,
          env: {
            ...(options.env ?? process.env),
            POLYTH_PI_BIN: options.command,
            POLYTH_PI_ARGS: JSON.stringify(options.args ?? []),
            POLYTH_PI_BOOTSTRAP: options.bootstrapPath!,
            POLYTH_PI_EXTENSION: options.extensionPath!,
            POLYTH_PI_TOOL_BRIDGE: JSON.stringify(options.toolBridge!),
          },
        })
      : authority.spawn(
          options.command,
          ["--mode", "rpc", ...(options.args ?? [])],
          { cwd: options.cwd, env: options.env ?? process.env },
        );
    await waitForSpawn(child);
  } catch (error) {
    await authority.close().catch(() => undefined);
    throw error;
  }

  const stdin = child.stdin!;
  const stdout = child.stdout!;
  child.stderr?.resume();

  let closed = false;
  /** Pi has written its first record: its start-up wait is over. */
  let started = false;
  const startDeadline = Date.now() + PI_LOCK_WAIT_MS;
  let nextId = 0;
  let bytes = Buffer.alloc(0);
  const pending = new Map<string, Pending>();
  const events = new Set<(event: PiRpcEvent) => void>();
  const closes = new Set<() => void>();

  const disconnected = () => {
    if (closed) return;
    closed = true;
    const error = Object.assign(new Error("Pi RPC connection closed before the request outcome was confirmed"), {
      code: "outcome-unknown",
    });
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    for (const callback of closes) callback();
  };

  const protocolFailure = () => {
    disconnected();
    void authority.close().catch(() => undefined);
  };

  const writeRecord = (value: Record<string, unknown>): boolean => {
    if (closed) return false;
    try {
      stdin.write(`${JSON.stringify(value)}\n`);
      return true;
    } catch {
      protocolFailure();
      return false;
    }
  };

  const handleLine = (lineBytes: Buffer) => {
    if (lineBytes.length === 0) return;
    const raw = lineBytes.at(-1) === 13 ? lineBytes.subarray(0, -1) : lineBytes;
    if (raw.length === 0) return;
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid RPC record");
      message = parsed as Record<string, unknown>;
    } catch {
      protocolFailure();
      return;
    }

    started = true;
    if (message.type === "response" && typeof message.id === "string") {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.success === false) {
        entry.reject(Object.assign(new Error(safeMessage(message.error)), {
          code: "runtime-rejected",
          rpcCommand: entry.command,
        }));
      } else {
        entry.resolve(message.data);
      }
      return;
    }

    // Pi extensions can request interactive UI from an RPC client. Polyth does
    // not expose those dialogs yet, so blocking requests must be explicitly
    // cancelled; silently ignoring them would leave the native agent waiting
    // forever. Fire-and-forget notifications/status/title requests need no ack.
    if (
      message.type === "extension_ui_request"
      && typeof message.id === "string"
      && typeof message.method === "string"
      && BLOCKING_EXTENSION_UI_METHODS.has(message.method)
    ) {
      writeRecord({ type: "extension_ui_response", id: message.id, cancelled: true });
      return;
    }

    for (const callback of events) {
      try {
        callback(message as PiRpcEvent);
      } catch {
        protocolFailure();
        return;
      }
    }
  };

  stdout.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    while (true) {
      const end = bytes.indexOf(10);
      if (end < 0) break;
      if (end > MAX_LINE_BYTES) {
        protocolFailure();
        return;
      }
      const line = bytes.subarray(0, end);
      bytes = bytes.subarray(end + 1);
      handleLine(line);
      if (closed) return;
    }
    if (bytes.length > MAX_LINE_BYTES) protocolFailure();
  });
  const finishOnItsOwn = async (): Promise<void> => {
    if (closed || child.exitCode !== null || child.signalCode !== null) return;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, EXIT_GRACE_MS);
      child.once("exit", () => resolve());
      try { stdin.end(); } catch { resolve(); }
    });
    clearTimeout(timer);
  };

  child.on("error", disconnected);
  child.on("close", disconnected);
  stdin.on("error", disconnected);
  stdout.on("error", disconnected);

  return {
    authorityId: authority.authorityId,
    generation: authority.generation,
    releasedAuthorities: authority.releasedAuthorities,
    get receipts() { return authority.receipts; },
    receipt: authority.receipt,
    request<T>(command: Record<string, unknown> & { type: string }, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
      if (closed) {
        return Promise.reject(Object.assign(new Error("Pi RPC connection is closed"), { code: "outcome-unknown" }));
      }
      const id = `polyth_${++nextId}`;
      const limitMs = timeoutMs > 0 && !started ? Math.max(timeoutMs, startDeadline - Date.now()) : timeoutMs;
      return new Promise<T>((resolve, reject) => {
        const timer = limitMs > 0 ? setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error(`Pi did not confirm ${command.type}`), {
            code: "outcome-unknown",
            rpcCommand: command.type,
          }));
        }, limitMs) : undefined;
        timer?.unref?.();
        pending.set(id, {
          command: command.type,
          timer,
          resolve: (value) => resolve(value as T),
          reject,
        });
        if (!writeRecord({ ...command, id })) {
          pending.delete(id);
          if (timer) clearTimeout(timer);
          reject(Object.assign(new Error("Pi RPC command could not be written"), { code: "outcome-unknown" }));
        }
      });
    },
    onEvent(callback) {
      events.add(callback);
      return { dispose: () => events.delete(callback) };
    },
    onClose(callback) {
      closes.add(callback);
      return { dispose: () => closes.delete(callback) };
    },
    async close() {
      try {
        // The authority ends the process tree with SIGKILL. Pi killed while it
        // writes its model catalog or a refreshed login leaves that file's
        // lock behind, and the next Pi stalls on it. The end of its input is
        // Pi's own shutdown signal, so it gets a moment to leave cleanly.
        await finishOnItsOwn();
        await authority.close();
      } finally {
        disconnected();
      }
    },
  };
}
