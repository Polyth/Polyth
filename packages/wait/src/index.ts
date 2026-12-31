// The condition-provider contract of `wait.conditions`. A package that can
// tell when something finished (a CI run, a deployment) registers a provider
// there; it needs only this structural shape, never an import of this package.
import type { Disposable, JsonObject } from "@polyth/contracts";

/** Who a wait acts for, as the tool resolved it. */
export interface WaitConditionContext {
  spaceId: string;
  projectId: string;
  sessionId: string;
  actorUserId: string;
  cwd: string;
}

/** What a provider sees of a stored wait. */
export interface WaitConditionRecord {
  id: string;
  spaceId: string;
  projectId: string;
  sessionId: string;
  actorUserId: string;
  kind: string;
  label: string;
  target: JsonObject;
}

/** `wake: false` ends the wait without waking the chat (nothing came of it,
 *  e.g. no CI run started for a pushed commit); the chat still shows it ended. */
export type WaitConditionPoll =
  | { done: false }
  | { done: true; outcome: string; text: string; wake?: boolean };

export interface WaitConditionProvider {
  kind: string;
  /** How often `poll` runs, in ms; the manager never polls faster than 5 s. */
  intervalMs: number;
  /**
   * Validate the input and say what is waited for. Throws to refuse. A `key`
   * makes the new wait replace this chat's pending waits of the same kind and
   * key (a new push to a branch supersedes the wait on its previous commit).
   */
  start(input: JsonObject, ctx: WaitConditionContext): Promise<{ label: string; target: JsonObject; key?: string }>;
  poll(record: WaitConditionRecord): Promise<WaitConditionPoll>;
}

/** A wait another package starts for a chat, without the agent calling `polyth_wait`. */
export interface WaitStartRequest {
  /** A registered provider's kind. */
  kind: string;
  input: JsonObject;
  context: WaitConditionContext;
  /** Echoed in the wake, like the tool's `note`. At most 500 characters. */
  note?: string;
  /** 1–1440; default 120. */
  timeoutMinutes?: number;
}

export interface WaitStarted {
  id: string;
  label: string;
  /** Epoch ms. */
  deadline: number;
  /** Ids of the pending waits this one replaced. */
  superseded: string[];
}

/** A timer an agent asks `polyth_wait` for. */
export interface WaitTimer {
  seconds: number;
  /** The lengths of the timers that woke this chat in the last 24 hours. */
  earlier: readonly number[];
  context: WaitConditionContext;
}

export interface WaitConditionRegistry {
  register(provider: WaitConditionProvider): Disposable;
  /**
   * Answer a timer instead of arming it: what `guard` returns is the tool's
   * answer to the agent. Undefined lets the timer through, and so does a guard
   * that throws. Optional so an older wait package still satisfies the shape.
   */
  guardTimers?(guard: (timer: WaitTimer) => string | undefined): Disposable;
  /**
   * Start a provider wait for a chat. The same checks as the tool apply: the
   * chat must be in `context.projectId` and `context.spaceId`, the project in
   * that Space, and the per-chat and per-Space limits hold. The caller must
   * already have established that `context.actorUserId` is who the chat acts
   * for. Optional so an older wait package still satisfies the shape.
   */
  start?(request: WaitStartRequest): Promise<WaitStarted>;
}

export const WAIT_CONDITIONS_SERVICE_ID = "wait.conditions";
export const WAIT_TOOL_NAME = "polyth_wait";
