# Personal Coach

Durable goals, commitments, routines and check-ins for one person, in a **Coach
project**.

## Coach is a project template

The creation wizard offers `Coach` (`host.projectTemplates`, id
`personal-coach.coach`, `private`). A person may create several Coach projects
with any names. Each is private to its creator, has its **own** store, keeps its
chats in the project and opens on the Coach page (`personal-coach.home`) instead
of the new-chat screen. A project is a Coach project when the caller can read it
through `host.forSpace(space).projects` **and** its `composition.template` is
that id; nothing else is ever treated as one.

- Every route requires `projectId` (query parameter on GET/DELETE, body field
  otherwise; one helper, `src/projectScope.ts`). A missing, unknown, foreign or
  non-Coach project answers the same `not-found` / `Coach project not found`.
- Agent tools and the behavior instruction are registered per Coach project: at
  startup for every existing one, when the project is created (the template's
  `onProjectCreated` host hook, so a chat started from the navigator or another
  device already has them) and lazily on a route call. They resolve the store
  from the calling session's project and its owner. A project that no longer
  exists loses its registrations and timers (its store stays). The
  `package/context` state snapshot is injected only into chats created through
  Coach's own route; no host seam lets a package add context to other chats, so
  those rely on the behavior instruction and `coach_read_context`.
- The launcher, the workspace pane and the timeline cards act only inside a
  Coach project; the capability is `available()` only while one is open. The
  dashboard widgets show `Open a coach project to see this.` elsewhere.
- Coach moments (morning, evening, week) are per project and person, kept in the
  project's own store (`coach_moments`), and run on the package's timer: no Schedule
  task, no session, no model turn. Earlier versions kept them as Schedule tasks
  (`Coach · Daily check-in …`); they are moved once and removed (see *Task reminders*).

## The day page

The Coach page is one thread, not a dashboard: the project name, the date, a
`⋯` menu (`Earlier chats`, `Calendars`, `Reminders` when the page is narrower than
360 px, `Coach settings`), a bell, a word row (`Today  Path  Week`, a `nav` with
`aria-current`) and, under Today, the coach's last words (the whisper) with the
composer pinned at the bottom.

