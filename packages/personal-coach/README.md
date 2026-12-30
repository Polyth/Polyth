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

## The page

The Coach page (`widgets/CoachPage.tsx`) is one standing conversation over
`@polyth/standing-chat`: the coach's mark, name and one sentence of status, the
views `Conversation`, `Path` and `About me`, search and a `⋯` menu, and the
composer. `Path` is a view, not a tab of a dashboard; there is no separate day,
week or chats screen.

- **The stream.** `src/book.ts` hands over the records, `widgets/stream/kinds.tsx`
  says how each kind looks and `widgets/stream/records.tsx`, `special.tsx` and
  `said.tsx` draw them. The day stands in it once (`stream/day.tsx`, ordered by the
  pure `dayFeed.ts`): one offer, the rest up to lunch, the later part folded.
  Nothing of it is shown before the day is read.
- **Status** (`stream/status.ts`): the first that applies of "it waits for an
  answer", the nearest reminder and the next hour it writes by itself. Until the
  hours are read a sentence of blank letters keeps its place, so the header does
  not grow. With large text on a phone the way back to the practice in the date
  line shows only its arrow (the name stays for a screen reader), for the same reason.
- **Practice** (`PracticeRun.tsx`, pure state in `runModel.ts`, `run.css`) is the
  one thing that covers the page. Timing comes from timestamps, so pause, a hidden
  tab and a reload stay exact. The run is kept in `localStorage` until the server
  has recorded it. Finishing sends `POST /results`; how it was and the goal's
  number are then asked in the stream. No model turn.
- **What rests for health** is not started from anywhere: the day, the main button,
  a reminder and a link all go through one gate (`mayStart` in `stream/today.ts`).
  One check, `allowsEasier` in `src/holds.ts`, decides about the easier version,
  on the page and in every notice: a hold until it is better allows it; one for
  today, one that waits for a doctor (`held.doctor`) and one after strong pain
  (`held.whole`) do not. No day ends the last two: on `reviewOn` "How is it now?"
  stands first in the day, and only its answer lets the hold go; unanswered,
  everything stays held. After strong pain it is asked again each morning until
  it is answered, and the copy of an earlier day is taken back (`replaced`). The
  morning message of such a day carries this question in place of the mood
  (`payload.line`), with «Open» alone: a tap on a locked screen lifts nothing. It
  stands in the conversation once, as the question; with the morning message off
  it is asked there without a notice. A milder hold never replaces a stricter one. "Strong pain" and a warning
  sign hold every practice and every task with steps or an easier version, and
  the reminder of such a task keeps silent. A plain task stays as it was and its
  reminder comes, with nothing to start; whether it is load the coach cannot
  know, so its set words ask to put off anything else physical that day.
- **The call for help** stands right under the words of a warning sign: a `tel:`
  link with the number of `src/emergency.ts`, the first thing after the words for
  the keyboard and a screen reader. It only opens the dialler.
- **The model reads the hold first.** While strong pain or a warning sign stands,
  `noLoadUntil` and its rule stand at the head of everything it is given: the
  state before each message, `coach_read_context` in every size, a matter's facts.
- **Path** (`PathPage.tsx`, parts in `widgets/path/`, models in `pathModel.ts` and
  `weekModel.ts`, `path.css`): the goal with where its pace leads and its chart, what
  the coach suggests, one week, the other goals. The week (`WeekPart.tsx`) holds
  everything done for the goal once: practices by their hour, then steps by their
  day, what names no goal under way under the main one. Each has seven marks under
  one line of letters: full is done, a ring is ahead, a dot is a planned day without
  it, nothing is a free day. The line under the heading counts what is done of what
  is planned and says what comes next; what was missed is neither counted nor told.
  A practice opens to its steps and is changed there (`PracticeForm.tsx`; only what
  is different is sent), taken out (`archived`) or talked over. What is finished or
  taken out keeps its place, with the way back, until the page is left. Status is
  always a shape, never colour or a border alone, so borderless mode keeps it
  (`borderlessShapes.test.ts`).
- **About me** (`AboutPage.tsx`, parts in `widgets/about/`): see *About the person*.
- **The beginning** (`beginning.tsx`, `beginning/PlanEntry.tsx`): with
  `onboardingState` not complete there is only the conversation. The set words of
  `src/lines/` ask for the goal, minutes, time of day and health; the plan the
  coach then makes stands in the stream and is started there
  (`POST /plan/start` with the displayed proposal ids).
