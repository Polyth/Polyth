// Whose move a matter is. Pure: the server uses it to know when a matter came
// back to the person, the browser to draw it, so both always agree.
import type { SessionProjection } from "@polyth/contracts";
import type { StandingMatterDto } from "@polyth/contracts/standing";

/** `you` the person, `it` the matter, `theirs` other people, `time` a moment, `over` nobody. */
export type MatterTurn = "you" | "it" | "theirs" | "time" | "over";

export type MatterState =
  | "question" | "permission" | "failed" | "paused" | "result" | "late" | "after"
  | "working"
  | "waiting"
  | "planned" | "resumes" | "wakes" | "offline" | "unknown"
  | "closed" | "done" | "nothing";

export interface MatterMove {
  turn: MatterTurn;
  state: MatterState;
  /** The moment it goes on, when one is known. */
  at?: number;
}

export type MatterSession = Pick<SessionProjection, "status" | "attention" | "resume" | "paused" | "waits" | "lastTurnAt" | "nativeBackgroundTasks">;

export { isMatterPurpose, matterPurpose } from "@polyth/contracts/standing";

const BUSY: ReadonlySet<string> = new Set(["working", "reconciling", "epoch-pending", "unknown"]);

/** From the press until its chat is known; after this long it is not on its way any more. */
const BEGINS_MS = 10 * 60_000;
/** An agreed moment goes on for this long: the person may be running late, or is there right now. */
export const MOMENT_MS = 60 * 60_000;

/** `session` is absent while its chat has not been read yet. */
export function turnOf(
  matter: Pick<StandingMatterDto, "said" | "until" | "closedAt"> & Partial<Pick<StandingMatterDto, "at" | "spokeAt" | "line">>,
  session: MatterSession | undefined,
  { now, offline = false }: { now: number; offline?: boolean },
): MatterMove {
  // An open question is never lost, even in a matter that was put away.
  if (session?.attention?.permissions) return { turn: "you", state: "permission" };
  if (session && (session.attention?.questions || session.status === "waiting")) return { turn: "you", state: "question" };
  if (session && (BUSY.has(session.status) || session.nativeBackgroundTasks?.tasks?.length)) {
    return offline ? { turn: "time", state: "offline" } : { turn: "it", state: "working" };
  }
  // Put away, and not taken up again since.
  if (matter.closedAt !== undefined && matter.closedAt >= (session?.lastTurnAt ?? 0)) return { turn: "over", state: "closed" };
  if (session?.status === "archived") return { turn: "over", state: "closed" };
  if (session?.resume) return { turn: "time", state: "resumes", at: session.resume.resumeAt };
  if (session?.status === "failed") return { turn: "you", state: "failed" };
  if (session?.paused) return { turn: "you", state: "paused" };
  if (matter.said === "waiting") {
    // The day the answer was due has come: it is not silently over.
    if (matter.until !== undefined && matter.until <= now) return { turn: "you", state: "late", at: matter.until };
    return { turn: "theirs", state: "waiting", ...(matter.until !== undefined ? { at: matter.until } : {}) };
  }
  // It is agreed: nobody has to do anything until then, and afterwards only the person knows how it went.
  if (matter.said === "planned" && matter.until !== undefined) {
    return matter.until + MOMENT_MS <= now ? { turn: "you", state: "after", at: matter.until } : { turn: "time", state: "planned", at: matter.until };
  }
  if (session?.waits?.length) {
    const moments = session.waits.flatMap((wait) => (wait.deadline === undefined ? [] : [wait.deadline]));
    return { turn: "time", state: "wakes", ...(moments.length ? { at: Math.min(...moments) } : {}) };
  }
  if (matter.said === "done" || matter.said === "nothing") return { turn: "over", state: matter.said };
  if (!session) {
    // Just begun: it has said nothing yet, and what is not known is only its chat.
    const begins = matter.at !== undefined && matter.at === matter.spokeAt && !matter.line && !matter.said && now - matter.at < BEGINS_MS;
    return begins && !offline ? { turn: "it", state: "working" } : { turn: "time", state: begins ? "offline" : "unknown" };
  }
  // It was made and its first turn is on the way.
  if (session.lastTurnAt === undefined) return offline ? { turn: "time", state: "offline" } : { turn: "it", state: "working" };
  return { turn: "you", state: "result" };
}