- **Path** (`widgets/PathScreen.tsx`, model in `pathModel.ts`, styles `path.css`) reads `GET /path[?goalId]`: the goal head («Goal · by <date>», the
  title, the big current number «of N unit» with the change since the first entry), an SVG chart (area and line, the dashed target, ¼ ½ ¾ guides,
  start/today/target-date labels, the projection as a dotted line to «≈ <date>») with a caption («At this pace — …», or «Not enough data for a
  forecast» and the other `projection.reason`s), `Log a result` (the existing `LogResult`), «Regularity · <month>» with the % and a 36 px Monday-first
  month heatmap (done filled, partial half, missed a faint ring with a dash, rest faint, future dimmed, today ringed, plus a legend and the best day),
  «Practices · this week» with seven ticks each (cadence, time and length come from `GET /routines`), and «Milestones» on a hairline thread with the
  next one emphasised. With more than one active goal that has a measure a switcher of goal chips appears (each asks the server for its own `goalId`);
  with none, only regularity, practices and the Plan show. Below it all comes the Plan as before (`PlanPage` tab variant: pending proposals first,
  goals, practices, editing; `All goals` opens the goals panel). Status is always a shape (fill, half, ring, dash), never colour or a border alone, so
  borderless mode keeps it (`borderlessShapes.test.ts` covers `path.css` and `week.css`).
  **Week** (`WeekTab.tsx`, `weekParts.tsx`, `week.css`) lists `GET /weeks`: the newest summary is the headline («Week 14–20 December · ready at HH:MM»,
  «4 of 5 days, +2 pages», one sentence) with `View`; earlier weeks are rows (title, `x of y · Δ`, seven dots, the first focus proposal as the focus
  line; each row reads `GET /weeks/:id` for the dots and the focus). With no summary yet it is the quiet empty line («The first summary arrives on
  Sunday at HH:MM», the weekly moment's own time from `GET /reminders`).
  **The story** (`WeekStory.tsx`) is a full-screen dialog over the Coach opened by `View` and by the `week:<weekId>` package intent (a plain `week`
  intent only shows the Week tab; `today` shows Today). One card per server card with segments on top: tap the right side or press →/the left side or
  ←, Esc, the X or a swipe down closes; slide transitions stop under reduced motion and low-resource. The last card lists the focus proposals with
  `Accept` (once: `POST /weeks/:id/accept`, then a line «Accepted: n»), `Change` (closes the story and opens Path, where the pending proposals are
  on top) and `Discuss with the coach` (`POST /weeks/:id/discuss`, then the conversation opens through `client.openChat`, as the other chat links do).
  There is no Review or Chats tab: pending suggestions stay on Today and Path, and
  `Earlier chats` (a `⋯` sheet, `ChatsList.tsx`) lists `GET /conversations`
  without the coach thread (`withoutThread`); `New conversation` opens today's.
- **Today** (`widgets/TodayFeed.tsx`, ordered by `widgets/dayFeed.ts`, which is
  pure) reads top to bottom: the **hero** (`CoachCard.tsx`: the day ring from
  `home.ring` with `done / due` and «today»; the coach mark, whose core breathes
  — off under reduced motion, Reduce animations and low resource — plus «Coach»;
  `home.phrase.text`, or the existing coach line when there is no phrase), the
  **goal line** (`GoalLine.tsx`: the first active goal with a measure, baseline →
  current / target, a bar with ¼ ½ ¾ ticks, a meta line «+change since the start ·
  distance to the next mark» computed from the measure; a tap opens Path), the
  **7-day strip** (`WeekStrip`: done fill, half fill, dashed outline for a miss,
  never red), the **thread** (`.coach-thread`, a hairline column: the coach's
  moments and outreach cards from `home.fromCoach` — the morning question with
  four options, the evening summary with its actions, the weekly note, after-skip
  and silence cards, all through `POST /outreach/:id/action` — then the
  **Next item**, `NextUpCard.tsx`: kicker, a title, steps as a dotted line, a local
  step checklist, `Start` when the item has steps or minutes (`Continue · step N
  of M` while a run of it is kept for today), `Easy · N min` (starts the easy
  run), `Done` (records the result and opens the finish screen), `Later` and a
  quiet `⋯` with the same menu the item's thread row gives, shared through
  `useRowActions` in `ThreadRow.tsx`; without steps or minutes `Done` is the
  filled button), pending suggestions as compact cards, then `From earlier days`,
  `Today · X of Y` (`X of Y` is `home.today.count`, never recomputed), timed
  tasks, routines and one-line calendar events together (ended events hidden),
  `Anytime`, `Add a task`, collapsed `Done` and `Upcoming`. The Next item is not
  repeated in the list. A container ≥ 720 px wide moves the goal line and the
  week strip into an aside (`TodayAside`: the goal as a figure with a small chart
  from `GET /path`, regularity % with the week strip, the next milestone; style in
  `today.css`). A failing or slow `GET /calendar-events` or `GET /path` never
  blocks or blanks the tasks.
  - The coach line (`coachLine`): `Today's focus: <title> at <time>.` (no time
    when untimed); yesterday `missed` in `home.week` appends `Yesterday slipped —
    let's not miss twice.`; all done and nothing planned have their own lines; a
    Low mood replaces the focus with the easy version (`Easy version` ticks it
    with `variant: "easy"` / routine `reason: "easy"`) or "the smallest step".
    No streak or guilt copy; a missed day is a dashed outline, never red, and
    status shapes never rely on `border` (borderless mode hides borders).
  - A person without the new fields (no week, steps, easy, measure) sees none of
    their shells.
- **Run view** (`RunView.tsx`, `FinishView.tsx`, pure state in `runModel.ts`,
  `run.css`). `Start` replaces the views and the composer dock inside the
  workspace with one step at a time: a timed step counts down (▶/❚❚, +30 s, a short
  signal and vibration at zero, the next timed step waits for ▶), a counted step
  shows its number and unit with rounds, an action step is one ✓. Space, ←/→ and
  Esc work on a keyboard. Timing comes from timestamps, so pause, a hidden tab and
  a reload stay exact (a timer keeps its start; any other clock is folded up to the
  last save). The run is kept in `localStorage`
  (`polyth.personal-coach.run.v1:<projectId>`) until the server has recorded it,
  and dropped when the day, the item or its steps change. ✕ asks whether to record
  a partial practice or continue later. Finishing sends `POST /results`; the finish
  screen («How did it go?») sends feel, note and the goal's number one by one with
  `PATCH` (`DELETE` undoes the mark) and shows the server's reply and offer, never
  a model call.
- **Intake and plan** (`IntakeFlow.tsx`, `PlanGate.tsx`, `PlanPage.tsx`,
  `planModel.ts`). `onboardingState: "new"` opens five questions (goal, starting
  point, time and days, obstacles, style). The goal step starts with six use-case
  tiles (health, fitness, learning, career, interests, a habit or a project): a
  pick saves `intake.area`, offers three example goals, and the starting-point
  examples and the pain chip follow it. Each Next saves with `PUT /intake` and
  a reload resumes at `intake.stage`; `Build my plan` calls `POST /intake/plan`.
  While `started` the page polls proposals and conversations: it shows the plan
  once pending proposals exist and the coach has stopped, or the coach's latest
  message with a reply box and `Open the conversation` when the chat is idle with
  none (or after 3 minutes). The onboarding plan lists the goal (measure `8 → 20`),
  practices (cadence days, time, minutes, expandable steps and easy version) and
  the rhythm that `Start the plan` sets; the button posts the displayed proposal
  ids once (`POST /plan/start`). A quiet `Set it up myself` keeps the older manual
  setup reachable. After onboarding the `Plan` tab shows pending suggestions,
  active goals with direction-aware progress and `Log a result`
  (`POST /goals/:id/measure`), practices, and `All goals` (the earlier list and
  detail, whose editor now edits a goal's measure).
- **Tick and undo.** The bead toggles in place and the count follows at once; the
  whisper slot says `Done: <title>  Undo` for 6 s, then the row moves to `Done`.
  Undo calls `POST /commitments/:id/reopen` with the task's previous pending
  reminder; a refused call restores the row and says so in the slot.
- **Task menu** (tap the row; a hover `⋯` on a pointer device): move (a task with a
  time keeps its local clock time on the new day: `plannedFor` and `dueAt`), remind
  (`PUT /commitments/:id/reminder`), edit, ask the coach, not doing it, open goal.
  The composer and every «ask the coach» action send to the one coach thread
  (`POST /session {thread:true, text, timeZone, clientId}`, one `clientId` per
  composed message, reused on a retry) and open the conversation sheet
  (`ConversationSheet.tsx`, below); there is no attach button. Setup (before the
  plan is made) keeps its own `resume` flow.
- **Conversation sheet.** A layer over the Coach page: grab handle, header (coach
  mark, `Coach`, «one conversation, since <day>», close chevron) and the host's
  `conversation.View` on the thread session, with `send` set to the package route so
  the hidden state is attached. A phone gets it full height (swipe down or the
  chevron closes; so does Escape); a container ≥ 720 px gets a side sheet. The
  composer's floating-pill look comes from styling the View's wrapper
  (`className`) and its last child only. A host without `conversation.View` has no
  sheet: the thread opens with `conversation.openSession` instead.
- **Side pane.** The registered `personal-coach` surface renders the same Today
  list (`variant="side"`): no word row, whisper or composer. Layout follows the
  container width: below 320 px of container (about a 360 px phone) the start
  time becomes the first meta item.
- **Reminders sheet** (`widgets/RemindersForm.tsx`, one form shared by the sheet
  and the Coach settings item; bell in the header, or at the end of the word row
  on a phone). An intro line, a master card (switch), then two labelled groups:
  *Notices · fixed text* (`Before a task`, `Before a practice` with `practiceLeadMinutes`)
  and *Coach moments* (`Morning plan`, `Evening wrap-up`, `Weekly review`: each a time, the
  weekday for the weekly one, a switch and a preview of the notice it sends; fixed text from
  the person's records, no chat, no model, no Schedule), then `Quiet hours` (it delays task notices only; practices ignore it).
  A row is `[icon] [title + line] [value] [switch]`: the first three are one button
  (`aria-expanded`) that opens one line of chips or time inputs plus a notification
  preview; the switch is its sibling. Chips never wrap: the line scrolls sideways,
  opens with its checked chip in view (the line's own `scrollLeft`, never
  `scrollIntoView`, which would move the sheet) and fades, alpha mask only, at an
  end that hides more chips. With the master switch off, rows and their switches
  dim but stay operable.
  A lead row's switch saves `null` and, on, restores the last value the form saw
  (else 10 min); quiet hours restores the last hours (else 22:00-07:00). The preview
  mirrors the server's text (`taskPreviewBody` follows `taskNoticeBody` in
  `src/taskReminders.ts`: `Coach · <project>`, or `Coach` alone when the name is
  missing or is itself "Coach"; `practicePreviewBody` is pinned against
  `src/practiceNotices.ts` by `sheetsUi.test.ts`); a moment's preview is its own server text
  (`coach.moment.*`) with sample items.
  Switched off (master), the rows stay readable and point at the "off" line
  (`aria-describedby`). Saves are optimistic and roll back with a plain message.
  The SDK has no notification-permission API, so the sheet cannot ask for it.
- **Calendars sheet** (`widgets/CalendarsForm.tsx`) reads `GET /calendars` and
  writes `PUT /calendars {selected}`: one block per source, accounts as
  checkboxes, `Connect` opens the provider's settings page (assumed to share the
  source id), and an account that is gone offers `Remove`. Loads when opened.
- **Links into the day** (`widgets/CoachLinks.tsx`): the template is registered with
  `navigator: "home"`, so a Coach project has its own menu in the navigator instead of the chat list:
  pressing the project opens the Coach page, New chat writes to the coach, and under the row
  (`sidebar.project.leading`) a `nav` of four rows, `Today · X of Y`, `Path`, `Week`, `Chats`,
  each calls `openPage(personal-coach.home, resource, { projectId })` with the resource
  `today`, `path`, `week`, `chats` (`today`, not the bare page, because the page may still stand on another tab). New chat sends `compose` (Today, composer focused). The resource
  is a one-shot intent (`parseCoachResource`, carried out through the same pending-intent path as notification buttons,
  so one that arrives before the day is loaded waits for it): `today` / `path` / `week` show that tab, `chats` opens
  `Earlier chats`, `compose` shows Today and focuses the composer; then the page clears it with
  `openPage(…, null)` (the tab stays), so the same row can be pressed again and a reload does not replay it.
  One quiet line `Today · X of Y` above the composer of that project's chats
  (`session.composer.before`; the whole line opens the day). Both read the per-project client's `home.today.count`; neither polls.
- Path, a goal's detail and Review use the day's family: no panel boxes, a
  hairline-free list, one default button per screen, `+ Add a …` rows in place
  of forms. Host limits: the SDK has no rename-project call, so `Rename project`
  is not offered.
- `widgets/glyphs.tsx` holds the few marks the SDK icon set lacks.

## Data ownership (Spaces §14.6)

Coach data is private to **one person in one Space in one Coach project**:
`<dataDir>/people/<userId>/packages/personal-coach/spaces/<spaceId>/projects/<projectId>/coach.db`
(`host.people.storage`), never in the Space. The project id must match the
canonical project id grammar before it becomes a path component. Open stores are
cached per (person, Space, project), at most 32. Reset erases one project's
state; removing the package's data for a person removes every project store.

- Agent tools use `ToolExecutionContext.actorUserId` resolved to a member via
  `host.personSpaceContext`. A turn with no acting person (scheduled system
  work, an unowned session) is refused with `forbidden`.
- Reminders are owned by the person who configured them (`ownerUserId`).
- Without `host.people` every data call fails closed with `unavailable`.

## Day, tasks and conversations (HTTP)

All routes live under `/api/personal-coach` and act in one Coach project (the
`projectId` rule above); a foreign id answers like an unknown one.

- `GET /home` also carries `today.done` (completed today, newest first, ≤ 50),
  `today.count` (`done` / `total` for the day; carried-over open work is not
  counted), `goalTitles` (goal id → title for every goal the projection points
  at). Done routines stay in `today.routines` with their `status`.
- `POST /commitments/:id/reopen` `{ reminderAt? }` undoes a tick or a skip
  (`commitment.reopened`); a valid future `reminderAt` sets the reminder again,
  a past or invalid one is ignored.
- `PATCH /commitments/:id` edits an open commitment (`title`, `estimateMinutes`,
  `dueAt` / `plannedFor`, `goalId`; `null` clears an optional one). A moved
  effective time (`dueAt ?? plannedFor`) carries a pending reminder along, or
  cancels it with `reminderCleared`.
- `POST /commitments/:id/reschedule` also takes `dueAt` (a number, or `null` to
  drop the time on the new day).
- `GET /conversations` lists this project's non-archived chats except the session stored as the person's thread (`coach_kv['thread:<userId>']`; ≤ 30, newest
  first) with `kind` (`day`, `checkin`, `review`, `other`), a one-line
  `preview` of the last assistant message and the day's `whisper`. A preview is
  a bounded tail read (`events` with `limit` 40, at most three pages back from
  the end of the log), never a replay; it is cached in memory per session
  `updatedAt` (≤ 200 entries, keyed by Space + person + project). Only
  `assistant/message` text is read: never tool output, reasoning or context.
- `POST /session` `{ day: true, text?, timeZone?, clientId? }` resolves or creates the
  day's chat (one per project and local day in the profile time zone, titled
  like `Saturday, Dec 12`, recorded in the project's store as
  `coach_day_sessions`, schema 5) and answers `{ sessionId, resumed?,
  startError?, dayKey }`. Concurrent calls are serialised per person and
  project, so they end with one chat. `clientId` (up to 64 characters) names
  one message: a repeat with the same id as the previous day message is not
  sent again, while the same words under a new id, or without one, are a new
  message.
