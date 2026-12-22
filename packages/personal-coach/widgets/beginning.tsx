// The beginning of the coach's conversation: getting to know one another, and
// the plan while it is made and offered. The questions themselves are ordinary
// lines of the stream (`talkApi.ts`).
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { StandingKinds, StandingStream } from "@polyth/standing-chat/widgets";
import { useEffect, useSyncExternalStore } from "react";
import { PlanEntry } from "./beginning/PlanEntry.tsx";
import type { CoachEntry } from "./coachScope.ts";
import { localTimeZone } from "./coachTime.ts";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";
import type { CoachLineData } from "./talkApi.ts";

export interface Beginning {
  /** The first plan is not agreed yet: no other views, no menu of the day, no offers. */
  active: boolean;
  /** The line under the name while it lasts. */
  status?: string;
  /** What the coach does if it is at work now, in place of what the model's turn tells of itself: shown only while it works. */
  doing?: string;
}

/** Kinds that only the beginning has. The name is read when it is shown: it is in the reader's language. */
export const beginningKinds: StandingKinds = {
  plan: { view: PlanEntry, get name() { return t("coach.beginning.kicker"); }, stands: "turn" },
};

/** Beginnings under way or made, by conversation: neither a second mount nor a second render asks twice. */
const begun = new WeakMap<StandingStream, { onboarding: string; today: string; done: Promise<unknown> }>();

/** The plan was promised, and nothing has been said since. */
function planPromised(entries: Iterable<readonly StandingEntryDto[]>): boolean {
  let last: StandingEntryDto | undefined;
  for (const day of entries) {
    for (const entry of day) if ((entry.kind === "them" || entry.kind === "you") && (!last || entry.at >= last.at)) last = entry;
  }
  return (last?.data as CoachLineData | undefined)?.step === "plan";
}

/** Starts the conversation when nothing has been said yet, and follows it until the plan is agreed. */
export function useBeginning({ entry, stream }: { entry: CoachEntry; stream: StandingStream }): Beginning {
  const { api, client } = entry;
  const { home } = useCoach(client);
  const { phase, entries, today } = useSyncExternalStore(stream.subscribe, stream.getState, stream.getState);
  const onboarding = home?.profile.onboardingState;
  const active = onboarding !== undefined && onboarding !== "complete";
  const ready = phase === "ready";

  useEffect(() => {
    if (!active) { if (onboarding === "complete") begun.delete(stream); return; }
    // `new` again after everything was forgotten: it begins anew.
    const before = begun.get(stream);
    // On a new day the question that waits is asked again: a past day has no answers to press.
    if (before && before.today === today && (onboarding !== "new" || before.onboarding === "new")) { before.onboarding = onboarding; return; }
    if (!ready) return;
    const now = { onboarding, today, done: api.talk.begin(localTimeZone()).then(() => Promise.all([stream.refresh(), client.refresh()])) };
    begun.set(stream, now);
    // Not begun: the next reading of the day, or the next visit, tries again.
    now.done.catch(() => { if (begun.get(stream) === now) begun.delete(stream); });
  }, [api, client, stream, ready, active, onboarding, today, home]);

  // The plan is made in a chat that may have been opened only for it.
  const promised = active && planPromised(entries.values());
  useEffect(() => {
    if (promised) void api.thread?.().then(({ sessionId }) => { if (sessionId) client.noteThread(sessionId); }, () => undefined);
  }, [api, client, promised]);

  if (!active) return { active: false };
  return { active: true, status: t("coach.beginning.status.meet"), ...(promised ? { doing: t("coach.beginning.doing") } : {}) };
}
