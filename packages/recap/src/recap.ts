import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionAssist, SessionEvent } from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";
import { isAssistConversationActivity } from "@polyth/session/next-action";

export interface RecapSettings {
  /** Quiet time after turn/stopped before a recap is generated. */
  idleSeconds: number;
  /** Offer a suggested next prompt above the open chat's idle composer after
   *  each reply. */
  suggestNextPrompt: boolean;
  /** Which suggestion takes the composer chip when the harness offers its own
   *  (Claude Code) as well: `harness` saves the small-model call, `assist`
   *  asks Session Assist anyway and shows its answer over the harness's. */
  suggestionPriority: "harness" | "assist";
  /** Show the "Before you continue" callout strip after each assistant turn.
   *  Highlights action items, risks, failed checks and decisions from the
   *  reply so they are harder to miss. Off by default — enable it if you want
   *  the assistant to surface what needs your attention before you move on. */
  showCallouts: boolean;
  /** Write and show the one-line idle recap under a quiet chat. Off skips the
   *  small-model call and hides recaps already written. */
  showRecap: boolean;
  /** How much the recap may say. */
  recapLength: RecapLength;
}

export type RecapLength = "short" | "medium" | "detailed";
const RECAP_LENGTH_WORDS: Readonly<Record<RecapLength, number>> = { short: 12, medium: 20, detailed: 40 };

const DEFAULT_RECAP_SETTINGS: RecapSettings = {
  idleSeconds: 120, suggestNextPrompt: true, suggestionPriority: "harness", showCallouts: false,
  showRecap: true, recapLength: "medium",
};
const MIN_IDLE_SECONDS = 10;
const MAX_IDLE_SECONDS = 3600;
export const RECAP_MAX_WORDS = RECAP_LENGTH_WORDS.medium;

export interface RecapSettingsService {
  get(): RecapSettings;
  /** Advances with every accepted write; 0 until the first one. */
  revision(): number;
  /** Merge `patch` over the stored settings. With `expectedRevision`, only
   *  while that is still the stored revision (else a `conflict` error and
   *  nothing written). */
  put(patch: Record<string, unknown>, expectedRevision?: number): RecapSettings;
}

/** Persist the former global assist quiet-time setting for a migration-safe
 * package extraction. Package enablement is now the only on/off switch. */
export function createRecapSettings(opts: { file: string }): RecapSettingsService {
  let current: RecapSettings = { ...DEFAULT_RECAP_SETTINGS };
  let revision = 0;
  try {
    const raw = JSON.parse(readFileSync(opts.file, "utf8")) as Record<string, unknown>;
    current = sanitize(raw, current);
    if (Number.isSafeInteger(raw.revision) && Number(raw.revision) > 0) revision = Number(raw.revision);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && existsSync(opts.file)) {
      console.warn("[polyth] assist.json is unreadable; starting recap with defaults (file left untouched)");
    }
  }

  function sanitize(patch: Record<string, unknown>, base: RecapSettings): RecapSettings {
    const next = { ...base };
    if (patch.idleSeconds !== undefined) {
      const n = Number(patch.idleSeconds);
      if (!Number.isFinite(n)) {
        throw Object.assign(new Error("idleSeconds must be a number"), { code: "invalid-input" });
      }
      next.idleSeconds = Math.min(MAX_IDLE_SECONDS, Math.max(MIN_IDLE_SECONDS, Math.round(n)));
    }
    if (patch.suggestNextPrompt !== undefined) {
      if (typeof patch.suggestNextPrompt !== "boolean") {
        throw Object.assign(new Error("suggestNextPrompt must be a boolean"), { code: "invalid-input" });
      }
      next.suggestNextPrompt = patch.suggestNextPrompt;
    }
    if (patch.suggestionPriority !== undefined) {
      if (patch.suggestionPriority !== "harness" && patch.suggestionPriority !== "assist") {
        throw Object.assign(new Error("suggestionPriority must be \"harness\" or \"assist\""), { code: "invalid-input" });
      }
      next.suggestionPriority = patch.suggestionPriority;
    }
    if (patch.showRecap !== undefined) {
      if (typeof patch.showRecap !== "boolean") {
        throw Object.assign(new Error("showRecap must be a boolean"), { code: "invalid-input" });
      }
      next.showRecap = patch.showRecap;
    }
    if (patch.recapLength !== undefined) {
      if (typeof patch.recapLength !== "string" || !Object.hasOwn(RECAP_LENGTH_WORDS, patch.recapLength)) {
        throw Object.assign(new Error("recapLength must be \"short\", \"medium\" or \"detailed\""), { code: "invalid-input" });
      }
      next.recapLength = patch.recapLength as RecapLength;
    }
    if (patch.showCallouts !== undefined) {
      if (typeof patch.showCallouts !== "boolean") {
        throw Object.assign(new Error("showCallouts must be a boolean"), { code: "invalid-input" });
      }
      next.showCallouts = patch.showCallouts;
    }
    return next;
  }

  return {
    get: () => ({ ...current }),
    revision: () => revision,
    // Synchronous on purpose: check and write are one step, so two writes
    // cannot both pass the same revision. The disk has it before any reader.
    put: (patch, expectedRevision) => {
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw Object.assign(new Error("Session Assist settings were changed elsewhere; refresh and retry"), { code: "conflict" });
      }
      const next = sanitize(patch, current);
      mkdirSync(dirname(opts.file), { recursive: true });
      atomicWriteSync(opts.file, JSON.stringify({ ...next, revision: revision + 1 }, null, 2));
      current = next;
      revision += 1;
      return { ...current };
    },
  };
}

