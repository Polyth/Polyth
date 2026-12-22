import type { CoachConversationDto } from "./api.ts";
import type { CoachClient } from "./client.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import { conversationTitle, formatClockTime } from "./dayFeed.ts";
import type { CoachUi } from "./parts.tsx";
import { t } from "./strings.ts";

function when(epoch: number, timeZone: string, today: string): string {
  try {
    if (coachLocalDateKey(epoch, timeZone) === today) return formatClockTime(epoch, timeZone);
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone }).format(epoch);
  } catch { return ""; }
}

/** The chats from before the one conversation, newest first. Titles and previews are text, never markup. */
export function ChatsList({ client, ui, conversations, loaded, today, timeZone }: {
  client: CoachClient;
  ui: CoachUi;
  conversations: readonly CoachConversationDto[];
  loaded: boolean;
  today: string;
  timeZone: string;
}) {
  const { Spinner } = ui;
  const labels = { today: t("coach.day.todayTitle"), yesterday: t("coach.day.yesterday") };
  if (!conversations.length) return <p className="coach-chats-none">{t(loaded ? "coach.day.noConversations" : "coach.stream.loading")}</p>;
  return (
    <ul className="coach-chats">
      {conversations.map((conversation) => (
        <li key={conversation.sessionId}>
          <button type="button" onClick={() => { void client.openChat(conversation.sessionId); }}>
            <b>{conversationTitle(conversation, today, labels)}{conversation.busy && Spinner && <Spinner size="sm" />}</b>
            <time>{when(conversation.updatedAt, timeZone, today)}</time>
            {conversation.preview && <span>{conversation.preview}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}
