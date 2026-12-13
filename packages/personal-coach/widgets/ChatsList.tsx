import type { CoachConversationDto } from "./api.ts";
import type { CoachClient } from "./client.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import { conversationTitle, formatClockTime } from "./dayFeed.ts";
import { MessageGlyph, PlusGlyph } from "./glyphs.tsx";
import type { CoachUi } from "./parts.tsx";
import { t } from "./strings.ts";

function when(epoch: number, timeZone: string, today: string): string {
  try {
    if (coachLocalDateKey(epoch, timeZone) === today) return formatClockTime(epoch, timeZone);
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone }).format(epoch);
  } catch { return ""; }
}

/** The Coach's chats, newest first. Titles and previews are text, never markup. */
export function ChatsList({ client, ui, conversations, loaded, today, timeZone, onOpened }: {
  client: CoachClient;
  ui: CoachUi;
  conversations: readonly CoachConversationDto[];
  loaded: boolean;
  today: string;
  timeZone: string;
  onOpened(): void;
}) {
  const { Spinner } = ui;
  const labels = { today: t("coach.day.todayTitle"), yesterday: t("coach.day.yesterday") };
  return <div className="coach-day">
    <h3 className="coach-day-cap">{t("coach.day.conversations")}</h3>
    {conversations.map((conversation) => (
      <div key={conversation.sessionId} className="coach-day-row">
        <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph"><MessageGlyph size={14} /></span></span>
        <button type="button" className="coach-day-main" onClick={() => { void client.openChat(conversation.sessionId); }}>
          <span className="coach-day-title">
            {conversationTitle(conversation, today, labels)}
            {conversation.busy && (Spinner ? <Spinner size="sm" className="coach-day-busy" /> : <span className="coach-whisper-mark" aria-hidden="true" />)}
          </span>
          {conversation.preview && <span className="coach-day-meta coach-day-ell">{conversation.preview}</span>}
        </button>
        <span className="coach-day-time">{when(conversation.updatedAt, timeZone, today)}</span>
      </div>
    ))}
    {loaded && conversations.length === 0 && <p className="coach-day-line">{t("coach.day.noConversations")}</p>}
    <button type="button" className="coach-day-row coach-day-add" onClick={() => { void client.openToday().then(onOpened); }}>
      <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph coach-day-ink"><PlusGlyph size={18} /></span></span>
      <span className="coach-day-title">{t("coach.day.newConversation")}</span>
    </button>
  </div>;
}
