/** The words around automatic notices (`DeliveryMode` "notice"): an agent that
 *  finished, a wait that ended, a CI result. One that arrives while the chat
 *  works joins that turn; those no step could take run as one turn after it. */
import type { QueueItemDto } from "@polyth/contracts";

type Notice = Pick<QueueItemDto, "text" | "createdAt">;

const clock = (at: number): string => `${new Date(at).toISOString().slice(11, 19)} UTC`;

const NOTHING_NEW = "end this turn without writing anything: the user has nothing new to read.";

/** Whether a turn started by this message may end without a word. */
export const maySayNothing = (text: string): boolean => text.endsWith(NOTHING_NEW);

/** What the running turn reads between two of its steps. */
export const joiningNotices = (notices: readonly Notice[]): string => [
  "[polyth] This arrived while you were working. It joins your current turn and is not sent again: take it into account before you finish, or carry on if you have already dealt with it.",
  ...notices.map((notice) => notice.text),
].join("\n\n");

/** Claude Code shows its model only the start of hook text longer than this. */
const STEP_CHARS = 10_000;

/** The notices one step can take, oldest first. The others join a later step;
 *  one too long for any step runs as its own turn. */
export const fittingNotices = <T extends Notice>(notices: readonly T[]): T[] => {
  const fitting: T[] = [];
  for (const notice of notices) {
    if (joiningNotices([...fitting, notice]).length <= STEP_CHARS) fitting.push(notice);
  }
  return fitting;
};

/** The one message the notices that had to wait become. */
export const waitedNotices = (notices: readonly Notice[]): string => {
  if (notices.length === 1) {
    const { text, createdAt } = notices[0]!;
    return `${text}\n\nThis arrived at ${clock(createdAt)} and waited for your previous turn to end. If you already dealt with it there, ${NOTHING_NEW}`;
  }
  return [
    `[polyth] ${notices.length} notices waited for your previous turn to end, oldest first. Deal with all of them in this turn.`,
    ...notices.map((notice, index) => `${index + 1}. Arrived at ${clock(notice.createdAt)}\n${notice.text}`),
    `If you already dealt with all of them, ${NOTHING_NEW}`,
  ].join("\n\n");
};