- `POST /session` `{ thread: true, text?, timeZone?, clientId? }` is the one
  conversation with the coach: it resolves the person's thread (pointer
  `thread:<userId>` in `coach_kv`, so per person and Coach project; no schema
  change), creates it when there is none or the recorded chat was deleted or
  archived (the old one stays as history) and answers `{ sessionId, startError? }`.
  Every send is hidden `text` = `<coach-state as-of="ISO">{…}</coach-state>` + the
  person's words, with the words as `displayText`. The block (`buildCoachStateBlock`,
  ≤ 2000 characters, whole facts dropped before it is cut) holds the day, the ring
  (`done`/`total`), the primary goal and its measure, the last practice results
  and the last coach messages with the person's answers. The behaviour
  instruction says only the latest block is current. `clientId` de-duplicates like
  the day mode. `GET /thread` answers `{ sessionId | null }` for the live thread.
  Other server code sends through `sendToCoachThread(store, sessions, { space,
  projectId, text, clientId?, now?, context? })` (`src/thread.ts`) after validating the
  project. `day: true` keeps working unchanged.

## Task reminders

A task (commitment) can carry one optional reminder: a plain notice to its
owner at a chosen instant. It starts no agent turn and no session and costs no
provider usage, and it is off unless the person (or the coach, at the person's
request) sets it.

- **Set / clear:** `PUT /api/personal-coach/commitments/:id/reminder` with
  `{ projectId, at }` (an ISO-8601 instant, or `null` to clear), or the agent
  tool `coach_set_reminder`. `at` must be in the future (30 s clock slack) and
  at most 366 days ahead, else `invalid-input`; a done or cancelled task is a
  `conflict`. Setting replaces any earlier reminder. A commitment reads
  `reminder: { at, state: "pending" | "delivered" | "missed" } | null`.
- **Lifecycle:** completing or cancelling clears a pending reminder.
  Rescheduling a task with a start moves a pending reminder by the same delta;
  if that lands in the past, or the task had no start, it is cleared and the
  result carries `reminderCleared: true`. Resetting Coach data removes it.
