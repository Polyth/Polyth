// What the agent's own entries need to know about the page around them: who
// the agent is, what it is doing, and how a rating, a need or a conversation
// is acted on. Kept apart from the entries so the pieces stay presentational.
import { createContext, useContext } from "react";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { NeedAnswer, OpenNeed } from "../src/agentReport.ts";
import type { AgentLive } from "./agentLive.ts";

export interface FeedbackView {
  verdict: "up" | "down";
  note?: string;
  at: number;
  delivered?: boolean;
}

export interface NeedOutcome {
  key: string;
  need: OpenNeed;
  run?: ScheduleRunDto;
  state: "sending" | "sent" | "failed" | "declined" | "done";
  at?: number;
  answer?: NeedAnswer;
}

export interface AgentPageValue {
  agent: ScheduleTaskDto;
  host?: WebPackageHost;
  live: AgentLive;
  feedbackOf(run: ScheduleRunDto): FeedbackView | undefined;
  /** The run whose "not useful" question is open, if any. */
  ask: string | null;
  setAsk(runId: string | null): void;
  rate(runId: string, verdict: "up" | "down" | null, note?: string, at?: number): Promise<void>;
  continueIn(sessionId: string, label: string): void;
  openSession(sessionId: string): void;
  needs: OpenNeed[];
  needOutcomes: ReadonlyMap<string, NeedOutcome>;
  answerNeed(need: OpenNeed, answer: NeedAnswer | "done"): Promise<void>;
  retryNeed(need: OpenNeed): Promise<void>;
  undoNeed(outcome: NeedOutcome): Promise<void>;
  /** Redraw the page after a local fold so the canvas can settle its place. */
  touch(): void;
}

const AgentPageContext = createContext<AgentPageValue | null>(null);

export const AgentPageProvider = AgentPageContext.Provider;

export function useAgentPage(): AgentPageValue {
  const value = useContext(AgentPageContext);
  if (!value) throw new Error("agent entries stand only on an agent's page");
  return value;
}
