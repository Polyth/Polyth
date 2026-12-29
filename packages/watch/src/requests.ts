// What a chat waits on, as the watch may show and answer it. The rule for an
// approval lives here once: the page that showed a request and the route that
// takes the answer read it the same way.
import { createHash } from "node:crypto";
import type { JsonObject, QuestionItem, SessionEvent } from "@polyth/contracts";
import { foldPermissionHold, type PermissionHold } from "@polyth/session/permission-hold";
import { answersForSubmit, answerValid, normalizeQuestions, type AnswerMap } from "@polyth/session/questions";
import { clip, cut, watchError, type WatchElsewhere, type WatchQuestion, type WatchRequest } from "./model.ts";

const TITLE_CHARS = 120;
/** A person allows only what the watch shows whole. */
export const DETAIL_CHARS = 1500;
const PROMPT_CHARS = 800;
const LABEL_CHARS = 200;
const HINT_CHARS = 300;
const VALUE_CHARS = 400;
const QUESTIONS_MAX = 10;
const OPTIONS_MAX = 16;
const ANSWER_CHARS = 4000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : []);

const digest = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

export const questionItems = (data: Record<string, unknown>): QuestionItem[] =>
  normalizeQuestions((Array.isArray(data.questions) ? data.questions : []).filter((item): item is JsonObject => record(item) !== undefined),
    (number) => `Question ${number}`);

function permission(chatId: string, id: string, at: number, data: Record<string, unknown>): WatchRequest | undefined {
  const preview = record(data.preview);
  const title = str(preview?.title) || str(data.tool) || str(data.permission);
  if (!title) return undefined;
  const shown = strings(preview?.lines);
  const detail = (shown.length ? shown : strings(data.patterns)).join("\n");
  const risk = preview?.risk === "low" || preview?.risk === "medium" || preview?.risk === "high" ? preview.risk : undefined;
  const reasons = strings(preview?.reasons).slice(0, 8);
  const scopes = strings(data.allowedScopes);
  const elsewhere: WatchElsewhere | undefined = record(data.outgoing) ? "outgoing"
    : scopes.length && !scopes.includes("once") ? "scope"
      : detail.length > DETAIL_CHARS || title.length > TITLE_CHARS * 4 ? "long" : undefined;
  const allow = elsewhere ? undefined : risk === "high" || data.manual === true ? "confirm" as const : "tap" as const;
  return {
    id, kind: "permission", chatId, at,
    title: clip(title, TITLE_CHARS),
    ...(detail || title.length > TITLE_CHARS ? { detail: clip(title.length > TITLE_CHARS ? `${title}\n${detail}`.trim() : detail, DETAIL_CHARS) } : {}),
    answerable: allow === "tap",
    ...(risk ? { risk } : {}),
    ...(reasons.length ? { reasons } : {}),
    ...(allow ? { allow, seen: digest(id, title, detail, reasons) } : {}),
    ...(elsewhere ? { elsewhere } : {}),
  };
}

function question(chatId: string, id: string, at: number, data: Record<string, unknown>): WatchRequest {
  const items = questionItems(data);
  const fits = items.length > 0 && items.length <= QUESTIONS_MAX && items.every((item) =>
    (item.options?.length ?? 0) <= OPTIONS_MAX && item.id.length <= VALUE_CHARS
    && (item.options ?? []).every((option) => option.value.length <= VALUE_CHARS));
  const questions = fits ? items.map((item): WatchQuestion => ({
    id: item.id,
    ...(item.title ? { title: clip(item.title, TITLE_CHARS) } : {}),
    text: clip(item.prompt, PROMPT_CHARS),
    kind: item.type,
    ...(item.options ? { options: item.options.map((option) => ({
      value: option.value, label: clip(option.label, LABEL_CHARS),
      ...(option.description ? { detail: clip(option.description, HINT_CHARS) } : {}),
    })) } : {}),
    required: item.required !== false,
    ...(item.allowOther ? { other: true as const } : {}),
  })) : undefined;
  return {
    id, kind: "question", chatId, at, title: clip(items[0]?.prompt ?? "A question", LABEL_CHARS), answerable: false,
    ...(questions ? { questions } : { elsewhere: "long" as const }),
  };
}