- **Delivery:** one package-owned timer serves every Coach project, armed for
  the earliest pending reminder (a single timeout is capped at 6 h and
  re-armed). When it fires the store is re-read and the notice is filed through
  `SERVER_VOICE_NOTICES.deliver` only if the reminder is still pending, its
  task still open and `at` has passed. The notice key is stable
  (`personal-coach:reminder:<project>:<task>:<at>`), so a repeat replaces
  rather than stacks. `deliveredAt` is recorded after `deliver` resolves; a
  rejection or a missing service leaves it pending and retries after 1, 5 and
  15 minutes, then every 30. If the server was down at `at`, it is delivered
  late within 6 h and otherwise recorded `missed` and not sent. A crash between
  deliver and the write may repeat the notice once.
- **Preferences** (the Reminders sheet; stored per project in the Coach
  store, table `coach_reminder_prefs`, schema v6, v7 adds `practice_lead_minutes`; kept across a data reset):
  `GET /reminders` answers `{ settings, prefs, rhythm? }` (no `available`: the moments
  never depend on Schedule) where `prefs` is
  `{ enabled (master switch, default true), taskLeadMinutes (null | 0, 5, 10,
  15, 30, 60, 120; default null), practiceLeadMinutes (null | 0, 5, 10, 15,
  30, 60; default null; schema v7), quietHours ({ startMinute, endMinute } |
  null, may wrap midnight) }` and `settings` adds `eveningWrapUp { enabled,
  minuteOfDay }` (default off, 21:00). `PUT /reminders` keeps its five required
  fields and takes optional `eveningWrapUp` / `eveningMinuteOfDay` (absent =
  the evening choice is left as is). `PUT /reminders/prefs` changes only the
  fields given (invalid → `invalid-input`).
  - *Coach moments* (schema v11, table `coach_moments(kind, enabled, minute_of_day, weekday)`,
    one row per kind of the project's store): `settings` is read from it
    (`dailyCheckIn` = morning, `eveningWrapUp`, `weeklyReview` with its weekday), and `PUT
    /reminders`, `POST /setup`, `coach_finish_onboarding` and `POST /reset` (which clears it) write it.
    A kind never saved reads as off at its default time (08:00, 21:00, Sunday 18:00).
    The moments themselves are described in *Coach writes first*.
  - *The move off Schedule* (`src/scheduleMigration.ts`, the only code that still reads the
    `agents` service): at package start and on a `GET /reminders` the person's owned Coach Schedule tasks
    (`isCoachScheduleTitle` + `ownerUserId`) of the project, and of the hidden workspace
    when its store is adopted, are copied once into `coach_moments` (Daily check-in becomes the
    morning, on whether or not the task was paused, because switching a chat off removed its task;
    time and weekday from a plain cron, else the default; a moment the person already set is kept) and removed. Coach tasks without an owner, and those of a project that is gone, are
    removed too; another person's or another package's task never is. It is idempotent
    (`coach_kv['moments:migrated']` is set only when nothing was left to remove, so a failed
    removal is retried) and, with Schedule unavailable, moves nothing and keeps the defaults.
  - *Master switch:* a gate when a moment comes due, not a setting: the person's chosen moments
    stay as they are (`settings` reports them) and a moment that comes due while it is off is
    recorded `dropped` (`disabled`). While off, a task reminder whose moment passes is recorded
    `missed` without a notice.
  - *Default lead:* when a task first gets a time (created with `dueAt`, or
    `dueAt` goes from none to a value) and has no pending reminder, a reminder
    is set at `dueAt - lead` if that is ahead. It lives in the store, so
    routes and agent tools behave alike; later moves follow the shift rule and
    a removed reminder is not re-added.
  - *Quiet hours:* a task notice whose moment falls inside them is delivered
    at their end in the profile time zone (DST-safe); the 6 h lateness rule is
    measured from that end and the timer is re-armed for it, not polled.
    Coach moments are held by them (`held`, `quiet`), not moved. **Practice notices ignore quiet hours** (see
    below): the person chose the practice time, and a notice that waited until
    morning would arrive after the practice.
- **Practice notices:** the same timer also serves routines. A routine with a
  `preferredMinuteOfDay` gets one notice `practiceLeadMinutes` before it on
  each day it is due (active, due by its cadence, not before the routine
  existed, no resolved occurrence for that day) when `practiceLeadMinutes` is
  not null. Key `personal-coach:practice:<project>:<routine>:<dateKey>`, title
  the routine title (≤ 120), body `06:00 · 20′ · <first step title>` with
  missing parts left out. The lead is applied on the local wall clock, so a
  DST day still reads 05:50 for a 06:00 practice. A notice is never sent after
  the practice's own start; the table `coach_practice_notices` (routine, local
  day, `delivered` or `missed`) makes a restart send nothing twice and records
  `missed` when the server was down or the master switch was off. Only today
  and tomorrow are looked at; any routine, occurrence or preference change
  re-reads the index.
- **Limits:** it is a notice, not an alarm: it follows the person's
  notification settings and is delivered only to the owner of the project.
  The index is rebuilt after startup from
  `host.projectTemplates.projects(COACH_TEMPLATE_ID)`. On a host without that
  method a reminder can still be set, but it is delivered only for projects
  whose owner this process learned from a route call, a tool call or
  `onProjectCreated`; after a restart those wait until the project is used
  again.

## Plan, intake and rhythm (schema v7)

The coach leads: it records the person's intake answers, builds one plan from
them, and acts only after one explicit consent. All routes are
project-scoped like the rest.

- **Data model (v7, additive):** a goal may carry a `measure` `{ label, unit?,
  baseline, target, current?, currentAt? }` (`baseline !== target`, finite,
  |v| ≤ 1e9; `current` is the latest entry of `coach_measure_entries`, hidden
  while the measure is cleared, and works for decreasing goals and decimals).
  A routine carries `minutes` (1-600), `steps` (≤ 12: `title`, `minutes?`,
  `sets?`, `reps?`, `cue?`) and an `easy` version `{ minutes, summary }`; a
  commitment carries `steps` and `easy`. `coach_intake` holds the single
  intake JSON; the profile gains `rhythm` (`active` | `moderate` | `off`) and
  `rhythmConsentAt` (set once, the first time the rhythm becomes `active`);
  a check-in has `kind` (`full` | `mood`; a mood 1-4 stores energy = focus =
  `[1,3,4,5][mood-1]`). JSON columns are validated on read: a bad value reads as
  absent, never as an error. Validators live in `src/practice.ts`.