- **Suggestions.** Accepted, refused or discussed where they stand. One about a
  practice the person has lists what will be different and what it was
  (`practiceChangeLines`). One that another took the place of carries `replacedBy`,
  reads "Replaced by a newer one." and has no buttons (see *Plan, intake and rhythm*).
- **Sheets** (`CoachSheets.tsx`): reminders, calendars, something to do by hand,
  a page for a doctor, `Earlier chats` (`ChatsList.tsx`, `GET /conversations`
  without the coach thread and without matters).
- **Side pane.** The registered `personal-coach` surface renders the same page.

## Matters

A matter is a longer piece of work with an end that is neither a practice, a
check-in nor the plan: "find a physiotherapist nearby", "write the letter to the
clinic". It runs in a chat of its own and stands in the conversation as one line.
The base (`@polyth/standing-chat`) owns the records, prompt, tools and list;
`src/matters.ts` is what is the coach's own.

- **Where.** Purpose `matterPurpose("personal-coach")`. The records are
  `matters.json` and `matters.results/` beside this person's `coach.db`
  (`service.mattersForProject`), so they are never shared; the person and project
  check is the one of every other coach tool.
- **Tools** (per Coach project): `coach_matter_start`, `coach_matter_say`,
  `coach_matter_result`, `coach_matter_tell`. The behaviour instruction says when to begin one and that a
  practice, a check-in or the plan never is one.
- **No card for its own records.** In the person's own conversation the coach's
  tools need no approval (`src/ownTools.ts`, `answersHarness` on the capability),
  also while Auto-Approve is off. Any other tool asks as usual, a coach tool in
  another chat too, except the four of the matters. Deny rules and guarded
  Spaces win.
- **Words said in the conversation** reach a matter with `coach_matter_tell`: the
  model names the matter, the server takes the person's own message of that turn
  from the log (`wordsOfTurn`). Refused when nobody said anything in it: another
  person's message, a plan request, "Let's talk about my week", a wake.
- **Before a turn** of the conversation its open matters are listed for the model
  (`TURN_CONTEXT`, `openMattersBlock`), for its own person only. Titles and lines
  may speak of health, so no other chat, project or package gets them.
- **The chat** starts with the coach's short context, on the model, harness and
  approval setting of the conversation. A start that fails leaves no record and
  archives the chat.
- **Health.** `MATTER_HEALTH_RULE` in the prompt: nothing about health goes into a
  search, a form or a letter unless the person said so in that matter.
- **The page** lists them under «Що в роботі» / "In progress". Opening one opens
  the base's page of it.
- **Kept apart.** Their chats are not the coach's earlier conversations.
  `coachStatus.ts` counts them for the project's mark; the host gives no list of
  chats, so the ids come from one read per project and the session events.
- **Reminders** (`src/matterReminders.ts`). The base decides when a matter speaks
  (`takeReminder`: a question, a permission, a result, a failure, no answer; at
  most twice). The coach's own: its quiet hours, its three messages a day (these
  count too), and the master switch. While today's morning message is still to
  come and stands before midday, nothing is told apart: that message ends with
  "3 matters are waiting for you". «Пізніше» (`matters.later`) is the person's own
  hour and passes the day's limit; «Відкрити» marks it looked at and opens its
  page (`matter:<id>`), or the list (`matters`) when there are several.
- **A notice names nothing.** It stands on a locked screen and a title may speak
  of health: "A matter is waiting for you", or how many. The coach claims the
  turns, questions and permissions of these chats, so the host does not tell them
  with their title either, also when the coach is not to write at all.
- **Reset** deletes the records and results and archives their chats
  (`src/resetRoute.ts`), as it does with the coach's other data. The conversation
  itself is let go of: its chat stays, among the earlier ones, and the next words
  start a new one.

## Forms and links

