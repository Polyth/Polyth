// The letters and invitations a run asked to let out, as its record keeps
// them: whom, about what and what became of them, never what they say. Built
// from the session's events; the details come from the waiting call itself.
import type { JsonObject, PermissionInputDto, SessionEvent } from "@polyth/contracts";
import { isSent } from "@polyth/standing-chat";

export interface AgentRunLetter {
  /** The request it was first asked by: it stays one letter however often it is rewritten. */
  id: string;
  /** The request it stands behind now. */
  request: string;
  tool: string;
  to: string[];
  /** How many more people it goes to than `to` names. */
  others?: number;
  subject: string;
  /** `leaving`: let out, and its end was not seen. */
  state: "asked" | "rewriting" | "leaving" | "sent" | "failed" | "dropped";
  at: number;
  /** When it was sent, or turned down. */
  done?: number;
}

const LETTERS_KEPT = 20;
const NAMES_KEPT = 5;
const MORE_TOOLS = "polyth_more_tools";

const line = (value: unknown, max: number): string => {
  const flat = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};
const names = (value: unknown): string[] => (Array.isArray(value) ? value : [value])
  .map((one) => line(one && typeof one === "object" ? (one as { email?: unknown }).email : one, 120)).filter(Boolean);
const object = (value: unknown): JsonObject => (value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {});

/** Whom it goes to and what it is called, as the waiting call shows them. */
export function letterFacts({ input, about }: Pick<PermissionInputDto, "input" | "about">): Pick<AgentRunLetter, "to" | "others" | "subject"> {
  const read = about && !("failed" in about) ? about : {};
  const event = object(input.event ?? input.patch);
  const all = [read.to, input.to, event.attendees, read.event?.guests].map(names).find((list) => list.length) ?? [];
  return {
    to: all.slice(0, NAMES_KEPT),
    ...(all.length > NAMES_KEPT ? { others: all.length - NAMES_KEPT } : {}),
    subject: [read.subject, input.subject, event.summary, read.event?.title].map((value) => line(value, 200)).find(Boolean) ?? "",
  };
}

export function createRunLetters(opts: {
  /** What an earlier observer of the same run already knew. */
  known?: readonly AgentRunLetter[];
  read(requestId: string): Promise<Pick<PermissionInputDto, "input" | "about"> | undefined>;
  changed(letters: AgentRunLetter[]): void;
}): { note(event: SessionEvent): void } {
  const known = new Map((opts.known ?? []).map((letter) => [letter.request, letter]));
  let letters: AgentRunLetter[] = [];
  /** Answered calls whose end has not come yet, in the order they were answered. */
  let ending: Array<{ id: string; tool: string }> = [];
  const put = (id: string, patch: Partial<AgentRunLetter>): void => {
    if (!letters.some((letter) => letter.id === id)) return;
    letters = letters.map((letter) => (letter.id === id ? { ...letter, ...patch } : letter));
    opts.changed(letters);
  };
  const read = (letter: AgentRunLetter): void => {
    void opts.read(letter.request).then((shown) => {
      // Rewritten meanwhile: another read tells of the new one.
      if (!shown || letters.find(({ id }) => id === letter.id)?.request !== letter.request) return;
      const facts = letterFacts(shown);
      put(letter.id, { to: facts.to, others: facts.others, subject: facts.subject });
    }).catch(() => undefined);
  };
  return {
    note(event) {
      const data = (event.data ?? {}) as JsonObject;
      const requestId = typeof data.requestId === "string" ? data.requestId : "";
      const letter = letters.find(({ request }) => request === requestId);
      const at = event.time;
      if (event.type === "permission/requested") {
        const tool = typeof data.tool === "string" ? data.tool : "";
        if (!requestId || !data.outgoing || typeof data.sourceSessionId === "string" || !isSent(tool)) return;
        const before = typeof data.revises === "string" ? letters.find(({ request }) => request === data.revises) : undefined;
        const seen = known.get(requestId);
        const facts: Pick<AgentRunLetter, "to" | "others" | "subject"> = seen ?? before ?? { to: [], subject: "" };
        const next: AgentRunLetter = {
          id: before?.id ?? requestId, request: requestId, tool, to: facts.to, ...(facts.others ? { others: facts.others } : {}), subject: facts.subject,
          state: "asked", at: before?.at ?? at,
        };
        letters = before ? letters.map((one) => (one === before ? next : one)) : [...letters, next].slice(-LETTERS_KEPT);
        opts.changed(letters);
        read(next);
      } else if (event.type === "permission/edited" && letter) read(letter);
      // Let out for its ten seconds, and back again when a person or the server takes it back.
      else if (event.type === "permission/held" && letter) put(letter.id, { state: "leaving" });
      else if (event.type === "permission/hold-cancelled" && letter) put(letter.id, { state: "asked" });
      else if (event.type === "permission/resolved" && letter) {
        ending.push({ id: letter.id, tool: letter.tool });
        put(letter.id, data.reply === "once" ? { state: "leaving", done: at }
          : typeof data.revise === "string" ? { state: "rewriting" } : { state: "dropped", done: at });
      } else if (event.type === "permission/expired" && letter) put(letter.id, { state: "dropped", done: at });
      else if ((event.type === "tool/result" || event.type === "tool/error") && typeof data.tool === "string") {
        const tool = data.tool;
        const ended = ending.find((one) => tool.endsWith(one.tool) || tool.endsWith(MORE_TOOLS));
        if (!ended) return;
        ending = ending.filter((one) => one !== ended);
        if (letters.find(({ id }) => id === ended.id)?.state === "leaving") put(ended.id, event.type === "tool/result" ? { state: "sent", done: at } : { state: "failed", done: at });
      } else if (event.type === "turn/stopped") {
        ending = [];
        for (const { id, state } of letters) if (state === "rewriting") put(id, { state: "dropped", done: at });
      }
    },
  };
}
