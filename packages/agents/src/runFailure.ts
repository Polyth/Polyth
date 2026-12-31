// Why a run did not finish, in the reader's words. The caller brings the
// language: the web page its own, the server the one it was asked in.
import type { ScheduleRunDto } from "@polyth/session/web-api";
import type { AgentsMessageKey } from "./i18n/en.ts";

export type AgentsWords = (key: AgentsMessageKey, values?: Record<string, string | number>) => string;
type RunCause = NonNullable<ScheduleRunDto["cause"]> | "unsaid";

const SIGN_IN = /\b(401|403|unauthori[sz]ed|authentication|api key|sign[- ]?in|log ?in again|expired)\b/i;

/** Why `run` ended without finishing. Records kept before causes were kept
 *  say only what their error does: a refused sign-in reads as the route's,
 *  the old catch-all stop as unsaid (a person, a restart or a tool that ran
 *  too long all left the same words). */
export function runCause(run: Pick<ScheduleRunDto, "status" | "cause" | "stopped" | "error" | "sessionId">): RunCause | undefined {
  if (run.status !== "failed") return undefined;
  if (run.stopped) return "person";
  if (run.cause) return run.cause;
  const error = run.error ?? "";
  if (error === "Stopped before it finished.") return "unsaid";
  if (SIGN_IN.test(error)) return "route";
  return run.sessionId ? "error" : "start";
}

/** A failed run's headline: what happened, not "failed". */
export function failureTitle(run: ScheduleRunDto, words: AgentsWords): string {
  switch (runCause(run)) {
    case "person": return words("agents.stoppedByYou");
    case "cut": return run.resumed
      ? words("agents.fail.cutResumedValue", { count: run.resumed })
      : words("agents.fail.cut");
    case "route": return words("agents.fail.route");
    case "start": return words("agents.fail.start");
    case "approval": return words("agents.fail.approval");
    case "unsaid": return words("agents.fail.unsaid");
    default: return words("agents.runFailedTitle");
  }
}

/** A provider's error as a sentence: the message inside its JSON, then where
 *  it came from. "commandcode API error (401): {"message":"Your API key has
 *  expired."}" reads "Your API key has expired. (commandcode API error 401)". */
export function plainError(error: string | undefined): string {
  const text = (error ?? "").trim();
  const open = text.indexOf("{");
  if (open < 0) return text;
  let message: unknown;
  try {
    const parsed = JSON.parse(text.slice(open, text.lastIndexOf("}") + 1)) as { message?: unknown; error?: unknown };
    message = parsed.message ?? (typeof parsed.error === "string" ? parsed.error : (parsed.error as { message?: unknown } | undefined)?.message);
  } catch {
    return text;
  }
  if (typeof message !== "string" || !message.trim()) return text;
  let end = open;
  while (end > 0 && /[:\s]/.test(text[end - 1]!)) end -= 1;
  const source = text.slice(0, end).replace(/[()]/g, "").trim();
  return source ? `${message.trim()} (${source})` : message.trim();
}

/** The sentence under a failed run's headline: what the error says, or for a
 *  cut what a cut is. Empty when the headline said it all. */
export function failureDetail(run: ScheduleRunDto, words: AgentsWords): string {
  const cause = runCause(run);
  if (cause === "person" || cause === "unsaid") return "";
  if (cause === "cut") return words("agents.fail.cutDetail");
  if (cause === "approval") return words("agents.fail.approvalDetail");
  return plainError(run.error);
}