- **«Коли писати»** (`widgets/RemindersForm.tsx`, one form shared by the sheet and
  the Coach settings page). First the one question, how often the coach may write by
  itself (Actively, Moderately, On schedule), with one sentence for the chosen answer
  (On schedule with every hour off says that nothing will come) and a
  button that stops every message (`prefs.enabled`). Then the hours: `Morning plan`,
  `Evening wrap-up`, `Weekly review`, `Before a practice`, `Before a task`. `Quiet
  hours` come last (task notices wait for their end, practices ignore them).
  A row is the name, its hour and a switch: name and hour are one button
  (`aria-expanded`) that opens one line of chips or time inputs and an example of the
  words the notice carries; the switch is its sibling. An off row keeps its hour in
  sight, quieter. Chips never wrap: the line scrolls sideways,
  opens with its checked chip in view (the line's own `scrollLeft`, never
  `scrollIntoView`, which would move the sheet) and fades, alpha mask only, at an
  end that hides more chips.
  A lead row's switch saves `null` and, on, restores the last value the form saw
  (else 10 min); quiet hours restore the last hours (else 22:00 to 8:00). The example
  mirrors the server's text (`taskPreviewBody` follows `taskNoticeBody` in
  `src/taskReminders.ts`; `practicePreviewBody` is pinned against
  `src/practiceNotices.ts` by `sheetsUi.test.ts`); a moment's is its own server text
  (`coach.moment.*`) with sample items.
  With every message stopped, rows and switches dim, stay operable and point at the
  sentence that says so (`aria-describedby`). Saves are optimistic and roll back with
  a plain message.
  The SDK has no notification-permission API, so the sheet cannot ask for it.
- **Calendars sheet** (`widgets/CalendarsForm.tsx`) reads `GET /calendars` and
  writes `PUT /calendars {selected}`: each source with a switch per account, one for
  all of them when there are several, `Connect` opens the provider's settings page
  (assumed to share the source id), and an account that is gone offers `Remove`. A
  source says how it is only when something is wrong. Loads when opened.
- **Links into the day** (`widgets/CoachLinks.tsx`): the template is registered with
  `navigator: "home"`, so a Coach project has its own menu in the navigator instead of the chat list.
  It starts folded: the row then says how much of the day is done (`1 of 3`), a press unfolds the
  menu without opening the page, and the next press folds it. The menu (`sidebar.project.leading`) is a `nav`
  of four host rows (`NavigatorRow`: the conversation, Path, About me, earlier chats). Each calls
  `openPage(personal-coach.home, resource, { projectId })` with the resource
  `today`, `path`, `about`, `chats`, and the one the page shows is marked: the page says where it stands
  through the entry's `place` (`widgets/place.ts`). A Coach project without an icon wears the coach's mark.
  New chat writes to the coach: it sends `compose` (the composer focused). The resource
  is a one-shot intent (`parseCoachIntent`, the same path as notification buttons, so one that
  arrives before the day is loaded waits for it); `week` and `week:<weekId>` bring the reader to that
  week's summary in the conversation. Then the page clears it with `openPage(…, null)`, so the same
  row can be pressed again and a reload does not replay it.
  One quiet line `Today · X of Y` above the composer of that project's chats
  (`session.composer.before`; the whole line opens the day). Both read the per-project client's `home.today.count`; neither polls.
