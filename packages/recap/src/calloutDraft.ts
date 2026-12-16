// Draft-a-reply support: ONE message the person could send that answers every
// open callout, with the small model's recommendation per item. Pure and
// browser-safe; the server owns the model call, the client only sends the
// items it is showing.
import type { SessionEvent } from "@polyth/contracts";
import { CALLOUT_KINDS, latestTurnSources, type CalloutKind } from "./callouts.ts";
import { sanitizeNextActionReply } from "./prompt.ts";

export interface CalloutDraftItem {
  kind: CalloutKind;
  /** Verbatim source sentence, as the list shows it. */
  quote: string;
}

/** More than the list can ever show (the heuristic and the model pass are capped). */
export const MAX_DRAFT_ITEMS = 20;
/** A request quote is capped, never trusted as prompt text beyond this size. */
export const MAX_DRAFT_QUOTE = 400;
/** What the model may return as one sendable message. */
export const CALLOUT_DRAFT_OUTPUT_MAX_CHARS = 4_000;
const MAX_TRANSCRIPT_CHARS = 14_000;

const invalid = (message: string): never => {
  throw Object.assign(new Error(message), { code: "invalid-input" });
};

/** Validate the client's open items. Only a known kind and a bounded quote reach
 *  the prompt; anything else is refused before a model is asked. */
export function parseCalloutDraftRequest(input: unknown): { atSeq?: number; items: CalloutDraftItem[] } {
  if (!input || typeof input !== "object") invalid("items are required");
  const body = input as { items?: unknown; atSeq?: unknown };
  const raw = Array.isArray(body.items) ? body.items : null;
  if (!raw || raw.length === 0) invalid("items are required");
  if (raw.length > MAX_DRAFT_ITEMS) invalid(`at most ${MAX_DRAFT_ITEMS} items are accepted`);
  const items: CalloutDraftItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") invalid("each item needs a kind and a quote");
    const { kind, quote } = entry as { kind?: unknown; quote?: unknown };
    const normalisedKind = typeof kind === "string" ? kind.trim().toLowerCase() : "";
    if (!CALLOUT_KINDS.includes(normalisedKind as CalloutKind)) invalid("unknown callout kind");
    const normalisedQuote = typeof quote === "string" ? quote.replace(/\s+/g, " ").trim() : "";
    if (!normalisedQuote) invalid("each item needs a quote");
    items.push({
      kind: normalisedKind as CalloutKind,
      quote: normalisedQuote.length <= MAX_DRAFT_QUOTE
        ? normalisedQuote
        : `${normalisedQuote.slice(0, MAX_DRAFT_QUOTE - 1)}…`,
    });
  }
  const atSeq = body.atSeq;
  if (atSeq !== undefined && (typeof atSeq !== "number" || !Number.isSafeInteger(atSeq) || atSeq < 0)) {
    invalid("atSeq must be a non-negative integer");
  }
  return atSeq === undefined ? { items } : { atSeq, items };
}

/** The latest completed turn as the model sees it: what the person asked, then
 *  what the agent answered. `atSeq` is 0 when the turn is not completed yet.
 *  The person's line is kept whole so the language rule has something to read. */
export function lastTurnTranscript(events: readonly SessionEvent[]): { atSeq: number; transcript: string } {
  const sources = latestTurnSources(events);
  const atSeq = sources.at(-1)?.seq ?? 0;
  if (!atSeq) return { atSeq: 0, transcript: "" };
  const lastUser = events.findLastIndex((event) => event.type === "user/message" && !event.ignorable);
  const asked = lastUser >= 0 ? (events[lastUser]!.data as { text?: unknown }).text : undefined;
  const userLine = typeof asked === "string" && asked.trim() ? `User: ${asked.trim()}` : "";
  const answers = sources.map((source) => `Assistant: ${source.text.trim()}`).join("\n\n");
  const budget = Math.max(MAX_TRANSCRIPT_CHARS - userLine.length, 2_000);
  const transcript = userLine ? `${userLine}\n\n${answers.slice(-budget)}` : answers.slice(-MAX_TRANSCRIPT_CHARS);
  return { atSeq, transcript };
}

/** What the message should do with one item. A step only the person can take is
 *  never handed to the agent as its work. */
const KIND_RULE: Record<CalloutKind, string> = {
  decision: "answer it with a recommended choice and a short reason",
  "failed-check": "ask the agent to fix the failure",
  unverified: "ask the agent to run or verify that check and report the result",
  risk: "ask for the safeguard, or say briefly that the risk is accepted",
  action: "this is the person's own step (their server, their machine, a manual action): say the person will do it, or ask the agent for the exact steps; do not ask the agent to do it",
  credential: "the person has to supply a credential or do a manual setup step: say the person will do it, or ask the agent for the exact steps; do not ask the agent to do it and never write the secret",
};

/** One sendable message covering every open item, in the user's own language. */
export function buildCalloutDraftPrompt(
  transcriptOfLastTurn: string,
  items: readonly CalloutDraftItem[],
): string {
  return [
    "Write ONE message the user could send to the coding agent that just answered.",
    "It must handle every item below and be ready to send exactly as written.",
    "",
    "What each item needs:",
    ...CALLOUT_KINDS.map((kind) => `- ${kind}: ${KIND_RULE[kind]}.`),
    "",
    "Rules:",
    "- Write in the language the user writes in; the turn below shows which.",
    "- Output only the message text: no preamble, no label, no explanation, no code fences.",
    "- Plain text only: write file paths, commands, variables and names without backticks, quotes or other Markdown marks.",
    "- With more than one item, use a numbered list in the order given, one line per item.",
    "- Be concise and concrete. Do not invent requirements, facts, decisions or preferences.",
    "- Never include a secret value, token, password or key; name the variable or the step instead.",
    "",
    "Items to handle:",
    ...items.map((item, index) => `${index + 1}. [${item.kind}] ${item.quote}`),
    "",
    "<turn>",
    transcriptOfLastTurn.trim(),
    "</turn>",
  ].join("\n");
}

/** Be forgiving of a model's adornments ("Draft:", fences, quotes) while
 *  keeping the result a message the person can send unedited. */
export function sanitizeCalloutDraftReply(raw: string): string {
  return sanitizeNextActionReply(raw, CALLOUT_DRAFT_OUTPUT_MAX_CHARS)
    .replace(/^(?:draft|reply|message)\s*:\s*/i, "")
    // The composer shows raw text: `STRIPE_API_KEY` reads as noise there.
    .replace(/`([^`\n]+)`/g, "$1")
    .trim();
}
