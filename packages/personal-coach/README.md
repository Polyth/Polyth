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
  exists loses its registrations and reminder tasks (its store stays). The
  `package/context` state snapshot is injected only into chats created through
  Coach's own route; no host seam lets a package add context to other chats, so
  those rely on the behavior instruction and `coach_read_context`.
- The launcher, the workspace pane and the timeline cards act only inside a
  Coach project; the capability is `available()` only while one is open. The
  dashboard widgets show `Open a coach project to see this.` elsewhere.
- Reminders (Schedule tasks) are per project, titled
  `Coach · Daily check-in · <project name>` / `Coach · Weekly review · <project name>`
  / `Coach · Evening wrap-up · <project name>` and target that project.

## The day page

The Coach page is one thread, not a dashboard: the project name, the date, a
`⋯` menu (`Calendars`, `Reminders` when the page is narrower than 360 px, `Coach settings`), a bell, a word row (`Today  Plan  Review · N  Chats`, a
`nav` with `aria-current`) and, under Today and Chats, the coach's last words
(the whisper) with the composer pinned at the bottom.

- **Today** (`widgets/TodayFeed.tsx`, ordered by `widgets/dayFeed.ts`, which is
  pure) opens with the coach, then the day, in this order: the **coach card**
  (`CoachCard.tsx`: one line, the 7-day week strip from `home.week`, four mood
  chips posting `{mood}`), the **Next-up card** (`NextUpCard.tsx`: the first open
  task or practice with minutes, step chips, a local step checklist, `Start` when
  the item has steps or minutes (`Continue · step N of M` while a run of it is kept
  for today), `Easy · N min` (starts the easy run), `Done` (records the result and
  opens the finish screen), `Later` and a quiet `⋯` with the same menu the item's
  thread row gives, shared through `useRowActions` in `ThreadRow.tsx`; without
  steps or minutes `Done` is the filled button), pending suggestions as compact cards, then
  `From earlier days`, `Today · X of Y` (`X of Y` is `home.today.count`, never
  recomputed), timed tasks, routines and one-line calendar events together
  (ended events hidden), `Anytime`, `Add a task`, collapsed `Done` and
  `Upcoming`. The card's item is not repeated in the list. A container ≥ 720 px
  wide puts goals (with their measure) and suggestions in an aside. A failing or
  slow `GET /calendar-events` never blocks or blanks the tasks.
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
  The composer sends to today's conversation (`POST /session {day:true, text,
  timeZone, clientId}`, one `clientId` per composed message, reused on a retry) and
  opens it; there is no attach button.
- **Chats** lists `GET /conversations`; `New conversation` opens today's.
- **Side pane.** The registered `personal-coach` surface renders the same Today
  list (`variant="side"`): no word row, whisper or composer. Layout follows the
  container width: below 320 px of container (about a 360 px phone) the start
  time becomes the first meta item.
- **Reminders sheet** (`widgets/RemindersForm.tsx`, one form shared by the sheet
  and the Coach settings item; bell in the header, or at the end of the word row
  on a phone). An intro line, a master card (switch), then two labelled groups:
  *Notices · fixed text* (`Before a task`, `Before a practice` with `practiceLeadMinutes`;
  no model turn, works without Schedule) and *Conversations · the coach writes*
  (`Morning plan`, `Evening wrap-up`, `Weekly review`: host-scheduled chats that use the
  model), then `Quiet hours` (it delays task notices only; practices ignore it).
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
  `src/practiceNotices.ts` by `sheetsUi.test.ts`); a chat's preview quotes nothing.
  Switched off (master), the rows stay readable and point at the "off" line
  (`aria-describedby`). Saves are optimistic and roll back with a plain message.
  Without the Schedule service the conversation rows give way to one line.
  The SDK has no notification-permission API, so the sheet cannot ask for it.
- **Calendars sheet** (`widgets/CalendarsForm.tsx`) reads `GET /calendars` and
  writes `PUT /calendars {selected}`: one block per source, accounts as
  checkboxes, `Connect` opens the provider's settings page (assumed to share the
  source id), and an account that is gone offers `Remove`. Loads when opened.
- **Links into the day** (`widgets/CoachLinks.tsx`): a navigator row under a
  Coach project (`sidebar.project.leading`) and one quiet line `Today · X of Y` above the
  composer of that project's chats (`session.composer.before`; the whole line opens the day). Both read the
  per-project client's `home.today.count`; neither polls.
- Plan, a goal's detail and Review use the day's family: no panel boxes, a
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
- `GET /conversations` lists this project's non-archived chats (≤ 30, newest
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
  `GET /reminders` answers `{ available, settings?, prefs }` where `prefs` is
  `{ enabled (master switch, default true), taskLeadMinutes (null | 0, 5, 10,
  15, 30, 60, 120; default null), practiceLeadMinutes (null | 0, 5, 10, 15,
  30, 60; default null; schema v7), quietHours ({ startMinute, endMinute } |
  null, may wrap midnight) }` and `settings` adds `eveningWrapUp { enabled,
  minuteOfDay }` (default off, 21:00). `PUT /reminders` keeps its five required
  fields and takes optional `eveningWrapUp` / `eveningMinuteOfDay` (absent =
  the evening choice is left as is). `PUT /reminders/prefs` changes only the
  fields given (invalid → `invalid-input`) and works without Schedule.
  - *Master switch:* a scheduled chat is enabled in Schedule iff the switch is
    on and the person's remembered choice for it is on. Off keeps the tasks
    disabled (their existence is the remembered choice, and `settings` reports
    it); on re-enables them. Every configuring path (route, settings page,
    `coach_finish_onboarding`) applies it. While off, a task reminder whose
    moment passes is recorded `missed` without a notice.
  - *Default lead:* when a task first gets a time (created with `dueAt`, or
    `dueAt` goes from none to a value) and has no pending reminder, a reminder
    is set at `dueAt - lead` if that is ahead. It lives in the store, so
    routes and agent tools behave alike; later moves follow the shift rule and
    a removed reminder is not re-added.
  - *Quiet hours:* a task notice whose moment falls inside them is delivered
    at their end in the profile time zone (DST-safe); the 6 h lateness rule is
    measured from that end and the timer is re-armed for it, not polled.
    Scheduled chats are not moved. **Practice notices ignore quiet hours** (see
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
  quiet hours 22:00-07:00; `enabled` untouched) and sets up the evening
  wrap-up (21:00) and weekly review (Sunday 18:00) through the existing
  Schedule configuration, keeping any time the person already chose and never
  adding a morning chat. Without Schedule: `reminders.schedule:
  "unavailable"`, everything else still applies. A second call duplicates
  nothing. A data reset clears the intake and the rhythm.
- **Measures:** `POST /goals/:id/measure` `{ value, note? }` → `{ goal, entry }`
  (400 `{ error: "no-measure" }` when the goal has none), `GET
  /goals/:id/measure?limit` (≤ 60, newest first), the goal create/update routes
  take `measure` (`null` clears), event `goal.measure-logged`, agent tool
  `coach_log_measure` (only for a value the person states).
- **Home:** `GET /home` adds `week`, 7 items oldest first, the last being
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
hidden package workspace are recreated for the project and removed, then the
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
(the daily and weekly ones are written by scheduled runs), proposals and insights acted on, and every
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
reminders, easy-later and outreach, plus scheduled coach chats still to come today (evening wrap-up,
daily check-in, weekly review on its weekday). A held or dropped initiative is recorded once with its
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

**What the model sees.** `recentOutreach`: `{ kind, at, status, practice?, days?, action?, actedAt? }`
for the last 7 days, and one guidance line (acknowledge a reply naturally, offer the smallest version,
regularity over streaks).

**Storage.** `coach_outreach` (`id`, `kind`, `key` unique, `routine_id`, `date_key`, `due_at`,
`status` pending/sent/held/dropped, `reason`, `payload`, `sent_at`, `expires_at`, `action`, `acted_at`,
`outcome_message`) and `coach_kv`. A data reset clears the outreach; the language stays.