export function capWords(text: string, max: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length <= max ? words.join(" ") : `${words.slice(0, max).join(" ")}…`;
}

/** A recap is current while no conversation activity came after it. One
 *  pinned past the session's own log (`latestSeq`) belongs to another log —
 *  a forked or imported copy of the projection — and is never current. */
export function isFresh(
  assist: { atSeq: number } | undefined,
  latestConversationSeq: number,
  latestSeq?: number,
): boolean {
  if (!assist || assist.atSeq < latestConversationSeq) return false;
  return latestSeq === undefined || assist.atSeq <= latestSeq;
}

export function buildRecapPrompt(
  transcript: string,
  maxWords: number = RECAP_MAX_WORDS,
  opts: {
    /** The "Before you continue" callouts list is shown under this recap, so
     *  the caption leaves every open item to that list. */
    calloutsListOpenItems?: boolean;
  } = {},
): string {
  return [
    "You are reviewing a coding-assistant conversation that just went idle.",
    "Output EXACTLY two lines and nothing else:",
    `Recap: <what happened, at most ${maxWords} words>`,
    "Suggestion: <ONE concrete next prompt the user could send, imperative, one sentence — or the single word none>",
    "",
    "Write `Suggestion: none` when the task is finished, the user closed the",
    "conversation, or nothing in the conversation grounds a next step. A recap",
    "with no suggestion is a complete and correct answer. Never invent work to",
    "fill the line: no \"add tests\" when the tests already passed, no",
    "\"implement it\" after it was implemented, no new requirements, no",
    "speculative cleanup, and no choice the user already made.",
    ...(opts.calloutsListOpenItems
      ? [
          "In the recap line, say only what was done or decided and the state",
          "reached. Do not enumerate what is still left to do, open questions,",
          "failures or risks: the callouts list shown below the recap already",
          "lists those open items.",
        ]
      : []),
    "Write the recap and the suggestion in the language the user writes in;",
    "keep the labels `Recap:` and `Suggestion:` in English.",
    "Do not use tools. Do not wrap the answer in code fences.",
    "",
    "<conversation>",
    transcript,
    "</conversation>",
  ].join("\n");
}

const NO_SUGGESTION = /^(none|no suggestion|n\/a|-{1,2})\.?$/i;