const secret = (chatId: string, id: string, at: number, data: Record<string, unknown>): WatchRequest => ({
  id, kind: "secret", chatId, at, title: clip(str(data.label) || str(data.handle) || "A credential", TITLE_CHARS),
  ...(str(data.purpose) ? { detail: clip(str(data.purpose), HINT_CHARS) } : {}),
  answerable: false, elsewhere: "secret",
});

/** What is open, with the event it was asked by (an answer is held against
 *  the event, never against what the watch was shown). */
export interface OpenRequest { request: WatchRequest; data: Record<string, unknown> }

/** Every request still open in these events, oldest first, as `kind:id`. A
 *  subagent's request copied into its parent is answered in the subagent's own
 *  chat. A call a person already let out (`permission/held`) waits for nobody. */
export function openRequests(chatId: string, events: readonly SessionEvent[]): Map<string, OpenRequest> {
  const open = new Map<string, OpenRequest>();
  const holds = new Map<string, PermissionHold>();
  for (const event of events) {
    const data = record(event.data) ?? {};
    const id = str(data.requestId);
    if (!id) continue;
    const kind = event.type.slice(0, event.type.indexOf("/"));
    const key = `${kind}:${id}`;
    const chat = str(data.sourceSessionId) || chatId;
    if (kind === "permission") {
      const hold = foldPermissionHold(holds.get(id), event);
      if (hold) holds.set(id, hold); else holds.delete(id);
    }
    switch (event.type) {
      case "permission/requested": {
        const request = permission(chat, id, event.time, data);
        if (request) open.set(key, { request, data });
        break;
      }
      case "question/asked": open.set(key, { request: question(chat, id, event.time, data), data }); break;
      case "secret/requested": open.set(key, { request: secret(chat, id, event.time, data), data }); break;
      case "permission/resolved": case "permission/expired":
      case "question/answered": case "question/expired":
      case "secret/resolved": case "secret/expired":
        open.delete(key);
        break;
    }
  }
  for (const id of holds.keys()) open.delete(`permission:${id}`);
  return open;
}

/** Whether `Allow` may be taken for this request as the watch was shown it:
 *  a risky or person-only one only with the proof of what was on the screen. */
export function mayAllow(request: WatchRequest | undefined, seen: unknown): boolean {
  if (!request?.allow) return false;
  if (seen !== undefined) return seen === request.seen;
  return request.allow === "tap";
}

/** A person's answers held against the questions that are open: known ids,
 *  offered options, own words only where they are welcome, nothing missing. */
export function checkedAnswers(items: readonly QuestionItem[], raw: unknown): JsonObject {
  const given = record(raw);
  if (!given || Object.keys(given).some((id) => !items.some((item) => item.id === id))) throw watchError("invalid");
  const answers: AnswerMap = {};
  for (const item of items) {
    const answer = given[item.id];
    if (answer === undefined) continue;
    const values = Array.isArray(answer) ? answer : [answer];
    if (Array.isArray(answer) !== (item.type === "multi")) throw watchError("invalid");
    if (!values.every((value): value is string => typeof value === "string" && cut(value, ANSWER_CHARS) === value)) throw watchError("invalid");
    const own = values.filter((value) => !item.options?.some((option) => option.value === value));
    if (own.length > (item.type === "text" || item.allowOther ? 1 : 0)) throw watchError("invalid");
    answers[item.id] = Array.isArray(answer) ? [...new Set(values)] : values[0]!;
  }
  if (!items.every((item) => answerValid(item, answers[item.id]))) throw watchError("invalid");
  return answersForSubmit(answers) as unknown as JsonObject;
}
