// A chat as a page that tells of it in its own words needs it: its log, read
// while the page shows it, and its question where a form is the only answer.
import QuestionPrompt from "../../../apps/web/src/components/QuestionCards.tsx";
import { useBackgroundSessionFeed, type BackgroundFeedState } from "../../../apps/web/src/backgroundSessionFeed.ts";
import { normalizeQuestions } from "../../../apps/web/src/questionSerializers.ts";
import type { RenderModel } from "../../../apps/web/src/reduce.ts";
import { useSessionModel, useStore } from "../../../apps/web/src/store.ts";
import { quickQuestion } from "./matters/ask.ts";
import type { StandingQuestion } from "./talk.ts";

export function useChatLog(sessionId: string | null): { feed: BackgroundFeedState; model: RenderModel } {
  const session = useStore((state) => state.sessions.find(({ id }) => id === sessionId));
  const feed = useBackgroundSessionFeed(sessionId, session);
  return { feed, model: useSessionModel(sessionId) };
}

/** What a press can answer; null when the question takes a form. */
export const quickAsk = ({ questions }: StandingQuestion) => quickQuestion(normalizeQuestions(questions));

export function StandingForm({ question, sessionId }: { question: StandingQuestion; sessionId: string }) {
  return <QuestionPrompt m={question} sessionId={sessionId} />;
}