- Host limit: the SDK has no rename-project call, so `Rename project` is not offered.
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
  re-armed) and for the end of the local day, when the messages of the new day
  are read. When it fires the store is re-read and the notice is filed through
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
  null, may wrap midnight; 22:00 to 8:00 for a new coach, and `null` is the person's own choice) }` and `settings` adds `eveningWrapUp { enabled,
  minuteOfDay }` (default off, 21:00). `PUT /reminders` keeps its five required
  fields and takes optional `eveningWrapUp` / `eveningMinuteOfDay` (absent =
  the evening choice is left as is). An hour newly chosen inside the quiet hours moves
  their edge (`quietAround`): a moment is held there without a word. `PUT /reminders/prefs` changes only the
  fields given (invalid → `invalid-input`).
  - *Coach moments* (schema v11, table `coach_moments(kind, enabled, minute_of_day, weekday)`,
    one row per kind of the project's store): `settings` is read from it
    (`dailyCheckIn` = morning, `eveningWrapUp`, `weeklyReview` with its weekday), and `PUT
    /reminders`, the beginning, `coach_finish_onboarding` and `POST /reset` (which clears it) write it.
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
- **Intake:** the answers of the beginning (`src/intake.ts`), written only by
  `src/lines/beginning.ts`. The coach reads them in `coach_read_context`;
  `completedAt` is stamped once, when the plan is asked for. The plan-building
  instruction designs for the `area` of the goal.
- **Start the plan:** `POST /plan/start` `{ proposalIds }` accepts each listed
  proposal that is still pending (the rest are `skipped`), sets `rhythm:
  "active"`, `rhythmConsentAt` (first time) and onboarding `complete`, fills
  only unset reminder defaults (`taskLeadMinutes` 10, `practiceLeadMinutes` 10;
  `enabled` and the quiet hours untouched) and switches on the evening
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

**A suggestion that replaces another** (schema v14, `coach_proposals.replaced_by`).
The propose tools take `replaces`, the id of a waiting suggestion (`not-found` for
an unknown one, `conflict` for a decided one). Once the plan has begun, a goal or
practice suggested again under the same title replaces the waiting one by itself;
tasks and plan changes do not. A newer change of the same practice always does. The
older one becomes `expired` with `replacedBy`, and accepting it answers `conflict`.

**A practice that changes** (`src/practiceChange.ts`). It changes where it stands, so
what was done stays with it.

- `PATCH /routines/:id` takes `title`, `cadence`, `preferredMinuteOfDay` and `minutes`
  (`null` clears either), `goalId` and `status`. A practice of one timed step is as
  long as that step, so a new length is the step's too; the length of several timed
  steps is changed with them.
- `earlier` (`coach_routines.earlier_json`, `{ cadence, until }`, at most 40) keeps the
  rhythms it had. A day is judged by the one that stood then: a later change makes no
  earlier day planned or free. "Every N days" counts from the day it was chosen. The
  schema version stays: an older server leaves the column alone.
- `coach_propose_routine_change` makes a `routine-change` suggestion: `change` holds only
  what will be different, `insteadOf` the practices it takes the place of, `end` says that
  it leaves the plan. `was` is never stored: while the suggestion waits it is read from
  the practice as it is. When its practices have left the plan and nothing is left to
  change, it becomes `expired`.
- `coach_propose_routine` refuses (`conflict`, with the ids) a practice under a name the
  person already has or at the same time of a shared day, unless `another: true`.
  `coach_read_context` carries `otherPractices`, with `today.routines` all the active
  ones, and `BEHAVIOR` tells the coach to look through them first.

## About the person (schema v13)

What the coach learns about the person over time: health conditions, injuries,
limits, medicines, allergies, sleep, food, energy, routine, mind, experience
and resources. The person stays in control of every word. Model and validation
live in `src/about.ts`; the tables are `coach_about`, `coach_about_topics` and
`coach_asks`.

- **Facts:** `{ id, topic, text (1-300), avoid? (..200), since? (..60), state:
  "now" | "past" | "asked", source: "talk" | "start" | "person", sessionId?, createdAt,
  updatedAt }` (`asked` is the pending sensitive mention, see schema v14 below). Texts are trimmed, inner whitespace is collapsed and control
  characters are removed. At most 200 facts in all and 60 per topic. The same
  words (case and spacing ignored) in the same topic update the existing fact.
  A new fact makes its topic `known`; `nothing`/`never` keep the facts, and
  `never` (or the route) closes an open ask of that topic. Topic views are
  `{ topic, guard, state: "open" | "known" | "nothing" | "never", facts, askedAt? }`
  in fixed order. Guard topics (`conditions`, `injuries`, `limits`,
  `medicines`, `allergies`) bound every plan and suggestion.
- **Asks:** `{ id, topic, question, answers, state: "open" | "answered" |
  "passed" | "never", sessionId?, createdAt, closedAt? }`; at most one is open.
  When the person's next message reaches `sendToCoachThread`, an open ask
  becomes `passed` unless it was already marked `answered`.
- **Forgetting really forgets:** the row is deleted; `coach_events` payloads
  for about entities carry only the id and the topic, never the words. Reset
  clears the three tables. The words are never copied to outreach, moments,
  notifications, planner tasks, logs or session titles.
- **Routes** (project-scoped like every Coach route; unknown/foreign ids are
  `not-found`, bad input is `invalid-input`, an existing POST id is `conflict`):

| Method | Path | Body / answer |
|---|---|---|
| `GET` | `/api/personal-coach/about` | `{ topics, ask, keepSensitive }` |
| `POST` | `/api/personal-coach/about` | `{ topic, text, avoid?, since?, state?, source?:"start"|"person", id? }` → 201 fact; `id` restores a forgotten fact |
| `PATCH` | `/api/personal-coach/about/:id` | `{ text?, avoid?, since?, state?, topic? }` (`null` clears `avoid`/`since`) → fact |
| `DELETE` | `/api/personal-coach/about/:id` | 204 |
| `PUT` | `/api/personal-coach/about/topics/:topic` | `{ state: "nothing"|"never"|"open" }` → topic view |
| `POST` | `/api/personal-coach/about/asks/:id` | `{ state: "answered"|"passed"|"never" }` → ask |
| `POST` | `/api/personal-coach/about/:id/answer` | `{ keep: boolean, always?: true }` → fact or `{ forgotten: id }` |
| `PUT` | `/api/personal-coach/about/choice` | `{ keepSensitive: "ask"|"always" }` → `{ keepSensitive }` |

- **Agent tools:** `coach_remember_about` (`replaces` corrects a fact),
  `coach_forget_about`, and `coach_ask_about`. The ask tool refuses with a
  model-actionable message while another ask is open, when any ask was created
  in the last 20 hours, when the topic is `nothing`/`never`, and when the same
  topic was asked in the last 14 days; its topic parameter lists the allowed
  ids with a few words each, and on success it tells the model to end the reply
  without repeating the question.
- **What the model sees:** `buildCoachContext` adds `about: { guards, known (at
  most 25 newest first), notTalkedAbout, nothing, neverAsk, askedInLast20h }`.
  Guards survive every reduction step, and the smallest snapshot clips their
  texts to 120 characters. `buildCoachStateBlock` carries `limits` (active
  guards, at most 6 items of 110 characters, `text; avoid`) in every attempt;
  results and outreach are dropped first, limits never. `BEHAVIOR` (revision
  5) and `PLAN_BUILDING`/onboarding require reading `about` first, respecting
  guards, asking at most once a day when the answer changes the suggestion, and
  the not-a-doctor/red-flag rules.

## The coach's book and session behaviours (schema v14)

`src/book.ts` turns the coach's store records into one standing conversation over
`@polyth/standing-chat` (`standingRoutes({ prefix: "/api/personal-coach/standing", open, sessions })`),
mounted in `serverEntry.ts` with the same project scoping, person check and
local-only remote policy as every other Coach route. `open` returns null outside
the person's Coach project (404).

- **Book fields:** `timeZone` = the profile's; `sessions` = the thread and every
  older Coach chat of this person and project (top-level, owned, newest 400);
  `recordsSince` = oldest record time; `seen` = `coach_kv['standing:seen:<userId>']`.
  Setting it also moves the person's own read mark (`sessions.markRead`) of each of
  these chats that has unread words, up to what was on the page: the project icon
  counts by those marks, and the project lists no chats to open instead.
- **Records** (`bookRecords`, one indexed range read per table; schema v14 adds
  time indexes on practice results, measure entries, check-ins, weeks, proposals,
  about, outreach `sent_at`, cheers and holds): `moment` (sent outreach only:
  `outreachId, moment, title?, body, actions, action?, actedAt?, outcome?,
  itemId?, expiresAt?`), `practice` (result fields and `offer`),
  `task` (completed commitment), `measure` (`goalId, goal, label, unit?, value,
  previous?, baseline?, target?, best, turn, series?`), `milestone` (25/50/75/100%
  reached or goal completed), `week` (stored summary headline, next, days, done,
  planned), `proposal`, `fact` (within 90s in one chat folded into one record,
  `pending` when asked, a forgotten fact is an empty record with
  `forgotten: true`), `ask`, `cheer`, `checkin` (mood check-in with its note).
  Every record has stable `id = <kind>:<row id>`, `at`, `data` with only the
  listed fields and `words` = all human text for search; hidden/model-only text is
  never included.
- **Facts of the folds** (`bookFacts`, one query per table for the whole range):
  day `{ gist?, practice? }` where gist is the first of milestone/best measure
  (formatted in the person's locale, e.g. `6,5 км`), a remembered guard fact
  (its text), the practice title, the completed task title; `practice` is
  `done`/`easy`/`partial`. `week:<Monday>` gets the stored summary headline (with
  `weekId`, `done`, `planned`) or else the most telling day gist;
  `month:YYYY-MM` gets a milestone, else the best measure of the month, else the
  best week's headline. A day with nothing to say has no gist.
- **Sending:** every `sessions.send` carries the browser `clientId` as
  `clientOperationId`, so retrying the same submission id never makes a second
  message. A health reason that holds the load back is carried beside the due
  practice itself (home `held` and the agent context's today items).
- **Cheers** (`coach_cheers(id, date_key, phrase_id, text, about_day, created_at)`;
  `src/cheers.ts`): made right after a result, completed task or measure from
  `milestone`, `record`, `monthAgo`, `comeback`, `nth`, `easyDone`; text kept as
  said in the person's language (`resolveCoachLocale`). The ring shows the stored
  cheer of the day when there is one. Rules: at most two in seven days, one a
  day, never on a day with a new pain/injury/illness guard fact, never on a day
  after a miss unless it is `comeback`, the same phrase not within 30 days.
  `monthAgo` is in all 12 phrase catalogs (`Місяць тому {value} було межею.
  Сьогодні це звичайний день.` etc.).
- **Holds** (`coach_holds`, `src/holds.ts`, `src/holdRoutes.ts`):
  `coach_hold_practice { scope: "today" | "until_better", reason }` (reason ≤ 80
  characters, in the person's language) holds the due practices of today. Held
  items are not skipped and not missed: home's due items carry
  `held: { reason, since, scope }`, week/Path day states exclude them from due,
  no after-skip or silence message (nor practice notice) is sent for them, and
  `POST /api/personal-coach/hold/release { itemId? }` lifts one item's hold or
  every hold (`{ released }`), except what waits for the person's answer
  (`whole`, `doctor`: 409 for one item, passed over among all). `BEHAVIOR` revision 6 requires calling the tool in
  the same turn as advice to rest, naming warning signs first and never
  proposing more load in that conversation.
  The set words also write `doctor` (a warning sign) and `whole` (strong pain,
  until it is answered); the strictest hold of a day is the one that speaks.
- **Sensitive facts:** topics `conditions`, `medicines`, `mind` mentioned in
  passing (`source: "talk"`) are saved as `state: "asked"` while the profile's
  `keepSensitive` is `ask` (default). They are respected now: context carries
  them in `guards`/`known` with `pending: true`, state-block `limits` include
  them. They become `now` at once when they answer the coach's open or just
  answered ask on that topic, when typed in About (`source: "person" | "start"`),
  or when the person chose `always`. `POST /about/:id/answer { keep, always? }`
  keeps (`now`) or deletes the fact; `PUT /about/choice { keepSensitive }` sets
  the profile choice; `GET /about` returns it. Unanswered `asked` facts are
  deleted silently after 14 days. Tool descriptions tell the model to write in
  the person's voice with the examples «болить праве коліно», «засинаєш після
  опівночі», «приймаєш метформін».
- Reset clears the new `coach_cheers` and `coach_holds` tables and keeps the
  person's `keepSensitive` choice.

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

## REMATCH app sync

The REMATCH phone app shares its training statistics with one Coach project and
downloads the workouts the coach makes. The wire types are the app's
(`src/domain/coachWire.ts` in its repository); `src/rematchWire.ts` is this
side's reading of them. Contract v1; a breaking change becomes `/v2`.

- **Phone half** (`src/rematchRoutes.ts`), outside `/api`, so without a tenant:
  `POST /hooks/coach/rematch/v1/pair {code, device}` → `{token, deviceId}`;
  `POST …/sync` and `DELETE …/device` with `Authorization: Bearer rmt_…`. The
  token is the only authority, and the project is resolved again on every request
  (`personSpaceContext` → `coachProject`), so a removed person or project stops
  working. 401 makes the app forget its token, so it is answered only when it is
  certain; anything unclear is a 503. Bodies up to 512 KB, 30 calls a minute per
  phone; wrong pairing codes are slowed down, a right one never is.
- **Person half:** `GET /api/personal-coach/rematch`, `POST …/rematch/code`
  (`rematch://coach?v=1&u=<public origin>&c=<code>`; one use, ten minutes, in
  memory only; needs `POLYTH_PUBLIC_ORIGIN` to be https) and
  `DELETE …/rematch/devices/:id`. Page: the coach's ⋯ → Settings → REMATCH app
  (Settings → Packages → Personal Coach).
