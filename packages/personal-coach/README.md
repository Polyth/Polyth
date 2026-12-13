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
`⋯` menu (`Calendars`, `Reminders` when the page is narrower than 360 px, `Coach settings`), a bell, a word row (`Today  Goals  Review · N  Chats`, a
`nav` with `aria-current`) and, under Today and Chats, the coach's last words
(the whisper) with the composer pinned at the bottom.

- **Today** (`widgets/TodayFeed.tsx`, ordered by `widgets/dayFeed.ts`, which is
  pure): `From earlier days`, `Today · X of Y` (`X of Y` is `home.today.count`,
  never recomputed), timed tasks, routines and one-line calendar events
  together (ended events hidden), `Anytime`, `Add a task`, collapsed `Done` and
  `Upcoming`, and `How are you right now?` (the check-in popover). The first open
  row is the focal one. A failing or slow `GET /calendar-events` never blocks or
  blanks the tasks and shows no error.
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
  on a phone). A master switch, then `Morning plan`, `Tasks with a time`,
  `Evening wrap-up`, `Weekly review` and `Quiet hours`, each a row that opens its
  choices in place (a host `Select` popover would dismiss the sheet). Switched
  off, the rows stay readable with their values and point at the "off" line
  (`aria-describedby`). Saves are optimistic and roll back with a plain message.
  Without the Schedule service only the task-lead and quiet-hours rows show.
  The SDK has no notification-permission API, so the sheet cannot ask for it.
- **Calendars sheet** (`widgets/CalendarsForm.tsx`) reads `GET /calendars` and
  writes `PUT /calendars {selected}`: one block per source, accounts as
  checkboxes, `Connect` opens the provider's settings page (assumed to share the
  source id), and an account that is gone offers `Remove`. Loads when opened.
- **Links into the day** (`widgets/CoachLinks.tsx`): a navigator row under a
  Coach project (`sidebar.project.leading`) and one quiet line `Today · X of Y` above the
  composer of that project's chats (`session.composer.before`; the whole line opens the day). Both read the
  per-project client's `home.today.count`; neither polls.
- Goals, a goal's detail and Review use the day's family: no panel boxes, a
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
  store, table `coach_reminder_prefs`, schema v6; kept across a data reset):
  `GET /reminders` answers `{ available, settings?, prefs }` where `prefs` is
  `{ enabled (master switch, default true), taskLeadMinutes (null | 0, 5, 10,
  15, 30, 60, 120; default null), quietHours ({ startMinute, endMinute } | null,
  may wrap midnight) }` and `settings` adds `eveningWrapUp { enabled,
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
    Scheduled chats are not moved.
- **Limits:** it is a notice, not an alarm: it follows the person's
  notification settings and is delivered only to the owner of the project.
  The index is rebuilt after startup from
  `host.projectTemplates.projects(COACH_TEMPLATE_ID)`. On a host without that
  method a reminder can still be set, but it is delivered only for projects
  whose owner this process learned from a route call, a tool call or
  `onProjectCreated`; after a restart those wait until the project is used
  again.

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
