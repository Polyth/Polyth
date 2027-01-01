// The agents and coach packages' services for a small screen, resolved lazily
// by key with local structural types: either package may be absent.
import type { SettingsAsk, SpaceContext } from "@polyth/contracts";
import { serverServiceKey } from "@polyth/plugins";

export interface AgentNeedLike {
  runId: string;
  index: number;
  text: string;
  kind?: "decision" | "question";
  options?: string[];
  many?: boolean;
  detail?: string;
}

export interface AgentLike {
  id: string;
  projectId: string;
  name: string;
  icon?: string;
  color?: string;
  description?: string;
  phase: string;
  activity?: string;
  since?: number;
  unread: number;
  headline?: string;
  at?: number;
  nextWake?: number;
  waiting: Array<{ kind: "permission" | "question" | "secret"; requestId: string; sessionId: string; title: string; since: number }>;
  needs: AgentNeedLike[];
}

export interface AgentFeedItemLike {
  runId: string;
  at: number;
  status: string;
  signal?: string;
  said: string[];
  headline?: string;
  text?: string;
  cut?: true;
  sessionId?: string;
  unread?: true;
  activity?: string;
  problem?: string;
  needs?: Array<AgentNeedLike & { done?: true }>;
}

/** `language` is for what the package says itself (why a run broke, the
 *  person's "yes" to a request), not for what an agent wrote. */
export interface AgentsCompanionLike {
  list(space: SpaceContext, opts?: { language?: string }): Promise<AgentLike[]>;
  page(space: SpaceContext, id: string, opts?: { limit?: number; before?: string; language?: string }): Promise<{
    agent: AgentLike; feed: AgentFeedItemLike[]; older: boolean; queued: Array<{ id: string; text: string }>;
  } | undefined>;
  say(space: SpaceContext, id: string, input: { text?: string; clientId: string }): Promise<void>;
  stop(space: SpaceContext, id: string): Promise<number>;
  setEnabled(space: SpaceContext, id: string, enabled: boolean): Promise<void>;
  settle(space: SpaceContext, id: string, input: {
    runId: string; index: number; answer?: "yes" | "no"; options?: string[]; text?: string; clientId: string; language?: string;
  }, /** Makes a change of Polyth an agent asked for, as the caller. */ allow: (change: SettingsAsk) => Promise<unknown>): Promise<void>;
  seen(space: SpaceContext, id: string): Promise<void>;
}

export interface CoachGlanceLike {
  projectId: string;
  name: string;
  sessionId?: string;
  date: string;
  ring: { done: number; total: number };
  today: Array<{ kind: "task" | "practice"; id: string; title: string; detail?: string; minutes?: number; at?: number; done: boolean; held?: true }>;
  overdue: number;
  cards: Array<{ id: string; title: string; body: string; at: number; actions: Array<{ id: string; title: string }>; answered?: string }>;
}

export interface CoachCompanionLike {
  glance(space: SpaceContext): Promise<CoachGlanceLike | undefined>;
  say(space: SpaceContext, input: { text: string; clientId: string; timeZone?: string }): Promise<{ sessionId: string; startError?: string }>;
  act(space: SpaceContext, input: { cardId: string; actionId: string }): Promise<{ status: "done" | "answered" | "stale"; message?: string }>;
  mark(space: SpaceContext, input: { kind: "task" | "practice"; id: string; done: boolean }): Promise<void>;
}

export const AGENTS = serverServiceKey<AgentsCompanionLike>("agents.companion");
export const COACH = serverServiceKey<CoachCompanionLike>("personal-coach.companion");