- **Data** (`src/rematch.ts`): `rematch.json` beside `coach.db`, mode 0600. Phones
  (token as SHA-256), the last snapshot, the app's catalogue, published workouts.
  `Start over` erases it and so ends the phones' tokens; disconnecting a phone
  keeps the data. A file that cannot be read is never overwritten.
- **Sync rules.** `stats` replace what is held when `seq` is not lower than the
  newest of that phone. A malformed row is left out and counted, never refused.
  What to send follows from what the phone reports in the same call, so a
  reinstalled app gets every live workout again. A withdrawn id is sent until it
  is reported `archived`.
- **Tools** (`src/rematchTools.ts`): `coach_rematch_read`, `_catalog`, `_publish`,
  `_withdraw`. A draft is checked against the catalogue the phone uploaded and the
  app's own structure rules (`src/rematchWorkout.ts`, a mirror of
  `validateStructure` in REMATCH: change both). Nothing is published while a hold
  covers every practice, or after strong pain. A pain report from the app is a
  question for the coach to ask, never a hold by itself.
- **Checking a real body:** put it into `test/fixtures/rematch-sync.<name>.json`
  without personal data; `test/rematch.test.ts` picks it up.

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
`milestones`, `projection`; plus `regularity`, `month` (heat map), `practices` and `finished` (tasks
completed from Monday on). Each of `practices` has `days` (the last seven, by rhythm alone), `week`
(Monday to Sunday of this week; a day it rests for health is not due) and `next` (the nearest day it is
still for, today included; `null` while it rests until better). A foreign or unknown project, or a
`goalId` that is not in that project, is `not-found`.