- **Intake:** `GET /intake` → `{ intake | null }`; `PUT /intake` `{ intake }`
  merges and validates (`area` is the domain picked on the first step: `health`,
  `fitness`, `learning`, `career`, `interest` or `habit`, `null` clears; the
  context carries it and the plan-building instruction designs for it; a bad enum or over-long text is `invalid-input`, `null`
  clears a field, `completedAt` / `updatedAt` are server-owned).
  `POST /intake/plan` `{ timeZone, displayText? }` answers 409
  `{ error: "intake-incomplete" }` without a goal; otherwise it stamps
  `intake.completedAt` once, sets the profile to `started` (a profile that is
  already `complete` keeps that state), takes the time zone and `tone` = the
  intake style, resumes or creates the canonical Coach chat with the current
  context and sends the plan prompt. While that chat is still running, a repeat
  returns the same `sessionId` and sends nothing.
- **Start the plan:** `POST /plan/start` `{ proposalIds }` accepts each listed
  proposal that is still pending (the rest are `skipped`), sets `rhythm:
  "active"`, `rhythmConsentAt` (first time) and onboarding `complete`, fills
  only unset reminder defaults (`taskLeadMinutes` 10, `practiceLeadMinutes` 10,
  quiet hours 22:00-07:00; `enabled` untouched) and switches on the evening
  (21:00) and weekly (Sunday 18:00) coach moments in `coach_moments`, keeping any
  time the person already chose and never switching the morning on or off. The answer's
  `reminders` is `{ evening, weekly }`. A second call duplicates nothing. A data reset clears the intake and the rhythm.
- **Measures:** `POST /goals/:id/measure` `{ value, note? }` → `{ goal, entry }`
  (400 `{ error: "no-measure" }` when the goal has none), `GET
  /goals/:id/measure?limit` (≤ 60, newest first), the goal create/update routes
  take `measure` (`null` clears), event `goal.measure-logged`, agent tool
  `coach_log_measure` (only for a value the person states).
- **Home:** `GET /home` also carries `weekAhead` (stage 6a): the current local Monday–Sunday week, Monday first, the same items as `week` with
  status `future` for days after today (never counted as done; `due` shows what is planned). `week` is unchanged. `GET /home` adds `week`, 7 items oldest first, the last being
  today: `{ dateKey, weekday (0 = Sunday), due, done, status }`. Due = active
  routines due that day (not before they existed) + non-cancelled commitments
  planned that day; done = routine occurrences done + commitments completed
  that day; `due 0` is `rest`, `done ≥ due` `done`, some done `partial`, today
  `open`, anything else `missed` (shown as a dashed outline, never as failure).
  `POST /checkins` also takes `{ mood: 1-4 }`; `POST /commitments/:id/complete`
  takes `variant: "easy"` (→ `lastReason: "easy"`).
- **Agent context:** `coach_read_context` adds the intake (truncated), `rhythm`,
  goal measures with `current`, `week`, practice steps/easy and mood check-ins
  as `{ mood: "low" | "okay" | "good" | "great", at }`, within the same 12 000
  character budget. The behavior instruction says "Consistency over streaks";
  after the intake, the plan-building instruction makes the coach propose one
  goal and 1-3 practices and never call `coach_finish_onboarding` (the button
  gives the consent).

## Calendars

Optional and off by default. A person may choose up to four of their own
calendar accounts per Coach project (`PUT /api/personal-coach/calendars`; only
accounts the calling person is offered by a registered `CalendarSource` are
accepted, `[]` turns it off). The choice lives in the project's own store
(schema v4, an old store reads as nothing selected). With no calendar package
enabled everything still works and simply shows no calendars; a chosen account
that is no longer offered is kept and reported `missing`.

