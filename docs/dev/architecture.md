# Polyth architecture (as built)

Snapshot of the system as it exists on this branch. This replaces the old milestone
plan; nothing here is aspirational — every item is in the tree today.

The [session reading contract](../architecture/session-reading.md) defines
persisted reads, lifecycle activation, bounded replay and navigator pages.

## Orientation (read this first)

One-minute map for a new agent; everything after this section is the deep reference.

- **One UI, one server.** `apps/web` (React 19 SPA, esbuild) talks REST `/api/*` + WS `/ws` to `packages/server` (node:http composition root). Electron embeds it with a local server; Capacitor embeds the same build as a client of an existing server. The server wires every feature service and lazily spawns `opencode serve` per project through `packages/backend-opencode` — the only package allowed to touch the OpenCode process/API.
- **Truth lives in the event log.** `packages/session` stores append-only events in SQLite (WAL). Anything model-visible is appended before the UI sees it; `deriveMessages` rebuilds model history from the log (skipping `ignorable` events).
- **Contracts first.** `packages/contracts` is the normative surface — mostly types (DTOs, `SessionEvent`, `UiSlot`) plus a few runtime exports (`cap`, `CAP`, `UI_SLOTS`, `isUiSlot`, `MODEL_VISIBLE_TYPES`, `errorBodyText`). `packages/kernel` provides plugin scopes, capabilities, and slot contributions. Built-in feature services are wired directly at the composition root (`packages/server/src/index.ts`), not dynamically loaded; the kernel and the installed-plugin registry are the plugin seams.
- **Extending the server:** add a feature package exposing a `RouteHandler` and register it at the composition root — never edit `packages/server/src/http.ts`.
- **Extending the UI:** feature UI lives in the feature package
  (`packages/<feature>/widgets/`) and registers through `@polyth/web-sdk`
  (`defineWebPackage` → `WebPackageHost`: slots, widgets, system package
  windows, capabilities, settings, project context, reducers). The host owns the
  registries (`apps/web/src/slots.ts`, `widgets/catalog.ts`, `surfaces.ts`,
  `capabilities.ts`, `settings/registry.ts`)
  and renders contributions through `SlotHost`/surface hosts — never edit
  `App.tsx`/`Main.tsx` for a feature. Full guide: `docs/dev/ui.md`.
- **Feature packages** (one directory each under `packages/`): permissions, goals, files, editor, git, commands, terminal, multirun, fusion, walkthrough, schedule, planner, knowledge, github, usage, browser, dictation, models, hotkeys, plugins, ssh, secure-safe (Credential Vault), personal-coach, standing-chat, recap, task-trackers, workflow, example-feature.
- **Conventions:** erasable TS on Node >= 22.16 (type stripping; no
  enums/namespaces/parameter properties), explicit `.ts` on local imports,
  `@polyth/*` workspace imports, `node --test` + `node:assert`. Browser code
  may use ES2023 array methods (`toSorted`, `toReversed`, `toSpliced`,
  `findLast*`, `at`) and the WebKit 15.4 globals (`Object.hasOwn`,
  `structuredClone`, `crypto.randomUUID`): `apps/web/src/arrayCompat.ts`
  installs each only when missing, first in `main.tsx`, for older WebViews
  (the iOS app targets iOS 15). Other
  post-iOS-15 built-ins need the same treatment, and *syntax* cannot be
  polyfilled: a regex literal with lookbehind (`(?<=…)`, WebKit 16.4) or a
  class static block in browser code makes the whole bundle (a package entry
  included) fail to parse, so write those without it. A managed plugin UI or
  package entry that fails to import is retried with backoff and on
  foreground/online (`pluginBridge.ts`, `apps/web/src/packages/registry.ts`). Full rules: `/AGENTS.md`. Feature workflow: `docs/dev/README.md`.

## Topology

Workspace repository resolution, resource identity and editor/search behavior
are specified in [Workspace repositories and resources](workspace.md).

```
apps/web (React 19, esbuild bundle, no framework server)
   ├─ apps/desktop (Electron: starts a loopback server + bundled OpenCode)
   ├─ apps/mobile (Capacitor: connects to an existing Polyth server)
   │  REST /api/*        WS /ws (sessions, browser frames, dictation audio)
   │                     WS /ws/terminal/:id (JSON terminal frames)
packages/server (node:http composition root)
   ├─ kernel context (capability providers)
   ├─ session service (delivery, queue, steering, permission preview)
   ├─ RouteHandler chain (one per feature package)
   └─ runtime pool ── packages/backend-opencode ── `opencode serve` (one per project/cwd)
packages/session (node:sqlite WAL: events + projections + queue/org/profiles)
```

## Packages