| Fact | Rule |
|---|---|
| Day state | The `home.week` rule (`classifyDay`): no due items `rest`, all done `done`, some `partial`, today with none `open`, an earlier day with none `missed`; after today `future`. Due = routines due by the cadence of that day (not before they existed) + planned commitments; done = routine occurrences + completed commitments. |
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
`nothingPlanned` > `progress`. None applies: `phrase` is `null`. Every name and value is filled from
a record; there is no streak or reproach wording. `uk` and `en` are plain sentences without shares, counts
of days or dashes between clauses (`phrases.test.ts`); the other ten still carry the numbers. A phrase is recorded as `coach_kv['phrase:last:<id>']`
= the local day it was first shown; it is shown again only on that same day (a refresh keeps its
line) or ≥7 days later. Text follows the stored widget locale (see Language); `uk` and `en` are
authored, the other ten (`src/phrasesCopy.ts`) are machine-translated and need a native review.
The loader reads at most 500 planned, 500 done and 500 occurrence rows over the 56-day history.

## Coach writes first (stage 3, schema v9)

The coach can write first, by rules over the person's own records. No model runs for any of it; the
model only learns what was sent and answered (`recentOutreach` in the context, last 7 days). Code:
`src/outreach.ts` (pure rules), `src/outreachNotice.ts` (text and buttons), `src/outreachActions.ts`
(one handler), `src/taskReminders.ts` (the one timer).

