# Project Memory

Project memory is managed from **Project → Settings → Memory**. The page is
project-labelled and uses the canonical project id from the host settings
dialog. It supports review, manual create/update, pin/unpin, lock/unlock,
archive, forget, bounded page search, export, staged import, policy controls,
and clear.

The page has three tabs: **Records** (search, lifecycle filter, the list and
My notes), **Rules** (rules learned from corrections; the tab carries the count
waiting for a decision) and **Settings** (delivery policy, harvesting,
[upkeep](#upkeep), export, import and clear). Tabs stay mounted, so a draft in one survives a look at
another. A record is one row: tapping it opens the editor, and its ⋯ menu holds
mark reviewed, pin, lock, archive and forget. A row names only what sets the
record apart (category, a lifecycle other than active, pinned, locked, a
freshness other than current or unknown) and ends with its age. Passing results
go to the host notification stack; errors stay on the page. The page is drawn
with the host's controls (and confirms through `host.ui.confirm`), handed to the
package through `MemoryUiContext` (`packages/memory/widgets/ui.tsx`), and is
laid out by container queries on `.pkg-memory`, phone first.

**List.** The search matches every typed word in title, body, tags or aliases,
in any order and any case (Cyrillic included: both sides go through the same
Unicode fold, `memory_fold`, because SQLite's `LIKE` folds ASCII only), marks
the matches in the rows, and its snippet starts near the first match. Escape in
a search with text clears it before the dialog may close. The lifecycle filter
is one row of chips. The list shows 20 rows and **Show more** adds the next 20;
a refresh after a change keeps every row that was on screen.

**Editor** (`MemoryEditor.tsx`). A tapped row opens at once with what the row
already knows; the whole record (read ahead on hover, focus or press) fills in
and the fields stay read-only until it does. The list stays mounted underneath,
so Back returns to the same scroll position, search and row. The title wraps and
grows; category is a chip group; the body grows with its text and shows its size
once past half of the 8 KiB limit; tags, aliases, paths and sources are chip
fields (Enter or a comma adds, Backspace takes the last back), with the last
three behind **More details**. Save is enabled only for a changed, valid draft;
Ctrl/⌘+Enter saves and Escape steps back to the list (asking before dropping a
draft) instead of closing the dialog. A save sends values that were already on
the record in their original form, so a session source stays a session source
and a module stays a module; only typed-in values become manual sources or
paths. The editor's ⋯ menu offers the row's actions while the draft is clean and
re-reads the record after one. Every manual save is user locked.

**My notes** rows open their editor in place; their ⋯ menu holds Edit, Share…
and Delete, and Delete asks first.

Selection is a mode entered from the toolbar's ⋯ menu (**Select records**):
rows gain checkboxes and a bar offers Archive and Forget.
**Select all shown** selects the rows on screen; **Select all filtered** may select
and act on at most 50 matching records. The filter is captured when selection is
made, and changing it clears the selection. Each bulk archive or forget uses the
record revision as a CAS check and reports successful and failed records
individually; a partial result is never presented as a full success.

Automatic recall runs during session admission when policy mode is `auto`. It
adds a `<polyth-project-memory>` block of at most 6 notes (hard cap 8) inside
the project's byte budget (6 KiB at most). Each note is one entry: `[id]` and
the title, then the whole note when title and body fit in 480 bytes, otherwise
its opening (up to 200 characters, cut at a sentence or word) and the full
size, as in `… (1.5K in all)`. The agent reads the rest with `memory_get`. The
`id` is the first 8 characters of the record id, or the full id when those 8
would name two records the chat can reach; every memory tool accepts either.
A personal note carries `· personal`, a note about someone `· about <name>`.

A note is recalled only when it is about the request. The query is built from
the prompt's words that tell notes apart: a word found in more than a tenth of
the Space's active notes (and in more than 20 of them) is left out, like the
stop words. A ranked note then needs a query word in its title, tags or
aliases, or two different ones in its body, or one that at most 3 notes contain
at all; and it must rank at least half as well as the best such note. So "ok"
or "continue" recalls nothing. A pinned note that matches is never filtered
out, and pinned notes are what a prompt with no telling word recalls. On a copy of a
real 938-note memory this took the block from about 6 KiB on every turn to
0–2.6 KiB.

The session persists the prepared contribution before runtime delivery and
rechecks the policy generation and settings revision fence before sending it
to a provider. Turning delivery `off` stops future recall and fences pending
harvest work; it cannot remove context already delivered to a native runtime.

Automatic harvesting requires explicit consent, an exact provider/model pair
in the allowlist, and a positive durable utility call budget. The utility
model only observes admitted bounded session evidence. A failed, unavailable,
blocked, or exhausted utility call is shown as a health state and is not
reported as a successful harvest. Manual saves are user locked.

**Memory is on by default.** A project's policy row is created in Automatic
mode the first time anything reads it, so recall and agent-saved notes work in
every project until someone turns memory off in its Memory settings.
Automatic harvesting by a utility model still needs the explicit consent above.
Older servers created rows `off`; a row still `off` at settings revision 1 is
that old default (every change bumps the revision), so the store switches it to
Automatic when it opens, and again after the legacy import
(`adoptMemoryOnByDefault`). A project someone turned off stays off.

In Automatic mode, scoped agent search, get, and remember tools are authorized
without repeated prompts; explicit permission denies still take precedence.
Read-only mode permits agent reads and blocks agent writes; Off blocks the
agent tools. Management-page edits remain explicit user actions. Feedback,
including archive and forget, retains normal tool authorization.

`memory_search` uses the same matching as recall (the store's `search`): only
active records, any query word may match, pinned first then ranked, policy
exclusions applied. Archived, candidate, superseded and forgotten records never
appear in it, and `memory_get` treats a forgotten record as not found. The
management page's record filter is a separate whole-phrase substring match over
every lifecycle. When full-text search is unavailable, recall and search both
fall back to a bounded per-word match, never a whole-phrase one.

Matching is lexical; there are no embeddings. Apostrophes inside a word are
dropped on both sides, so `пам'ять`, `пам’ять` and `памʼять` are one word. A
query word of four or five
letters also matches by its first four letters, a longer one by all but its
last three letters (at least five), so inflected Ukrainian and English forms
meet (`гастриту` → `гастрит`, `symptoms` → `symptom`); shorter words, numbers
and paths match exactly. Ranking weights a hit in the
title four times and in tags or aliases twice a hit in the body. Agent search
(not admission recall, where a whole prompt would match too much) also finds
words of four or more characters inside longer ones (`palace` finds
`MemPalace`). There is no index for that: when the word index returns fewer
hits than were asked for, the store scans the newest 5,000 active notes the
chat can reach.

What a memory tool returns is plain lines, not record JSON: `memory_search`
and `memory_search_projects` give `[id] title` and an excerpt that starts near
the first matched word (a cross-project hit also names its project and project
id); `memory_get` gives one header line (`id`, revision, category, tags, last
update, labels) and the note; `memory_remember` gives `saved <id>`. Full ids,
counts and statuses go to the host in the result's `metadata`.

`memory_remember` takes optional `supersedes` ids: after saving the new record
it moves those records to `superseded`, which drops them from recall and search
but keeps them, with their history, on the management page. It refuses, before
saving anything, a missing, inactive, person-authored or person-approved
record: a person's own words change only through the management page.

**Other projects.** `memory_search_projects` searches the project layer of every
project the person the turn acts for can open in this Space (the host's
`personSpaceContext`; a single-person install uses its one person) whose memory
is not off (a project with no policy row is on), ranked together, with each
project's exclusions applied. Results
name their project; `memory_get_project` reads one full active record of such a
project. Both refuse a session with no person, a person who is no longer a
member and an unopenable project (reported as not found). The source project's
**Other projects** policy (`crossProjectRecall`) decides consent: `ask`
(default) leaves the call to the ordinary permission prompt, `allow`
auto-approves it, `off` refuses it. Explicit permission denies still win, and a
chat on Auto-approve answers the prompt as it does for other read-only tools.
**Which projects** (`crossProjectScope`) narrows the reach: `all` (default) or
`selected`, which allows only the ids in `crossProjectIds` (at most 200, never
the project itself). The list is only intersected with the projects the person
can open, so a stale or foreign id grants nothing, and it is kept while the
scope is `all`. A `selected` scope with nothing openable left refuses both tools.
The settings page lists the choices from `GET /api/memory/other-projects`, read
through the asking person's own Space context, and keeps chosen ids it cannot
show (another member's private project).

The memory package also projects one deployment instruction, *Polyth long-term
memory*, into every harness: Polyth memory is where durable project knowledge
goes (not a separate memory MCP server such as MemPalace), search before answering
about earlier work, save settled facts with `memory_remember`, and use
`memory_search_projects` for other projects.

Every harness (Claude, Codex, OpenCode, Pi, Antigravity, Command Code and the
ACP family: Cursor, Grok, omp, fx) receives the memory tools through the same
`polyth-agent-tools` MCP bridge. The Space and project come from the harness
capability grant, so a session in an isolated worktree uses its owning
project's memory. Recall is added during canonical session admission, so the
`<polyth-project-memory>` block does not depend on the harness.

New project policies activate validated harvest output automatically. Existing
review preferences are preserved; **Harvest review** can select automatic
activation or manual review. Review activates a candidate and archive removes
it from recall. Recall matches individual query terms and ranks the results,
so a natural-language request need not match every word in a record.

Enter the utility provider and model together, then **Save utility model**.
Saving resets utility consent; enable the saved model explicitly and set its
call budget before harvesting. Enabling agent memory does not authorize paid
utility calls by itself.

Turn completion kicks harvesting for the affected session immediately.
Restart recovery also scans admitted projects for durable work: it drains
found jobs with a short delay and waits 30 seconds after an idle scan. Large
session inventories yield to the event loop every eight sessions so the scan
does not stall HTTP requests. Until the utility model is ready (consented,
allowlisted and marked ready) discovery skips the project entirely: no job
could succeed, and rescanning every session tail each poll pinned a CPU core
on large inventories. Marking the utility ready re-queues the denied jobs and
the next poll resumes from the persisted cursors.

`blockWithoutMemory` is the strict policy. When enabled, unavailable or
blocked recall can prevent admission; the UI reports the server result and
does not infer that memory was delivered. An empty recall, including a project
with no memory records yet, allows the turn to run and records that no memory
was delivered. Read-only, offline, busy, corrupt
payload, unavailable, and stale-revision states remain recoverable through
retry, reload, correction, or export.

Forget and clear are destructive project actions. Forget creates a durable
tombstone and clears pending delivery for the affected source; clear forgets
the project records and fences pending harvest jobs. Neither action restores
records automatically. Recovery exports include active, candidate, and
archived records. Export a recovery file before replacement or clearing
if the records may be needed later. Import is staged: preview reports
duplicates, conflicts, and invalid records; replace requires a recovery export
and explicit project-labelled confirmation.

**Layers and provenance.** Every record has a `layer`:
`project` (bound to its project), the Space-wide `space` and `agent` (owned
by an agent id), and `person` (owned by a user id; with a `projectId` it is
that person's note in one project, without one it is about them everywhere).
A caller reaches a layer only through `MemoryScope.layers`, a server-minted
list of grants; without it a scope sees exactly the project layer. Only
`chatAccess` grants `person` to a chat, and only one private to that person;
the rules are in [Spaces §14.6](../architecture/spaces-and-tenancy.md). Only
`agentAccess` grants `agent`, one agent's and nothing beside it, to the agents
package's server code ([Agents](architecture.md)); no route or tool reaches
that layer. In it, `create` refuses words the owner made the agent forget
(`denied`, `forgotten`; case and spacing do not count). The
generic routes, export and clear stay on the project layer. A person reaches
their own notes through `/api/memory/personal*`, shown as My notes in Project
settings → Memory once someone else can open the project or they already hold
notes. Writes name their layer and author through the
store's trusted `MemoryWriteOptions`, never through `MemoryCreateInput`,
which routes build from request bodies. Clear, export and import cover the
project layer only; an import cannot reuse the id of a record in another
layer. Records carry `authoredBy` (a person for manual saves, an agent and
session for `memory_remember`, the system for harvest, Reflect and import;
absent on records saved earlier) and `approvedBy` (the person who activated
a candidate or approved a Reflect rule), and optionally `about`, the name of
the person a fact concerns.

Memory evidence is bounded project context, not a complete native transcript
or a guarantee that a provider retained or acted on it. Native context already
sent cannot be erased by changing policy or forgetting a record. Source
provenance and lifecycle remain visible in the management page.

Reflect turns corrections a person typed ("no, do X instead", "always…",
"never…"; English and Ukrainian patterns, no model call) into proposed rules
with provenance. Nothing is scanned while project memory is off. Approval
creates a locked user-stated memory; writing the rule to the project-root
`AGENTS.md`/`CLAUDE.md` is a separate, confirmed action that refuses symlinks,
oversized files and remote projects. Assistant/tool output, imported history,
delegated child sessions and pasted code never count. See
[`packages/memory/README.md`](../../packages/memory/README.md).

## Upkeep

Upkeep ("Tidying" in the UI) keeps memory tidy: a free pass that spends no
tokens, and opt-in model passes that spend a capped few. **Settings → Memory**
holds the Space's rules: the schedule, the limits and what the free pass does.
Every project follows them unless **Project settings → Memory → Settings →
Tidying → Own rules for this project** is on; the model passes are always each
project's own (`MEMORY_UPKEEP_MODEL_KEYS`), see below. A 10-minute tick checks
what is due. A run starts:

- **On the schedule** (`enabled`, `cadence`; pure `src/upkeepSchedule.ts`; the
  UI offers "No schedule" as a choice of *How often*, which is `enabled: false`):
  every `everyHours` (1/3/6/12/24/48/168) after the last run ended (the default
  is every 24 hours, with up to 30 minutes of jitter, capped at 1/12 of the
  interval), or every day / once a week (`weekday`) at `hour`, read on the
  `timeZone` clock of whoever set it ("" = the server's; the web sends the
  browser's zone with every schedule change). A fixed-time run waits at least
  90 minutes after the last run ended, so the doubled hour when clocks go back
  runs once. The first run of a new project comes an hour after its upkeep
  state is created on an interval, or at the next fixed time. Changing the
  schedule moves the next run at once (an overdue interval is due at the next
  tick); changing the Space's schedule moves it for every project and person
  that follows the rules, in the same transaction.
- **When the notes outgrow a limit** (`maxNotes`, `maxKib` over live notes'
  title + body bytes; 0 = off), schedule or not: only an hour after any run,
  and only when the notes grew since the last run ended (`report.usage.after`),
  so notes upkeep may not touch never make it run again and again. Such a run
  reports `trigger: "threshold"`.
- **On Run now.**

Any run starts the interval again; a daily or weekly time stays the next one.
It never runs while project memory is `off`. A project's run touches only its
project layer.

**Settings → Memory** (the package's `host.settings.registerPage`, Workspace
group) has two sections. **Tidying** edits the Space's rules
(`GET|PUT /api/memory/upkeep/defaults`, a `@defaults` row in `memory_upkeep`
that never runs and never holds a model pass), with **My personal notes** as
its last group. **Project memory** lists every project the person can open
(`GET /api/memory/upkeep/overview` reads `host.forSpace(rc.space).projects.list()`,
so it names nothing they cannot open; sub-projects and the people room are left
out) as settings list rows: the project's own mark, its live notes and size,
`own rules` when it has them, and when it was last tidied; memory that is off
comes last. A row opens the project's Memory page.

A project row's `own_rules` column says whether its stored settings are its
own; while it is 0 the store answers the Space's rules with the row's model
passes, and an update changes only the model passes (plus `ownRules`). Turning
own rules on starts from the Space's rules as they stand; turning them off
follows the Space again. The column arrived after projects had held full
copies of the defaults: on that migration a project whose stored schedule,
limits or rules differ from the built-in defaults (someone changed them) got
`own_rules = 1`, every other follows the Space.

The model passes are not part of the Space's rules because they send notes to
someone's model: a member turns them on per project, and that project's
`model_user` is who did.

**My personal notes** tidies the signed-in person's own layer
(`/api/memory/upkeep/personal*`, state row `@person:<userId>` holding only
`{ included }`). The person is always `rc.space.userId`, never the body; the
store accepts a personal upkeep scope only exactly as `personalUpkeepScope`
builds it (one person grant for the same principal) and refuses any other
`@`-prefixed project id. Nothing runs until the person includes their notes;
then the Space's rules apply without the file check or a model (their notes
name no project folder and model passes need one). It plans per project a note
is bound to, so a note bound to one project and its twin bound to another never
retire each other. Space and agent notes are never touched.

The **free pass** (`src/upkeep.ts`, no model, no network) plans over the newest
3,000 live (active and candidate) project notes, and the store applies each
change against the revision it was planned on. It runs on the event loop: on
the largest real project measured (373 notes) a run took about 0.2 s, and 3,000
dense near-copies about 1.4 s (word reading stops at 2,000 characters of a
body, and at most 60,000 candidate pairs are compared a run):

- **Merge duplicates.** Two notes are duplicates when their words match after
  folding (case, punctuation, apostrophes) or nearly all of their stemmed words
  do (Jaccard ≥ 0.85, or one note's eight-plus words are all in the other with
  a similar title), *and* they carry the same numbers and the same polarity
  words (`not`, `never`, `always`, `only`, `не`, `ніколи`, `завжди`…). "Port
  3000" and "port 4000", or "always X" and "never X", are therefore never merged
  here, and neither is a pair with a body longer than the 2,000 characters read
  unless the whole folded texts match. The note a group keeps is one a person stands behind, then an active
  one, the most used, the longer, the newer; the rest become `superseded`.
- **Archive unused notes** after 30/90 (default)/180/365 days or never. Use is
  counted when a note is recalled at admission, returned by `memory_search` or
  `memory_search_projects`, or read with `memory_get`/`memory_get_project`
  (`memory_usage`, buffered and written a few seconds later, never a new
  revision). A note's clock is the latest of its last update, its last use and
  the day usage counting started for the project, so turning upkeep on never
  archives anything before a full window has passed.
- **Archive dated work logs** after 7/14/30 (default)/90 days or never: notes
  whose title starts with a date (`2026-11-02 19:29Z load alert: …`,
  `2026-09-05: FIX:… | ROOT:…`), dated by the earlier of that title date and
  when they were saved. A series (the first two words after the date, such as
  `load alert` or `bug triage`) with more than one entry keeps its newest three
  whatever their age, so a monitoring agent can still compare a new alert with
  the last ones (action `aged`).
- **Expire harvest candidates** nobody reviewed after 7/30 (default)/90 days or
  never (lifecycle `archived`).
- **Mark notes whose files are gone.** Project-relative paths in a note's body,
  title and applicability are checked inside the project folder (local projects
  only; `..`, absolute and home paths, URLs and globs are ignored). A path counts
  only when its first folder exists at the project root, so `src/x.ts` written
  about one package proves nothing. A file missing from the folder counts as
  gone only when the project's git history on its current branch once had it
  (`git log -1 -- <path>`, at most 200 paths a run): a path git never tracked
  (build output, runtime data, another repository's file) and a project
  outside git prove nothing. A gone one sets `freshness: needs-review`; recall, `memory_search` and `memory_get` then label the note
  `· may be outdated`. Upkeep lifts its own mark when the files come back and
  nobody changed the note since.

A note a person wrote, approved or pinned (`personOwned` in `src/store.ts`: a
`person` author, an `approvedBy`, a pin, or a pre-provenance record saved
locked, `user-stated` and from outside a chat, as the management page saved) is never merged, archived or rewritten; it may still be
marked outdated. Each change keeps the note's previous revision and is recorded
per run (`memory_upkeep_changes`); **Undo last run** puts back every change no one
has touched since and reports the rest as kept. Only the last run can be undone.

The **model passes** (**Model help** on a project's page, whatever rules it
follows) are off by default and share **Model calls per run**
(default 5, at most 20). They use the project's utility model when one is chosen
under Harvesting, else the Small model (Settings → Sessions) of whoever last
turned a pass on (`memory_upkeep.model_user`; the server default when nobody
did); turning a pass on is the consent to send project notes to that model. The
harvest consent toggle and `utilityBudget` stay harvest's: upkeep never spends
them, its bound is the per-run cap. Every call is a tool-less direct completion
(`requireDirect`, notes are untrusted data), counts against the cap whatever
its outcome, and adds a rough token estimate (characters / 3.6) to the report.

- **Review notes with the model** (`src/upkeepReview.ts`) reads active notes
  nobody stands behind, a batch per call (up to 6 notes and 10,000 body
  characters, 4,000 per note), notes marked outdated first, then by what they
  cost agents (`(uses + 1) × length`), then the newest. Per note the model
  answers `keep` (optionally a clearer title, category, extra topic tags),
  `rewrite` (a shorter body with the same lasting facts; a log with a reusable
  lesson becomes that lesson), `archive` (a one-off log, transient state or
  finished task: action `pruned`) or `flag` (`needs-review`: action `doubted`,
  which the file check never lifts). The prompt names the project's most used
  tags and, from git, the files a note names that were deleted. What may be
  applied is decided in code, not by the model: a rewrite may not add a number,
  path, URL or code span the note lacked, word more than 12% of its body in
  words the note never used (five-letter stems; a faithful condensation stays
  well under, a lesson the note never stated does not), grow the body by more
  than 10%, drop or add a negation, or cut a note longer than the 4,000
  characters it saw; a kept note keeps a title that is under 90 characters, not led by a
  date and free of long hex ids; tags are only added (at most 3, never a
  category name); at most half a batch may be archived. Anything else falls
  back to `keep`. An answer that is not JSON as a whole (cut short by the
  4,000-token output limit, or broken in one entry) still yields the entries
  that close and parse. Each note is read once per revision
  (`r1:<id>:<revision>` in `memory_upkeep_verdicts`, saved at the revision the
  review left it at); a note an answer did not decide (unreadable, cut off,
  left out) is marked `r1:<id>:<revision>:missed` and sent once more in a later
  run, and a second miss settles it. So a project with nothing new or changed
  costs no calls, and the report says how many notes still wait
  (`pendingReview`).
- **Merge look-alike notes with the model** sends only groups of up to five
  look-alike notes the free pass could not decide (word overlap ≥ 0.5, or
  near-identical titles), all of them notes nobody stands behind, largest
  groups first, at most 6,000 characters a call. An answer of "different
  facts" or an unusable answer is remembered for the exact group and revisions,
  so an unchanged group is never sent twice. A merge rewrites the group's keeper
  in place with the merged text (sanitised like harvest output: no URLs,
  injection phrases or secrets) and supersedes the rest, all or nothing.

**Undo last run** also puts back model rewrites, retitles, archives and marks,
and holds each note it put back (`hold:<id>:<revision>`): neither pass touches
it again until someone changes it, so an undone merge or rewrite is not redone
the next day.

The settings autosave with their own revision (`GET|PUT /api/memory/upkeep`);
`POST /api/memory/upkeep/run` and `POST /api/memory/upkeep/undo` (`runId` of the
last run), like the defaults and personal writes, need Space member access,
like other memory writes. A view carries the live `usage` (notes, bytes). A
run reports its trigger, the usage before and after, counts per action, model
calls and estimated tokens, look-alike groups and notes still waiting, and why
a part did not run (`utility-not-ready`: no model;
`utility-failed`: no usable answer; `model-unsupported`: the model has no
tool-less transport; `utility-budget-exhausted` only on older reports).

Replaying 14 days of real prompts (3,141 turns, 646 project notes) through
recall before and after one run: work logs in recall fell from 1,044 to 427
notes and 22% of turns got a different block, but recall bytes fell only 3.2%,
because the per-turn budget is refilled by other notes. Upkeep improves what an
agent is given more than it saves tokens.

Model review on a copy of the same project with DeepSeek v4.1 Flash: about
1,100 tokens per note read (about 80,000 for the first 72 of the 259 notes the
free pass left queued), 3-6 notes and 25-100 s per call. In the first replay
all 9 archives were one-off alert logs, rewrites shortened notes by 18%, and 3
of 30 rewrites gained a lesson the note never stated (14-28% new wording,
faithful rewrites at most 6.4%), which the wording check now refuses. With the
current prompt every one of 16 answers was readable, no rewrite went past 8.7%
new wording, and alert logs that state a lasting lesson became that lesson
instead of being archived.

## Storage

The memory package owns its data: one SQLite database per Space,
`<space>/packages/memory/memory.db` (`src/spaceStore.ts`, `src/store.ts`), and
the browser-safe DTOs in `src/contracts.ts` (`@polyth/memory/contracts`). It
holds the records, one word index (FTS5, contentless: the index only, no
second copy of the text, and only active records), earlier revisions of edited
records (the current state is the record itself), policies, tombstones,
harvest cursors, use counts (`memory_usage`) and upkeep state, its last run's
changes and model verdicts (`memory_upkeep*`). Settled harvest jobs are deleted
when the store opens.

Memory used to live in the Knowledge package's database
(`<space>/packages/knowledge/knowledge.db`, tables `memory_*`). The first time
a Space's store opens, `src/legacyImport.ts` moves it:

1. Every record is copied with its id, revision, dates, layer, owner and
   provenance, then read back and compared column by column. Records already in
   the new store are skipped by id, never overwritten. Earlier revisions,
   policies, cursors, idempotency receipts, tombstones and live harvest jobs
   come along; settled and denied jobs do not (harvesting resumes from the
   cursors). Knowledge items of kind `memory`, which is how memory was kept
   before it had tables, are copied in the same pass.
2. The copy commits only when every old record is present in the new store.
   A record that cannot be copied stops the move, rolls it back and leaves the
   old tables whole; memory is then unavailable for that Space and the cause is
   logged at start.
3. After the commit the old `memory_*` tables, their indexes and triggers are
   dropped and the old database is compacted. Knowledge's own rows stay.

The package opens every Space that has a project when it is enabled, so every
Space on a server moves at the first start of this version, without anyone
opening Memory. A start that is interrupted repeats the move safely. An older
server started afterwards finds no memory tables in `knowledge.db` and shows an
empty memory; the notes are in `memory.db`.

On a copy of a real Space (938 notes, 1.45 MB of text) the old tables took
20.6 MB and the new database takes 4.4 MB; the move ran in 0.35 s.

See the [architecture package map](architecture.md) and
[Space tenancy model](../architecture/spaces-and-tenancy.md) for the ownership
and storage boundaries.
