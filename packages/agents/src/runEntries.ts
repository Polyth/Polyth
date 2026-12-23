// What one run puts into the agent's standing conversation: the person's
// messages, and what came of them. Pure: the archive stores these lines, the
// book answers with them.
import type { AttachmentRef, JsonObject } from "@polyth/contracts";
import type { StandingRecord } from "@polyth/standing-chat/server";
import { plainLine } from "@polyth/session/search-text";
import type { AgentRunMessage, ScheduleRunRecord } from "./index.ts";
import { headlineFrom } from "./agentReport.ts";

export type RunOutcomeKind = "report" | "failed" | "quiet";

/** An entry without what only its own view needs, and what the line of a
 *  folded day may say of it. */
export interface RunLine {
  runId: string;
  id: string;
  kind: "you" | "letter" | RunOutcomeKind;
  at: number;
  /** The person's words. */
  text?: string;
  /** What a search reads. */
  words?: string;
  /** What made this time different, and by how much. */
  gist?: string;
  weight: number;
}

const plain = (text: string | undefined): string => (text?.trim() ? plainLine(text, Number.MAX_SAFE_INTEGER) : "");

/** What a run came to; null while it is under way. A wake with nothing to tell
 *  is quiet, but the person's own message always gets an answer. */
export function runKind(run: ScheduleRunRecord): RunOutcomeKind | null {
  if (run.status === "running") return null;
  if (run.status === "failed" || run.status === "unknown" || run.stopped) return "failed";
  const asked = Boolean(run.input || run.attachments?.length);
  if (run.status === "skipped") return asked ? "failed" : "quiet";
  const silent = run.signal === "quiet" || (!run.signal && !run.headline && !run.summary?.trim());
  return silent && !asked && !run.closing ? "quiet" : "report";
}

const messagesOf = (run: ScheduleRunRecord): readonly AgentRunMessage[] => run.messages ?? (run.input || run.attachments?.length
  ? [{ text: run.input ?? "", at: run.startedAt, ...(run.attachments?.length ? { files: run.attachments.length } : {}) }]
  : []);

/** Only what the page shows as words: never the charter, a tool's output,
 *  tokens, an error with its paths or the text of an event. */
function wordsOf(run: ScheduleRunRecord): string {
  return [
    run.headline, plain(run.summary),
    ...(run.needs ?? []).flatMap((need) => [need.text, need.detail, need.url]),
    ...(run.artifacts ?? []).flatMap((artifact) => [artifact.title, artifact.ref]),
    run.feedback?.note,
  ].map((part) => part?.trim()).filter(Boolean).join(" ");
}

/** A decision to make outranks a file, a file outranks words, many outrank few. */
function tellingOf(run: ScheduleRunRecord): Pick<RunLine, "gist" | "weight"> {
  const gist = run.headline?.trim() || (run.summary ? headlineFrom(run.summary) : "");
  if (!gist) return { weight: 0 };
  const rank = run.needs?.some((need) => need.kind !== undefined) ? 3 : run.artifacts?.length ? 2 : 1;
  return { gist, weight: rank * 1_000_000 + Math.min(plain(run.summary).length, 999_999) };
}

export function runLines(run: ScheduleRunRecord): RunLine[] {
  const messages = messagesOf(run);
  const kind = runKind(run);
  return [
    ...messages.map((message, index): RunLine => ({
      runId: run.runId,
      // Several said at one moment keep their order: entries are sorted by time, then by id.
      id: `${run.runId}:you${index ? `:${String(index + 1).padStart(2, "0")}` : ""}`,
      kind: "you",
      at: Math.min(message.at, run.startedAt),
      ...(message.text ? { text: message.shown ?? message.text } : {}),
      weight: 0,
    })),
    // While it works the page draws them from the run itself.
    ...(kind ? run.letters ?? [] : []).map((letter): RunLine => ({
      runId: run.runId, id: `${run.runId}:letter:${letter.id}`, kind: "letter", at: Math.max(letter.at, run.startedAt), words: [letter.subject, ...letter.to].filter(Boolean).join(" "), weight: 0,
    })),
    ...(kind ? [{
      runId: run.runId,
      id: `${run.runId}:${kind}`,
      kind,
      // It is news from the moment it was there to read, and it follows what it answers.
      at: Math.max(run.finishedAt ?? run.startedAt, run.startedAt + (messages.length ? 1 : 0)),
      words: wordsOf(run),
      ...(kind === "report" ? tellingOf(run) : { weight: 0 }),
    }] : []),
  ];
}

/** The entries of a run with everything their views need. */
export function runRecords(run: ScheduleRunRecord): StandingRecord[] {
  const messages = messagesOf(run);
  let taken = 0;
  return runLines(run).map(({ id, kind, at, text, words }, index): StandingRecord => {
    const entry = { id, kind, at, ...(text ? { text } : {}), ...(words ? { words } : {}) };
    if (kind === "report" || kind === "failed") return { ...entry, data: run as unknown as JsonObject };
    if (kind === "letter") {
      const letter = run.letters!.find((one) => id.endsWith(`:letter:${one.id}`))!;
      return { ...entry, data: { runId: run.runId, letter: letter as unknown as JsonObject } };
    }
    if (kind === "quiet") {
      return {
        ...entry,
        data: { runId: run.runId, startedAt: run.startedAt, endedAt: run.finishedAt ?? run.startedAt, ...(run.trigger ? { trigger: run.trigger } : {}) },
      };
    }
    const message = messages[index]!;
    const files = (run.attachments ?? []).slice(taken, taken += message.files ?? 0);
    return {
      ...entry,
      ...(message.id ? { clientId: message.id } : {}),
      ...(files.length ? { attachments: files.map((file, at): AttachmentRef => ({ id: `${id}:${at}`, ...file })) } : {}),
      data: { runId: run.runId },
    };
  });
}