- **Read-only.** Coach never creates or changes calendar events and has no tool for it.
- **Page.** `GET /calendars` lists what is offered and chosen; `GET /calendar-events?day=`
  returns that local day (in the profile's time zone; 31 days back, 366 ahead) merged
  across the chosen accounts, all-day first. A failing, slow or missing account is listed
  in `unavailable` and never fails the request. The home payload only says `calendar.enabled`.
- **Agent.** `coach_read_context` adds today's and tomorrow's events (title, start, end,
  all-day, busy, status; at most 40, then `complete: false`) only when something is
  chosen: no ids, no account labels, no source names.
- **Nothing is stored.** Events are kept in memory only, per project and day, for five
  minutes (at most 64 days; one minute when an account could not be read, so a
  source that is down is asked once a minute), and dropped when the choice
  changes or the project goes.
  They are never written to the store, a file or a log.

## Adopting the legacy store

Before projects there was one store per (person, Space):
`…/spaces/<spaceId>/coach.db`. When a person's Coach project store is first
opened and (a) the project store does not exist, (b) that legacy store exists and
(c) no marker `…/spaces/<spaceId>/legacy-adopted.json` exists, the legacy store
is **adopted into that project**, in this order: WAL checkpoint (must report
`busy = 0` and a fully merged log), intent file, copy to `coach.db.adopting` and
fsync, link into place (rename where hard links are unsupported; neither
overwrites), marker (project id and time), the person's reminder tasks on the
hidden package workspace are moved into the project's coach moments and removed, then the
legacy files and the intent are deleted.

What is guaranteed:

- The legacy store is deleted only after a complete copy is in place **and** the
  marker names the adopting project. A crash at any step leaves the legacy store
  intact with no marker, or the adopted store complete; the next open finishes the
  rest. After the marker, a failing step is logged and retried on a later open; it
  never fails the request.
- Two processes: if another process holds the legacy store (its WAL cannot be
  fully merged, or a writer appears during the copy) nothing is created in the
  project directory and the request fails with one retryable `unavailable` error;
  the project never opens an empty store that would strand the legacy data. A
  later request adopts it. A legacy file that is not a readable database is left
  untouched and does not block Coach (the project starts empty).
- An existing project store is never overwritten, and a second Coach project of
  the same person starts empty. An intent whose project is gone (or no longer the
  person's Coach project) is discarded and the project being opened adopts.
- Two projects opened at once adopt one at a time, in this process.
- Not covered: a process that writes to the legacy store *after* the final check
  and before the legacy files are removed loses those writes; nothing should be
  running the pre-project Coach.

**Limits.** Chats that lived in the hidden package workspace
(`__polyth_pkg_*`) are **not** moved (no supported re-homing exists); that
workspace and its sessions stay untouched. An even older Space-level file
(`<space>/packages/personal-coach/coach.db`) is neither read, moved nor deleted.
A deleted Coach project leaves its store behind until the person's package data
is removed.

## Practice results and the reply (schema v8)

Finishing a practice writes one **result** per item per local day
(`coach_practice_results`, unique on kind + item + date). The coach is a mentor
for any domain, so a step is **timed** (`minutes`), **counted** (`reps`, up to
10000, with an optional `unit` such as "pages" and `sets` only for repeated
rounds) or a plain action; the unit is free text from the plan.

- `POST /results` `{ kind: "routine"|"commitment", id, date?, outcome:
  "done"|"partial"|"easy", stepsDone?, stepsTotal?, activeSeconds? }` upserts the
  result and resolves the item (routine occurrence with reason `partial`/`easy`,
  or the commitment). Only today or yesterday (`invalid-date`); a commitment
  cannot be `partial` (`partial-not-allowed`); a paused/archived routine or
  cancelled commitment is `409 not-open`.
- `PATCH /results/:id` sets `feel` (`easy|ok|hard`), `note` (≤ 280) and
  `measureValue` (creates, updates or, with `null`, deletes the linked measure
  entry; `400 no-measure` when the goal has none). `POST /results/:id/offer`
  accepts (`{ accept: true, stepIndex?, to }`) or declines an adjustment; the
  server recomputes the offer and answers `409 offer-changed` on a mismatch.
  `DELETE /results/:id` reopens the item and removes the entry; an applied
  adjustment stays. Unknown ids and ids of another project or Space are one
  `not-found`.
- Every answer is `{ result, reply: { headline, offer? }, week? }`. The reply is
  computed by the pure `src/runReply.ts` from recorded numbers only (no model
  call): the first of goal reached, comeback, best, better, milestone
  (25/50/75 %), partial, easy, week, first, logged. Measures may go down, so
  "better" is direction-aware; target == baseline has no better/best/milestone.
- **Offers** (routines, only with a `feel`): up after two `easy` in a row (done)
  or three `ok` in 7 days with no `hard`; down after two `hard` in a row; none
  within 7 days of an answered offer. The target is the first counted step, else
  the longest timed step, else the practice minutes. Minutes move one rung on
  1 2 3 4 5 6 8 10 12 15 20 25 30 40 45 50 60 75 90 105 120 150 180 210 240;
  reps move by 10 % rounded up to 1, 2 or 5 × 10^k (3 × 12 → 14, 300 → 350).
- The agent context (`polyth.personal-coach.context.v2`) carries `recentResults`
  (7 days, at most 20; 5 in the reduced form) so evening and weekly prompts quote
  real numbers, feel and the person's own note.

## Facts and phrases

Server-side facts for the Today ring and the Path screen, and one line under the ring. All pure
functions over records (`src/facts.ts`, `src/phrases.ts`); `src/factsLoad.ts` reads the store,
`src/pathRoutes.ts` serves `GET /api/personal-coach/path`. No model runs for any of it, no schema
change (the phrase history uses the existing `coach_kv`).

**Home.** `GET /home` adds `ring {done, due}` (exactly `today.count`, relabelled, never recounted)
and `phrase {id, text} | null`.

**Path.** `GET /path?projectId=[&goalId=]` returns `goal` (the first active goal with a measure, or
`goalId`; `null` without one): `measure`, `current`, `progressPct`, `series` (≤120 entries),
`milestones`, `projection`; plus `regularity`, `month` (heat map) and `practices` (last 7 days per
routine). A foreign or unknown project, or a `goalId` that is not in that project, is `not-found`.

| Fact | Rule |
|---|---|
| Day state | The `home.week` rule (`classifyDay`): no due items `rest`, all done `done`, some `partial`, today with none `open`, an earlier day with none `missed`; after today `future`. Due = routines due by cadence (not before they existed) + planned commitments; done = routine occurrences + completed commitments. |
| Regularity | Share of planned days with any practice (`done` or `partial`) over the last 30 days and over the calendar month so far; a day counts once it is over or already practiced (today still open is left out); `null` with no planned day. |
| Best weekday | Over the last 56 days, only when the first planned day is ≥21 days ago and a weekday has ≥3 planned days; highest practiced share, ties to the later weekday (Monday first). |
| Milestones | 25/50/75/100 % of the way from baseline to target, each with the first measure entry that crossed it (later regress does not undo it). Works for decreasing goals; 1e-9 tolerance for decimals; none when baseline = target. |
| Projection | Least-squares line through entries of the last 42 days; only with ≥3 entries spanning ≥7 days and a slope toward the target. The date is where the line meets the target, rounded to a day (local noon), never before today. Otherwise `{dateKey: null, reason}` with `too-few-entries`, `too-short-span`, `no-trend`, `away-from-target`, `reached` or `too-far` (more than 730 days ahead). |
| Weeks in a row | Consecutive 7-day windows ending today, each with ≥4 practice days. |

**Phrases.** Twelve templates, each with a condition over recorded facts; the highest priority
whose condition holds and that is not resting wins: `milestone` (reached in the last 3 days) >
`record` (newest of ≥3 measure entries, strictly the best, within 3 days) > `firstDay` >
`comeback` (something done today, the last planned day before it missed) > `weeksInRow` (≥2) >
`nth` (a routine done today, ≥3 times in all) > `easyDone` (low energy check-in, an easy version
exists, something done) > `allDone` > `strongWeek` (1 week of ≥4 days) > `easyOffer` >
`nothingPlanned` > `progress`. None applies: `phrase` is `null`. Every number is filled from a
record; there is no streak or reproach wording. A phrase is recorded as `coach_kv['phrase:last:<id>']`
= the local day it was first shown; it is shown again only on that same day (a refresh keeps its
line) or ≥7 days later. Text follows the stored widget locale (see Language); `uk` and `en` are
authored, the other ten (`src/phrasesCopy.ts`) are machine-translated and need a native review.
The loader reads at most 500 planned, 500 done and 500 occurrence rows over the 56-day history.

## Coach writes first (stage 3, schema v9)

The coach can write first, by rules over the person's own records. No model runs for any of it; the
model only learns what was sent and answered (`recentOutreach` in the context, last 7 days). Code:
`src/outreach.ts` (pure rules), `src/outreachNotice.ts` (text and buttons), `src/outreachActions.ts`
(one handler), `src/taskReminders.ts` (the one timer).

**Rhythm** (Settings → Reminders → «Coach rhythm», `PUT /settings { rhythm }`; `start the plan` sets
Active). Switching to Active or Moderate stamps `rhythmConsentAt` once; Off keeps it.

| | Active | Moderate | Off |
|---|---|---|---|
| after a skip: an easy version the same day | yes | no | no |
| "not twice" line in the practice reminder | yes | yes | no |
| after silence: one message | 3 quiet days | 7 quiet days | no |

**After a skip** (Active): a timed practice with an easy version, due today, with no practice result
(done, partial, easy) and no resolved occurrence, is detected at its start + max(60, minutes + 30)
minutes. The message offers the first anchor of 13:00 or 19:00 local that is ≥ 60 min after detection,
≥ 60 min from every other practice of the day, outside quiet hours and ≤ 21:30. No slot, no message
(the next reminder's "not twice" line covers it). Buttons: «О 13:00» (`later`: creates an
*easy-later* reminder at the slot) and «Сьогодні ні» (`skip`: resolves today's occurrence as skipped
and names the next time). The *easy-later* reminder is the person's request: only the master switch
stops it, never the cap.

**Not twice** (Active, Moderate): when the previous due day of a routine was missed or skipped, its
practice reminder reads `06:00 · 20′ · Last time didn't happen — today the easy version is enough: 5
min` in place of the first step.

**After silence**: the whole local days strictly between the last activity and the sending day reach
the rhythm's number. Activity is any person-made record: practice results, routine occurrences,
check-ins, commitments the person created (not the agent) or completed, reflections of kind `note`
(an old daily or weekly one was written by a scheduled run), proposals and insights acted on, and every
outreach button but «Не зараз» — plus the person's own messages in the project's chats (below). Sent at
10:00 local, or the end of quiet hours when later; ≥ 7 days after the previous one (or after «Не зараз»),
at most 2 in a row, reset by activity; only after the plan has started. It names the shortest easy
version (Start · N min), or one small step with an Open button for Today.

**Person messages.** `user/message` events carry `data.author.userId` whenever a signed-in person sent
them; scheduled runs, hidden prompts and other people's messages carry none. The server reads that
with `host.forSpace(person).sessions` (`list(projectId)`, then at most 2 pages of 40 events from the
tail of the 12 newest chats, stopping at a chat that cannot be newer): bounded, once per silence
candidate, and a chat that cannot be read holds the message back instead of guessing (`personMessages.ts`).

**Gates at fire time.** Master switch off → nothing is delivered. Initiatives (after a skip, after
silence) go out 07:00–21:30 local, outside quiet hours, with rhythm Active (silence: Active or
Moderate), and only while delivered + reserved < 3: the cap counts today's delivered practice and task
reminders, easy-later and outreach, plus the coach moments still to come today (read from
`coach_moments`: enabled, later than now, weekly only on its weekday, no row yet). A held or dropped initiative is recorded once with its
reason (`cap`, `quiet`, `rhythm`, `disabled`, or `late`/`stale`) and never retried that day. Reminders
and easy-later are never dropped by the cap.

**Buttons.** A practice reminder carries Start and, with an easy version, «Easy · N min» (open, expire
at the start + 3 h); a task reminder «Done» / «In an hour» (background, 12 h); outreach buttons expire at
the end of the local day. The practice `Start` and `Easy` buttons only open the run, so pressing them again always opens it. Keys: `personal-coach:outreach:<projectId>:<rowId>`; practice and task keys
are unchanged. The package registers one handler with `onAction("personal-coach", …)` when the host
offers it (a host without it delivers the same notices without buttons). The handler and the Today card
share the code (`POST /api/personal-coach/outreach/:id/action { projectId, actionId }`); the first
answer wins and a later press on either surface answers `answered` with the stored line. A project
that is not a Coach project of the caller's Space, a missing row or an expired offer is `stale`.
`start`/`easy` hand `run:<routineId>:<full|easy>` (or `today`) to the app, which `CoachWorkspace`
consumes through `onPackageIntent("personal-coach", …)` behind `widgets/packageIntent.ts`.

**Today.** «Від коуча» above the day plan: today's open rows with the same buttons, collapsing to the
outcome line after an answer until the day ends.

**Language.** Outreach is written in the language the widgets last reported
(`PUT /api/personal-coach/locale`, sent once per page mount after the plan started; stored in
`coach_kv`, kept across a data reset); English when none. The host exposes no UI locale to server
packages. The catalogs are the package's own 12; counted messages use `Intl.PluralRules`
(`src/outreachCopy.ts`).

**Copy.** `en` and `uk` are authored; the other ten locales are machine-translated and need a native
review before release.

**Coach moments** (schema v11; `src/moments.ts`). Three more outreach kinds, `morning`, `evening` and
`weekly`, each a deterministic notice on the same timer: no model turn, no session, no Schedule. The
person's settings live in `coach_moments`; each delivery is a `coach_outreach` row (key
`<kind>:<local date>`), so the card, the answer and `recentOutreach` are one history. Gates are the
outreach ones that apply to a time the person chose: master switch (`disabled`), quiet hours (`quiet`), and
the 3/day cap (`cap`); there is no rhythm and no 07:00-21:30 window. Later than 2 h past its time it is
`dropped` (`late`). A moment with nothing to say stays silent (`dropped`, `no-data`): an evening with no
record of the day, a week with no activity. A skipped, disabled, late or silent moment frees its cap slot.
- *Morning* (off unless switched on; "Start the plan" never changes it): «Good morning. How are you today?»
  The card has the four moods (`mood-1..4`, `POST /checkins {mood}` semantics); the notice has «Good»
  (`mood-3`) and «Hard» (`mood-1`).
- *Evening card items* (stage 6a): the outreach card DTO adds `evening: { items, doneCount, leftCount }` next to the unchanged `body`
  (notices and old clients keep the text). `items` are `{ title, state: "done" | "left", detail }`, written in the language of the row's locale:
  a done item's `detail` is the measure value and unit (`12 pages`), minutes and the feel (`12 pages, 14 min, easy`); a left item's is
  `planned HH:MM` (a commitment's `dueAt`, else a routine's preferred time) or `left over`. Every number comes from the row's recorded payload
  (`done[].measure`, `minutes`, `left[].minuteOfDay`); rows written before 6a simply lack the measure and the time.
- *The day line* (stage 6a): `POST /reflections/day { projectId, text }` writes the person's one line about the current local day (≤ 280 chars,
  empty rejected) as a `note` reflection with `source_session_id = 'day:<date>'`; one per local day, a repeat replaces text and time
  (`upsertDayReflection`). It counts as person activity (`lastActivityAt`) and is returned as `home.today.reflection { text, at }`.
