// What the agent's own entries need to know about the page around them: who
// the agent is, what it is doing, and how a rating, a request, a waiting message
// or a conversation is acted on. Kept apart so the pieces stay presentational.
import { createContext, useContext } from "react";
import type { AgentRunArtifactDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { NeedAnswer, OpenNeed } from "../src/agentReport.ts";
import type { AgentLive } from "./agentLive.ts";
import type { SegmentBreak } from "./agentThreads.ts";

export interface FeedbackView {
  verdict: "up" | "down";
  note?: string;
  at: number;
  delivered?: boolean;
}

export const needKey = (need: Pick<OpenNeed, "runId" | "index">): string => `need-${need.runId}-${need.index}`;

/** A letter the next words are about: they go to it and are not said in the conversation. */
export interface LetterAim {
  letter: string;
  sessionId: string;
  requestId: string;
  invite: boolean;
  /** The request that has been asked to be rewritten: the words are on their way. */
  asked?: string;
}

export interface AgentPageValue {
  agent: ScheduleTaskDto;
  host?: WebPackageHost;
  live: AgentLive;
  /** The break in the talk that stands before this entry, if one does. */
  breakBefore(entryId: string): SegmentBreak | undefined;
  /** The run whose line stays in sight: the last thing the agent said. */
  last: string | null;
  /** What the page would do now, by its key: the only outline in the accent. */
  main: string | null;
  feedbackOf(run: ScheduleRunDto): FeedbackView | undefined;
  /** The run whose "not useful" question is open, if any. */
  ask: string | null;
  setAsk(runId: string | null): void;
  rate(runId: string, verdict: "up" | "down" | null, note?: string, at?: number): Promise<void>;
  /** A press on a thumb: gives the verdict, takes it back, or opens the question. */
  thumb(run: ScheduleRunDto, verdict: "up" | "down", at?: number): void;
  openSession(sessionId: string): void;
  /** A press on a file: a look at it on a phone, the project's viewer elsewhere. */
  pressFile(artifact: AgentRunArtifactDto, run: ScheduleRunDto, from: HTMLElement): void;
  /** In the project's viewer. */
  openFile(artifact: AgentRunArtifactDto, run: ScheduleRunDto): void;
  /** What it says and what the run changed in it, without leaving the page. */
  showFile(artifact: AgentRunArtifactDto, run: ScheduleRunDto, from: HTMLElement): void;
  /** Put away what lies over the conversation: the word is the person's. */
  toTalk(): void;
  /** What still waits for the person, newest first. */
  needs: readonly OpenNeed[];
  /** Requests whose answer is on its way: the id of the words that carry it. */
  answering: ReadonlyMap<string, string>;
  /** Tell the agent: `shown` is what was pressed or said. Rejects when it did not arrive. */
  answerNeed(need: OpenNeed, answer: NeedAnswer | "said", shown: string, id: string): Promise<unknown>;
  /** Done by the person themselves: nobody is told, it is closed. */
  finishNeed(need: OpenNeed): Promise<void>;
  reopenNeed(need: OpenNeed): Promise<void>;
  /** Live requests answered in this visit, and with what. */
  answered: ReadonlyMap<string, string>;
  setAnswered(requestId: string, words: string | null): void;
  /** The waiting message being changed. */
  editing: string | null;
  setEditing(id: string | null): void;
  /** Change or take back a waiting message; "read" when it was too late. */
  changeQueued(id: string, text: string | null): Promise<"done" | "read">;
  sendQueued(): Promise<void>;
  aim: LetterAim | null;
  setAim(aim: LetterAim | null): void;
  review(action: "trust-current" | "run-once" | "reject"): void;
}

const AgentPageContext = createContext<AgentPageValue | null>(null);

export const AgentPageProvider = AgentPageContext.Provider;

export function useAgentPage(): AgentPageValue {
  const value = useContext(AgentPageContext);
  if (!value) throw new Error("agent entries stand only on an agent's page");
  return value;
}
