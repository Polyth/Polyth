import { createHash } from "node:crypto";
import type { Project, SaidMessage, SessionProjection } from "@polyth/contracts";
import { activeAt, chatRow } from "./chat.ts";
import type { AgentLike, AgentNeedLike, CoachGlanceLike } from "./companions.ts";
import { ANSWER_MAX_BYTES, clip, type WatchChatRow, type WatchRequest } from "./model.ts";

export const OVERVIEW_LIMIT = 30;
export const AGENTS_LIMIT = 24;
export const NEEDS_LIMIT = 8;
/** What a home card shows of a request; the page it opens has it whole. */
const CARD_CHARS = 280;

/** Something that waits for the person, whoever asks, newest-waiting first. */
export interface WatchNeed {
  key: string;
  from: "chat" | "agent" | "coach";
  /** Who asks: the chat's title, the agent's name, the coach. */
  name: string;
  at: number;
  chatId?: string;
  agentId?: string;
  request?: WatchRequest;
  need?: AgentNeedLike;
  card?: { id: string; title: string; body: string; actions: Array<{ id: string; title: string }> };
}

export type WatchAgentRow = Pick<AgentLike, "id" | "name" | "icon" | "color" | "phase" | "activity" | "since" | "unread" | "headline" | "at" | "nextWake"> & {
  /** How many things of this agent wait for the person. */
  asks: number;
};

export interface WatchCoachRow {
  name: string;
  sessionId?: string;
  ring: { done: number; total: number };
  /** The next open item of the day. */
  next?: { kind: "task" | "practice"; id: string; title: string; at?: number };
  cards: number;
}

/** What this device may do here, so the app offers nothing the server refuses. */
export interface WatchAbilities {
  message: boolean;
  create: boolean;
  respond: boolean;
  control: boolean;
  dictate: boolean;
}

export interface WatchOverview {
  server?: string;
  projects: Array<{ id: string; name: string }>;
  chats: WatchChatRow[];
  /** From the second watch app on (`v=2`). */
  now?: number;
  tag?: string;
  can?: WatchAbilities;
  needs?: WatchNeed[];
  agents?: WatchAgentRow[];
  coach?: WatchCoachRow;
}

/** A chat of the person's own list: not a subagent's, not archived, and not an
 *  agent's own run when the agents have their own place on the watch. */
export const listed = (session: SessionProjection, agentsShown: boolean): boolean =>
  (!session.parentId || session.forkOf !== undefined) && session.status !== "archived" && !session.archivedForMe
  && !(agentsShown && session.origin?.source === "agents");

/** The most recently active chats, and the projects they live in. `sessions`
 *  are already the caller's own Space's rows. */
export function buildOverview(sessions: readonly SessionProjection[], projects: readonly Project[], extra: Omit<WatchOverview, "projects" | "chats"> & {
  last?: ReadonlyMap<string, SaidMessage>;
} = {}): WatchOverview {
  const { last, ...rest } = extra;
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const answer: WatchOverview = {
    ...rest,
    projects: projects.filter((project) => !project.people).slice(0, OVERVIEW_LIMIT)
      .map((project) => ({ id: project.id, name: project.name })),
    chats: sessions
      .filter((session) => listed(session, rest.agents !== undefined))
      .sort((a, b) => activeAt(b) - activeAt(a))
      .slice(0, OVERVIEW_LIMIT)
      .map((session) => chatRow(session, names.get(session.projectId), last?.get(session.id))),
  };
  // Trim, never exceed: the oldest chats go first, then the last projects.
  while (Buffer.byteLength(JSON.stringify(answer)) > ANSWER_MAX_BYTES && (answer.chats.length || answer.projects.length)) {
    if (answer.chats.length) answer.chats.pop();
    else answer.projects.pop();
  }
  return answer;
}

export const agentRow = ({ id, name, icon, color, phase, activity, since, unread, headline, at, nextWake, waiting, needs }: AgentLike): WatchAgentRow => ({
  id, name, phase, unread, asks: waiting.length + needs.length,
  ...(icon ? { icon } : {}), ...(color ? { color } : {}), ...(activity ? { activity } : {}), ...(since ? { since } : {}),
  ...(headline ? { headline } : {}), ...(at ? { at } : {}), ...(nextWake ? { nextWake } : {}),
});

export function coachRow(day: CoachGlanceLike): WatchCoachRow {
  const next = day.today.find((item) => !item.done && !item.held);
  return {
    name: day.name, ring: day.ring,
    ...(day.sessionId ? { sessionId: day.sessionId } : {}),
    ...(next ? { next: { kind: next.kind, id: next.id, title: next.title, ...(next.at ? { at: next.at } : {}) } } : {}),
    cards: day.cards.filter((card) => card.actions.length && !card.answered).length,
  };
}

/** A request on a home card: its beginning, and no form or approval there
 *  unless the card shows all of it. */
export function cardRequest(request: WatchRequest): WatchRequest {
  if ((request.detail?.length ?? 0) <= CARD_CHARS) return request;
  const { allow: _allow, seen: _seen, ...rest } = request;
  return { ...rest, detail: clip(request.detail!, CARD_CHARS), answerable: false };
}

export const agentNeeds = (agent: AgentLike): WatchNeed[] => agent.needs
  .filter((need) => need.kind)
  .map((need) => ({
    key: `agent:${agent.id}:${need.runId}:${need.index}`, from: "agent", name: agent.name, agentId: agent.id, at: agent.at ?? 0,
    need: { ...need, text: clip(need.text, 600), ...(need.detail ? { detail: clip(need.detail, CARD_CHARS) } : {}) },
  }));

export const coachNeeds = (day: CoachGlanceLike): WatchNeed[] => day.cards
  .filter((card) => card.actions.length && !card.answered)
  .slice(0, 2)
  .map(({ id, title, body, at, actions }) => ({
    key: `coach:${id}`, from: "coach", name: day.name, at, card: { id, title, body: clip(body, CARD_CHARS), actions: actions.slice(0, 4) },
  }));

/** The same answer gives the same tag. */
export const tagOf = (answer: object): string =>
  createHash("sha256").update(JSON.stringify(answer)).digest("base64url").slice(0, 16);