- *Evening*: the day's records (done, with minutes and easy/ok/hard; what is left) and one offer. Card:
  `move-tomorrow` (primary: open commitments move to tomorrow keeping their time of day; today's open
  routines get a skipped occurrence with reason `evening`), `open-run` only when exactly one routine
  is left, `dismiss`. Notice: «Tomorrow» (`move-tomorrow`) and «Open» (`open`, hands `today` to the app).
- *Weekly* (default Sunday 18:00): the notice «Your week's summary is ready» [View] hands the `week:<weekId>` intent
  (the week named in the row's payload; plain `week` when it names none) to the app, so a tap opens the story; the summary itself comes with the week tab. Until then the app shows Today.
The row's payload keeps what the text and buttons need, so a card never reads other records. Every
answer is recorded like any outreach `action`. Defaults: "Start the plan" turns the evening and the
weekly moment on; a reset clears the settings.

**What the model sees.** `recentOutreach`: `{ kind, at, status, practice?, days?, action?, actedAt? }`
for the last 7 days, and one guidance line (acknowledge a reply naturally, offer the smallest version,
regularity over streaks).

**Storage.** `coach_outreach` (`id`, `kind`, `key` unique, `routine_id`, `date_key`, `due_at`,
`status` pending/sent/held/dropped, `reason`, `payload`, `sent_at`, `expires_at`, `action`, `acted_at`,
`outcome_message`) and `coach_kv`. A data reset clears the outreach; the language stays.

## Weekly summary (stage 4a, schema v12)

`src/weeks.ts` builds one summary per local ISO week and keeps it in `coach_weeks(id, week_key UNIQUE, payload JSON, created_at, accepted_at)`.
`week_key` is `YYYY-Www` in the profile time zone (Monday to Sunday). No model runs to build it; every number is counted from records
(`facts.ts` day states, practice results, measure entries).

- **Cards** (`payload.cards`, in this order): `days` (practice days, planned days, seven day states, a phrase), `goal` (the first active goal with a
  measure: `start` = the last entry before the week, else the baseline; `end` = the last entry of the week; `delta`; the week's series; all `null`
  without an entry in the week; the card is absent without a measured goal), `best` (best day, ties to the earliest; best practice by done days),
  `observation` (only when at least 6 timed results, 2 or more before 12:00 and 2 or more from 17:00, differ in average minutes by 20% or more;
  otherwise absent) and `focus` (1–2 proposals).
- **Focus** are real pending `plan-change` proposals (`coach_proposals`), each carrying `weekKey` and `changes.{kind, routineId, …}`: `raise` (the
  stage-2 progression offer, up only: `offerFor`), `time` (move a practice from the worse to the better time of day, 08:00 or 19:00, only with an
  observation) and `easy` (the easy version, after two hard results of a practice that has one). Accepting applies the routine change of `time` and
  `raise` (a `raise` is skipped when the person has changed that amount meanwhile); `easy` is recorded as the plan revision only.
- **Built always** (§9.4), whatever the notice setting: by the package timer at the weekly moment's time (default Sunday 18:00; `nextWeekBuild` is an
  outreach item with `build`, it creates no message), or lazily by `GET /weeks` and `GET /home` for the week that ended and for the current week once
  its moment has passed. Idempotent per `week_key` (the unique key; proposals are created only with the row). A week without records builds nothing
  and is remembered in `coach_kv['weeks:skip:<week>']` (`ended`; `partial` for an unfinished week, re-read once it ends). Quiet hours delay only
  the notice; the weekly notice row carries `payload.weekId` and the Today card `weekId`.
