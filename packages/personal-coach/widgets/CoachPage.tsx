import { IconButton, MenuIcon } from "../../../apps/web/src/components/ui/index.ts";
import { openPhoneNavigator } from "../../../apps/web/src/components/mobile/openPhoneLayer.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { useRef, useState } from "react";
import CoachWorkspace from "./CoachWorkspace.tsx";
import { RemindersForm, prefsOf, useReminders } from "./RemindersForm.tsx";
import { Sheet, mergeRefs, useNarrow } from "./CoachSheets.tsx";
import { CalendarsPanel } from "./CalendarsForm.tsx";
import type { CoachEntry } from "./coachScope.ts";
import type { CoachUi } from "./parts.tsx";
import { briefDay, longDay } from "./dayFeed.ts";
import { useCoach } from "./store.ts";
import { BellGlyph, BellOffGlyph, EllipsisGlyph } from "./glyphs.tsx";
import { t } from "./strings.ts";

/** The Coach project's own page, in place of Chat: the project's name as its
 * heading (and, on a phone, Chat's way back to the navigator), then the Coach
 * view. It keeps clear of the launcher strip through the page lane. The name
 * comes with the Coach home, and the navigator label from the host's locale
 * (`navigatorLabel`), so only the navigator button itself reaches into the shell. */
export default function CoachPage({ entry, ui, friendlyError, openSettings, openProvider, navigatorLabel, projectHome }: {
  entry: CoachEntry;
  ui: CoachUi;
  friendlyError(action: string, cause: unknown): string;
  openSettings(): void;
  /** Opens a calendar provider's own settings (its source id is its package id). */
  openProvider?(sourceId: string): void;
  navigatorLabel: string;
  /** The shell keeps its own navigation over a project's home page. */
  projectHome: boolean;
}) {
  const phone = useShellMode() === "phone";
  const home = useCoach(entry.client).home;
  const name = home?.projectName;
  const { Menu, IconButton: MoreButton } = ui;
  // A phone's shell islands take both ends of the first row, so `⋯` rides the word row.
  const onWordRow = phone && projectHome;
  const root = useRef<HTMLDivElement | null>(null);
  const actions = useRef<HTMLSpanElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [sheet, setSheet] = useState<"reminders" | "calendars" | null>(null);
  const [calendarsRevision, setCalendarsRevision] = useState(0);
  const narrow = useNarrow(root, 360);
  const complete = home?.profile.onboardingState === "complete";
  const reminders = useReminders(entry.api, friendlyError, complete);
  const bellOn = prefsOf(reminders.data).enabled;
  const bellLabel = bellOn ? t("coach.reminders.bell") : t("coach.reminders.bellOff");
  const entries = [
    { id: "calendars", label: t("coach.calendars.title"), onSelect: () => setSheet("calendars") },
    ...(narrow && complete ? [{ id: "reminders", label: t("coach.reminders.title"), onSelect: () => setSheet("reminders") }] : []),
    { id: "settings", label: t("coach.workspace.settings"), onSelect: openSettings },
  ];
  const more = <Menu
    label={t("coach.day.moreOptions")}
    align="end"
    phonePresentation="popover"
    entries={entries}
  >
    {(trigger) => <MoreButton {...trigger} ref={mergeRefs(trigger.ref, moreRef)} icon={EllipsisGlyph} size="lg" variant="ghost" className="coach-page-more" label={t("coach.day.moreOptions")} />}
  </Menu>;
  const bell = <Sheet
    ui={ui}
    title={t("coach.reminders.title")}
    open={sheet === "reminders"}
    onOpenChange={(open) => { setSheet(open ? "reminders" : null); if (open) reminders.reload(); }}
    anchorRef={actions}
    returnFocusRef={moreRef}
    trigger={complete && !narrow ? (trigger) => <MoreButton {...trigger} icon={bellOn ? BellGlyph : BellOffGlyph} size="lg" variant="ghost" className="coach-page-bell" label={bellLabel} /> : undefined}
  >
    <RemindersForm state={reminders} ui={ui} projectName={name} />
  </Sheet>;
  const calendarsSheet = <Sheet
    ui={ui}
    title={t("coach.calendars.title")}
    open={sheet === "calendars"}
    onOpenChange={(open) => { setSheet(open ? "calendars" : null); }}
    anchorRef={actions}
    returnFocusRef={moreRef}
  >
    <CalendarsPanel
      api={entry.api}
      ui={ui}
      friendlyError={friendlyError}
      day={home?.date}
      onSaved={() => { setCalendarsRevision((n) => n + 1); void entry.client.refresh(); }}
      {...(openProvider ? { openProvider } : {})}
    />
  </Sheet>;
  const trailing = <span className="coach-page-actions" ref={actions}>{bell}{calendarsSheet}{more}</span>;
  return <div className="personal-coach-root coach-page" ref={root}>
    <header className="coach-page-bar">
      <div className="coach-page-bar-inner">
        {phone && !projectHome && <IconButton
          icon={MenuIcon}
          size="lg"
          variant="ghost"
          className="coach-page-nav"
          label={navigatorLabel}
          onClick={openPhoneNavigator}
        />}
        <div className="coach-page-titles">
          <h1 className="coach-page-title">{name || t("coach.workspace.title")}</h1>
          {home && <p className="coach-page-sub">
            <span className="coach-page-sub-long">{longDay(home.date)}</span>
            <span className="coach-page-sub-short">{briefDay(home.date)}</span>
          </p>}
        </div>
        {!onWordRow && trailing}
      </div>
    </header>
    <div className="coach-page-body">
      <CoachWorkspace api={entry.api} client={entry.client} ui={ui} friendlyError={friendlyError} openSettings={openSettings} calendarsRevision={calendarsRevision} openSheet={(which) => { setSheet(which); if (which === "reminders") reminders.reload(); }} {...(onWordRow ? { wordRowTrailing: trailing } : {})} />
    </div>
  </div>;
}