| Package | Role |
|---|---|
| `contracts` | DTOs, `SessionEvent`, service interfaces, `UiSlot` union (types) plus runtime values: `cap()`, `CAP` capability keys, `UI_SLOTS`/`isUiSlot`, `MODEL_VISIBLE_TYPES`, `errorBodyText()` (reduce a non-JSON HTTP error body — including proxy HTML pages — to one readable line). The normative surface. |
| `kernel` | Scoped plugin contexts: `provide`/`inject`/`optional` capabilities (priority + registration order), `on`/`emit`/`waterfall` events, LIFO effect disposal, `contribute()` for UI slot items, `loadPlugin` with manifest requirement checks, profile resolver (bundles → ordered plugin list). |
| `session` | Append-only event store. `append` allocates monotonic per-session `seq` transactionally; projections (`SessionProjection`) are updated alongside; also owns queue items, folders, labels, projection-only session pins, agent profiles, and transcript text search (`searchMessages`: an FTS5 mirror `events_fts` of what the timeline shows — v28 indexes a message's `displayText` when it is JSON text, else `text`, and nothing when `displayText` is `""` — trigger-maintained, with `events_fts_keys` mapping `(session_id, seq)` to the FTS rowid — FTS5 cannot index its `UNINDEXED` columns, so every mirror delete must go through that key table, never `WHERE session_id = …` on `events_fts` (a full scan; per deleted event it stalled the server for minutes), prefix + stem + diacritic folding with the shared rules of `@polyth/session/search-text`, bm25 rank, scoped by Space/project through the projection join; `broaden` adds, while a page is short, chats that hold the words between messages (one bounded id set per word, intersected) and then words inside longer words among the newest messages (`via: "chat" | "substring"`); `searchEventText` is the unscoped compatibility wrapper; `said`, `searchSaid` and `saidDays` page, search and group the shown words of a set of chats in one Space, applying the timeline's hidden/auto-resume/conflict/rewind/recovery rules, with `plainLine` and `closestWords` from `@polyth/session/search-text`). The store registers `polyth_search_match(text, termsJson)` so SQL filters (session summaries `query`) fold Unicode like the client instead of SQLite's ASCII-only `lower()`. `deriveMessages` turns the log into model history (skips `ignorable`). Message search (`searchMessages`) can be limited to named sessions (`sessionIds`, at most 200; an empty list finds nothing), the broadened passes included. `@polyth/session/questions` holds the browser-safe rules for reading a question form and checking its answers, shared by the web form and the watch. A package route that keeps a request open until a chat moves (a client without a WebSocket) takes `SERVER_SESSION_WAITS` (`session.waits`): a wake is only a hint, and the route reads again through its own scoped services. |
| `backend-opencode` | The only OpenCode integration point. Spawns/attaches `opencode serve`, translates its SSE into `RuntimeEvent`s, maps canonical session ids ↔ backend ids, applies behavior/MCP config (`createConfigApplier`), imports pre-existing OpenCode sessions, and snapshots native task state. Delegated agents are canonical Polyth child sessions, not OpenCode task snapshots. |
| `permissions` | Monotonic fail-closed rule engine; scopes user/project/session; deny beats allow; "always" persists a rule at the chosen scope. |
| `goals` | [Session goals](goals.md): objective audits (`keep`/`done`/`stuck`), canonical descendant waits and reports, bounded continuation, pause/resume and durable admission recovery. |
| `recap` | Optional idle-session recap + grounded next-step suggestion, plus key callouts (`src/callouts.ts`): heuristic must-know items from the last completed turn quoted verbatim from their source, with an explicit, verbatim-checked model pass at `/api/sessions/:id/assist/callouts`. Dismissed callouts are a browser-local preference (latest turn per session, `widgets/calloutDismissals.ts`), never written to history. Disabled by default; owns its generation lifecycle, quiet-time settings, freshness-checked read route, and timeline/settings UI. |
| `personal-coach` | Optional durable goals, commitments, routines, and coaching state, as a private project template (one store per Coach project; routes, tools and context scoped to a Coach project). Its page is one standing conversation over `@polyth/standing-chat` (`widgets/CoachPage.tsx`): the stream with the offered practice, agenda and records, and views Conversation, Path (`widgets/PathPage.tsx`), About me (`widgets/AboutPage.tsx`), plus sheets for reminders, calendars and earlier chats (`widgets/CoachSheets.tsx`). A practice (`widgets/PracticeRun.tsx`) runs on timestamps and is kept locally until the server records it; coach moments run on the package timer (no agent turn); optional read-only calendar events come from `SERVER_CALENDAR_SOURCES` and are never stored. Contracts in `packages/personal-coach/README.md`. Disabled by default. |
| `standing-chat` | Shared base for a standing conversation that never ends: one counterpart, one stream, time as its only axis. Server half (`@polyth/standing-chat/server`) mounts owner routes (`contents`, `day`, `search`, `seen`, and `matters` when the owner has them) over a `StandingBook` the owner opens per request; the owner keeps chats, records and matters and the base stores nothing. Browser half (`@polyth/standing-chat/widgets`) is `createStandingStream` + `Standing`, the words, talk, canvas and pieces a variant composes; `personal-coach` and `agents` stand on it. See `packages/standing-chat/README.md` and the ADR `adr-conversation-view.md` section "Standing conversations". |
| `files` | Path-jailed file service: tree/stat/read (revision = mtime+size), revision-guarded `write` (stale `baseRevision` → `conflict`), binary-overwrite refusal, mkdir/rename/delete/upload, scored file search (shared with palette + mentions). Explorer + file `ResourceProvider`; does not own CodeMirror. The raw-content route `/api/files/raw` answers single byte ranges (`Range: bytes=start-end`) with `206` + `content-range` and `accept-ranges: bytes`, or `416` when unsatisfiable, so browsers can seek media without refetching the file. Read-only views (`read`, `stat`, `readRaw`, local and SSH) also accept an absolute path: inside the project it is an ordinary jailed path; outside it only the folders and file types of the installation-wide policy open (`src/externalReads.ts`, `GET`/`PUT /api/files/external-reads`, instance owner only; default the temp folder plus the inline-safe media/PDF/text types; a `revision` advances with each save and a stale `expectedRevision` is `409`, written to disk before readers see it; the Settings section autosaves it on blur). The request is checked before the disk is touched and again after symlinks resolve (SSH: lexical only); a refusal is `403`. Writes never leave the project. Settings → File editor → *Files outside the project*. |
| `editor` | Sole CodeMirror 6 owner: one `EditorView` per visible group, `EditorState` retained per tab, honest language grammars (JS/JSX/TS/TSX/JSON/YAML/Markdown, plus an owned Python stream mode in `widgets/python.ts`), word/language completions and bracket closing. Its scoped TypeScript language workspace (`/api/editor/language`) answers definition, references, rename, completion, hover and diagnostics. Packages add language smarts through the data-only `editor.intelligence` slot (`widgets/intelligence.ts`); the optional `code-intelligence` package registers the TypeScript/JavaScript provider. Registers Authoring and Development workbench profiles. |
| `git` | Porcelain wrapper: status/diff/show/stage/unstage/discard/commit/log/graph/branches/checkout/stash/fetch/pull/push/worktrees, diffHead/diffRange for review flows. Session-scoped Git routes resolve an owned worktree cwd server-side. A running turn reads status when a tool finishes and on a slow fallback (`noteGitActivity`, `useGitStatus(…, "turn")`), an open view every 2.5 s; a slow read spaces out the next one, an unchanged answer keeps its object so no effect re-runs, and readers of one checkout share a read on the server. |
| `commands` | Slash commands + `#alias` snippets: project (`.polyth/commands`, snippets in `.polyth/snippets`) and user scopes, `$ARGUMENTS`/`@file`/`!cmd` template expansion, CRUD for the settings UI. |
| `terminal` | Terminal sessions on a real PTY when the optional `node-pty` dependency builds (full-screen TUIs, true resize), falling back to piped `node:child_process` shells (COLUMNS/LINES exported, resize → SIGWINCH) otherwise; the shell is an explicit `SHELL` or the OS account login shell (`os.userInfo().shell`), so a Finder-launched macOS app gets the user's zsh instead of POSIX `sh`, and on macOS an environment naming no locale gets `LANG=en_US.UTF-8` so zsh does not run in the C locale and break multibyte prompts; Settings → Terminal can pin another installed shell per Space (`GET/PUT /api/terminals/shell`, `auto` default, choices from `/etc/shells` + PATH or pwsh/powershell/cmd on Windows, validated on save and again at spawn — a stale choice falls back to auto; local terminals only, SSH keeps the remote `$SHELL`; server-owned harness install/sign-in terminals instead run through the system shell — `/bin/sh` or `cmd.exe` with a verbatim command line — on this machine, and are listed as `purpose: "harness-setup"` in every Terminal view of the project); create/list/close/rename; bounded per-terminal replay ring (default 200 KB, UTF-8-tear-safe) replayed on every `/ws/terminal/:id` attach; terminals survive socket drops — close only via REST or process exit. The web client renders through its own VT emulator (`packages/terminal/widgets/terminal/emulator.ts`): cell grid + scrollback, 16/256/truecolor SGR, alternate screen, mouse reporting, OSC 8 links, DSR/DA replies. |
| `preview` | Dev-server lifecycle per project: script detection, `PORT` injection, status events, URL for the iframe preview. |
| `multirun` | N parallel one-shot runs (model/agent matrix) inside a session; per-run progress events; pick-a-winner. |
| `fusion` | Multi-model answers + small-model synthesis with weights, attribution, disagreements. |
| `start` | Start, every person's starting point (`packages/start/README.md`): one Polyth Agent per person per Space in their private folder (Personal project, else their "Only me" room), a ~300-token router charter with layered `.agents/start/` files read on demand, a weekly digest whose wake a sandboxed script skips for free, and What's new (announcement tour, Show me spotlight, New marks) from the `PACKAGE_GUIDES` handbook packages contribute. |
| `walkthrough` | Replay tab (`src/replay.ts`): event-log-derived play/step/scrub through the last turn's (or a chosen turn range's) file edits with before/after panes, per-file filter and jump to the originating message; see `packages/walkthrough/README.md`. Generated diff walkthroughs (stable hunk ids, digest-keyed cache) + structured review generation (`ReviewAssessment`) shared with the review flow. |
| `agents` | **Agents** (package id `agents`, `@polyth/agents`; installed as `schedule` before 2026-10-23, so its manifest lists `formerIds: ["schedule"]` and the host moved its data at boot). Routes `/api/schedule`, webhook URLs `/hooks/schedule/<token>`, the rail capability `schedule`, widget ids `schedule.*`, the `schedule/run-started` event and `via: "schedule"` keep their names: `/api/agents` is the host's harness-agent list, and the others live in saved layouts, other services and session history. The service key is `agents`. A task is an agent: `title` = name, `prompt` = standing instructions (charter), `target.mode` = context policy (`new-session-per-run` fresh, `dedicated-session` rolling, `existing-session` one chosen session). Wakes: at/every/cron cadences (IANA zones) or `manualOnly`; Run now accepts an optional user note. Rolling agents continue their last session and start a new one when the charter/model/harness/profile key changes, after a compaction, or when `contextWindow.fraction` reaches `rotateAt` (default 0.6; unknown occupancy keeps the session but repeats the charter); agents whose sessions leave a summary also rotate by tokens and quiet time (see Conversations). A new session receives charter, notebook, the previous session's handover when there is one, the wake and the last 3 journal notes, or beside a handover at most 2 from other sessions (`src/agentPrompt.ts`, shared with the editor preview). While the `polyth_agents` tool is on, an owned agent's new session is also told which agent it is, when it wakes and the exact calls that change its schedule and notebook (`selfLines`; not a repository agent, a light check or a closing run), so it neither looks for them in files nor keeps time with timers. **Memory:** for an agent with one owner (`keepsCells`: `ownerUserId`, not a loop file, not a chosen session) `src/agentMemory.ts` keeps records in the memory package's `agent` layer, reached through the service registry (`memory` → `agentAccess`) without a package dependency. `Remember:` lines become active facts; they wait in the run record as `remembering` until written, so a restart loses none, and lines the store could not take go to the notebook. The librarian mirrors each session's summary (`kind:episode`) and threads (`kind:thread`) there, and the facts a digest found: active only when the person said them, else candidates, which are never recalled. A compaction's summary is kept as one more episode. A summarised session is archived 24 h after it last moved (one session a tick, 30 a day for an agent; never the current one, a busy or queued one, one that waits on a person, or one with an unanswered question for up to 7 days; only sessions the agent's own runs made); a deleted session leaves its summary tagged `source-deleted`. Once more than 30 summaries are older than 30 days, the oldest month (at most 60 of them, one month a day) is folded into a `kind:summary` record of at most 2000 characters and its sources are superseded after it is read back. Its owner can make the agent forget a conversation (`POST /api/schedule/<agentId>/cells/<sessionId>/forget`, optionally deleting it): its records are forgotten, a monthly one that held it is rebuilt from the rest or dropped, later prompts and `agent_recall` leave it out, and no run goes on in it unless its owner picks that chat; a running one is not deleted (`conversation-running`). A run that starts a session gets the agent's facts within 6000 characters, the size of a notebook (those that bear on the run first, then the newest, each whole), and at most 6 records and 2400 bytes of summaries and threads that bear on the person's words, or on the events and duties that woke it (the project's exclusions apply); a later run of the session gets at most 1200 bytes of records it was not shown (`cells.shown` in `runs.sqlite`, cleared by a compaction). Without the memory package, with the project's memory off (or read-only, for writes), or when a call fails, the agent works as if there were none: `Remember:` goes to the notebook and the prompt has no memory block. Daily budgets (runs/tokens/cost over 24 h) are checked before a scheduled run, never mid-run; exceeding one trips the agent until the window has room; `pauseAfterFailures` trips it until the user resumes; at most 4 scheduled runs are in flight host-wide. Journal = run records with the run's last `assistant/message` (bounded by `clipReport`: cut at a paragraph, line or word, never inside a code block, ending in "…"; the page also ends an older record cut mid-block before its open fence) and summed `usage/recorded` tokens/cost, derived from the session log. `POST /api/schedule/draft` asks the account small model for a draft from a description or a session excerpt; it only pre-fills the editor. Overlap and catch-up policies, run history (50 in the document; a run past that stays there until the archive has it, up to 200), file-authoritative Markdown loops under `<project>/.agents/loops` (an `agentProfile` is applied on create and send). A run stays `running` until its admitted turn emits `turn/stopped` in the target session (read after the run's own `schedule/run-started` seq, following `queue/dispatched` when the prompt was queued); a run whose outcome cannot be confirmed is `unknown` and is never replayed. How an unfinished turn ends is read from its `turn/abort-requested`, and decides what the run does (`src/runSettlement.ts`): a stop someone asked for (`reason: "user"`, any source but the approval timeout) ends the run as theirs (`stopped`, `cause: "person"`: no failure of the agent, no continuation, no notification); a person's message that cut in (`reason: "interrupt"`), or one that reaches a cut session before any continuation, redirects the run, which follows the turn that message starts and reports its result (`steered`); the tool watchdog's and a restart's cuts (`tool-watchdog`, `runtime-epoch`) are continued by the server and stay the same run; every other cut (no abort request at all, a turn error that is not final, a server continuation that did not come within 15 min, or within 2 min of a restart's cut) the run continues itself: once it has read the session to its end, and after a delay (20 s, then 3 min), it appends `schedule/run-resumed {runId, attempt, cause}` and sends a continuation prompt on its current route (`composeResumePrompt`: inspect what the last steps left, never repeat a step that took effect, carry on), at most 2 times (`DEFAULT_MAX_RESUMES`). The marker is what makes it safe: settlement replays the session from the run's marker after a Polyth restart, and a continuation whose marker is already in the log is never sent again. A run `start()` finds still `running` (left by the process a restart replaced, or by an earlier enable) is carried over: once it has read its session, a turn or prompt still open there with nothing new since marks it `recovering` (since when; the card and row read "Waiting to resume after a restart"), and unless the server's boot recovery closes and continues that turn within 45 s (`RESTART_RECOVERY_MS`) or the session reads `working` (the turn outlived the restart), the run continues it itself at once; a server continuation a carried-over run was already waiting for gets 2 min more at most. The server's closure of the cut turn (`runtime-epoch`) arriving after the run's own continuation does not end the run. While a run is `recovering`, a wake the `skip` overlap policy would drop waits behind it instead and runs once it settles (one at most; the schedule's clock moves on). Final errors are not continued (`auth-expired`, `model-unavailable`, `quota-exhausted`, `context-full`, `invalid-attachment`, `unsupported`). A failed run records `cause` (`person`, `cut`, `route`, `error`, `approval`, `start`), `resumed` and `steered`; a start refused with `epoch-pending` (the session's runtime is being replaced, nothing was sent) is tried again after waits of 1 s, 4 s, 15 s and 85 s inside the same run record (`START_RETRY_CODES`), and a run that never reached its session (`cause: "start"`) spends nothing of the daily budget. A start that failed with `outcome-unknown` before the prompt was handed to a session (the runner marks the error `unsent`; most often the harness did not confirm the new session) is tried again once after 2 s, with a new session (`startUnsent`); `runtime-unavailable` is not, since the session service has by then waited about 10 s for that harness itself (`RUNTIME_ACQUIRE_RETRY_MS`), and a failure once the prompt was handed over is never tried again, because it may have arrived. What the person wrote to a run that failed without reaching a session is not lost: the next run that starts within 24 h (not a heartbeat or a closing run) is told it once, before its own input, as words that never arrived (`unheardRuns` in `src/agentPrompt.ts`; at most 5 messages of 2000 characters, files are only counted), and the failed record is then marked `toldLater`; a run the person stopped is not brought back. Agents due in one tick, and agents woken by one event flush, start together (within the limit on runs at once), so a slow start holds up no other agent; at most 4 wake scripts work at once and the others wait for a place. A run's start waits for nothing that only helps it: the agent's memory opens alongside, and one not open when the prompt is composed is left out and given to that session's next run. A run that follows one that was cut, errored or refused is told so first in its prompt (`unfinishedRun`). Besides the notify policy, the person is notified at once of a failure only they can clear (`failureNeedsPerson`: a refused route, an expired approval, any failed run they started) and of the stop a failure streak causes. A notification is the agent's own message: its title is the agent's name alone and its body the report's sentence (`notify`'s `title`; `agentNotice.ts` words failures in the agent's language, Ukrainian or English). Once a day, in the first look after the quiet hours end (08:00 in the agent's time zone, at latest 11:00), an enabled agent with an owner sends one morning notice (`dayOfAgent`, `morningWords`): up to three things of a few words each and how many more, put together by rule without a model. It holds the matters a reminder is due for, then the requests its reports left open (`openNeeds`), then, only with `notify: "updates"` and a scheduled wake that day, what is set aside for the next wake. It stands in place of that morning's reminder and counts as one of the day's two; with nothing to say there is none. What was said is kept beside the matters in `matters/<agent>.morning`. **In its own words:** the first wake of a person's local day between 05:00 and 14:00 may open it (`opensDay`, `agentMorning.ts`; recorded on the run): its prompt asks for a hello by name (`SERVER_PERSON_NAME`) and up to three things for today. Only an agent set to notify on every update gets it, one per person and day, never in a conversation; a quiet or failed run passes it on. The two do not repeat each other: a run opens no day on which one of the person's agents already sent its notice (`dayOpened`), and an agent whose own report opened the day sends no notice (`saidHello`). Every new session's prompt also carries the working rules after the charter (`WORKING_RULES`: nobody watches the run, finish the job, keep each tool call under 5 minutes, end the turn on a `polyth_wait` for longer work instead of watching it with `sleep`, leave durable traces because a turn can be cut, spend the host carefully, report the outcome first), and a continuing session their one-line reminder. A turn that ends without a `Report:` line while background work it started still runs (a tool call with `run_in_background: true`, or `Monitor`, not yet followed by as many wakes) does not end the run: it records `background {since, tasks}` (the tasks are the agent's own descriptions, data) and waits, at most 60 min after that turn and stopped by Stop, for the hidden user message that wakes the agent; the woken turns are the run's, and its report is the final message of the last one. Another person's message, another turn or another run's `schedule/run-started` ends the wait with the last turn's words (`src/runSettlement.ts`). A run that still settled without a `Report:` line (its wait ran out, or it never waited) is marked `lateReport: "watch"`: about once a minute for 24 h its session is read again from its marker (`scanLateReport`), and when a turn its own background work woke (a hidden message, before any person's message, unwoken turn or other run) ends with a Report line, that report replaces the record's summary, signal, headline and needs, adds its notes and summed usage, and notifies like any report; schema 6 marked each agent's newest 10 finished runs `backfill` once, put right the same way without a notification. **One notice for the whole work:** a run marked so is only a step while its work goes on by itself (`ScheduleRunner.goesOn`: a turn under way, an armed wait or live background work in its session), so it is kept as `untold` (since when) and neither the person nor the agents that wake on it hear of it. That is asked 2 s after the run ended and again with each look for a late report; once nothing goes on, or after 6 h, the run is told as it stands. The run its wake starts takes `untold` over, so a chain of waits is told once, by the report that ends it; for an agent set to notify on every update that is also so when it breaks down. What the report asks of the person (`needs`) is told at once, and what a person's message or another run took over is not told again. Before every turn in a session whose newest run is `untold` or waits for background work, a `TURN_CONTEXT` block repeats that the whole run still owes its `Report:` line (`UNFINISHED_RUN_CONTEXT`), because a wake's message names only what it waited for. Tasks persist per Space in `packages/agents/schedule.json`. The session menu offers "Make an agent…" (`sidebar.session.actions`). Chat agents create and manage agents through the `polyth_agents` tool and `polyth-agents` skill (`src/agentTool.ts`, registered on `harness.capabilities`): `list`/`get`/`create`/`update`/`run` in the chat's project (or another project of the same Space), acting for and owned by the turn's person; `create` defaults to on demand (`manualOnly`) with rolling memory and takes name, charter, description, icon, colour, notebook, notify, an optional cron schedule and heartbeat; `update` removes either one with `null`, which the input schema admits as a validation branch so a harness that checks arguments cannot drop the null and leave the old wake in place. An agent that already set two timers of 30 min or more in its own conversation within a day gets no third one from `polyth_wait` but its own clock and the call that changes it (`clockTimerAnswer`, through the wait package's `guardTimers`): such a timer is one more turn over the whole conversation beside its runs. The skill routes "create an agent in Polyth" here instead of to a delegated child session, a harness agent file or an AGENTS.md persona. Turns no run started (`src/outsideTurn.ts`): when the host's `SERVER_TURN_STARTED_BUS` tells of a turn in an agent's own session that the person, another chat or background work began, `turnStarted` records it as a run with `outside: person|chat|wake` and follows it through the same settlement, so its work, requests and report stand on the agent's page; such a run never continues or reroutes the turn itself, and another chat's words set no `Next wake:` or duties. A session whose runs have all left the document is still the agent's: its newest archived run says so (`RunArchive.newestIn`), here, for the claim on its turn notifications and for session events. A turn that only keeps the cache warm (`keepAlive`) is no run. Event wakes (`src/agentEvents.ts`): `session` triggers (a session in the agent's project completes/fails/is stopped, from the host `SERVER_TURN_STOPPED_BUS`; delegated children and stops with a pending provider-limit resume are ignored) and `agent` triggers (another agent's run in the same Space completes/fails); optional field filters; pace = quiet period (debounce, capped at 5×), `latest`/`batch` coalescing and a per-hour limit that holds events until a slot frees. Matching events persist on the agent before anything runs; an agent never wakes on its own sessions/runs; event chains stop at depth 3. Event text reaches the agent marked as data. `POST /api/schedule/trigger-preview` replays the last 24 h of session stops (or the followed agent's runs) through the same rules. Webhook wakes: an anonymous `POST /hooks/schedule/<token>` (outside `/api`, so it never resolves a tenant; the 32-byte URL token is the only authority, shown once in the create/update response and stored only as its SHA-256, so it is never shown again — Settings offers "Get a new address", which saves only the wakes with that wake under a new id so a new token is issued and the old URL stops working; body ≤64 KB, 120 calls/min per wake, unknown and removed tokens answer 404; the body reaches only that agent, as data). Integration wakes: packages publish through the host `AGENT_EVENT_SOURCES` registry (`register`/`publish`/`subscribed`, plus `subscriptions(source)`: every active wake with its agent, owner, types and filters) to agents in the same Space (optionally one project). A source descriptor may name extra filter `fields` the editor offers; a publication with `target: { agentId, triggerId }` reaches that one wake only, and only that agent's owner sees it in trigger previews — sources that read with the owner's account must target. Event `url` is shown to the agent as the event's link. The `polyth_agents` tool sets `eventTriggers` (session/agent/integration; webhooks and wake scripts stay in the editor) and `list` names the registered sources. GitHub (`packages/github/src/repoWatch.ts`) publishes `push`, `issue-opened`, `pull-request-opened`, `comment`, `discussion-opened`, `discussion-comment` and `release` for the repository of a wake's `repo equals owner/name` filter (default: the project's origin remote): one poll per owner account and repository every minute with conditional (ETag) REST reads, discussions via GraphQL every 5 minutes, access decided like the owner's own request (personal account, else the installation for the instance owner, else nothing), the first read of a feed is a baseline, and per-Space cursors in `repo-watch.json` deliver what changed while the server was down (at most 20 items per feed); Monitoring publishes `memory-high`/`load-high`/`service-down` when a warning newly appears. It samples every minute, projects with a subscribed agent first and then every other project, and only a project whose policy grants agents metrics or services; a warning seen within the last 15 minutes is the same episode; a new warning in a project without a subscribed agent opens one `sysadmin` incident chat (with `origin` `monitoring`/`alert`) or, while that incident is less than 2 hours quiet, only notifies on it (an archived chat stays closed), bounded by the incident limit and persisted per Space in `packages/monitoring/incidents.json`, and one host's warning is claimed by one project (`decideDispatch` in `packages/monitoring/src/alerts.ts`, see [Monitoring](monitoring.md)). Context and cache (`src/agentCache.ts`, `GET/POST /api/schedule/:id/context`): a new session's prompt starts with the unchanged charter so its prefix is cacheable; the agent page shows session occupancy against `rotateAt`, the estimated charter/journal/wake layers, per-run cache share (`cacheRead / (input + cacheRead + cacheWrite)`, provider-normalized) and the provider's documented cache lifetime (from `@polyth/usage/cache-ttl`). Rolling agents may set `whenFull: "compact"`: a session found at `rotateAt` when a run in it ends is compacted afterwards (`SessionService.compact`), so no run waits for it. After a run that carried the person's words, or that they started by hand, the compaction waits until they have been quiet for 3 minutes (`COMPACT_QUIET_MS`; a run that starts meanwhile goes first into the full session and its own end decides again), because the session queues what is sent during a compaction behind it and a person most often writes again right after an answer; after a wake of the agent's own, or once the session is at 85 % (`COMPACT_NOW_FRACTION`), it is compacted at once. A message sent while a compaction runs is still queued by the session behind it. The charter is repeated once after a compaction (also by a message queued behind it), never merely because the session is full; the package remembers its own compactions in memory for this, since a harness that measures its context right after compacting (Claude Code) replaces the gauge's `compaction.lastAt` before the next run reads it; harnesses without compaction start a new session at the next run. `keepWarm: "auto"` sends a short keep-alive turn just before the cache expires between scheduled wakes only when the harness has measured cache reads, the provider documents a lifetime, the agent is within budget and idle, and the keep-alives cost less than a cold start (read 0.1×, write 1.25× of input price); for an agent whose sessions leave a summary it first asks `chooseThread` what the run at the next wake will do and sends nothing (plan `new-session`) when that run starts a new session, and a keep-alive never counts as an exchange for the idle rules; keep-alive stops are never published as session events. Repository agents: `.agents/agents/<id>.md` (format `agent/v1`, see [content-bound trust](content-bound-trust.md)) alongside legacy `.agents/loops`; the editor's File view edits the same text (`src/agentFile.ts`, browser-safe) and round-trips exactly with the form; `POST /api/schedule/:id/file` exports an app agent or converts a trusted loop; the wake preview's dry run lists the latest events with why each would or would not wake the agent. Wake scripts (`src/agentScript.ts`, server-only): any event wake may carry `script`, the body of `function (events, agent)` run after the pace in QuickJS compiled to WebAssembly (`quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync`): no files, network, process or host objects exist inside; input crosses as JSON; 16 MB memory, 256 KB stack and a 50 ms interrupt per run. Its `agent` input is `{ name, runsToday, lastRunAt, waitingFor: <open request texts>, lastReport: {signal, headline, at} | null }`. It returns `{ action: "run", note? }` (the run records the note as `note`, apart from the person's `input`; the prompt carries it under its own heading as the wake script's words, which may quote event data, never as the user's, and the page shows it with the run's events, not as the person's bubble; event runs written before this stored the note in `input` and are moved once on load), `"skip"` or `"pause"`; any error or other value skips the wake and is recorded in the event log. Scripts are syntax-checked before an agent is saved, are part of an agent file's trusted content, and can be tested on the latest matching events (`POST /api/schedule/script-test`, no state changes). Runs record approval requests waiting in their session (`waiting`, read every 2 s at most while one is open); `approvals` can deny a waiting permission or stop the run after a timeout (default: wait for the person). Backup models: `fallbackModels` (≤8 harness-qualified refs, priority order; none for an `agentProfile` agent) are tried after the main route only when that route is refused outright — at admission when create/send throws a route code (`ROUTE_FAILURE_CODES`, e.g. `invalid-model`, `auth`, `model-unavailable`, `runtime-unavailable`, quota/rate limits; an uncoded or uncertain error is never retried), and mid-run when the turn stops with `rate-limited`/`quota-exhausted`/`overloaded`/`auth-expired`/`model-unavailable` (or a rate/quota/overload retry plan), through `SessionService.resumeNow` with the backup's model and pinned harness; the run records the backup that served it (`backup`, 1-based). A route pinned to a harness whose latest check says it is signed out, or whose CLI-reported sign-in has ended, is refused before create/send with `auth-expired` and a message naming the login (`harnessSignInRefusal`); a check still under way is not waited for, and when the runtime then refuses the route its answer, if there by then, gives the reason; the agent's screen warns about that login beforehand ([sign-in end](../architecture/multi-harness.md#sign-in-end)). Every run starts on the main route again. Permissions: `permissions` (`ask`/`routine`/`all` = session auto-accept `off`/`on`/`all`; absent = inherit) is applied to the run's session before the prompt is sent — always on the agent's own sessions, only when set on a chosen chat; raising it requires an owner and goes through the owner's guarded session service, so an account that may not auto-approve fails the run instead of escalating. "For all next sessions" on a permission card of the agent's own session (`widgets/AgentFutureApproval.tsx`, on `session.permission.notes`, also when that session is open in Chat) saves the level the card's Auto-Approve or Allow all turned on as this `permissions`; it only raises, and is not offered for a repository agent or an agent without an owner, whose run a level would fail. Reports (`src/agentReport.ts`, browser-safe): every prompt ends with the report protocol; the last `Report: quiet|update|alert — <headline>` line of a run's final message becomes the run's `signal` and `headline` (an answer without one counts as an update headed by its first line; failed/unknown runs carry no signal), `Remember: <note>` lines (≤8 per run, each ≤300 characters, outside code fences) are appended to the agent's `notebook` (≤6000 chars, oldest bullet notes give way, a person's prose never), `Needs you: <what> — <why> — <link>` lines (≤3; the link is an http/https address or a chat's `[@Title](polyth://session/<id>)`) become the run's `needs`, `Resolved: <the same words> — <what was settled>` lines (≤6) settle earlier requests that ask the same (`sameNeed`: the same words, or one opening with the other's) and keep what came of it (`done.note`, ≤100 characters) unless the same report asks them again, and the stored summary keeps only the prose. `Artifact: <project-relative path or http(s) URL> — <title>` lines (≤12 per report, outside code fences, the title optional) become the run's `artifacts` with `source: "agent"`, refs normalized: a project-relative POSIX path without `..`, an absolute path only inside the project root, an http/https link ≤2048. Polyth adds `source: "auto"` ones (`src/runSettlement.ts`): files the run's turn wrote or edited (`extractChangedFiles` from `@polyth/contracts/tool-edits`, absolute paths only inside the run's project folder, ≤20, `at` = the tool event's time) and http(s) links in the final message (≤8); `mergeArtifacts` keeps the agent's first, dedupes by ref, ≤24, and the field is absent when empty (`AgentRunArtifactDto` in `packages/session/src/webApi.ts`). **Next wake.** A request for the agent's next wake rather than now waits in `task.nextWake` (≤8, oldest first, owner view only): the person keeps one from the composer's “Keep for its next wake” choice (`POST /api/schedule/:id/next-wake {text}`; `PATCH …/next-wake/:noteId {text}` says it in other words and `DELETE` takes it back, each 404 once a run has it) or `polyth_agents` action `next-wake`, and a run that carries the person's words may relay one with a `Next wake: <what to do>` line (≤3; lines from any other run are ignored; a re-read report replaces that run's own). The next wake that is not a conversation with the person carries them once under “The user asked for this wake” and removes them on admission into `run.carried` (a refused start keeps them; a cut run's follow-up repeats them). A heartbeat carries them only when no scheduled run is ahead. A conversation with the person is only told what already waits, never uses it up. A request stays open until the person marks it done (`POST /api/schedule/:id/runs/:runId/needs/:index {done}`, owner only, which settles or reopens every copy of the same request) or the agent resolves it; `openNeeds` lists what is open across the journal (newest wording, first date, at most 6, nothing older than 30 days), each wake's prompt names it to the agent so it neither asks again nor forgets to close it, and the agent's page lists it once above the conversation (`widgets/AgentStandingEntries.tsx`, see [UI](ui.md#what-waits-for-the-person-on-an-agents-page)). What the agent closed it may ask anew; what the person settled stays settled. Whether the person's own words answer what it asked is the agent's to tell, never guessed from the words: the questions and decisions made since the person last wrote, and older ones with nothing but their talk since (`askedBefore`, `answerable`), are marked for it as what these words may answer, in the wake's prompt or, for a turn the person began in the conversation itself, in a `TURN_CONTEXT` block (`requestsContext`, ≤1.2 KB, only for the agent's owner), and its report closes each with `Resolved:` or keeps it with `Not resolved: <the same words>` (a protocol line only when it names a request of an earlier run). For those the report says nothing of (`unsaidOf`), one direct small-model completion decides (purpose `agent-request-answer`, `src/agentAnswer.ts`, 8 s); without a clear answer from it the question asked last counts as answered, and a decision always stays open. What an interim message was taken to settle, the report of the work it waited for (the run its wake starts, or a late report) can still keep open or say what came of it (`settleNeeds`). While a run reads the words, or they wait in the queue, such a request waits for the agent and not for the person, so `waitingNeeds` leaves it out of the page, the status and the companion glance; a run that fails or a `Not resolved:` brings it back; the page shows the headline above that prose, so the protocol asks the agent not to open its message by restating it, and to leave out the Report line while it waits for background work. A finished run also keeps `timeline` (≤20 entries: the first line of each passing message and each background wait with when it woke; the final message is not one of them). Quiet runs are filed silently: they never publish agent events, never notify and are left out of journal notes. A report that only asks again for what already waits (`repeatedReport` in `src/agentHold.ts`: each of its `needs` is still open from an earlier report, the newest report that asked them has the same numbers in its headline, and this signal is no stronger than that one's and the original ask's) is filed as `quiet` with `repeat: {of, signal}`, so a request notifies once and the page counts such reports in the quiet fold ("asked again"); a person's own conversation runs are never downgraded. Holding wakes (`src/agentHold.ts`): every event run keeps `marks` (per news item a key of kind, source/trigger, outcome, title, event, JSON `title`/`host`/`severity` with digits blanked, and the largest percentage it states). While a request to the person is open and the newest finished run was an `ok` event run less than 3 h ago (`HOLD_RECHECK_MS`), a paced event batch whose every mark that run already saw, with a figure that moved less than 2 points, is held before any wake script: logged as one coalescing `held` event-log entry (count + the open request), never run. The person's message, settling the request, other news, a moved figure or the 3 h recheck wakes the agent again, and that wake's `note` says how many repeats were held. Heartbeat (`src/agentHeartbeat.ts`): `heartbeat {everyMinutes 10–1440, activeFrom/activeTo (local minutes, may wrap), timeZone, checklist}` adds frequent checks inside the rolling conversation (a heartbeat requires `target.mode: dedicated-session`); beats have their own clock (`nextBeatAt`/`lastBeatAt`, never moving `nextRunAt` or `runs`), are skipped without a journal entry while the agent works or the host is at its run limit, are not caught up after downtime, respect budgets, and their turns are not offered to session-event wakes. With `random: true` the agent paces itself: every gap is drawn at 0.5–1.5 of `everyMinutes`, grows with the streak of quiet beats (`quietBeats`, reset by news, a failure or the person), up to a bound set by what the agent looks after (×1 urgent, ×2 normal or unknown, ×4 relaxed). That need is judged once per charter, checklist and duties by the opt-in Judgment use `agents.pulse-need` (`src/agentNeed.ts`, kept as `beatNeed`); only an agent judged to watch nothing rests (`nextBeatAt: null`) after 6 quiet beats, while it has neither duties nor a checklist. With `light: true` (the default for new agents) a beat runs in a new short session from the charter and notebook, on `beatModel` first when one is set, and leaves the rolling conversation's state untouched; that conversation's next own run is told what light checks reported since its last one (`untoldLightReports`, marked `toldRolling`). A quiet light check leaves no conversation: its session is deleted (`deleteLightSession`, only when the run's record and the session's log both show nothing else is in it; archived when it cannot be) and its run names none; one with news gets a `light` cell, which only the age rule and "forget conversation" read. The `polyth_agents` tool (rolling memory) and the editor give this to a new agent by default, about every 240 minutes, 08:00–22:00. Notebook: a new session's prompt carries it; a continuing session gets it again only when the person changed it (`notebookRev`/`notebookSentRev`); notes the rolling session wrote itself do not re-send it. Feedback: `POST /api/schedule/:id/runs/:runId/feedback {verdict: up|down|null, note?}`; feedback no run has heard is listed in the next prompt once and marked `delivered` at admission. `POST /api/schedule/:id/seen {at}` moves the person's read mark (`seenAt`, never backwards, never ahead of the clock); `POST /api/schedule/:id/stop` aborts the agent's runs in progress. A run started with a message from the person queues behind the run in progress instead of being skipped; the person's messages to one agent are handled one at a time. A further message while one waits joins it: texts joined, files concatenated, a later explicit continue/new choice wins; a waiting scheduled wake becomes the person's run, a waiting event wake stays one (its events, script `note` and the schedule's clock kept) and carries their words. A join is refused, never cut: 413 `payload-too-large` when the joined text would pass `AGENT_INPUT_LIMIT` (8000 characters, `src/agentThread.ts`; a single message is trimmed to it and the composer's box takes no more) or the files 50 (`MAX_RUN_ATTACHMENTS`), and 409 `conflict` while a one-off run of a file version waits; the page puts the refused words back in the box and says why in the person's language. The person's waiting start is saved in the task (`queuedStart`, with the display list `queued`) until the save that records its run removes both, so a restart neither loses nor repeats it: `stop()` starts nothing that waited, `start()` waits again behind a resumed run or sends at once, and a saved start that no longer validates (or a malformed `queued` entry) is dropped on load. While the agents are stopped or starting again (shutdown drain, package disabled), nothing runs: the person's message joins the saved start and goes after `start()`, a wake without their words (Run now, a one-off file version) is refused with 503 `unavailable`, scheduled, event and heartbeat wakes wait with their events kept on disk (also those that arrive while a wake script runs into the stop, unless that wake was removed meanwhile), and a wake that waited behind a run in memory only (a plain or one-off wake under the `queue` policy) becomes a skip that says so (with its trigger and events). Consumers of `runNow` treat `unavailable` as "later": a Knowledge track step keeps its one-shot task armed for the first tick after the restart. `start()` first lets the observers the stop released let go (at most 10 s; one that lets go later is followed again once it has, and its run counts as at work meanwhile), so their runs are followed again from their sessions before anything saved is sent. A message holds the agent's message lock until its run is admitted, at most 30 s. A repository agent's waiting start whose file changed to an untrusted version is not sent: it becomes a skip that keeps the person's words, files and the reason. `packages/agents/schedule.json` carries `v` (schema 6). Where a waiting message goes is fixed when it queues (the runner's `thread` hook, the same decision as `followUp`); at execution only that session is checked again (gone, archived, outside the project or Space, not an agent session, a changed key or full → a new conversation with that reason; the 8 h window is not checked again), while a rolling agent follows its ongoing conversation. The owner's view lists the waiting messages as `queued` (each with the session it goes to; absent = a new conversation) and `followUp` names where the waiting run goes, since the next message joins it; `queuedStart` is never shown and other people see neither — except on a repository agent, which every Space member owns, so its waiting messages are everyone's, like its history. Cells and handover: for a one-owner agent that is neither a loop file nor bound to a chosen session (`keepsCells`; every other agent has none of this), each session is a cell (`src/cellStore.ts`: tables `cells` and `cell_budget` in the run archive's `runs.sqlite`, schema `user_version` 2 (it renames version 1's unused `cells.used_tokens` to `base_tokens`), brought up in place in one transaction; the store has its own `RunsFile` handle, so a locked file costs only the call that met it and a damaged one is logged and the agent runs without cells). A run opens or reopens its session's cell and closes the one it leaves unless another run still works there. A closed cell's handover (the capsule, at most 1200 characters, `src/agentCapsule.ts`) is built from its run records: dated lines with the person's words and the reports (400 characters each, the newest one as many as the other lines leave room for), then up to 3 open requests; a session with only quiet or skipped runs and no words from the person has none. When the person spoke in the session or it holds two or more exchanges, one direct small-model completion (purpose `agent-cell-digest`, `src/agentDigest.ts`: input at most 12,000 characters, 12 s) may replace it with a summary plus at most 8 threads, 5 facts and 12 keywords; without a small model, or when the call fails or the day's calls are spent, the text from the records stands. The librarian (`src/agentLibrarian.ts`) runs on its own 60 s timer: it closes cells quiet for 8 h, makes at most one model call per tick across all agents and at most 20 per agent per UTC day (those asked for right after a person's message included), retries a failed digest with a doubling delay from 5 min up to 6 attempts (with no small model it tries again after 1 h, uncounted), and once per process gives older sessions their cells and record-built capsules, one agent per tick and off the run path. A new session's handover is the newest of the last 3 cells with something to say, the one the person's message answers first, not counting cells that hold no run (a start that failed; the newest 20 are looked at); it never waits for a model: a cell still open is told from its records, and a closed one gives the model's digest it already has, else the capsule from its records. When a person's message left the conversation, its digest is asked for once that message was sent (`Librarian.digestSoon`), and serves later sessions. The prompt quotes it as information, not instructions, with at most 5 open threads; a closing run gets none. When the person's message starts the new session and the handover is of the conversation that message leaves, the prompt also quotes that conversation's newest report (at most 4,000 characters, `HANDOVER_REPORT_CHARS`) and a record-built capsule only names it; other runs get the capsule alone. The librarian takes secrets out with `redactContinuity` (`@polyth/session`) from the run texts before a capsule, a digest request or a quoted report is made of them, and from every string of the model's answer before it is cut and stored. Deleting an agent removes its cells. Conversations (`src/agentThread.ts`, browser-safe; the runner and the owner's `followUp` preview share it): the person's message to a fresh agent goes on in the session of its newest visible exchange (their own words or a report that says something) for 8 h after it ended (`FOLLOW_UP_WINDOW_MS`), unless they ask for a new conversation (`continuation: "new"`; `"continue"` overrides only the quiet-time and token-growth rules), its instructions/route key changed (a run recorded before runs kept their key counts as unchanged), its context reached the default `rotateAt` (a fresh agent ignores `whenFull`/`rotateAt` and never compacts on its own; a session compacted otherwise goes on with the charter sent again), or the session is gone, archived, outside the agent's project or not an agent session (`purpose: "agent"`); scheduled and event wakes of a fresh agent always start a new session, and a rolling agent follows its rotation rules (`"new"` rotates it). An agent whose sessions leave a summary (`keepsCells`: one owner, not a loop file, not a chosen session), fresh or rolling, also starts a new one once the session has grown by 60,000 tokens (`DEFAULT_CELL_BUDGET_TOKENS`; a compacting agent compacts instead) and, unless it compacts, after 8 h quiet, or 1 h once it has grown by 20,000 tokens and no run is at work in it (`idleLimit`). Growth is `contextWindow.usedTokens` less the cell's baseline: what the session held when a thread decision first read it after a settled turn (`Librarian.baseline`, kept once in `cells.base_tokens`), so the harness's own prompt, tools and skills are not counted; without a baseline or a token count neither size rule applies, and the person's explicit continue passes them. The new session starts from the summary of the one it leaves (a waiting message promised a new conversation keeps that id as `left`), and an explicit resume skips these rules. An agent bound to one chosen session refuses `"new"` (400). `continuation` is `auto`, `continue`, `new` or `close`. `continue` with a `sessionId` goes back to an older conversation of this agent: the id must be in its history, and `agentThread.ts` `resume` checks only that the session exists, is not archived and is an agent session, so the 8 h window, a key change and a compaction do not refuse it; the run route answers 400 for a `sessionId` without `continue` and for `new`, `close` or a chosen session on an `existing-session` agent, and one 409 `{error:"conversation-unavailable"}` for an unknown, foreign and unhealthy id alike. `close` (`index.ts` `closeConversation`) answers 409 `busy` while a run works or a start waits; with no current conversation it is `new`; otherwise it starts a closing run in the current conversation (`closing: true`, trigger `manual`, no input) that writes at most 8 `Remember:` lines and ends `Report: quiet`, and the person's message waits in the durable queue for a new session with reason `closed`, whose prompt says what mattered from the previous conversation is in the notebook; `auto` never follows up a session whose newest run is a closing run. Every run records its session's `key`, `continued` when it went on in an earlier session, and `fresh` with the reason when it carried the person's words (or rotated) yet started a new one. The owner's view of every task carries `followUp` — where the next message goes (`{sessionId, at, until}`, `until: null` = no limit, or `{reason}`) — from the same rules. Automatic conversations (`conversations: "auto"` on the task and in the agent file; absent = manual, and a task one person creates without stating a mode is stored as `auto`): the person never picks — the run route and `runNow` answer 400 for any `continuation` but `auto` and for a `sessionId`, `closeConversation` refuses, and the page shows no choice and no “Continue here”. A fresh agent then decides when the run starts (a waiting message's promised thread is ignored): by the same time, key and context rules as above, at once and without a model. When the person's words went on in a session, one direct small-model completion after the send (`requireDirect`, purpose `agent-conversation-topic`, the account small model of the agent's owner; `src/agentTopic.ts`) is shown the last 4 exchanges of that session and the message as data and answers `{"same": bool}`. A clear “new” marks the session `mixed`: a later message starts a new one after 1 h quiet instead of 8 h (reason `topic-changed`), while a quick follow-up still goes on in it; only when it leaves a summary and has grown by 20,000 tokens does the very next message start a new one from that summary. The mark is kept in memory only, by Space, agent and session, so a restart forgets it; a failed or unusable check leaves the time rules. A rolling agent in automatic mode only loses the choice; its rotation rules are unchanged and no small model is asked. The editor asks the person to confirm the extra usage before it turns the mode on. A message may carry up to 50 files already uploaded under the project's `_inbox/` (`attachments`, file/image only, validated like a session message) and may be files alone; they reach the session as ordinary message attachments. While a run works its newest step (`activity`: a tool with a bounded copy of its input, or the newest line it wrote or thought) and `steps` (tool calls so far) are read from its session by the settlement observer and saved at most about once a second; `activity` is dropped when the run ends. Notifications: `notify` (`alerts` default, `updates`, `off`) decides which finished runs notify through the host `SESSION_ATTENTION_SERVICE.notify`, naming the agent's owner as `recipient`: a run's session is created by server work and sent `via: "schedule"`, so it has no notification owner of its own, and the host (`packages/server/src/packageNotify.ts`) records that person first — only while they are a member of the session's Space, never in place of a recorded owner — and logs a notification that still has nobody to reach instead of dropping it silently; a failure streak that stops the agent notifies unless `off`; the package claims the routine turn notifications of the agent's own sessions (`claimTurnNotifications`), so a quiet heartbeat never becomes a "finished" notification, while approvals and questions still notify as usual. Sessions the runner creates carry `purpose: "agent"` and `origin` `{source: "agents", wake: <the wake that started it>, label: <agent name>}`; the web package claims that purpose with `host.sessions.claimListing`, so they are read from the agent's diary rather than the session list. Presentation: agents appear at the top of each project's session list (`sidebar.project.leading`) as a foldable "Agents" group (folded per project on this device, Alt-click folds every project; folded, the header still shows who waits, has stopped, works or has news — amber when the news is an alert); the group is a navigator section for capability `schedule`, so the list options can hide it, and while the Agents header row is shown it unfolds from that row (rows only, the folded summary on the row) instead of repeating in the list — see [UI](ui.md) `sidebar.project.leading`). The default glyph is `bot` (the robot the Agents window carries); `src/agentPrompt.ts` `AGENT_ICON_IDS` is the picker's ordered set and `widgets/AgentGlyph.tsx` `AGENT_ICONS` maps each id to a glyph, falling back to the robot. A row reads as a chat row: the agent's glyph, or its state mark (while it works its own glyph with an arc travelling round it, amber shield, red `!`, unread dot), the name, and the elapsed time (the same clock as its page's status line and its conversation's live turn) or next wake; its menu (right click, ⋮, long press, Shift+F10) runs or stops it, pauses or resumes its wakes, marks it read, renames it (also double click/F2), lists its Conversations (its sessions, newest first, each opening in Chat), opens Settings, duplicates or deletes it. An agent's session opened in Chat leads its header with Back to the agent's page (`session.header.back`: the host's Back control with the agent's mark and name). The composed wake prompt (charter, notebook, journal notes, events, report protocol) is sent with `displayText` (`UserTurnInput`, server-package only): the chat, title, prompt navigation/recall and queue rows show only the person's words from the agent's composer, and a wake without them shows no prompt at all, while the model, compaction, recovery and memory still read the whole text. A row opens the agent's page **in place of Chat** (`host.pages`, page `agents`, resource = agent id; no package window): `widgets/AgentScreen.tsx` is one standing conversation over `@polyth/standing-chat/widgets` (`widgets/agentStanding.ts`, kinds and entries in `widgets/AgentStandingEntries.tsx`), with views Conversation, Memory and Settings, the stream built from the journal and live run, and the agent's name, status and actions in the header. Failures, quiet checks, reports and wake notes are entries of their own; what a report asks of the person stands in its own bubble with the answers on the person's side (`widgets/AgentNeeds.tsx`); artifacts (`widgets/AgentArtifacts.tsx`) sit beside the stream once the screen container is at least 980 px (container query `agent-screen`) and otherwise behind a header button with a popover, filtered All / From the agent / Found only when both sources exist, kept in `localStorage` `polyth.agents.artifactFilter`. Artifacts (`widgets/AgentArtifacts.tsx`) sit beside the stream once the screen container is at least 980 px (container query `agent-screen`) and otherwise behind a header button with a popover; they are shown only for an agent that has any, filtered All / From the agent / Found only when both sources exist, kept in `localStorage` `polyth.agents.artifactFilter`. The composer is the standing base's one field with the agent's own attachments and send path (`send` in `AgentScreen.tsx`): files go to `_inbox/`, the quiet chip chooses where the words go (continue the current conversation, a new one, close and start new, keep for the next wake, or an earlier conversation), and the unsent draft is kept per agent on this device. A refused message returns to the box ahead of anything typed since, only for the agent it was written to. The composed wake prompt (charter, notebook, journal notes, events, report protocol) is sent with `displayText` (`UserTurnInput`, server-package only): the chat, title, prompt navigation/recall and queue rows show only the person's words from the agent's composer, and a wake without them shows no prompt at all, while the model, compaction, recovery and memory still read the whole text. Both sides speak in bubbles (`bubbles` of `Standing`). A waiting request is the agent's last message (`widgets/AgentRequests.tsx`): a permission in the words of what it would do, a question with its short answers, the host's own card (`session.permission.requests`) where a line cannot say it whole, and Credential Vault's own form (`session.secret.requests`) for a key. A letter or an invitation it wants to send is one message with every word of it (`widgets/AgentLetter.tsx`, `letterModel.ts`): Send, Change (the composer then writes to the letter alone, and the agent's new wording replaces the old one in place), Don't send, a pencil to change it by hand, its versions, and ten seconds to take it back; the agent's chats are registered with `holdsOutgoing`. A run keeps of a letter only whom, about what, when and what became of it (`letters`, `src/runLetters.ts`), so after a reload a sent one is a short line. A message sent while the agent works waits as a bubble of its own and can be changed, sent now or taken back (`queued`, saved with the task). Details of a run and its files open by a long press, or from the dots under the message (`AgentDetails.tsx`, `AgentFile.tsx`: what the run changed in a file is marked, computed by `@polyth/git/edit-fragments`). Memory and Settings are the other views of the same page: Memory (`widgets/AgentMemoryTab.tsx`, keyed by agent) holds, in order, the notebook, “What it knows” (facts: search, needs review, pin, edit up to 300 characters, forget), open threads (close), conversations (summary, open, forget; the conversation itself only with its unchecked box, the notebook never) and costs (estimated prompt and memory sizes, today's summaries, context and cost), then feedback history. Only the owner of an agent that keeps a memory sees the records (the `/api/schedule/<id>/memory…` routes); an agent without one owner, or in a project with memory off, shows the notebook, one sentence why, feedback history, and context and cost. A notebook of more than 10 lines can be sorted into facts: nothing is selected at first and a line leaves the notebook only once it is a fact; Settings (`widgets/AgentEditor.tsx`) is the page behind the three dots: actions, folded rows that say their value, and under "Fine-tuning" other wakes, memory and conversations, failures and overlaps, limits, how the conversation looks and the agent's file; it saves itself part by part (`widgets/agentSettingsStore.ts`, rules in [ui.md](ui.md#behind-an-agents-three-dots)). Without a resource the page is the agents' home: what waits for the person across agents (answerable in place) and every agent by project; resource `new` starts a new agent (describe it for a draft, start from scratch, or pick a template). Tasks that post into one chosen chat (`existing-session`) are listed apart as that chat's scheduled messages, not as agents. **Weekly review** (`agentReview.ts` pure, `agentReviews.ts`; what starts one, what it may propose and how it is answered: [ui.md](ui.md#the-weekly-review-of-an-agent)): records in `reviews/<agentId>.json` beside the Space's document, chats with `purpose: "agents.review"`; `POST /api/schedule/<agentId>/review` starts one and `POST /api/schedule/<agentId>/proposals/<id>` with `accepted` true, false or null answers a suggestion, both only for the agent's owner. **Recall tool** (`agentRecallTool.ts`): `agent_recall`, read-only, offered only in the own conversations of an agent with one owner (never matters or other chats). `query` returns at most 8 records of the agent's memory layer, 220 characters each, and counts them as shown; `open` + `words` returns at most 2000 characters (the matching message and its neighbours, only the person's and the agent's words, redacted) from a summarised conversation in the agent's own session set that is not forgotten and still in its project and Space. |
| `planner` | **Planner**: plain scheduled prompts, separate from Agents (`schedule`). A task = title + prompt + cadence (once / daily / weekly / monthly / interval / custom cron, IANA zone) + target (`new-session-per-run`, `dedicated-session`, `existing-session`) + overlap/catch-up policies. Runs send as the task's owner (`plannerTurnAdmission`), stay `running` until the admitted turn's `turn/stopped` after the run's own `planner/run-started` event, and become `unknown` (never replayed) when the outcome cannot be confirmed; history is capped at 50. Agents schedule into their own session through the auto-approved `polyth_planner` package tool (`packages/planner/src/agentTool.ts`; `create`/`list`/`cancel`): it only ever creates an `existing-session` task for the calling session in the grant Space, owned by the turn's person (`ToolExecutionContext.actorUserId`, none for system work), resolves `HH:MM` / wall-clock / RFC 3339 times in an IANA zone (default: the server's), allows at most 10 active tasks per session and repeats no faster than 5 minutes; list/cancel see only that session's tasks. No charters, journals, budgets, event wakes or `.agents/loops` (those stay in `schedule`, so a repository file never fires twice). Tasks persist only per Space in `packages/planner/planner.json`; a task whose project has no Space is refused, so the package writes nothing into the shared data root and is removable as one folder. In the chat it posts into, a task shows on a line above the composer (next run, its actions, the chat's other planned tasks) and each run as a timeline fact before its prompt (`widgets/ChatSchedule.tsx`; see [UI](ui.md), "A chat's planned runs above the composer"). UI: a mobile-first list scoped to the shell's current project by default (following project switches; the person can pick another project or All projects for the browser session), with a Next up card, upcoming runs grouped by day, Paused/Done filters and templates, and a task page with a cadence editor and live next-run preview; layout adapts through container queries. Enabled by default and direction-universal (`projectAffinity` has no `directions`), so its launcher arrives in every project's rails: top for operations/home/wellbeing/finance, right otherwise. |
| `work-progress` | Removable: a page for the work a chat hands out ([ui](ui.md#the-page-of-a-big-work)), its sign in the chat's corner and one limit in dollars for the main chat and everyone it opened. `GET /api/sessions/:id/work` (`?brief=1`, `?limit=` entries), `PUT …/work/limit`, `POST …/work/finish`; any chat of the work may be named, a reader needs to read it, a change needs `collaborate`. Facts come from the chats' own rows and logs (`src/work.ts`, pure), no model is asked and nothing of its own is stored: the limit, a refusal and the question it asks are ignorable events of the main chat (`work/limit-set`, `work/limit-held`, `ask/opened`, `ask/closed`). Provides `SERVER_DELEGATION_GATE`, which whoever starts a chat for an agent asks first. The limit works on a local-trusted server only. |
| `knowledge` | Space-owned notes, specs and plans in SQLite under `spaceStorage(space).packageDir("knowledge")`, with revisions, tags and search; attaching logs `knowledge/attached` (exact revision + digest) before the model sees it. Project memory is the `memory` package's own store, see [Memory](memory.md). |
| `github` | `gh`-CLI-backed repo/issues/PR list, PR detail/files/diff/comments, failure-first checks aggregation, guarded review submit + risk/confidence labels. No tokens stored. The shared `code-hosting` list view debounces search (350 ms), caches each project/query result in the browser (fresh for 60 s, then shown and revalidated in the background), drops a project's cached lists after any write, and its Refresh button bypasses the cache. **Pull request watch** (`@polyth/code-hosting/watch` engine, GitHub source and wiring in `packages/github/src/prWatch.ts`): a chat watches one of its pull requests (`POST /api/github/pr/watch`, `/stop`, `GET …?sessionId=`; the agent's `watch_pull_request` tool and `polyth-watch-pull-request` skill; *Watch in this chat* in the PR view). Polyth polls as the person who started it (their account, resolved on every poll like their own request; the installation `gh` only for the instance owner) — 60 s while checks run, 3 min when quiet, backing off on errors — and wakes the chat with one hidden turn (`hiddenUserMessage`, the person's facade, `via: "schedule"`) carrying the failed checks of the head commit (annotations and the failed-step log tail of GitHub Actions jobs) and new comments with file and line. Only repository members (OWNER/MEMBER/COLLABORATOR), the acting account and review bots can wake the agent; strangers' comments are counted (`heldComments`), never sent, and bots' plain comments are ignored. Nothing is sent while the chat is busy; each failure (`sha:check`) and comment wakes once; the wake text and its operation id are persisted before the send, so a retry after a restart replays the same admission. A watch ends on merge/close, Stop, a new watch in the same chat, 8 wake-ups, 72 h without change, 6 h of failing polls, or when its person leaves the Space or its chat is gone. Watches persist per Space in `packages/github/change-request-watches.json`; timeline facts are `github/pr-watch` events (`phase: started|woke|ended`); the person is notified (`SESSION_ATTENTION_SERVICE.notify`, one key per watch) once per commit when all checks pass, and when the watch ends on merge/close, the wake limit or an outage. |
| `usage` | One canonical event-log analytics pipeline with Session, Project, and Global scopes. Prompt-cache health (`src/analytics/cacheHealth.ts`): last cache activity, provider TTL only when known, and cache burn (tokens re-written after expiry) with a countdown on the session card, and the shared cache facts (`@polyth/usage/session-cache`); keeping a cache warm moved to `keep-warm`. `usage/recorded` events become normalized observations; server aggregation owns accurate range totals, cache/cost/token accounting, turn timing, TTFT, steps/retries, throughput, project/model/harness breakdowns, and bounded drill-down. Unknown telemetry remains unknown; provider identity is only an attribution dimension. Opening is cached end to end: the browser persists reports, identity and the limits snapshot in `localStorage` and warms them at activation, the runtime id is stable per storage root so a restart keeps them valid, and the server re-reads a session log only when its tail advanced or a collector-relevant field changed (not on status ticks), relabelling cached reports on title/status changes instead of rebuilding them. Limits pace status uses projected consumption at reset when an observed rate is available; otherwise it compares consumption to the steady window budget after five minutes have elapsed. Forecasts require two observations spanning at least five minutes in the current reset window, after the latest counter decrease. The UI labels projected capacity as remaining at reset at the current rate; budget differences use unsigned percentage points above/below budget and are hidden when a forecast exists. A placeable Limits widget shows the current harness/model's limits, chosen sources, or all sources in one of seven display styles from the same limits service and shared limit preferences; it adds no second quota path. |
| `browser` | Shared user/agent Chromium context per canonical session, generic package-tool permissions, background activity, optional workspace reveal, user takeover, paced CDP frames, Space-scoped access and redacted durable audit. See [Browser](browser.md). |
| `dictation` | Server streaming dictation protocol: lifecycle via REST, PCM chunks via `/ws` with acks + `(id,seq)` dedupe + replay-from-last-ack, `SttAdapter` seam plus `createWhisperSttAdapter` (finalize-once WAV upload to any OpenAI-compatible `/audio/transcriptions` endpoint); the service takes an adapter *provider* so capability follows live settings. Agents set spoken reminders through the auto-approved `polyth_say` package tool (`packages/dictation/src/sayTool.ts`; `create`/`list`/`cancel`, text ≤300 characters, now or via `inMinutes`/`at`/`timeZone` up to 7 days ahead, ≤20 pending per person per Space): the only recipient is the person the calling turn acts for (`ToolExecutionContext.actorUserId`; refused without one). The sentence is synthesized at once (a PCM-streaming server voice, else an installed built-in voice, else text only; ≤29 s WAV) and handed to the host's `server.voice-notices` (`prepare`, then `deliver` at the time); pending reminders persist per Space in `packages/dictation/spoken-reminders.json`, are re-armed at boot from the Spaces of the project list, delivered if at most 6 h late and dropped otherwise. A phone plays the clip only if the app installed it before the push (open Polyth when scheduling); otherwise it uses its usual sound. Work that must happen at the time is a `polyth_planner` prompt that calls `polyth_say` from that turn. |
| `models` | Model preference logic: favorites, provider/name/recent sort, search, and per-harness picker visibility (`hiddenProviders` as a bulk switch, with `hiddenModels`/`shownModels` as single-model exceptions, edited in Settings → Harnesses → *harness* → Models; OpenCode instead uses its server-side Providers & models list and ignores these for harness `opencode`), shared by picker + settings. Provider folders remember an explicit open (`expandedProviders`) or close (`collapsedProviders`), which wins over each surface's default and syncs to every device. The complete account preference object is server-backed through `/api/settings/client`; browser storage is only a synchronous cache/migration seed. |
| `judgment` | Provider-neutral typed semantic evidence, bounded execution, budgets, observations and Space/project settings. See [Judgment](../../packages/judgment/README.md) and its [architecture decision](../architecture/adr-judgment.md). |
| `judgment-jev` | Recommended Judgment backend; owns the TypeSafe SDK, Vault callback, supported provider/model catalog and native normalization. |
| `predictive-input` | Removable, browser-only package: offers the rest of a phrase inline in the composer (`composer.completion` slot, `ComposerDraftContext.offerCompletion`) from a next-word table built from the signed-in person's own prompts (`GET /api/prompt-history?scope=space`). No model, no server state. See [Predictive Input](../../packages/predictive-input/README.md). |
| `keep-warm` | Removable package that keeps a chat's prompt cache warm between messages: just-in-time, verified keep-alives sent as `keepAlive` turns that the host hides and keeps silent. The host admits one only into an idle chat with no planned limit resend that was not merged back after its last turn (`sessionFinishedByMerge`: de-isolating with a merge finishes the chat until a person's next turn), and a keep-alive that meets a provider limit or error plans no resend and leaves the chat idle (`sessions.ts`, `plannedResumeState`); a resend an older server planned for one is dropped at boot. A person picks a period in the composer context card (`composer.context.details`, order 11); a per-Space automatic policy (default 2 h, `src/autoPolicy.ts`) arms after each completed turn from `SERVER_TURN_COMPLETION_BUS`. In-memory state; see its README. |
| `judgment-judges` | Built-in Judgment uses (completion check, waiting for you, keep warm, quiet commands on `SERVER_TOOL_QUIET_BUS`) and person-defined judges that ask after a turn, on a waiting permission request (`SERVER_PERMISSION_WAITING_BUS`) or at a usage limit, mark the chat and, when the person chose actions, act with that person's access: send a fixed message, merge an isolated chat, approve or deny the request, change Auto-Approve, switch the model. A new Space starts with starter judges, switched off and presented as basic settings, not recommendations. See [Judges](../../packages/judgment-judges/README.md). |
| `hotkeys` | Keymap model: default bindings, user overrides, conflict detection, sequence matching. |
| `plugins` | Installed-plugin registry (install/enable/disable from dir sources, trust classes, contribution manifests). |
| `server` | Composition root + everything HTTP/WS: see below. |

Fresh installs default `recap`, `fusion`, `knowledge`, `multirun`, `personal-coach`, and `walkthrough` to disabled. Persisted package choices remain authoritative after an upgrade.

`apps/web` is the host shell of the single React UI implementation: React 19,
bundled by `apps/web/build.ts` (esbuild), served statically by the server with
SPA fallback. Feature UI is bundled separately per package
(`apps/web/buildPackages.ts` → `packages/<id>/dist/web/`, published via
`/packages-manifest.json`) and activated only when the server says the package
is enabled (`apps/web/src/packages/webEntries.ts` + `registry.ts`). Disabled
packages stay at catalog metadata. `apps/desktop` and
`apps/mobile` are platform shells around that canonical output; mobile never
starts Node or OpenCode. See `docs/mobile/architecture.md`.

## Server internals (`packages/server/src`)

- `index.ts` — `boot()`: data dir, store, project service, permission service, per-project
  **runtime pool** (lazy `opencode serve` per project/cwd, transport-error respawn with a
  stable facade), broadcast box, goal service wiring, multirun/fusion runners, schedule
  runner (visible sessions per target mode), walkthrough/review/review-flow jobs,
  usage service, browser/dictation services, the `routes` array, HTTP+WS attach, shutdown.
- `sessions.ts` — canonical session service: create/fork/archive/restore/rename/organize/move to project
  (folder/labels plus projection-only pin positions; removing a folder refiles every chat of the project
  into its parent, or none at top level, including chats the caller cannot see),
  authoritative worktree-path validation + branch/state projection metadata,
  send with **delivery admission** (`normal` | `steer` | `queue` | `interrupt`,
  steer falls back to queue with `delivery/fallback-queued`, or to interrupt when the
  runtime cannot steer; an interrupt admission returns `interrupting: true`; `notice`, which only the
  server and its packages send, is described under **Automatic notices** below), queue CRUD + dispatch,
  and validated memory narrowing (`memory.read` / `memory.remember`: `inherit` or
  `off`). Narrowing is carried in canonical user/message and queue records,
  survives retries and recovery, and cannot enable or broaden project policy.
  Session-owned defaults are persisted in `SessionProjection.memoryPolicy` and
  exposed at `/api/sessions/:id/memory-policy`; project policy remains the
  feature service's authority.
  runtime event → durable log translation, permission preview enrichment, question/permission
  replies with `dismissPending`, turn hooks (goals), usage/projection updates.
  Turn-admission fence (legacy live ingress): turn content — the
  `RUNTIME_TURN_CONTENT_EVENT_TYPES` set in `@polyth/contracts`, a turn's own
  `turn/stopped` included — becomes canonical history only for a turn Polyth
  admitted: a live turn in the log, or the `turn/started` that travels with the
  batch. The legacy `rt.onEvent` path refuses the rest and counts it, so a leg
  that keeps streaming after its turn closed (a stranded turn, a replaced
  runtime, a harness running its own loop) cannot make a session render as idle
  while it is being worked on. `backend-claude` refuses the same events at the
  source and interrupts an unowned native loop after a bounded number of them.
  Background work is the legitimate reason a native thread wakes itself: a
  backgrounded shell or subagent settling while the session is idle. Instead of
  letting that loop be refused (which silently lost the result and left an
  orchestrator waiting forever), the adapter emits the non-content
  `runtime/wake-requested` `{ wakeId, reason: "background-task", text }` and
  stops the CLI's own loop as soon as it starts; the session service turns it
  into one hidden `send` whose client operation id is derived from the session
  and `wakeId`, so a replayed observation cannot run it twice. While a
  provider-limit resume is pending the wake is held in memory (it would cancel
  the countdown and hit the same limit) and sent once a turn stops without a
  new resume plan. A turn submitted
  while an unadmitted loop is still unwinding waits (bounded) for that loop's
  result, so the loop's output and close never land in the new turn.
  Notifications that arrive inside a live turn stay with that turn
  (`packages/backend-claude/test/streamingAdmission.test.ts`,
  `packages/server/test/runtimeFeaturesHardening.test.ts`).
  A notice can only come from the process that runs the work, so that process
  must not end silently first. The adapter reports the process's full set of
  live, non-ambient background tasks as the non-content
  `runtime/background-tasks` `{ tasks, lost? }` whenever it changes (Claude
  Code's `background_tasks_changed` level; task start/settle edges on older
  CLIs). When its stream ends with tasks still live, they are reported as
  `lost`. The session service keeps the last set durably on
  `projection.nativeBackgroundTasks`. Its effects:
  - The idle sweep, and an explicit idle release, keep that runtime
    (`background-task` blocker) for up to `backgroundHoldMs` (3 h) after the
    work started.
  - `unwire` marks the set detached. Unless the same runtime object is wired
    again within `backgroundGraceMs`, the set becomes `lost`. `unwire` is the
    path every release, harness switch, epoch replacement and eviction runs
    through.
  - Boot treats every recorded set as detached, because no native process
    outlives its server.
  - Lost work becomes one hidden `send` saying which tasks will never report.
    Its client operation id is derived from the lost tasks. The record is
    cleared only after the send is admitted or queued, so a failure or restart
    retries the same wake from the idle sweep, with backoff.
  - Archived sessions drop the record without a wake. A pending provider-limit
    resume or a pause defers the wake.

  Coverage by harness:
  - `backend-codex`: a `commandExecution` item still open at `turn/completed`
    is background work. Its `item/completed` while idle becomes a wake.
    Closing the connection or disposing the runtime reports the open items as
    lost. Whether app-server keeps a yielded unified-exec item open past the
    turn is unverified; if it does not, the set simply stays empty.
  - `backend-opencode` (V2): shells that the `background` shell tool starts
    map to their session through `Shell.Info.metadata.sessionID`.
    - The set follows `shell.created`, `shell.exited` and `shell.deleted`, and
      every (re)connect reconciles it against `GET /api/shell`.
    - `shell.exited` while idle becomes a wake. A loop that OpenCode starts
      by itself after that wake is aborted and dropped.
    - A new server authority or generation reports the shells as lost.
  - `backend-omp`: OMP delivers async-job results in a follow-up turn that ACP
    never forwards. Polyth therefore turns those jobs off through its
    `PI_CONFIG_FILES` overlay (`packages/backend-omp/assets/polyth.config.yml`).
    Remote (SSH) launches do not carry the overlay.
  - Not applicable: Pi, Antigravity, CommandCode and the ACP profiles
    (Copilot, Cursor, DeepSeek, Grok). Their protocols are turn-synchronous,
    or Polyth disables their native background agents. fx is unverified.

  The harness-independent path is the `wait` package's `polyth_wait` tool
  (`packages/wait`). An agent in any harness that ends its turn while work it
  started keeps running registers a server-owned wait. Polyth wakes the same
  chat with one hidden, idempotent send when the wait fires.
  - Conditions: `pid` (a local process whose working directory lies in the
    chat's workspace), `file` (a path inside the chat's cwd, the project or the
    temp directory), `github_run` (contributed by `packages/github` through
    the optional `wait.conditions` service, checked with the person's
    account), or `seconds`.
  - Timers are for one later look, since every wake re-reads the whole chat.
    The answer to a `seconds` wait names the chat's other pending timers, and
    once three have woken the chat within a day it advises a background loop
    and a wait on its file. A package may answer a timer instead of arming it
    (`wait.conditions.guardTimers`; a guard that throws lets it through): the
    agents package does so for an agent that keeps time with timers.
  - Another package can start a provider wait for a chat without a tool call
    (`wait.conditions.start`), with the tool's checks: the chat is in the
    project and Space, acts for the given person, and the per-chat and
    per-Space limits hold. A provider's `key` makes a new wait replace the
    chat's pending wait of the same kind and key (ended `superseded`), and a
    poll result with `wake: false` ends a wait without a turn.
  - CI is watched without the agent asking: the git package owns a `git_ci`
    wait kind and `packages/git/src/ci.ts`. After `polyth_git_publish` pushes,
    it watches the pushed commit's runs (keyed by branch, so the next push
    replaces it, 4 h timeout) and wakes the chat once every run finished and
    stayed finished for one more 30 s poll, with each run's result and the
    failed jobs' annotations and log tail. When no run starts within 4
    minutes, the watch ends quietly. `polyth_ci` (runs, workflows, view,
    watch) and `polyth_ci_run` (dispatch, rerun, cancel; the first two watch
    the run they start) give agents the same CI. Code hosts plug in through
    the `git.ci-providers` service (`packages/git/src/ciContract.ts`):
    `packages/github` (GitHub Actions through `gh`) and `packages/gitlab`
    (pipelines through the person's GitLab client), each deciding with the
    person's own account. The GitHub pull request watch does not wake for a
    failure on a commit that a `git_ci` wait of the same chat covers.
  - Every wait ends by `timeoutMinutes` (default 2 h, at most 24 h) and is
    never silent: a send that keeps failing raises a chat attention notice.
  - Waits are stored per Space under the package's directory and survive a
    restart. A `firing` record re-sends with the same client operation id.
  - `pid` and `file` waits hold the chat's runtime through
    `SessionService.holdRuntime`, because the process lives in that runtime's
    process tree. A package reaches it only through the governed host: the
    hold is applied after the session is admitted to its own Space, holds and
    releases keep their call order, and a refused session gets no hold.
  - An always-on instruction tells every agent never to end a turn promising
    to wait without one. The exception is a harness's own background task
    (Claude Code `run_in_background`), which wakes the chat by itself.
  - A wait must not duplicate that wake. On Linux, a `pid` wait whose
    process, or one of up to 4 of its parents, writes stdout/stderr to a file
    named after a live task in the chat's `nativeBackgroundTasks` is not
    registered. The tool answers that the harness will wake the chat.
  - A wake that fires while the chat is mid-turn joins that turn, like every
    automatic notice (below).
  - The chat shows what it waits for: a started wait is recorded through
    `SessionService.recordWait` (`session/wait-armed`, its end
    `session/wait-ended`) into `SessionProjection.waits`, the same list wake
    watches on that chat fill (see `docs/agents/architecture.md`, session
    watches; UI in `docs/dev/ui.md`, "Waiting chats").
  - A person can cancel a wait from the chat: `SessionService.cancelWait`
    (`DELETE /api/sessions/:id/waits/:waitId`; `collaborate` access). Who armed
    it lets go first: the host asks the owners registered with
    `SERVER_SESSION_WAIT_OWNERS` (`session.wait-owners`: this package, and the
    core for watches on other chats), then records `session/wait-ended`
    `{ outcome: "cancelled", by: "person", byUserId }`. An owner that throws
    keeps the wait on the chat; one that nobody holds any more still leaves it.
    An owner that was off meanwhile looks for that end in the chat's log when it
    resumes, and drops the wait (`resume` in `packages/wait/src/manager.ts`).
    What it waited on is not stopped. The agent's history still says that
    Polyth will wake it, so the chat's next turn is told once, in a
    `<polyth-cancelled-waits>` block (`packages/server/src/cancelledWaits.ts`).
    Results that were held only for the cancelled chat wake this one at once,
    after that end is in the log (`notify.waitCancelled`).
    What the agent cancels itself has no `by` and is not told.

  Covered by `packages/server/test/nativeBackgroundTasks.test.ts` and, for the
  cancel, `packages/server/test/cancelWait.test.ts`.
  `ScheduleWakeup` is disallowed: a firing wake is a plain queued prompt with no
  task notification to hand off, so its loop would be refused and interrupted
  while the agent waits for it. `CronCreate`, `CronDelete` and `CronList` go with
  it; recorded cron prompts were never delivered, though that path was not
  traced. The CLI still lists `/loop`, which depends on these tools. Recurring
  work belongs to the `agents` package's schedules.
  Bookkeeping no turn owns — capability, command and context telemetry, session
  compaction — is never turn content and is not gated. Requests
  (`permission/requested`, `question/asked`) are never gated either: they stay
  answerable, and dropping one would strand a tool call waiting for a reply
  nobody asked for.
  The v2 observation path is deliberately not fenced. Every fact it carries is
  journaled as a revisioned durable entity owned by reconciliation, and restart
  recovery legitimately re-derives a turn Polyth had lost — fencing it would
  drop recovered work. Closing that gap needs a recovery-aware admission rule,
  not a blanket refusal.

  **Automatic notices** (`delivery: "notice"`): a watched chat that ended, a
  package wait, a pull request watch, a finished workflow run, a permission
  request handed to an agent, a harness's background work that finished or was
  lost, and the continuation of a turn the tool watchdog cut or that ended
  without an answer. A chat that already works must hear of these in that turn:
  one that ran afterwards as its own turn only repeated what the chat had dealt
  with.
  - An idle chat gets a notice at once, as its own hidden turn. A working one
    keeps it in the queue until a step of its turn takes it
    (`SessionService.takeNotices`), which removes the row and records
    `delivery/steered` with `hiddenUserMessage` and the `queueIds`. It never
    interrupts, and HTTP does not accept the mode.
  - Claude Code takes them itself after each step
    (`RuntimeCapabilities.turnNotices`, the `SERVER_TURN_NOTICES` service): a
    `PostToolBatch` hook, or `PostToolUse` below 2.1.328, returns them as
    `additionalContext` (`packages/backend-claude/src/turnNotices.ts`). Every
    other harness gets them with its next successful Polyth tool result
    (`agentTools.ts`; a JSON object gains `notice`). `polyth-tools` in the
    shell never carries them, as a command may cut or parse its output.
  - One step takes at most 10,000 characters of them, the most Claude Code shows
    its model from a hook. The rest join the next step, and one longer than that
    (a CI log) runs as its own turn.
  - Those no step took run as one turn when the queue reaches them
    (`Store.foldNotices`). The text says when each arrived, and that the turn
    may end without a word if they are dealt with (`maySayNothing`): such a
    turn is not `turn/incomplete` and sends no push. Claude Code 2.1.358 asks
    once for a visible answer after an empty one, so a line may still appear.
  - A notice queued for one person never joins a turn that acts for another.
  - An agent's run counts a notice that joined its turn as it counts a wake: it
    does not wait for that work any more (`packages/agents/src/runSettlement.ts`).
  - The reminder about unmerged delegated work is no notice. It waits for the
    turn's end, because that turn may merge the work, and is withdrawn then.

  Tool watchdog: one tool call with no observed activity for its Space's
  silence limit is stopped, unless its own processes are seen working
  ([process check](../architecture/multi-harness.md)). The limit is 10 (default),
  20, 30 or 60 minutes: `GET/PUT /api/permissions/tool-silence` (Settings →
  Permissions; any Space member reads it, the instance owner changes it, only a
  person raises it), stored in the Space's `tool-silence.json` and read for every
  silence through the `permissions.tool-silence` service, so a change needs no
  restart. A silence keeps the limit it began with (`toolSilenceMinutesAt` in
  `@polyth/contracts`, shared with the client's countdown). "Activity" is any
  runtime event carrying the call's id after `tool/started` (a repeated
  `tool/started` or `tool/call{running}`, as ACP and OpenCode emit for input and
  status updates) or a `tool/progress{callId, at}`. `tool/progress` is the
  per-call liveness signal: Codex `item/commandExecution|fileChange/outputDelta`
  and `item/mcpToolCall/progress`, the Claude SDK's `tool_progress`, and ACP
  in-progress `tool_call_update`s map to it, throttled to one per call per 2 s
  (`createToolProgressThrottle` in `@polyth/contracts`). It is EPHEMERAL: a
  member of `RUNTIME_TURN_CONTENT_EVENT_TYPES` (so adapters and the legacy
  ingress drop it outside an admitted turn) but the session service never
  persists it — no event-store row, not model-visible, not replayed. It only
  refreshes the watchdog clock and is relayed live through the optional
  `Broadcaster.toolProgress` to the WS subscribers of that session
  (`{type:"tool/progress", sessionId, callId, at}`, best effort, skipped for a
  backed-up reader). Antigravity and Pi are not mapped (no per-call progress notification is
  consumed or verifiable in this repo), so their silence counts from the start.
  A call that keeps showing activity still ends at
  `toolExecutionHardLimitMs` (default sixty minutes) from its start; a harness
  that never repeats a call event is stopped at the silence limit after the start, as with every adapter
  not named above. Time a call waits for a person (approval,
  question, secret) counts toward neither limit: the ceiling moves by exactly that time. The error says the call was stopped without output
  and to run long commands in the background; the server-owned global behaviour
  (`longRunningWorkBehavior`) tells every harness the same with the Space's own
  limit; a chat keeps the text its harness process started with. A hung tool is never left running, and its abort is
  journaled as `turn-abort` with `turn/abort-requested{reason:"tool-timeout",
  source:"tool-watchdog"}` plus a model-visible `tool/error`. Other tools
  canceled with that turn receive a separate cancellation error; only the
  timed-out call is identified as exceeding the limit. A proven stop is
  then followed by a hidden continuation turn (`user/message` with
  `autoResume`, same native thread) telling the agent the call was killed and to
  continue with bounded work, so a stuck shell does not discard the turn's
  reasoning. Same autoResume seam as rate-limit resume and owned-epoch
  recovery: admitted only when the session is idle, reconciled, unqueued and
  turn-free, never before a confirmed abort, bounded per stuck episode by
  `toolTimeoutContinueLimit` (default 1, `0` disables) and restored when a turn
  ends on its own. The nudge never replays the original prompt. An abort that
  is not proven within the 8 s abort deadline defers the nudge instead of
  dropping it: it runs once a later reconciliation settles `ready` with the
  session idle, and is discarded if any turn or user message started meanwhile.
  The same holds for a proven stop that finds the barrier already closed
  (`reconciling`, `blocked` or `unknown` from a reconciliation that failed
  during the turn): the nudge is kept, not dropped, and an `unknown` barrier
  gets a fresh bounded re-probe, since the earlier ones gave up on the open turn.
  A reconciliation that settles `unknown` for lack of status evidence (a probe
  timing out while the killed tool is still dying) is not a dead runtime: it is
  re-probed read-only on a bounded backoff (`reconcileRetryDelaysMs`, default
  5 s/15 s/1 min/5 min), so the barrier, queue and deferred nudge release
  without a person (`packages/server/test/toolTimeoutContinue.test.ts`). Adapters
  must latch "disconnected" only on transport close, never on one slow probe.
  Pause (`SessionService.pause`, `POST /api/sessions/:id/pause`): a person
  interrupts a running turn like Stop, but its `turn/abort-requested` carries
  `pause:true`, so the stop that follows — whichever leg reports it — is
  persisted as `turn/stopped{reason:"aborted", paused:true}` (old readers see
  an interruption) and the projection gains `paused {at, stopSeq}` while its
  status is idle. The pre-pause queue stays held (a user Stop), keep-alives
  and the tool-watchdog nudge are refused, agents' `session.send` is refused,
  automatic hidden sends (a harness's background wake, a delegated request)
  wait in the queue instead of continuing it, the queue dispatcher leaves
  hidden work queued while it is paused, and session watches deliver `paused`
  without disarming (see [agent architecture](../agents/architecture.md)). The
  pause ends with `session/pause-ended`: `continued` when a turn is admitted
  into the session (Continue, `POST …/continue`, admits the hidden
  `autoResume` prompt `PAUSE_CONTINUE_PROMPT` on the same history ahead of the
  held queue, which drains after that turn; a person's own message does the
  same), or `stopped` when Stop is pressed on it, which finishes the paused
  work as aborted for watches, goals and workflows and lets work held only by
  the pause dispatch as after any Stop. A turn that stops while a pause is
  still recorded (one no admission started, such as a compaction's) ends it
  with `continued`/`source:"turn"`, so the log and projection agree. A pause
  survives a server restart: it is durable projection state, cleared only by
  those paths (`packages/server/test/sessionPause.test.ts`).
  Incomplete completed turns: a `turn/stopped` with reason `completed` can
  still be an unfinished answer. The server records the ignorable fact
  `turn/incomplete {turnId, kind, autoContinued}` (`empty`: after the admitted
  prompt there is no assistant text and no tool call, reasoning-only counts as
  empty; `length`: the adapter set the optional `outputLimit` on that stop,
  from Claude `stop_reason: max_tokens`, Pi `stopReason: length`, ACP
  `stopReason: max_tokens` and OpenCode message `finish: length`; Codex and
  Antigravity report no such signal and only get `empty`). Aborted, paused,
  error, rate-limit, keep-alive, native-command turns and compactions are never
  incomplete. The fact is durable before the one hidden continuation (the
  clientOperationId is `sha256(sessionId + turnId + "incomplete-continue")`
  shaped as a UUID) is sent; the continuation is cancelled by a Pause, Stop,
  newer turn or queued user work. A continuation turn that ends incomplete
  records `autoContinued:false` and sends nothing. The service dep
  `autoContinueIncomplete: false` keeps the fact and disables the send
  (`packages/server/test/incompleteTurn.test.ts`).
  F18: per-session auto-accept policy (`on`/`off`/`inherit`, nearest-parent
  resolution from `@polyth/permissions`, explicit settings on the canonical
  session projection; legacy JSON settings are imported) — policy-approved
  requests persist the request and durable response intent/outcome before
  `permission/resolved{auto:true}`; successful automatic replies never set
  `waiting`. Enabling reconciles already-pending requests in their owning
  session, then refreshes only that session and the subagents inheriting
  through it (a descendant with its own choice, and its subtree, is skipped);
  that follow-up is best-effort per session (an `epoch-pending` chat's
  requests wait for its fresh-epoch recovery) and never fails the
  already-saved change. A single chat's change never sweeps the whole Space:
  that sweep takes every chat's lock in turn, and a new chat's first prompt
  waits for this request (`refreshAutoAcceptSubtree` in `sessions.ts`). A parent's mirrored child permission card never reaches the parent's
  runtime or creates a second response operation; the child's policy, including
  an explicit `off`, controls automatic approval and its resolution closes both
  cards. However the child's request closes (a reply, a send that declined it,
  an expiry, an epoch replacement, reconciliation), the parent's mirror closes
  with it: `broadcast.event` in `sessions.ts` sees every committed close and
  calls `closeParentRequestMirror`, which touches only a mirror whose
  `sourceSessionId` is that child. A reply to a mirror whose child request is
  already closed (one an older server left open) closes the mirror
  (`question/expired` / `permission/expired`, reason `source-request-closed`)
  and answers `conflict`, so a card a person sees always has a live request
  behind it. A composer `!` command (`SessionService.runShell`) asks no question:
  the person's send is the consent, so an `ask` verdict runs it and only an
  explicit deny rule rejects it (guarded Spaces and the agent-beta profile
  refuse it before evaluation). Composer-shell confirmations left pending in
  logs written before that change stay manual; the effective flag rides the
  projection. Auto-accept answers routine requests only: explicit deny rules
  win, explicit allow rules apply, and `assessPermissionRisk`
  (`@polyth/permissions/risk`, pure and provider-neutral) holds every
  high-risk request for a person — destructive deletes, discarded work,
  force-push/history rewrites, privilege escalation, system/device/process
  changes, remote code execution, secret/credential access, data uploads,
  publishing/deploying/remote infrastructure, writes outside the session's
  workspace roots (its exposed checkouts and runtime directory), database
  destruction, infrastructure destruction (`infrastructure-destruction`:
  terraform/pulumi/cdk destroy, kubectl delete, cloud delete/terminate,
  `docker compose down -v`, VM/storage removal — it also carries an older code
  where one applies), destructive tool names, and anything too large, nested or
  dynamic to read ("unreviewable"). The same assessment builds the preview's
  `risk` and stable `reasons`, so a held card states why; it is a tripwire on
  what the harness reported, not a sandbox, and cannot see inside scripts or
  package scripts. The assessment is total: it never throws, and a request it
  fails on is held as "unreviewable", because a preview that throws loses the
  `permission/requested` event and leaves the agent waiting on a card nobody
  was shown. Its tables keyed by a command word have no prototype
  (`lookupTable`), so `constructor` or `toString` in a heredoc body is an
  unknown command, not an inherited member. A request that only writes the session's own todo list
  (`isSessionPlanPermission`: bare native todo/plan tools such as `TodoWrite`,
  `todowrite`, `update_plan`, plus Polyth's `polyth_todo` under the
  `polyth-agent-tools` MCP names — Claude `mcp__…__`, OpenCode `…_`, Antigravity
  `mcp_…_` and its unwrapped `call_mcp_tool`) is answered automatically at every level,
  `off` included; explicit deny rules and guarded Spaces still win, and another
  MCP server's `todo` tool is not exempt. Held, undeliverable and manual requests count in
  `attention.permissions` even while auto-accept is on. A third explicit
  setting, `all` ("Full access"), approves every request that no explicit
  deny rule blocks, high-risk ones included; it inherits like `on` (a nearer
  `on`/`off` narrows it), the projection carries `autoAcceptAll`, and
  `AutoAcceptDto.level` reports `off`/`routine`/`all`. The UI only enables it
  after a confirmation, from a held card's "Allow all" or the auto-approve
  control (a click opens a tiny icon-only segmented switch — Ask /
  Auto-Approve / Full access — that picks any level directly; choosing Full
  access asks first).
  Approval defaults (Settings → Permissions and Project settings → Approvals,
  owned by `@polyth/permissions`) give the root level of a chain with no
  explicit choice: the session's project's own level if it has one, else the
  Space's (`off`, `routine` or `all`); an explicit `on`/`off`/`all` anywhere in
  the chain still wins. The default follows the session's *own* project, so a
  subagent spawned into another project falls back to that project's level;
  `chainAutoAcceptLevel` in `sessions.ts` resolves it, `inherited` included.
  They are stored per Space in `<space>/packages/permissions/full-access.json`
  (the historic name: `level` and `projects` are current; `enabled` is still
  written, true only when the Space is `all` and no project is narrower, so an
  older server fails closed) and read through the
  `permissions.approval-defaults` service; an unknown level or project entry
  reads as `off`. Changing one refreshes every session's flags in that Space
  and answers waiting requests the new level allows; a guarded Space ignores
  them. `GET /api/permissions/defaults` (any Space member; `canEdit` marks the
  instance owner) lists the Space level and the levels of its own projects;
  `PUT /api/permissions/defaults` `{level}` and
  `PUT /api/permissions/defaults/projects/:projectId` `{level|"inherit"}` are
  instance-owner only, resolve the project through the caller's Space (another
  Space's id is not found), and refuse any raise that does not come from a
  person (public listener or full-access paired device), so the agent control
  socket can only lower them. Every response carries the record's `revision`
  (kept in the defaults file; every write bumps it) and every `PUT` takes an
  optional `expectedRevision` (stale → 409). Settings autosaves the whole
  record: `PUT /api/permissions/defaults` `{level, projects, expectedRevision}`
  sets the Space level and every own level of the caller's projects (a project
  left out inherits; entries of ids outside the caller's Space stay as stored),
  with the same owner and raise rules applied to the Space and to each project.
  The UI asks through two separate warnings before Full access becomes a Space
  or project default, and asks again at send time for a change replayed after
  a reload; lower levels save at once.
  `GET/PUT /api/permissions/full-access` remains for older clients as a switch
  over the Space level (`enabled: false` returns a Full access default to
  `off`). `AutoAcceptDto.inherited` reports the level clearing a choice would
  give, which the agent route uses to refuse an `inherit` that would raise
  autonomy. An `always` reply without a scope is remembered for its session
  only.
  The agent
  actor (`/api/agent/sessions/*`, the Polyth MCP `permission.*` actions) may
  only reduce autonomy: it can reject a request or turn auto-accept off, but
  approving a request, setting `on` or `all`, or clearing a choice so that an
  ancestor's broader level would apply returns 403 — those are user decisions
  in the UI. The one exception is a person's per-request delegation: from a
  subagent's card (its own, or the parent's mirror) "Let agent decide" calls
  `SessionService.delegatePermission`, which appends `permission/delegated`
  (child: `delegateSessionId` + wake `operationId`; parent mirror:
  `sourceSessionId`) and wakes the parent with a hidden, model-visible prompt
  carrying the redacted preview. Only that exact parent session may then answer
  through the harness `polyth` tool's `permission.reply` (`once`/`reject`,
  `replyDelegatedPermission`); a person may still answer the card. Delegation
  is refused for (legacy) composer-shell confirmations, root sessions and guarded
  Spaces, and a delegated mirror no longer holds its parent `waiting` or
  queues the deciding turn behind it. The wake is an automatic notice: it joins
  the parent's running turn at its next step, so a parent blocked inside a
  native in-turn subagent tool cannot decide until that tool returns. A `notify` seam fires `attention` (permission/question that
  actually reached the UI) and `turnStopped` for out-of-page delivery.
- `sessionSweep.ts` — pristine-session garbage collection. A session whose log
  never left the create/reconcile lifecycle (no prompt, no package/tool/browser
  activity, no queue, no draft, no child) is eligible only when it is an old
  `failed`/`unknown` startup remnant. Idle sessions and sessions owning a
  worktree, isolation or package purpose are retained. Deletion carries the
  observed event/projection versions so a concurrent draft, queue or status
  change wins. Delegated children are excluded; their lifecycle belongs to the
  parent's settlement path. A pinned chat is never garbage: the shared row's
  pre-v21 pin is read directly and the caller passes `keep` for pins that live
  per person, the same rule every other cleanup follows.
- The session list (`SessionService.list`, which feeds the navigator sync)
  hides a failed or uncertain startup row only while it is a blank remnant —
  no parent, no imported history, no admitted turn — and only while the owning
  account's "Delete failed startup sessions" allows removing it. A row that
  still holds a draft, a pin (the row's or, through `pinnedSessionIds`, any
  person's own), a checkout the chat owns or a package lifecycle is never
  hidden: the startup sweep refuses to delete those, so listing them away would
  strand real work. Hidden is not deleted; nothing in the list removes data.
- `failedStartupCleanup.ts` — every automatic removal of a failed or
  never-started session (browser cleanup, delegated-child settlement in
  `sessions.ts`, the pristine sweep) obeys the synced
  `product.autoDeleteFailedStartupSessions`. The server reads the account
  recorded for the session, then the nearest ancestor's, then requires every
  Space member to allow it; an unresolvable Space keeps the session. A
  delegated child whose delivered prompt ended in a recorded turn error
  (`turn/failed`, `turn/stopped` reason `error`, e.g. `rate-limited`) is never
  auto-deleted. A pinned chat — the row's shared pre-v21 pin or any person's own
  pin (`store.pinnedSessionIds`) — is never removed either; an orphaned
delegated child is still settled to `failed`, but its chat stays. Forensics for
  a vanished session: `deletion_tombstones` and
  `runtime_operations` rows with `mutation_kind` `session-delete`.
- `expiredSessionCleanup.ts` — "Clean up automatically" (Settings → Projects →
  Cleanup), chosen by each person for each project and reaching only that
  person's chats. Off until a person turns on `autoCleanup` in their synced
  `sessionDefaults.projectRetention[projectId]` (`days`, `action`,
  `skipIsolated`, `archiveDays` beside it); a private room follows its
  project's entry. A project without an entry follows the older global choice
  (`product.autoCleanupExpiredSessions` + `sessionDefaults.retention*`); the
  client's first project edit writes an entry for every project from it and
  turns that switch off (`apps/web/src/projectRetention.ts`), so an older
  client that drops the map cleans up nothing. The Cleanup/Archive buttons send
  `projectId` to `/api/session-retention`, which narrows them to that project
  and its rooms within the caller's Space. A second, separate switch,
  `autoDeleteArchives`, deletes archived trees older than that project's
  `archiveDays` (only a project's own entry can turn it on; every deciding
  account must opt in, on the longest period; a tree with a live member, a pin,
  a draft, queued delivery, a change since the list, or an isolated checkout
  while `skipIsolated` holds stays). A pin protects an archive too: an archived
  chat still in use (pinned, drafted, paused — `sessionStillInUse` in
  `retention.ts`) is never a purge candidate, and even "Delete all archives"
  leaves it; the person unpins to remove one. Passes run 10 minutes after
  boot, hourly, and 30 seconds after a changed choice, one session at a time and
  paced. With nobody opted in, a pass ends before listing anything. Whose choice
  applies is resolved per session as in `failedStartupCleanup.ts`; a session with
  no recorded account needs every Space member, on the longest period and the
  gentlest action. "Expired" means `sessionRetentionSummary`
  (`packages/session/src/retention.ts`), shared with the Cleanup button so the
  count on screen is what either acts on: a delegation tree expires whole, because
  Space-scoped archive/delete cascade; anything running, waiting, pinned, holding
  a draft, paused, due to auto-resume or hosting a workflow holds its tree; and a
  tree rooted in a package-owned session (`purpose`) is never a candidate. The
  sweep also keeps trees with queued delivery or touched since the list, and
  another member's pin or draft. A `delete` choice archives instead when the tree
  is in an uncertain state (`unknown`, `epoch-pending`), so unattended deletion can
  never take a possibly live turn. Isolated sessions are skipped, whole tree,
  unless the same person set `skipIsolated: false` for that project; an
  older client that drops the field only skips more, and a session with no recorded
  account needs every member to agree. When they are not skipped nothing stays
  behind: `delete` goes through `cleanupForSessionDelete`, and `archive` archives
  the tree and then calls `SessionService.releaseArchivedCheckouts`, which removes
  the same resources (execution, terminals and utility runtimes, integration
  worktrees, the checkout with its links, the branch even with commits of its own,
  Git's worktree entry, the receipt ref, an emptied parent folder) while the
  sessions stay archived, moved to the checkouts their work targeted, so a restore
  continues from canonical history without that work. Children that shared the
  checkout move with it. An archived session past the period that still holds a
  checkout is released the same way and its chat stays. Removal needs the same
  proof as a delete: an execution not confirmed as ended, a user outside the tree,
  an unproven owner or a merge that has not settled (`merging`, `publishing`,
  `corrupt`, which hold the tree) keep the checkout, and the next pass retries.
  Left on purpose: `refs/polyth/isolation-repair/*` and
  `refs/polyth/isolation-repair-retired/*` (they back up the target
  checkout's work, not the session's), a checkout whose branch was renamed (how a
  preserved checkout leaves Polyth), and files the providers own, such as Claude
  Code's `~/.claude/projects/<cwd>` transcripts, which that CLI prunes itself. The
  web page asks for confirmation before anything that starts or widens unattended
  deletion, including cleaning isolated sessions.
- `http.ts` — core REST (health, projects, sessions, models/agents) + `RouteHandler`
  chain + static bundle. Feature packages never edit this file. F16: one auth gate
  runs before all routing — every `/api` path 401s without a session cookie except
  `/api/auth/status` and `/api/auth/login`; static assets stay public so the SPA
  shell can render the lock screen.
- `auth.ts` (F16) — optional UI password: `crypto.scrypt` hashing
  (`scrypt$salt$hash`), random 32-byte cookie tokens stored as SHA-256 hashes in
  `data/auth.json` (remembered devices survive restarts; 30-day idle expiry;
  lastSeen writes throttled), clock-injected login rate limiter (10 failures /
  10 min window → 15 min lockout with `Retry-After`; clients without a socket
  address share one "anon" budget). Password comes from `POLYTH_UI_PASSWORD`
  (hashed at boot, never persisted) or a `passwordHash` in `auth.json`;
  `POLYTH_UI_PASSWORD_LOCALHOST=optional` is the legacy local-password exception.
  Canonical identity instead requires a real account session, except for the explicit
  development-only `POLYTH_DEBUG_AGENT_ACCESS=1` loopback agent mode described below.
- `push.ts` (F18) — web push in `node:crypto` only: aes128gcm payload encryption
  (RFC 8291) + VAPID ES256 authorization (RFC 8292). Keys are minted once into
  `data/push.json` (rotation would orphan every browser subscription) and
  subscriptions persist beside them; `send` encrypts per subscription, drops
  dead endpoints (404/410) and returns `{sent, dropped, failed}`. Every non-2xx
  answer and network error is logged with the endpoint host only (the full
  endpoint URL is a bearer capability) and a bounded, redacted response body;
  other rejections (403 VAPID mismatch, 413, 429) keep the subscription. `createPushNotifier` bridges the session service's
  notify seam to templated payloads (same allowlisted bounded semantics as the
  in-page notifier): subagent completions attribute to the parent session
  but stay silent while the parent will act on them itself (its own status is
  not idle, or it holds a `wake` watch on that child for that outcome, read
  from `watches(source)` the instant the turn stops); an idle, unwatched parent
  still gets the push so the person knows. A fork (`forkOf`) is not a
  subagent even though it keeps `parentId`: it announces its own turns under
  its own `turn:` keys, like the in-page notifier. A completion waits
  `settleMs` (2 s in the server) and is dropped when the chat, or for a child
  the parent, is working again by then (the queue or a wake watch started the
  next turn): its Live Activity still says Working, and the turn that ends
  last announces. A failure is announced regardless. Aborted turns stay silent, and auto-accepted permissions never reach the seam.
  A stop that says the provider's window is used up (a `rate`/`quota` retry
  hint, a rate/quota stop code, or limit/quota prose without one) is one
  account-wide episode, not one chat's news: `limitEpisode` keys it by harness,
  provider and reset minute (or the provider's words when no reset is stated),
  the notice is chat-neutral (`Polyth — limit reached`, the provider text as
  body), and the send sink drops it for a recipient already told about that
  episode until the window resets — so several chats stopping on the same
  exhausted limit produce one inbox row and one push, never one per chat. The
  ledger is per recipient and in memory (a restart may repeat the notice once).
  The body says what happened when the durable events show it — a plain-text
  excerpt of the turn's final reply, the error, the first question, or the
  requested command/path first (`Run: npm test`) — read from bounded keyset
  pages of that session only (`tail`, never a log replay): the walk reads at
  most four pages backwards and stops at the first `turn/started`, so a
  tool-heavy turn's reply is still found without ever crossing into an earlier
  turn, and a top-level chat waiting for the person carries that reply too.
  Anything missing within the bound falls back to the status text, and content
  is redacted and capped at 200 characters. The native relay stays blind (ids
  and kind only).
  Human-needed payloads bind `sessionId` + `requestId`; simple closed
  single-choice questions may include at most two bounded quick answers.
- `ws.ts` — `/ws` gateway: `subscribe` (gap-fill from the durable log, then live, seq-deduped),
  projections fan-out, per-socket rate limits, browser frame stream with newest-frame
  backpressure + `afterRevision` resume, dictation audio path with its own rate budget.
- `routes/` — one file per feature: org (folders/labels/bulk/search), workspace
  (files/commands), git, terminal (+`attachTerminalWs`), preview, browser, dictation,
  multirun, fusion, walkthrough (+review flow), schedule, usage, knowledge, github,
  agent control (`/api/agent`: complete discoverable session control plus backend
  session browse/import), snippets, profiles
  (agent profiles + model/agent aggregation), settings (behavior/MCP/plugins/system info),
  voice (engine settings + TTS proxy + summarize), assist (explicit prompt/suggestion/chat→note/task-brief actions; idle recap settings/read live in `packages/recap`), auth (F16 status/login/logout/logout-all/device sessions),
  autoAccept (F18 per-session policy GET/PATCH), push (F18 key/subscribe/test), goals.
- `behavior.ts` / `mcp.ts` — server-owned behavior instructions (`behavior.md`) and MCP
  server config (`mcp.json`), applied to OpenCode through the adapter's config applier.
  Disabled MCP servers are removed from the applied config entirely (F10); secret
  values live in `mcp-secrets.json`, access from sign-ins in `mcp-oauth.json`, and
  neither is ever returned by any API. Space/project servers are admin-managed;
  personal servers live in the person's `mcp` storage and vault partition (Spaces §14.6).
  `mcpProbe.ts` is the protocol client, `mcpOauth.ts` and `mcpSignIn.ts` sign a person in,
  `mcpRelay.ts` is how a harness reaches a signed-in server
  ([multi-harness](../architecture/multi-harness.md#signing-in-to-mcp-servers)).
- `search.ts` — pure workspace matcher (projects/sessions metadata, `is:archived`).
- `permissionPreview.ts` — redacted, risk-scored previews built server-side before
  `permission/requested` is appended.
- `review.ts` — structured review generation + the bounded implementer/reviewer flow
  (pauses on permission waits, hard iteration limit). The implementer is a normal
  tool-capable session: the handoff prompt instructs it not to merge/push/publish,
  but nothing structurally prevents it.
- `oneshot.ts` — single-turn utility completion on a runtime. Adapters that
  can address a provider without a session implement `completeSmallModel`
  (opencode direct provider HTTP; pi, claude, codex, cursor, antigravity and
  command-code CLI print modes through the shared `harness-runtime` runner);
  `oneshot` remains the compatibility fallback for goals auditor, commit
  messages, fusion synthesis and walkthrough generation. It settles on the
  runtime's `turn/stopped`; for runtimes that publish the finished answer but
  never the idle notification (OpenCode V2), a quiet-interval reconcile that
  reports a terminal state settles it, as the session service's quiet-turn
  check does for conversations.
- `assist.ts` — explicit small-model composer suggestion, prompt-rewrite, and
  chat→note helpers. It does not schedule background model work.
- `packages/recap` (F9) — optional, disabled-by-default idle watcher. While the
  package is enabled it subscribes to the neutral server turn-completion bus,
  waits for the configured quiet period, then writes a ≤20-word recap + at most
  one grounded follow-up to the projection. Disabling the package unsubscribes
  the watcher and clears pending timers.

## REST surface

Core: `/api/health`, `/api/projects` (+`/create`, DELETE), `/api/sessions`
(list/create/snapshot/events/message/shell/fork/rewind/rewind-preview/rewind-clear/rewind-clear-preview/abort/archive/restore/bulk;
`message` accepts `attachments` — shape-checked, path-traversal-rejected and
existence-verified against the session root before anything is logged or queued;
URL attachments are link-only and never fetched server-side),
`/api/sessions/:id/queue` (+`/order`, DELETE item),
`/api/sessions/:id/permission/:reqId` (+`/delegate`),
`/api/sessions/:id/permissions/:reqId/hold` (`{action: "stop"|"cancel"}`; 409 `already-released` / `already-cancelled`) and
`/input` (GET: the whole input of an open outgoing request, redacted, at most 256 KB, never logged; `about` beside it names what the ids stand for, `?again=1` asks again after `about.failed`), `/api/sessions/:id/question/:reqId` (+`/reject`),
`/api/models`, `/api/agents`.

Feature routes: `/api/folders`, `/api/labels`, `/api/search/workspaces`,
`/api/search/sessions` (metadata matches — every word among title, branch and label names — then ranked FTS5 transcript hits with `seq`/`role`/`time`/highlight `ranges`/`via`, tiered: metadata, all words in one message, words spread over the chat, words inside longer words; `projectId`/`role` filters), `/api/files/*`
(tree/stat/read/raw/write/mkdir/rename/delete/upload/search), `/api/commands`,
`/api/snippets`, `/api/git/*` (status/diff/show/stage/unstage/discard/commit/commit-message/
log/graph/branch(es)/checkout/folder/stash/stashes/fetch/pull/push; optional owned
`sessionId` selects its worktree), `/api/worktrees` (+`/remove`), `/api/terminals`
(POST input, PATCH rename, DELETE close; `/ws/terminal/:id` replays scrollback then streams live),
`/api/preview` (+start/stop; optional owned `sessionId` selects its worktree), `/api/browser/*` (sessions/capability/approvals),
`/api/dictation` (+capability), `/api/multiruns`, `/api/fusions`, `/api/walkthroughs`,
`/api/schedule` (+preview/draft/trigger-preview/sources/:id/context/:id/file/loops/loops/rescan), `/hooks/schedule/<token>` (anonymous webhook), `/hooks/coach/rematch/v1/{pair,sync,device}` (REMATCH app; bearer token of one Coach project), `/api/planner` (+preview/:id/:id/pause/:id/resume/:id/run/:id/runs), `/api/usage/identity`, `/api/usage/stats`,
`/api/knowledge`, `/api/memory` (project-scoped list/CRUD/review/policy/import/export/clear), `/api/github/*` (status/repo/issues/prs/pr/checks/comments/diff/files;
F7 writes: `pr/create`, `pr/update`, `pr/merge` — merge requires `confirm:true` and a
squash/merge/rebase strategy, never deletes the branch; `pr/describe` returns a
small-model title+body draft from `git diff base...HEAD` and never submits),
`/api/agent/sessions`, `/api/agent/backend-sessions` (GET unadopted OpenCode
sessions `{items, total}`; POST `/import {projectId, ids}` adopts selected —
listing sessions no longer auto-adopts), `/api/agent-profiles`, `/api/settings/behavior`,
`/api/mcp/servers` (CRUD + POST `:id/test`|`:id/probe` reachability check that
stores the result; `:id/authorize` starts a sign-in with POST and signs out with
DELETE; writes need a Space admin), `/api/mcp/personal/servers` (the caller's own
servers: CRUD, `:id/tools`, `:id/test`|`:id/probe`, `:id/authorize`),
`/api/mcp/sign-ins/:flowId` (GET follows a sign-in, POST `{address}` finishes it
by hand, DELETE drops it), `/api/mcp/oauth/callback` (public: the browser comes
back here), `/api/mcp/access`, `/api/plugins` (+install), `/api/system/info`,
`/api/settings/voice` (GET/PUT engine endpoints in `data/voice.json`; a key is either a
write-only value typed in Settings — PUT `keys: {slot: value|null}`, stored per service slot
(`tts:<provider>`, `tts-secret:<provider>`, `dictation:<provider>`, `stt`) in owner-only
`data/voice-secrets.json` and preferred over the env ref — or an env-var *name*; a key pasted
into a name field is moved into that file. GET returns only `configured` flags and the
`storedKeys` slot names, never a value), `/api/tts/speak`
(server voice through the configured `tts.provider`: an OpenAI-compatible
`/audio/speech` URL, or OpenAI TTS, ElevenLabs, Google Cloud TTS, Amazon Polly (SigV4,
key-pair env refs + region) or Gradium at their fixed endpoints — `dictation/src/ttsProviders.ts`;
buffered audio back, or with `stream: true` headerless PCM16 as it is generated
(`audio/pcm;rate=N`) from the services that stream it (OpenAI, ElevenLabs, Polly); only
standard fields forwarded, honest 503 when the URL or key is missing; local-only for paired
devices),
`/api/tts/voices` + `/api/tts/local` (built-in Piper/Kokoro voices run by the
dictation package's sherpa runtime in a child process; one-step install of voice +
engine, WAV synthesis with measured real-time factor; listing and synthesis are
paired-device safe, install/remove are not), `/api/tts/summarize`
(small-model shortening for read-aloud; 503 when no small model is wired),
`/api/settings/assist` (Recap-package quiet-time settings; route exists only while Recap is enabled),
`/api/sessions/:id/assist` (Recap-package freshness-checked recap+suggestion — 404 `stale` once conversation activity moves past it), `/api/sessions/:id/assist/note` (small-model chat→note
DRAFT; saving goes through the normal `/api/knowledge` flow),
`/api/auth/*` (F16: GET `status {required, authorized}` and POST `login {password}`
are the only public `/api` paths — login mints an httpOnly SameSite=Strict
`polyth_auth` cookie, 401 `invalid-password` on a miss, 429 `rate-limited` +
`Retry-After` when the IP window locks; POST `logout` / `logout-all`, GET
`sessions` device list, DELETE `sessions/:id` per-device revoke),
`/api/sessions/:id/permissions/auto-accept` (F18: GET `{setting, effective, level}`,
PATCH `{setting: on|all|off|inherit}` — the explicit setting is stored on the
canonical session projection; enabling reconciles live and reconnected pending
requests through the same server resolver),
`/api/push/key` (VAPID public key + subscription count), `/api/push/subscribe`
(POST registers the browser's PushSubscription, DELETE removes by endpoint),
`/api/push/test` (POST sends a test notification to every subscription and
answers `{sent, dropped, failed, ownDropped}`, where `ownDropped` says whether
the optional caller-named `endpoint` expired; other devices' endpoints never
leave the server; never creates a notification-centre row), `/api/notifications` (NTF-01: GET
`{items, unread}` oldest-first from the server-owned inbox in
`data/notifications.json`, optional `after=<ts>` cursor over strictly
increasing timestamps while `unread` stays global; rows whose project the
caller can no longer open (not in its scoped `projects.list()`, nor its own
private room in one of those projects, nor the Space's people room) are left out of
`items`, `unread` and `GET /:id` but retained; POST `read {ids}`,
`read-all`, `clear` — bodies carry opaque notification ids only, never a
project/session scope; rows are recorded at the push notifier's send sink,
newest 200 retained FIFO; a package may take over the routine turn
notifications of sessions it owns through
`SESSION_ATTENTION_SERVICE.claimTurnNotifications` and report outcomes itself
with `notify` (its approval and question notifications too when the claim
takes `attention`; the host sends what is still held when the claim ends)),
`/api/sessions/:id/goal*`; `POST /api/notifications/:id/actions/:actionId` presses a
button of a package notice (see
[native push content](../mobile/native-push-content.md): the recipient's own row
only, full-access principals only, outcome `done|answered|stale|expired|unavailable`).

Errors are `{ error: code, message }` with mapped status; a dead OpenCode transport
returns 503 `unavailable` (the pool respawns on the next call). When a UI password
is set (F16), every `/api` path except `/api/auth/status` + `/api/auth/login`
answers 401 `unauthorized` without a valid session cookie, and `/ws` +
`/ws/terminal/:id` upgrades are rejected at the socket with HTTP 401.

## WS protocol (`/ws`)

Client → server: `subscribe {sessionId, afterSeq}`, `browser/subscribe
{browserSessionId, afterRevision}`, `presence {clientId, active, idleMs, hidden, signals}` (whether
the person is using this page, whether it is behind another tab or window, and which kinds it alerts for by itself; see [Only the device in use](../mobile/platform-behavior.md#only-the-device-in-use)),
`dictation/start {dictationId}`, and live dictation
audio as binary frames (`packages/dictation/src/wire.ts`; JSON/base64 audio is refused on
the socket). A finished recording is uploaded over HTTP instead (`POST
/api/dictation/sessions/:id/audio`, see the polyth-voice skill).

Server → client: `event {event: SessionEvent}` (gap-fill then live, seq-deduped),
`projection {session}`, `notification/added {notification: NotificationRecord}`
(NTF-01: fan-out after the inbox commit and before web push to the recipient's
sockets only, skipping a row whose project is outside the recipient's Space or
account project limits, as on `/api/notifications` — never buffered into
gap-fill state; REST `after=<ts>` owns reconnect catch-up),
`browser/frame {revision, mime, data}`, `browser/event`,
`presence/state {activeElsewhere}` (to a page that reported presence, whenever
its person starts or stops working on another device),
`dictation/state|ack|transcript|error`, `error {code}`.

The client (`apps/web/src/sync.ts`) resends its subscription on reconnect and dedupes by
`(sessionId, seq)`, so replay and gap-fill never double-apply.

Subscribe order is a priority contract: the subscribed session's gap-fill, then
its full `projection`, then the navigator `projections` page (which omits that
row). A summary subscriber then gets the Space's active rows from other
projects and, when it sends `refreshSessionIds` (at most 100 well-formed ids),
the summaries of those rows that no earlier part carried, read through the same
scoped `summaries({ids})`, so access rules match and a foreign id returns
nothing. The web client sends the rows it still shows as working, waiting or
unread (`sessionIdsToRefresh`): active rows cover what started while the link
was down, not what ended, and without the re-read a turn that finished or a
question answered elsewhere kept its mark on the rail and in the phone's Live
Activity. Deleted rows are not reported this way. A subscriber that sends `syncToken: <int>` also gets `synced {phase,
token}` after each part — `phase: "session"` once the open session and its row
are current, `phase: "sessions"` once the list is too (sent on every subscribe,
also when a same-scope resubscribe skips the list). The client
(`SyncClient.onFreshness`) marks both parts stale when the transport breaks or
the subscription moves, ignores receipts for a superseded token, and — only
until it has seen one receipt — settles an old gateway after
`receiptFallbackMs`. `apps/web/src/syncCatchUp.ts` turns that into the
"Updating…/Reconnecting…" pill (after 700 ms; stale data stays visible and
usable; a Desktop window on its own in-process server never says
"Reconnecting…", since its loopback cannot be lost, and retries a refused dial
within 1 s) and holds connection-loss toasts for up to 20 s while healing; see
[mobile platform behavior](../mobile/platform-behavior.md).

## Event vocabulary

Turn flow: `user/message` (optionally carrying sanitized `attachments:
AttachmentRef[]` — file/image/range/url; persisted before the runtime sees
them, so replay/fork keeps them), `turn/started`, `assistant/chunk`,
`assistant/reasoning-chunk`, `assistant/message`, `tool/call`, `tool/result`,
`tool/error`, `turn/stopped`, `turn/failed`, `usage/recorded`.

Streamed deltas are journaled as *checkpoints*, not tokens. Backends emit one
`assistant/chunk`/`assistant/reasoning-chunk` per provider delta; the ingress
(`packages/server/src/streamCoalesce.ts`) merges a run of consecutive deltas for
one part into a single event, written at most once per 250 ms window, at a
4 KiB per-part cap, or before the next non-stream event — whichever comes
first. The first delta after a quiet period is persisted immediately, so
first-token latency is unchanged, and journal order still equals delta order
because only adjacent same-part runs merge. Replay semantics are unchanged: the
reducer appends part text and the turn's `assistant/message` (which carries the
complete text and reasoning) still finalizes the part, so a crash can lose at
most one window of a *partially* streamed part. The v2 observation ingress is
not covered by this policy — its observations carry per-observation cursors,
and the only v2 runtime already coalesces its own deltas.

Requests: `permission/requested` (with server-built preview + allowed scopes;
the preview's `risk` and optional `reasons` codes come from the same
assessment that gates auto-accept), `permission/resolved` (carries
`auto: true` when the session's F18 auto-accept policy resolved it — appended
immediately after the request so the log stays truthful while no banner shows;
a high-risk request is never resolved this way), `permission/delegated`
(a person handed a subagent request to its parent agent), `question/asked`,
`question/answered`.

What leaves a matter (a session whose purpose ends in `.matter`, or one started
from it) is held. A tool whose descriptor has `outgoing` then always asks a
person: no allow rule, level or package `autoApprove` answers it, only `once` is
offered, and its `permission/requested` carries `outgoing: { undo }`. Answering
`once` does not run it: `permission/held {requestId, until, by}` starts ten
seconds on the server's clock (`until: null` while stopped),
`permission/hold-cancelled {requestId, by?, reason?}` returns it to open, and
only the end of the ten seconds appends the ordinary `permission/resolved` and
lets the waiting call run. `SessionService.replyPermission` refuses to approve
such a request, so a package, judge or parent agent cannot; the person's route
goes through `holdPermission`. There is no outbox: the call stands in memory,
and a restart, stop, archive or deletion loses it unsent. An owner can ask for
the same reading, holding and changing in its own chats:
`SessionPurposes.register(purpose, context, { holdsOutgoing: true })`. There a
call is held only once it has asked; a rule or `autoApprove` that allows it
still runs it at once. An agent's conversation does this.

Such a request may be changed before it goes, never after. An `outgoing`
contribution with `edit: { fields, apply }` names the arguments a person may
change in this very call; a value that was cut or redacted for the screen is
not among them. `GET …/permissions/:requestId/input` then answers with
`editable`, `versions`, `current` and a `revision`, and
`POST …/permissions/:requestId/input` takes `{ input }` or `{ version }` (an
earlier wording). The change goes into the call that waits, its agent is told
which arguments a person changed, and `permission/edited {requestId, by?}` says
only that it happened. Any change takes back a running hold, and `once` with a
`revision` that is no longer current is refused with `changed`: only what the
person had before them leaves. `reject` with `revise: "<words>"` sends it back
for another wording: the tool call returns `asked-to-change` with those words,
and the next call of that tool in the turn asks anew, whatever rule would allow it, with
`revises: <the old requestId>` and keeps the earlier versions. Reading and
changing what waits needs the right to approve; sending it back, like a refusal,
does not. The wordings are in memory with the call, never in the log.

A call whose arguments only carry ids is named by its tool: an `outgoing`
contribution may have `about(input, ctx)` beside `execute`, which only reads, as
the same person and with the same checks, and answers `OutgoingAbout`. The
server asks it on the first read of `/input`, for at most 5 seconds, keeps the
one answer in memory with the call and shows it as bounded plain text; a failed
read is `{ failed: true }` and never holds the input back. What was shown is
what leaves: if the answer had a `mark`, the tool is asked again at the end of
the ten seconds. Another mark reopens the request with reason `changed`, and it
stays unreleasable until the new content was read; no mark to compare reopens
it with `release-failed`. A take-back during that read wins. State machine:
`packages/server/src/sessions/outgoingHold.ts` and `holdPermission` in
`sessions.ts`; browser fold: `@polyth/session/permission-hold`. (Asking again
for an address never written to before would be decided here, by the server, in
`requestAgentToolPermission`; it is not built.)

Session lifecycle: `session/created`, `session/forked`, `session/archived`,
`session/restored`, `session/metadata-changed`, `session/imported`,
`session/history-imported`, `session/rewound`, `session/rewind-cleared`, `workspace/checkpoint`,
`session/project-moved` (see [Moving a chat](#moving-a-chat-to-another-project)). Rewind
markers soft-splice model history in `deriveMessages`; replacement sends reset
the backend session before appending a new tail (prepared right after the
rewind on an idle chat, and an exact native copy where the harness can make
one: [multi-harness](../architecture/multi-harness.md), "Rewind replacement on
a process-per-session harness"). A rewind targets a visible
`user/message` or a non-declined `question/answered` of the session's own
question (never a subagent mirror); the latter keeps the question and cuts from
the answer onward. A runtime that branches natively (OpenCode) may keep the
original answer inside the cut question's tool call; the edited reply then
arrives as the next message (source-inspected, not live-verified).

**Revert is never refused by the chat's state.** Only an archived chat (or one
whose history import is unfinished) refuses a rewind or its Restore
(`rewindSource`, `sessions.ts`). A running turn, a waiting request, queued
messages, a recovering runtime (`unknown`, `reconciling`, `epoch-pending`, an
unresolved operation) and a rewind already standing all allow it:

- Messages queued before the marker are held (`queue/dispatch-held`, reason
  `rewind-pending`); only a queue item enqueued after the marker — the edited
  prompt sent while the old turn ran — may commit it. An idle edited send skips
  the FIFO rule and runs first; Restore re-runs the dispatcher.
- The edited send dismisses requests still open behind the marker.
- While execution is uncertain the files preview answers `mid-turn` and a
  `files: "restore"` rewind is refused; the conversation-only rewind works.
- A rewind to an earlier message while one stands appends
  `session/rewind-cleared` (`reason: "rewound-again"`, putting that one's files
  back first) and then the new marker, so its Restore brings back everything.

**Rolling back files with the conversation.** The server snapshots a local
session's checkout at every turn it admits — just before the prompt reaches
the runtime — and again when that turn stops, through the git package's
`WorkspaceCheckpointService` (`SERVER_WORKSPACE_CHECKPOINTS`, resolved lazily
by the composition root; `packages/git/src/checkpoints.ts`). A snapshot is a
dangling commit of the whole working tree built in a private copy of the
real index (ignore rules honoured, untracked files over 20 MiB left out),
held under `refs/polyth/checkpoints/<session>/<promptSeq>-before|after`, and
recorded as an ignorable `workspace/checkpoint` event (`WorkspaceCheckpointData`).
Remote projects, non-repositories and an absent git package record nothing.
`GET /api/sessions/:id/rewind/preview?atSeq=` (`RewindFilesPreview`) and
`POST …/rewind { atSeq, files: "restore" | "keep" }` then work file by file:
a path returns to its content before the first cut turn that changed it only
while it still holds exactly what the last turn that changed it left
(`changed-after` otherwise), it was not changed between the chat's turns
(`between-steps`), and either this chat's edit tools named it or no other
chat's checkpoint window overlapped the change (`other-chat`; command
changes are attributed only then, `byCommand`). Nothing is merged; HEAD, the
index and branches are never touched; each file is re-checked right before a
temp-file-and-rename write. Files go first: a failed rollback writes no
marker. The marker records the outcome (`session/rewound.files`,
`RewindFilesOutcome`) with an undo and a rolled snapshot, and
`POST …/rewind/clear` writes back the pre-rollback content of every restored
file still exactly as the rollback left it (`GET …/rewind/clear/preview`).
Files are restored only while no turn runs; a rollback that starts at a
question's answer, or at a prompt steered into another prompt's turn, is
conversation-only. A replacement send keeps the files rolled back; the undo
refs stay in git but no restore is offered. Deleting a chat drops its
checkpoint refs. Tests: `packages/git/test/checkpoints.test.ts`,
`packages/server/test/rewindFiles.test.ts`.

### Moving a chat to another project

`POST /api/sessions/:id/move` (`SessionService.moveToProject`, `{ projectId,
expectedProjectId? }`; `dryRun: true` answers `SessionMovePreview`, where a refusal
is `blocked`, not an error) moves a chat within its Space. The canonical id and the
event log stay: nothing is rewritten, because events are keyed by session, and every
project-scoped read (listing, search, prompt history) joins the projection. A later
`session/project-moved` outranks the historical `projectId` inside `session/created`.

| Step | What happens | Evidence |
| --- | --- | --- |
| Refuse | `sessionMoveBlock`: a working, waiting, unknown, paused or auto-resuming chat, queued messages, isolation, a delegated subagent on its own (its chat moves it), a package-owned or automation-started chat, a chat that ran a workflow, a private room, another machine | `SessionMoveBlock.reason` |
| Family | The chat and its delegated descendants; a fork has a parent but is its own chat, with its own owner, and stays | `sessionMoveFamily` |
| Release | A wired native leg proves it stopped through `releaseExecution`. A chat with no runtime, turn or admission here is recorded `at-rest` and starts no process just to prove that | `SessionProjection.releasedExecution`, `session/workspace-execution-released` |
| Commit | `store.appendBatches`: one SQLite transaction appends the marker and rewrites every projection in the family: project, a fresh workspace snapshot of the target, no folder, worktree or branch, `status: epoch-pending` | `session/project-moved`, `SessionProjection.projectMove` |
| Registry | `resources.parent_id` follows (`ResourceRegistry.moveSession`, control-plane migration v14: only a session row, only to an active project of its Space) | audit `resource.moved` |
| Next use | Recovery sees `releasedExecution` still naming the binding and replaces the leg through the `session-execution-released` path, on any endpoint, without another proof. The first prompt carries a persisted note that earlier paths describe the previous project | `runtime/epoch-replaced`, `user/message.recoveryContext` |

The session store and the control plane are two databases, so the domain commit is
the truth and the registry follows it. A crash in between leaves `projectMove`
naming both ends; `reconcileReadable` and boot reconciliation finish the move from
exactly that receipt, and any other mismatch stays `recovery-required`. A release
is durable on its own, so a move that fails after releasing a subagent leaves a chat
that recovers where it still is.

Files stay in the old folder. So chat images and artifacts keep working, `_inbox/*` and files the
target's Git ignores are copied to the same relative path (`sessionMedia`, without
overwriting); other referenced media isn't, because a move must not leave untracked
files in someone's repository, and those images stop showing. An open terminal keeps
its old directory. Who may move what is [Spaces §14.3](../architecture/spaces-and-tenancy.md);
the UI is [Moving a chat in the navigator](ui.md#moving-a-chat-to-another-project).

Runtime status: `context/updated`, `session/compacted`. Compaction markers are
ignorable canonical facts: the harness package renders them in the timeline.
An optional `summary` carries the harness's own condensed context when it
shares one (Antigravity's checkpoint content, Claude Code's summary when it
streams one, and every Polyth-owned compaction; Codex and OpenCode markers
carry none). It feeds runtime-epoch recovery and the marker's expanded
view and new-chat draft, and never becomes dialogue.
Manual compaction (`SessionService.compact`: `/compact`, the context gauge,
"Compact before proceeding", agents' `whenFull: "compact"`) uses the runtime's
native compaction when it declares one. A runtime that finishes in the
background (Claude Code, Codex) confirms `compactOperation` with
`completion: "pending"`; sends then queue (reason `compaction`) until it
reports `session/compacted` or the `session/compaction-failed` runtime event
(persisted with `strategy: "runtime"`), with a 10-minute backstop. A
person's compaction (`compact`) that the harness refuses (e.g. Claude Code's
"Not enough messages to compact" on a short native leg; not a busy
`conflict`) or fails in the background continues as the Polyth compaction
below, so a requested compaction never dead-ends on the harness; the
background failure is then persisted with `fallback: "polyth"` and the queue
stays held until the Polyth compaction ends. Otherwise
Polyth compacts itself
(`compactWithFreshLegLocked` in `packages/server/src/sessions.ts`, helpers in
`packages/session/src/compaction.ts`): it records `session/compaction-requested`
(`strategy: "fresh-runtime-leg"`) and sets the context window's
`compaction.active`; the session's own model (the owning account's small
model, else `POLYTH_SMALL_MODEL`, as fallback, through `SmallModelService`; `summarizeSessionFirst` in
`packages/server/src/smallModel.ts`) summarizes the confirmed canonical
history since the last summary-bearing compaction; before it does, dense
message text (data URIs, long base64 runs, fences over 4 KB and long log/JSON
runs) is replaced in the summarizer's transcript only by a size marker
(`stripDenseContent`, `packages/session/src/denseContent.ts`), so canonical
history is never changed. The summary runs first on
the session's own wired runtime through its direct completion only, because a
session-bound harness (Antigravity) cannot lend a project-scoped runtime; a
project runtime is used only when that runtime has no direct completion or
for the small-model fallback. Settings → Sessions → Compaction model
(`sessionDefaults.compactionModel`: `session` default, `small`; read per
owning account by `compactionModelPreference`) can put the small model first
for every Polyth-owned compaction, with the session's model as its fallback;
a harness's native compaction always uses its own model. The owning account
(`sessionAccountId`, also used for Recap's after-turn small model) is resolved by
`resolveSessionAccount` (`packages/server/src/sessionAccount.ts`), in this order:
the chat's notification recipient, else `SessionProjection.actor` while it still
holds a role in the chat's Space, else the Space's only member. A shared Space
without either record has no owner, and the server defaults apply. The
recipient is written by `POST /api/sessions`, forks and agent-session routes.
Package, control-tool and isolation create paths never wrote one (1,521 of
2,224 top-level chats on one server lacked it, 2026-11-05), so the session
service's `personWrote` hook records the first person who types into a
top-level chat (not a delegation, schedule or judge writer, not a child),
idempotently and never over a recorded owner. Push notifications go only to a
recipient, so such a chat starts notifying its owner from that message on.
Deletion policies (`accountsDecidingFor`) do not use this fallback: with no
recipient, every Space member's choice still counts and keeping wins.
A blank summary counts as that model's
failure (the CLI runners already reject blank output; `oneShot` and
OpenCode's direct completion can return `""`). A blank or unusable answer and a
transient upstream fault (overloaded, 5xx, connection reset) get one retry on
the same route after 2 s (`SUMMARY_TRIES`); a limit, quota, auth, model,
timeout, abort or unknown outcome is never retried. When every model fails, `session/compaction-failed` names each one
tried, in order, with its own reason ("opus on Claude Code: You've hit your
5-hour limit · resets 2:50pm (Europe/Kyiv)"). A print-mode CLI that exits
non-zero with an empty stderr reports its last stdout lines
(`packages/harness-runtime/src/smallModelCli.ts`), since that is where Claude
Code prints its limit refusal. A rate-limit resume's "Compact before
proceeding" asks the small model first (`smallModelFirst`), and falls back to
this Polyth compaction when the runtime's native one fails. A same-harness fresh leg
(the rewind replacement path: release proof, fresh native session, epoch
transition) replaces the native context; and `session/compacted` follows with
`source: "polyth"`, the `summary` and `epochMarkerSeq`. That leg's first turn
restores the summary ahead of a short verbatim tail
(`planRuntimeEpochRecovery` reason `compaction`, still within the 16k-character
recovery cap). A failure before the switch changes nothing and records
`session/compaction-failed`. The HTTP request returns once the compaction is
under way; the summary runs in the next flight of the session lock, and the
timeline's "Compacting…" row (harness package) carries progress and failure.
Chat memory (`packages/contracts/src/compactionPolicy.ts`, `compactionPreferenceOf`
in `sessions.ts`) is the person's choice of when this happens: `auto` (default,
changes nothing and spends nothing), `earlier` (60%), `custom` (40–95%) or
`manual`. `SessionProjection.compactionPreference` holds a chat's own choice
(`PUT /api/sessions/:id/compaction-preference`, null clears it, `updatedAt` stays);
otherwise the acting person's synced `product.compactionDefault` applies, to their
ordinary chats only: a delegated child or a `purpose` session follows only a choice
made on it. A target never moves past `compactionLatestTokens`, the window minus a
reserve of 10% clamped to 4k–50k tokens. `earlier` and `custom` work the same on
every harness: before the next message (`send`, and queue dispatch for what waited
behind a turn) a measured, quiet session over the target starts the ordinary
compaction and the message waits in the queue with reason `compaction`. It happens
before a message rather than after an answer so an abandoned chat costs nothing, it
does not act inside one long turn, and a failure is recorded and never blocks the
message. It has no Polyth fallback (`compact`'s, above): a native refusal or failure
stands, because an automatic compaction only saves tokens and must not spend a second
request after the harness declined. An attempt is not repeated for 10 minutes unless the window grew 5 points
(process memory).
A model or harness switch keeps the conversation but not the window it was measured
against: the used tokens survive (the history is the same), while the limit belongs to
the model that produced the occupancy. Before a send whose route differs — a picker
model change under `auto`, `earlier` or `custom`, or a pinned harness switch — Polyth
reads the new route's capacity from the shared model catalog (`resolveModelContextLimit`)
and compacts when the last known usage no longer fits that window less the same reserve
(`compactionDueForNextModel`); `auto` is included because the harness's own threshold
belongs to the old model, `manual` never does this, and an unknown new window or
unknown usage leaves the message alone. The summary itself runs on the model the
occupancy was measured on, never on the smaller one just picked; a queued message
carries no model, so that send remembers the chosen model and the dispatcher applies it
to that exact message after the compaction.
`manual` needs `RuntimeCapabilities.autoCompactionSwitch`
(`AgentRuntime.setAutoCompaction`, called before every turn and on a change; only
Claude Code today, through `autoCompactEnabled`). Elsewhere the web card refuses it
and the harness keeps compacting; the composer reminds a manual chat from 75%.
What Claude Code really does was measured with real turns on Haiku 4.5 (200k window,
synthetic messages, 2026-11-04). On its default it does not compact at the threshold
`getContextUsage` reports (`autoCompactThreshold`, 83.5%): it answered at 87%, 92%
and 96%, and compacted only when the next message no longer fit. So Polyth carries
no such number and the card marks nothing for `auto`. With `autoCompactEnabled: false`
it stops earlier: the last answer came at 87.7%, the next message (91.4% by the CLI's
estimate) was refused with "Prompt is too long", and so was every later one until a
compaction, which works from there. Hence the early reminder. The adapter reports
that refusal as `turn/stopped` code `context-full` instead of answer text. The session
stays `idle`, because nothing failed and compacting needs an idle session; the web
keeps it out of failed-startup cleanup, replaces Retry with the composer's row, and
clears it on `session/compacted`. A refused message is not resent for the person.
There is deliberately no "later": `auto` already compacts at the last moment on
Claude Code, whose `autoCompactWindow` only lowers the threshold
(`min(value, window) − 33k`), applies only at launch and shrinks the reported window
too, and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` moves nothing it reports.
Codex's `model_auto_compact_token_limit` is absolute and read at thread start or
resume (whether it can exceed its default is unverified), and OpenCode's
`compaction.*` config is process-wide, so it cannot serve one chat.
`session/compacted` records `contextFraction` for the marker's heading.
The first turn after an unrestored `session/compacted` re-delivers the durable
context a native summary may have dropped — the active goal, user pins and, when
workspace instructions are enabled, the workspace `AGENTS.md` (otherwise sent
only on a runtime leg's first turn) — and stamps `compactionRecovery` on that
`user/message` so later turns do not repeat it.
Context pressure: when the live context window of the current runtime
generation reaches 50% or 75% (`CONTEXT_PRESSURE_LEVELS`), the next admitted
turn's `recoveryContext` carries a `<polyth-context-pressure>` note that
suggests delegating broad reads and independent work through `agent.spawn`
(at 75% also compaction or a fresh session), and stamps
`contextPressure.level` on that `user/message`. Each level is announced once
until the next `session/compacted`. The note follows the subagent-routing
behavior policy; with that policy off nothing is added.
Native commands: a `user/message` with `command` (a `raw-native-input`
runtime command) reaches the runtime as exactly `/name args`, because a
harness runs a command only when the prompt starts with it. It carries no
`recoveryContext`, memory, epoch or compaction recovery, workspace `AGENTS.md`
or pressure note, and stamps none of them, so each stays pending for the next
ordinary prompt; its turn does not spend the runtime leg's first-prompt
bootstrap either (`isContextFreeNativeCommand` in `@polyth/session`).
User-attached files still ride with the command. The builtin `/compact` is not
a native command: it is the host action above, even on Claude Code.

Delivery: `queue/enqueued`, `queue/dispatched`, `queue/reordered`, `queue/removed`,
`delivery/steered`, `delivery/fallback-queued`, and the diagnostic
`queue/dispatch-held` `{ reason, queueId }` (ignorable), written once per reason
while a waiting queue stays held: `turn-open` (idle with a turn still held),
`compaction`, `reconciliation-blocked` / `reconciliation-unknown` (the latter
only while the last turn has no recorded stop; see
[multi-harness](../architecture/multi-harness.md)),
`request-open` (an unanswered permission, question or Vault form keeps the chat
`waiting`; written when a card and a queued message meet, because the
dispatcher is not asked while a card is open) and `status-failed`. A permission
request does not hold a queue for ever: once the request and the queue head
have both waited `requestQueueHoldMs` (default 15 min, `0` never) the server
declines it as a Deny on the card would, recorded `auto`, so the turn ends and
the queue moves; a chat with nothing queued keeps its card, and questions and
Vault forms are not declined. A request that expires while its turn is still
open returns the chat to `working` and arms the quiet-turn check, so a turn the
runtime no longer runs is reconciled instead of holding the queue. A compaction
started before a queued message holds the queue until it ends; until its own
phase takes over (native: 10 min backstop; a Polyth summary ends itself) it is
bounded by `compactionStartMaxMs` (default 2 min). Queued items keep their
attachments and memory narrowing durably (queue table columns); steering is text-only, so a steer
with attachments falls back to queue (`steer-attachments`).

Work state (revisioned snapshots): `task/snapshot`, `subagent/snapshot`. The web
reducer turns task revision deltas into replay-stable created/started/completed
timeline rows; it never appends a second event for this UI derivation.
Adapters build `task/snapshot` with `@polyth/todos` (status/shape normalization,
clock-seeded revision trackers, incremental `TaskCreate`/`TaskUpdate` support);
see [`packages/todos/README.md`](../../packages/todos/README.md) for which native
todo/plan surface each harness maps. Harnesses without one use the package's
`polyth_todo` agent tool, which writes the same list (revision rule in that README).
The package also ships two opt-in widgets, `todos.progress` (done/total, active
item, elapsed) and `todos.subagents` (children from the newest
`subagent/snapshot` with status and rolled-up tokens/cost; totals are marked
partial while a child's usage is not loaded, because the host has no
children-by-`parentId` query yet).

Workflows: `goal/attached|audit|continuation-admitted|completed|paused|resumed|stopped|stuck`,
`multirun/started|run-progress|completed|picked`, `fusion/started|completed`,
`walkthrough/generated`, `review/generated|risk-scored|submitted`,
`pr/created|updated|merged` (F7 external writes, logged to the originating
session before the response), `knowledge/attached`, `schedule/run-started`,
`track/step-started|step-completed|step-failed`, `track/completed`,
`browser/action-requested|action-completed|action-failed|observation`,
`terminal/created|closed`, `behavior/instructions-applied`.

Rules: types are `domain/past-tense`; payloads JSON-only; `ignorable: true` keeps an
event out of model-history derivation; `surfaceOp: "replace"` lets snapshots supersede
earlier ones in the UI while staying append-only on disk; unknown types are safely
ignored by the web reducer (never crash).

## Web app structure (`apps/web/src`)

- `store.ts` — `useSyncExternalStore` app state: projects, sessions, per-session events,
  models/agents, active ids, `AppView` (session/goals/multirun/fusion/walkthrough/
  schedule/github — files, Git, terminal, and preview are workspace panes opened
  beside a still-mounted Chat via `openWorkspacePane()`, not `AppView` values;
  legacy persisted ids map onto panes), overlays (onboarding/palette/search/settings),
  rail plugin, editor file + location.
- `reduce.ts` — event log → `RenderModel` (messages, pending permissions/questions,
  task deltas, edit-tool changed paths, subagents, lifetime usage plus the latest
  turn input sample for the context estimate) — pure and testable. `reduceEvent`
  keeps the prelude/epilogue and dispatches each event type to a family reducer
  in `reduce/` (`messages`, `assistant`, `tools`, `interaction`, `turn`, `runs`,
  …); shared helpers live in `reduce/helpers.ts` and the model types in
  `reduce/types.ts`. `apps/web/test/reduceEventGolden.test.ts` pins the output
  for every case label (regenerate only on purpose with `UPDATE_GOLDEN=1`).
- `sync.ts` — reconnect-safe WS client (see above).
- `api.ts` — typed fetch wrappers over the REST surface.
- `slots.ts` — client slot registry mirroring the `UiSlot` union; the
  host-internal implementation behind `host.slots.register`. Also exposed as
  `window.__polythSlots` for legacy out-of-tree plugins.
- `packages/` — the web package loader: `webHost.ts` implements the
  `WebPackageHost` from `@polyth/web-sdk` over the host registries,
  `webEntries.ts` loads `/packages-manifest.json` as catalog metadata and
  activates an enabled package (CSS, module, factory, installer),
  `activation.ts` scopes host registrations to one owner package,
  `projectContext.ts` aggregates live per-project package snapshots,
  `registry.ts` (`bootPackages()`) enables/disables in sync with
  `/api/packages`, and `reducers.ts` hosts client-side event reducers.
- `widgets/` — widget system: `catalog.ts` (definitions + `registerWidget`/
  `registerWidgetPlugin`), `widgetLayout.ts` (zones, placement, per-instance
  config, `polyth.widgetLayout.<projectId>` local cache plus project-settings
  persistence),
  `WidgetCanvas.tsx` (the drag/resize canvas), `widgetLibrary.ts`,
  `builtinWidgets.tsx`/`builtinMiniWidgets.tsx`/`capabilityWidgets.tsx`
  (shell widgets), `areas.ts`/`builtinAreas.ts` (placement areas). Full
  guide: `docs/dev/widgets.md`.
- `components/` — views + panels. Notables: `Composer` (drafts, delivery modes, prompt
  token grammar from `composer/language.ts`, mic button via slot; dictation
  streams into the draft through `COMPOSER_DICTATION` — one run owns one span
  at the end of the draft and every cumulative update *rewrites* it, so
  re-punctuation corrects itself and a send or a typed word mid-run re-anchors
  the span instead of being overwritten, see `composer/transcriptSpan.ts`),
  `Timeline` +
  markdown pipeline (`markdown/` — while a row is the live row of a working turn,
  `holdBackStreamingTail` withholds a trailing block whose type is still
  undecided (pipe rows before their table separator, an open table row, a lone
  `#`/fence/`$` marker) so it never flashes as prose; fenced code, Mermaid, KaTeX, JSON tree, galleries,
  conservative file references with go-to-line — a token must name a file
  (`apps/web/src/store.ts`, `docs/README`), never a bare value pair or ratio
  (`static/visible`, `35/35`); a Markdown link to a local path (absolute,
  relative, `file://`) opens in Project files, never as a browser address (see
  `docs/dev/workspace.md`); L13: windowed rendering via `timelineWindow.ts` —
  long sessions render only the last 150 rows as a suffix window (a phone opens
  on 40 and fills the rest once the chat is shown), "Show earlier"
  reveals anchored, prompt jumps grow the window; the prompt-navigator rail gains a
  hover-preview card with the bounded full prompt; `SelectionMenu` floats over
  transcript selections with Quote in reply / New session from selection / Copy
  (Cmd/Ctrl+C runs the same copy, matched by physical key so a Cyrillic layout works),
  pure helpers in `selectionActions.ts`), `PendingChangesBar` (shared git-status source
  with edit-tool fallback), `QuestionCards` (in-timeline multi-question stepper row),
  `PermissionBanner` (preview + scoped Always), `ContextRail` (F17 surface host: renders the
  declarative registry in `surfaces.ts` — built-ins self-register in
  `railSurfaces.tsx`, plugins contribute via the `workspace.right.tabs` slot or
  `window.__polythSurfaces` — with keep-alive mounting for visited panels,
  content-driven visibility, badges, and per-surface width + last-open persisted
  in `polyth.railPrefs`; `contextRail.tabs` slot unchanged), `CommandPalette` (commands/workspaces/files,
  `Mod+P` file mode), `EditorView` (pane tabs via `workspace/paneStore.ts`, per-tab
  IME-safe autosave, host `resources/liveFile.ts` revision/conflict checks, sandboxed
  Markdown/HTML previews), `GitView` + `WorktreeSessionDialog` (sidebar/Git/palette
  entry points, existing-or-new worktree selection, branch-template suggestions),
  `GithubView`/`PullRequestView` (F7: `+ session` bootstraps a session with the
  issue/PR as the composer draft; merge is gated on `mergeable` + explicit
  confirm; `PrCreatePanel` in GitView prefills via describe but never
  auto-submits),
  `packages/recap/widgets/RecapStrip` (F9: package-owned fresh recap line under the last message; its suggested next prompt rides on the composer's one suggestion chip, never a second chip),
  `ScheduleView`, `GoalsView`/`GoalStrip`, `TracksPanel` (Knowledge package
  contribution through `workspace.right.tabs`), `MultiRunView`, `FusionView`,
  `WalkthroughView`/`GeneratedWalkthrough`, `PreviewView` (iframe + browser driving,
  device/color-scheme emulation, pointer/keyboard rectangular annotations, screenshot-to-chat),
  `TerminalView` (F12: tab strip with double-click rename and confirm-close
  while running; reconnects with backoff reusing the same terminal id, replay
  frames replace the local buffer so reattach never duplicates),
  `SettingsModal`/`SettingsView` + `settings/registry.ts`
  (item-level search), `Onboarding` (personas), `SessionSearch`.

Phase 3 Wave 2 keeps command ownership at the extension seam:
`commandBridge.ts` adapts `commandPalette.commands` slot descriptors into the
shared command registry, while `CommandPalette` uses `ResponsiveOverlay` for
its dialog/sheet presentation. Session continuity surfaces share the pure
`sessionStatus.ts` taxonomy. Recoverable failures stay in place: a delayed
reconnect pill lives in the header contribution, failed sends retain the draft
with an inline retry, and a failed-turn tail can seed (but never send) the last
user text. A newly-created session whose first startup fails before any agent
output is recorded is the exception: the existing error is shown, then the
session is removed when `autoDeleteFailedStartupSessions` is enabled (the
default). Canonical unknown outcomes, recoverable retry plans, agent output,
and user aborts remain recoverable.

- Theming (F15): `theme.ts` — JSON token schema (surface/line/ink/brand/signal/
  syntax roles) resolved to CSS custom properties at one apply point
  (`applyTheme`); 38 bundled palettes. New installations start from the
  Polyth theme in `DEFAULT_SETTINGS`/`UI_DEFAULTS` (the Polyth scheme — id
  `fluent` — drawn with its own controls, following the system's light/dark
  mode, compact density, Inter 14px menus / 15px chat, Corner rounding 5, the bare
  window layout with flush columns, no glass and no backdrop); a
  saved record that lacks one of those fields keeps its earlier value
  (`midnight`/`Midnight`, `appearanceMode: "system"` following
  `prefers-color-scheme` live, …), so changing a default never restyles an
  existing profile. Text scales against the fixed `TEXT_SCALE_BASE` (15px), not
  the default size. Custom themes are pasted JSON validated with
  the rejection reason and stored in `polyth.customThemes`. `styles.css` derives
  every surface (diff washes, syntax roles, user bubble, glows) from tokens via
  `var()`/`color-mix`; Mermaid re-renders from live token values on the
  `polyth:theme` event. A theme may carry an optional validated 16-colour
  `ansi` palette (used by the terminal; dropped when adapting to the opposite
  appearance). Icons have no skin token and inherit `currentColor` from text
  roles; a legacy `iconTint` field still loads and is dropped. Skins can be
  pasted or loaded from a `.json` file (≤256 KB), and the 16 ANSI slots edited
  in Settings. Settings can preview the unsaved draft live, warn on low
  contrast (`themeContrastIssues`, advisory) and download a skin file
  (`exportThemeJson`). Four settings are independent and meet only in
  `resolveTheme`: the **style** (`themeStyle`: `liquid-glass`, the macOS 27
  recipe in `liquidGlassTheme.css`; `fluent`, the Windows 11 recipe named
  Polyth in `fluentTheme.css`;
  `classic`, Quiet Glass with no recipe; published as `html[data-theme-style]`),
  the **colour scheme** (`theme`, any palette, drawn in any style), the
  **accent** (`accentColor`, a source colour `accentRoles` turns into
  accent/accentHi/accentInk at 4.5:1 for the style and appearance, over both
  appearances of the scheme) and the **colour mode**. A palette's own `style`
  names the style it was authored for: Settings lists those schemes first, and
  a record saved before the split (`themeStyle: "auto"`) keeps drawing each
  palette in it until the user chooses anything on the Theme section, which
  pins the style shown. An imported skin brings its style when it names one and
  its own accent. A theme may also carry a hand-authored `counterpart` for the
  opposite appearance, used instead of the generated adaptation; an unknown
  style loads as a plain palette. A selected custom theme that arrives after
  boot (account sync) is applied as soon as it lands. See `docs/dev/styles.md`
  "Theme layers", "Liquid Glass theme style", "Fluent theme style" and "macOS
  theme style".
- Preferences: `settings.ts` (`polyth.settings`), `uiPrefs.ts` (including
  `polyth.editorPrefs`), `sidebarPrefs.ts`,
  `prefs.ts` (personas/enabled plugins), `draftRecord.ts` (scoped local
  text, attachments, recovery shelves and server revision metadata),
  `utils.ts` (dirty draft sync after idle time, on session switch and page
  hide), and `drafts.ts` (draft presentation helpers). `modelPrefs.ts` keeps a
  synchronous account-local cache but is canonically mirrored in
  `/api/settings/client` with the other server-owned client preferences; the
  models package's `modelVisibilityPrefs.ts` caches the OpenCode Providers &
  Models toggles the same way, in the server-owned `modelVisibility` section.
  Server-owned settings go through `/api/settings/*` routes.
- `attachments.ts` (F2) — pending composer pills per session
  (`polyth.draft.att.<sessionId>`; the draft store owns text + pills). A chat's
  pills sync with its text: `PATCH /api/sessions/:id/draft` carries
  `{ text, attachments }` under one `draftUpdatedAt` witness (a body without
  `attachments` means none), the server sanitizes them like a sent turn's
  (`sanitizeAttachments`, people-room rule; URLs recomputed, no existence
  check) and keeps them per person (`session_person_state.draft_attachments`,
  store v26) or in the projection's `draftAttachments`. Another device adopts
  text and pills together (`adoptServerDraft`); a pills-only draft previews in
  the navigator as `📎 <names>`. Native-staged files not yet uploaded stay on
  their device until the upload lands. Stat-verified
  project-file/range refs, `_inbox/` uploads for drops/pastes and annotated browser
  captures, GitHub PR/issue URL pills gated on the project's remote
  (`/api/github/repo`). Rendered by `AttachmentPills` (composer: removable;
  timeline: read-only); Files owns its row/context actions in the package
  `EditorView` instead of a shared app-level row-actions component.
- `notifications.ts` — kind-filtered, allowlisted-template, replay-deduped web
  notifications; `voice.tsx` — engine-aware TTS/STT with the composer mic slot
  (browser Web Speech by default; built-in server voices via `/api/tts/local`,
  custom server voices via `/api/tts/speak`, and the
  `/ws` streaming dictation client in `dictationClient.ts`, with optional
  summarize-before-speak through `/api/tts/summarize`). The mic slot renders
  the button alone: interim words go to the composer, lifecycle/failure reasons
  go to the live region and the tooltip, and listening is shown by the button
  brightening with measured speech loudness (`--mic-level`, fed by
  `Pcm16CaptureOptions.onLevel`; Web Speech has no audio, so recognized words
  pulse it instead).
- Access control (F16): `main.tsx` checks `/api/auth/status` before `init()`
  runs — when a password is required and the device has no session,
  `LockScreen` renders instead of the app (login → cookie → normal boot). A
  401 on any non-auth endpoint dispatches `polyth:auth-required`, which
  re-locks the UI (reload-on-unlock keeps store/WS state clean). Settings →
  Users → your account lists the browsers signed in to the account with
  per-device sign-out and "Sign out everywhere".
- Auto-accept + push/PWA: the permissions package's
  auto-approve control (session header and composer; server owns the policy;
  its tooltip says high-risk actions still ask) reads the session projection
  when its slot host passes only a session id (the header) and shows Full
  access in the danger tone. It has no background: the state is the icon
  colour and glyph (empty shield = Ask, shield-check = Auto-Approve, shield-alert =
  Full access). A click or tap opens the same anchored icon-only segmented
  switch on desktop and phone (`Popover`, `compact` on phones); level names
  and meanings live in each segment's label/tooltip so the switch never
  resizes while switching, arrows move within the radio group, a choice
  closes it on desktop (Full access asks first). A phone has no tooltips, so
  there the switch adds one `aria-hidden` caption under the track naming the
  level it shows (or the level a pending tap asks for) and stays open after a
  tap so the caption confirms the choice; tapping the current level or
  outside closes it. The new-chat composer holds the choice until the chat exists
  (`setDraftAutoApprove`); until a level is picked it shows, and the chat
  inherits, its project's approval default (else the Space's). The trigger's
  tooltip says whether the level was chosen for the chat or follows a
  default; a chat (or draft) with its own level also gets a "Use default"
  button after a divider, which sets `inherit` (a subagent's goes back to its
  parent chat) and asks first when the level it would get is Full access,
  read from the server's `AutoAcceptDto.inherited`. `reduce.ts` marks
  policy-resolved permissions `auto` so the timeline can label them, and
  legacy composer-shell confirmations `manual`, as well as any request whose
  event carries `manual: true` (the server stamps it on a Credential Vault run,
  which no policy level answers, so Full access never hides its card). It tags tool items produced by
  `composer-shell` (`ToolMsg.composerShell`); `groupActivity` keeps them out of
  agent activity blocks like a prompt, and the timeline renders them as an open
  terminal row (`ComposerShellRow`) with the command, output and exit state. While auto-accept is on, the store
  hides (and leaves out of the attention overlay) only pending requests the
  effective level will answer (`autoAcceptAnswers` in `store.ts`), so held
  high-risk and composer-shell cards stay visible and counted. A mirrored
  subagent/workflow-node card is never hidden by the parent's policy: the
  server mirrors it (with the child's preview and scopes) only after the
  child's policy held it for a person, and the card's session/Full access
  actions change the child's policy, not the parent chat's. A
  high-risk card lists its localized reasons and a "What this affects" blast
  radius (`describeBlastRadius` in `@polyth/permissions/risk`, computed in the
  card from the request patterns and the session's runtime directory/worktree:
  paths and whether they are inside the workspace, the whole workspace, Git
  data, outside or unresolved; force-pushed/deleted refs; SQL statements;
  destroyed resources; upload hosts; "nothing narrows it" for unfiltered
  scopes; targets stripped of URL credentials and token-like values). Paths
  inside the workspace are shown relative to it, and each target renders as
  a left-to-right monospace span so RTL locales cannot reorder it. It
  explains, never decides. Reason codes are append-only and clients skip
  unknown ones. The card offers Deny, Allow, or
  "Allow all" (Full access after confirmation), because routine auto-approve
  cannot resolve it; a composer-shell card offers only Deny and Allow, since
  no policy answers it. A parent's mirrored card names its subagent (with an
Open action) and, like a subagent's own card, offers "Let agent decide"
unless it is a composer-shell confirmation; once delegated it says the parent
agent is deciding and keeps Deny/Allow. `push.ts` registers the root-scope service worker
  at authenticated app boot (`sw.js`, plain JS copied verbatim to `dist/`),
  while `manifest.json` + 192/512 any/maskable icons make the root-scoped app
  installable in standalone mode. Enabling push mints a `PushSubscription`
  against the server's VAPID key, and keeps the server list in sync;
  Settings → Notifications has the toggle + test button (needs a secure
  context — https or loopback). The test button names expired and failed
  counts; when this browser's own subscription expired it unsubscribes it,
  mints a fresh one without a prompt (permission is already granted) and
  sends the test once more (`sendTestPush` in `apps/web/src/push.ts`). The worker shows notifications only when no
  visible window exists. Permission pushes offer Allow once/Deny; a single
  closed single-choice question with at most two options exposes those choices;
  complex questions expose Answer/Reject and otherwise open the normal
  stepper. Actions call the existing authenticated session APIs with the
  payload's exact session/request pair. The session service serializes and
  validates the pending request, reattaches its runtime after restart, appends
  the resolution before replying, and rejects stale/cross-session duplicates.
  Failed or ordinary clicks deep-link via `postMessage` to an existing tab
  (handled in `init.ts` via `installPushDeepLinks`) or open
  `/?session=<id>`, which `boot()` resolves and strips. Nothing in this path
  implements a remote relay or E2EE pairing.

## UI extension model

`UiSlot` (contracts) enumerates injection points: `app.nav`,
`session.header.actions`, `session.header.status`, `session.header.back`, `session.header.corner`, `session.list.badges`, `composer.leading`,
`composer.trailing`, the headless `composer.suggestion` (next-prompt sources) and
`composer.completion` (inline draft-completion sources),
`contextRail.tabs`, `settings.pages`,
`commandPalette.commands`, `workspace.main.tabs`, `workspace.right.tabs`,
`session.timeline.before/after`, `session.message.actions`, `session.code.actions`, `session.work.actions`,
`sidebar.project.actions`, `sidebar.session.actions`, `sidebar.session.move`, `sidebar.sessions.bulk.actions`, `sidebar.project.leading`,
the widget placement slots (`workspace.header/left/main/right/bottom/floating`,
`widget.catalog`, `widget.settings`), and the fine-grained toolbar areas
(`app.header.leading/center`, `app.statusbar.leading/trailing`,
`workspace.rail`, `sidebar.toolbar`,
`composer.meta/pending`, `composer.config`, `composer.context.details`, `composer.context.share`, `session.footer`, `session.empty.widgets`,
`project.create.options`, `settings.users.invite.notice`,
`settings.spaces.sections`).
`settings.users.invite.methods` is a data-only slot for ways of connecting a
person in the Add user wizard: a contribution gives a label and detail, an
`available`/`preferred` check and an `issue` that returns the connection link
for the chosen person, and optionally `invitations()` so the Users list can show
who joined and whose link is still open.
A server package files a notice about this server rather than a chat (someone
accepted an invitation) with `server.person-notices` `notify(account, notice)`:
the row has empty `sessionId`/`projectId` and a `settings: {pageId, itemId?}`
target, is never hidden by project visibility, and opens that Settings page.

Feature web UI registers through the **web-sdk host**
(`@polyth/web-sdk`: `defineWebPackage` + `WebPackageHost` — slots, widgets,
system package-window surfaces, capabilities, settings pages/items, reducers,
store, navigation, ui, errors). The host implements that contract in
`apps/web/src/packages/webHost.ts` over the client registries
(`slots.ts`, `widgets/catalog.ts`, `surfaces.ts`,
`workspace/surfaceRegistry.ts`, `capabilities.ts`, `settings/registry.ts`,
`apps/web/src/packages/reducers.ts`); `SlotHost` and the surface/canvas hosts render
contributions with per-contribution error isolation and deterministic
ordering. The built-in Chat remains the only internal workspace surface;
package homes are system windows from `surfaces.ts`, hosted by
`ContextRail.tsx` in dynamic, pinned, or fullscreen mode.

Installed server-side plugins declare `UiSlotItem` descriptors (slot + module
key) in their manifests, and `PluginContext.contribute` is the kernel seam —
but the production registry is wired with no slot sink and no client module
bridge, so those descriptors are validated and stored, not rendered. The
rendered extension path for packages is the web-sdk seam above; the
`window.__polythSlots`/`__polythWidgets`/`__polythSurfaces`/
`__polythCapabilities` globals remain for legacy
out-of-tree browser scripts.

## Persistence layout (`POLYTH_DATA_DIR`, default `./data`)

`sessions.db` (events, projections, queue, folders, labels, profiles),
per-Space `packages/knowledge/knowledge.db`, per-Space `packages/memory/memory.db` (project memory; moved out of `knowledge.db` on first open, see [Memory](memory.md#storage)), per-Space `packages/usage/analytics-v2/` (rebuildable analytics checkpoint, 64 files by session-id hash; replaces the single `analytics-v1.json`, which is moved over on first read), host-account `packages/usage/usage-limits-v1.json` (last-good provider/harness limit snapshots plus bounded pace samples), `projects.json`, per-Space `packages/planner/planner.json`, per-Space `packages/agents/schedule.json` (formerly `packages/schedule/`; the shared `schedule.json` keeps only tasks whose project has no resolvable Space; the pre-split copy is kept once as `schedule.json.pre-space-split`),
`behavior.md`, per-Space `mcp.json` with `mcp-secrets.json` and `mcp-oauth.json` (both `0600`),
`mcp-relay.key` (signs the bearers a harness reaches signed-in MCP servers with), `plugins/` + `trusted-plugins/`, `packages/<id>/`
(each removable package's deployment-wide data, e.g. `packages/ssh/ssh.json`,
`packages/walkthrough/walkthroughs.json`, `packages/dictation/{models,voices,runtime}`;
files a package once wrote at the root are moved there on first start by
`adoptLegacyPackageData`), per-Space `packages/browser/browser-shots`, `auth.json` (F16: password hash + remembered device sessions —
token SHA-256 hashes only, never tokens or passwords), `auto-accept.json` (F18:
legacy per-session on/off records imported into canonical session projections),
`push.json` (F18: VAPID keypair + push subscriptions).

At boot the server adds the data directory to `GIT_CEILING_DIRECTORIES`
(`gitDiscoveryBoundary.ts`), which its Git children inherit. A project made in the
Polyth folder therefore never answers for a repository that encloses the data
directory, as the default `./data` of a checkout would. Its own `git init` or clone
is still found. In the composer, a project without Git shows no checkout picker.

## Security posture

Canonical `boot()` binds `127.0.0.1` by default; wildcard/public exposure is
an explicit deployment choice. Addresses shown in system info come from configuration,
never from the Host header. Canonical browser identity normally requires a real account
session, while Polyth Link carries its own server-minted ingress identity and grant
checks.

`POLYTH_DEBUG_AGENT_ACCESS=1` is an explicit development-only exception for local
agent/API inspection. Direct loopback public HTTP/WS may be projected to the active
owner without a browser session. Startup refuses this mode when
`POLYTH_TRUSTED_PROXIES` lists a loopback address (a tunnel or proxy on the same
computer delivers internet requests over loopback). A non-loopback listener, a
configured `POLYTH_PUBLIC_ORIGIN` or a non-`local-trusted` profile only logs an
operator override (`packages/server/src/index.ts`); that deviates from the startup
refusal [agent security](../agents/security.md) asks for. The exception is evaluated
from server-created ingress, never client headers, so it does not apply to Polyth
Link, and a loopback request that carries forwarding headers never receives it. Canonical `/api/auth/*` setup,
same-origin and CSRF handling stay unchanged. In that local-only profile a
direct-loopback `GET /api/auth/status` also mints one reusable owner session, because
reporting `authorized` while every other identity read still demanded a cookie left
the beta browser UI locked with no credential to enter.

Permission engine fails closed. Browser sessions run in isolated contexts with an
origin policy (no cam/mic, no private IPs, no downloads); observations are redacted.
Quota adapters redact secrets before snapshots reach the client. GitHub auth is
delegated to the `gh` CLI — no tokens stored. Uploaded files land in a project
`_inbox`.