- **Routes** (`src/weekRoutes.ts`, scoped by `projectId`; a foreign project or week is `not-found`): `GET /weeks?limit` (newest first, short form
  `{ id, weekKey, from, to, headline, pendingProposals, createdAt, acceptedAt? }`), `GET /weeks/:id` (the cards, each focus proposal with its current
  `status`), `POST /weeks/:id/accept` (accepts the still-pending proposals; `{ accepted, skipped: [{ id, status }] }`; sets `accepted_at` once, counted as
  person activity), `POST /weeks/:id/discuss` (one message into the person's one coach thread through `sendToCoachThread` (`thread: true` in the shared
  session flow): the summary as hidden `text` after the `<coach-state>` block, a short `displayText`; the only model turn; answers `{ sessionId }`, plus
  `startError` when the send was not confirmed).
- `home.latestWeek` and `home.reviewDue` read the newest `coach_weeks` row and fall back to the weekly reflection for data from before v12.
  `coach_read_context` carries `latestWeek` headline numbers (practice days, goal delta, best day and practice, pending proposals).
- Copy (`weeksCopy.ts`): `uk` and `en` are authored; the other ten locales are machine-translated and need a native review.

## Today, Path and Week, finished (stage 6b)

- **Today.** The evening card draws `evening.items` as a list (done: check-circle and detail; left: clock and «left over» or the planned time), the
  offer line when something is left, and under it «One line about the day»: an underlined field (`FromCoachCard.tsx` `DayLine`) that saves through
  `POST /reflections/day` (`api.saveDayLine`), shows the saved text from `home.today.reflection` and says «Saved». A card without `evening`
  (older server) keeps its `body`. The Next card's row is `[▶ Start]` filled, `[Easy · N min]` quiet and `⋯`; Done and Later (tasks) live in the menu
  when a run can start, while an item with nothing to run keeps Done as the one filled action. The minutes are in the kicker («Next · 08:30 · 20 min»).
  The strip is `home.weekAhead` (Monday to Sunday, today marked, later days a hairline ring, status `future`), falling back to `home.week`. The wide aside
  reuses the Path chart (`PathChart.tsx`: date axis, «≈ <date>» point) with «At this pace — ≈ <date>». The composer sits in the package's own `.coach-float`
  wrapper: opaque `--elevated` fallback, glass and blur only under `@supports`.
- **Path.** The change reads «+N pages in K weeks» (`tn`, plural-aware); the forecast caption adds «N weeks ahead of / behind plan» once the gap to
  `targetAt` is a week or more; units follow the language's plural rule (`units.ts`: forms written as `one/few/many`, plus a few known words; any other
  unit stays as typed). The Plan below has no plates (rows on hairlines); a proposal's Apply is its one filled button there (`ProposalCard quiet`).
- **Week.** The newest week shows its seven dots. The weekly notice (and its card's `open` action) hands `week:<weekId>` (`weekIntent` in `moments.ts`).
  The story is `position: absolute` inside the Coach page, so on desktop it covers the page or package window and not the host sidebar.
- **Celebrations** (`celebrate.ts`, `today.css`; allowed in `docs/dev/design-system.md` §5). When `done` rises to `due` (> 0) the ring plays a short
  completion (`data-celebrate`) and the whisper slot says one coach line (`coach.celebrate.ring.*`, one per day); when a logged measure crosses a quarter
  mark that mark pulses (Today's goal bar, Path's milestone) with its phrase (`coach.celebrate.milestone.*`). Opening an already closed day celebrates
  nothing. Under reduced motion, Reduce animations and Low resource mode nothing moves; the attribute and the phrase remain.
- **Accessibility.** The ring, chart (title, current, target, %) and heatmap (done of due days) have text alternatives; the morning mood is a
  `radiogroup` (roving tab stop, arrows); the story traps Tab, keeps its card index («Card 2 of 5») in a polite live region and its tap zones are
  focusable; controls are 44 px on coarse pointers.
- **Not in this package.** The conversation sheet's day dividers and activity rows come from the host timeline (`conversation.View`); they are not
  restyled here (host follow-up).
- Copy: `uk` and `en` are authored for the new keys; the other locales carry the English text until reviewed.