export function parseRecapReply(raw: string, maxWords: number = RECAP_MAX_WORDS): { recap: string; suggestion?: string } | null {
  const lines = raw
    .replace(/^\`\`\`[a-z]*\n?|\`\`\`$/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  let recap = "";
  let suggestion = "";
  for (const line of lines) {
    const match = line.match(/^(recap|suggestion)\s*:\s*(.+)$/i);
    if (!match) continue;
    if (match[1]!.toLowerCase() === "recap" && !recap) recap = match[2]!.trim();
    else if (match[1]!.toLowerCase() === "suggestion" && !suggestion) suggestion = match[2]!.trim();
  }
  if (!recap && !suggestion && lines.length >= 2) {
    recap = lines[0]!;
    suggestion = lines[1]!;
  }
  if (!recap) return null;
  const capped = capWords(recap, maxWords);
  return NO_SUGGESTION.test(suggestion) || !suggestion
    ? { recap: capped }
    : { recap: capped, suggestion };
}

export interface RecapService {
  onTurnCompleted(sessionId: string, userId?: string): void;
  stop(): void;
}

export function createRecapService(deps: {
  settings: () => Pick<RecapSettings, "idleSeconds"> & Partial<Pick<RecapSettings, "showRecap" | "recapLength" | "showCallouts">>;
  latestSeq(sessionId: string): Promise<number>;
  eventsAfter(sessionId: string, afterSeq: number): Promise<SessionEvent[]>;
  transcript(sessionId: string): Promise<string>;
  complete(sessionId: string, prompt: string, userId?: string): Promise<string>;
  save(sessionId: string, assist: SessionAssist): Promise<void>;
  now?(): number;
  onError?(sessionId: string, err: unknown): void;
}): RecapService {
  const now = deps.now ?? Date.now;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Map<string, number>();
  let epoch = 0;

  const stablePassiveTail = async (sessionId: string, afterSeq: number): Promise<number | null> => {
    let cursor = afterSeq;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const trailing = await deps.eventsAfter(sessionId, cursor);
      if (trailing.some(isAssistConversationActivity)) return null;
      cursor = trailing.at(-1)?.seq ?? cursor;
      if ((await deps.latestSeq(sessionId)) === cursor) return cursor;
    }
    return null;
  };

  const fire = async (
    sessionId: string,
    seqAtSchedule: number,
    userId: string | undefined,
    scheduledEpoch: number,
  ) => {
    timers.delete(sessionId);
    if (scheduledEpoch !== epoch || inFlight.has(sessionId)) return;
    inFlight.set(sessionId, scheduledEpoch);
    try {
      const atSeq = await stablePassiveTail(sessionId, seqAtSchedule);
      if (atSeq === null || scheduledEpoch !== epoch) return;
      if (deps.settings().showRecap === false) return;
      const transcript = await deps.transcript(sessionId);
      if (!transcript.trim() || scheduledEpoch !== epoch) return;
      const maxWords = RECAP_LENGTH_WORDS[deps.settings().recapLength ?? "medium"] ?? RECAP_MAX_WORDS;
      const parsed = parseRecapReply(
        await deps.complete(
          sessionId,
          buildRecapPrompt(transcript, maxWords, {
            calloutsListOpenItems: deps.settings().showCallouts === true,
          }),
          userId,
        ),
        maxWords,
      );
      if (!parsed || scheduledEpoch !== epoch) return;
      const finalAtSeq = await stablePassiveTail(sessionId, atSeq);
      if (finalAtSeq === null || scheduledEpoch !== epoch) return;
      await deps.save(sessionId, { ...parsed, atSeq: finalAtSeq, generatedAt: now() });
    } catch (err) {
      deps.onError?.(sessionId, err);
    } finally {
      if (inFlight.get(sessionId) === scheduledEpoch) inFlight.delete(sessionId);
    }
  };

  return {
    onTurnCompleted(sessionId, userId) {
      const existing = timers.get(sessionId);
      if (existing) clearTimeout(existing);
      timers.delete(sessionId);
      if (deps.settings().showRecap === false) return;
      const scheduledEpoch = epoch;
      void deps.latestSeq(sessionId).then((seq) => {
        if (scheduledEpoch !== epoch) return;
        const timer = setTimeout(
          () => void fire(sessionId, seq, userId, scheduledEpoch),
          deps.settings().idleSeconds * 1000,
        );
        timer.unref?.();
        timers.set(sessionId, timer);
      }).catch((err: unknown) => deps.onError?.(sessionId, err));
    },
    stop() {
      epoch += 1;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      inFlight.clear();
    },
  };
}