**Rhythm** («Коли писати», the first question, `PUT /settings { rhythm }`; `off` is shown as «За розкладом», On schedule; `start the plan` sets
Active). Switching to Active or Moderate stamps `rhythmConsentAt` once; Off keeps it.

| | Active | Moderate | Off |
|---|---|---|---|
| after a skip: an easy version the same day | yes | no | no |
| a gentler line in the practice reminder after a miss | yes | yes | no |
| after silence: one message | 3 quiet days | 7 quiet days | no |

**After a skip** (Active): a timed practice with an easy version, due today, with no practice result
(done, partial, easy) and no resolved occurrence, is detected at its start + max(60, minutes + 30)
minutes. The message offers the first anchor of 13:00 or 19:00 local that is ≥ 60 min after detection,
≥ 60 min from every other practice of the day, outside quiet hours and ≤ 21:30. No slot, no message
(the next reminder's gentler line covers it). Buttons: «О 13:00» (`later`: creates an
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
reminders, notices of matters, easy-later and outreach, plus the coach moments still to come today (read from
`coach_moments`: enabled, later than now, weekly only on its weekday, no row yet). A held or dropped initiative is recorded once with its
reason (`cap`, `quiet`, `rhythm`, `disabled`, or `late`/`stale`) and never retried that day. Reminders
and easy-later are never dropped by the cap.

**Already done.** The after-skip and easy-later cards also offer «Already done». It writes what the ring in the
day writes (`recordPracticeDone`: a `done` result without active time, so the question how it was and Undo
follow), once; a practice recorded meanwhile stays as it was, an earlier "not today" gives way, and what rests
for health is neither offered nor written down. A notice has room for two buttons: after-skip carries the slot
and «Already done», easy-later Start and «Already done» (leaving it alone says "not today"); with a hold «Not
today» takes the free place.

**Buttons.** A practice reminder carries Start and, with an easy version, «Easy · N min» (open, expire
at the start + 3 h), else «Already done»; a task reminder «Done» / «In an hour» (background, 12 h); outreach buttons expire at
the end of the local day. The practice `Start` and `Easy` buttons only open the run, so pressing them again always opens it. Keys: `personal-coach:outreach:<projectId>:<rowId>`; practice and task keys
are unchanged. The package registers one handler with `onAction("personal-coach", …)` when the host
offers it (a host without it delivers the same notices without buttons). The handler and the line in the conversation
share the code (`POST /api/personal-coach/outreach/:id/action { projectId, actionId }`); the first
answer wins and a later press on either surface answers `answered` with the stored line. A project
that is not a Coach project of the caller's Space, a missing row or an expired offer is `stale`.
`start`/`easy` hand `run:<routineId>:<full|easy>` (or `today`) to the app, an evening's `open`
`moment:<day>:<outreachId>`, a morning's "How is it now?" `line:<day>:<lineId>`, a week's `week:<weekId>`, a matter's `matter:<id>` or `matters`. `open` is
not an answer: it opens as often as it is pressed. `widgets/main.tsx` listens with
`onPackageIntent("personal-coach", …)` and `openCoachIntent` opens the page there; one pressed while
Polyth was closed waits for it.

**A tap on the notice itself** (`tap` in `deliver`, never drawn, only with `onAction`) shows and answers nothing.
A practice, a task and the coach's messages carry `show`, a matter's notice `open`. A practice or a task hands
`item:<id>`: the page goes to it as the offer, as its row (its part of the day opens) or, when done today, as its
record; the practice is not begun. A message hands its `moment:`/`week:`. What is gone (archived, cancelled, no
matter left) hands `today`, and an item the day does not hold lands there too.
The base cannot go to a day nobody has spoken in; on such a day `widgets/landOn.ts` brings the reader to the line.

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
  (the week named in the row's payload; plain `week` when it names none) to the app, so a tap brings the reader to that week's summary in the conversation. Until then the app shows Today.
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
  the notice; the weekly notice row carries `payload.weekId` and the `moment` record `weekId`.
- **Routes** (`src/weekRoutes.ts`, scoped by `projectId`; a foreign project or week is `not-found`): `GET /weeks?limit` (newest first, short form
  `{ id, weekKey, from, to, headline, pendingProposals, createdAt, acceptedAt? }`), `GET /weeks/:id` (the cards, each focus proposal with its current
  `status`), `POST /weeks/:id/accept` (accepts the still-pending proposals; `{ accepted, skipped: [{ id, status }] }`; sets `accepted_at` once, counted as
  person activity), `POST /weeks/:id/discuss` (one message into the person's one coach thread through `sendToCoachThread` (`thread: true` in the shared
  session flow): the summary as hidden `text` after the `<coach-state>` block, a short `displayText`; the only model turn; answers `{ sessionId }`, plus
  `startError` when the send was not confirmed).
- `home.latestWeek` and `home.reviewDue` read the newest `coach_weeks` row and fall back to the weekly reflection for data from before v12.
  `coach_read_context` carries `latestWeek` headline numbers (practice days, goal delta, best day and practice, pending proposals).
- The `days` phrase is one plain sentence (`weekDaysPhrase`: a quiet week, some practice, or most days: at least four and more than half of the
  planned ones). A stored week keeps the words it was made with.
- Copy (`weeksCopy.ts`): `uk` and `en` are authored; the other ten locales are machine-translated and need a native review.
