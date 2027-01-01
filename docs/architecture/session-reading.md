# Session reading and bounded delivery

Canonical events remain the source of truth. The session store commits each
event with its own monotonic sequence before publication. Transport batching
does not replace events or relax tool/control/terminal ordering barriers.

## Reads and activation

Session list, snapshot and history reads use persisted state without attaching
a harness, reconciling execution or dispatching queued work. Interactive open
uses `POST /api/sessions/:id/activate` separately. Its body names the intent
(`SessionActivateOptions`). `{ "intent": "open" }`, which the web client sends
when a person opens a chat, runs the lifecycle pass only when the session has
work that needs a runtime: a non-`idle` status (including `epoch-pending`), a
harness transition, delegated settlement, a pending history import, a
reconciliation that is not `ready`, a blocking operation, an open request, or
a non-held queued prompt. A quiet idle chat starts no native process.
`{ "intent": "warm" }`, or no intent (what older clients send), always runs it
and starts the runtime for an imminent turn. The client warms the chat on
screen after 20 s of visible dwell or as soon as the person types into its
focused composer, at most once a minute per chat (`apps/web/src/sessionRuntimeWarm.ts`).
Whatever the intent, activation is a no-op for a conversation, an archived chat
(it runs no further turn; restore re-materializes the runtime lazily) and a chat
that is still starting, including the start's own queued first turn (its
provisioning flight delivers it). A failed activation answers
`mutationOutcome: "not-applicable"`, `retryability: "safe"`
(`lifecyclePassError`, `packages/server/src/errorDiagnostics.ts`): opening a
chat is never presented as a write that "may have worked anyway".
Sending wires the runtime on demand either way. A session lifecycle job owner
provides single-flight activation, two concurrent jobs, a 128-job admission
bound and shutdown cancellation. Each active job owns a cancellation signal;
completed jobs do not retain abort listeners on the owner. Startup recovery submits pending queue,
import and delegated-child work through this owner. Queue admission retains
FIFO, held-for-review and durable mutation reconciliation.

Activating a session that was dormant across a restart is recover-on-use. When
its owned runtime authority no longer exists, wiring marks the epoch pending.
Only a session with work to resume (a cut turn or a queued message) is
recovered without being opened. A send that has to queue behind an uncertain
runtime starts that pass itself (`queueUntilAdmissible` calls `activate`
after the message is in the queue): a stop that found the runtime gone leaves
the session idle behind a blocked reconciliation barrier, and a sender nobody
watches (a scheduled agent, a delegated worker) has no one to open the chat,
so before this its message waited until a person did. The server's own
resumes (`autoResume`) never start a recovery this way. Startup recovery (`recoverPendingWork`, scheduled
only after `packageLifecycle.startEnabled`: harnesses are packages, and before
them every wiring failed with "Harness … is not registered") wires,
one at a time, every session whose log still has the turn the restart cut
open, so its owned-epoch recovery closes that turn (`turn/abort-requested`
`{reason:"runtime-replaced", source:"runtime-epoch"}`, then `turn/stopped`)
and continues it at once on a fresh runtime instead of leaving it for the tool
watchdog. Each step that does not happen says why in the server log: `boot
recovery of <id> deferred`, `restart-cut turn of <id> not recovered at boot`
(not an owned epoch: it recovers on its next use), `epoch turn continue
skipped for <id>: <reason>`. A watchdog that still fires on such a turn hands it to the same
recovery rather than stopping it as a plain abort; it stops it locally only
when that recovery cannot replace the runtime. `activate` starts or joins the recovery — also
for a session that was still wired when its runtime identity broke — and
finishes the lifecycle pass on the replacement epoch, so a normal open never
reports the transient state as a conflict. It still answers `epoch-pending`
(HTTP 409) when the epoch cannot be recovered in place (a borrowed endpoint, or
a runtime that cannot reset) or when the recovery failed, because the durable
pending state is then the truthful outcome.

A session is announced when its projection commits, but its canonical resource
stays `provisioning` until create settles. A history read (`events`) of such a
row gives canonical reconciliation one chance before the access decision, as
`snapshot` does, so a just-announced session is readable instead of answering
404. A principal who could not read the row, and rows in any other lifecycle,
are decided immediately and never trigger reconciliation.

Server control paths that run per runtime event, on a timer or for every row at
startup never replay a session's whole log; long sessions hold six-figure event
counts, and one replay cost about half a second of the server's only thread.
The tool watchdog (arm, sync, rehydrate, stop), the quiet-turn check,
stopped-turn admission and the unadmitted-content check answer from the
incremental log facts, the store's indexed `eventsOfTypes` and
`lastTurnEventType`, and tool events read only after the newest turn boundary.
`packages/server/test/historyReplayHotPaths.test.ts` counts unbounded reads on
those paths.

Native imports expose `historyImport` state. Each batch atomically commits
events and a count/digest checkpoint. Resume checks the native transcript
prefix; mismatch fails instead of duplicating or rewriting canonical history.
Legacy partial imports are matched against canonical message events before
establishing a checkpoint. Sending is blocked until import completes; drafts
remain available. Native transcript acquisition itself is still constrained
by the harness history API, which does not guarantee paging.

## History protocols

The legacy `events` limit selects the **newest** matching records, returned in
ascending sequence. `beforeSeq` pages older windows. Newest/older windows
bound materialization to 2,000 events and 512 KiB; one larger event is allowed
up to the 8 MiB transport ceiling.

`GET /api/sessions/:id/events/forward` returns `events`, `cursor`, `highWater`
and `complete`. Its first page captures the committed high-water sequence;
continuations carry it unchanged. Queries use `seq > cursor AND seq <=
highWater ORDER BY seq ASC`, at most 500 events and 256 KiB per server page.
The store validates continuity. An oversized event fails explicitly; a WS
client closes with 1009 instead of retrying the same event indefinitely.
Legacy unlimited HTTP JSON-array reads stream these pages with socket
backpressure and authorization checks between pages.

WS replay captures live arrivals before reading its boundary, reads bounded
pages, then merges a contiguous live tail. Each page is read only after the
previous one is written to the socket (the `ws.send` callback), which also
yields the event loop; queuing pages ahead of the compressor would cross the
high-water mark and force a resync. The gateway negotiates permessage-deflate
(level 1, frames ≥ 1 KiB; screencast frames never) with clients that offer it;
a real 500-event page measured 184 KB → 39 KB. Polyth Link's host builds its
own upstream handshake without the extension, so Link frames are unchanged. Socket
close, replacement subscription and authorization loss cancel stale work
between pages. Live buffering is capped at 2,048 events / 4 MiB, in addition
to existing socket high-water protection. Client received and applied cursors
are distinct; only the applied contiguous prefix is acknowledged for resume.
HTTP reconciliation/backfill uses bounded pages and stops stale navigation or
Space work. A connected WS owns foreground suffix reconciliation.

The web client opens a chat on a passive (`prefetch=1`) newest window of 400
events, about 30–50 KB compressed (40 events of a real chat were mostly one
answer's chunk events), then backfills 2,000-event `beforeSeq` pages up to
4,000 events in the background. The timeline holds that history above its
rendered window until the reader scrolls toward it (see
[UI: Opening a long chat](../dev/ui.md)).

## Connecting and reconnecting

The web client treats the socket as the critical path and everything else as
catch-up (`apps/web/src/sync.ts`, `syncPreconnect.ts`, `init.ts`):

- **Early dial.** As soon as the inlined auth status says the installation is
  ready and authorized, `main.tsx` opens `/ws` while the app graph still loads
  and evaluates; `init()`'s `SyncClient` adopts that socket. The phone app's
  shell comes from its local Link proxy, which has no auth status to inline, so
  there the socket is opened in parallel with the auth status read instead of
  after that tunnel round trip. The proxy serves the page only to a paired
  device. If the installation is not ready, the server refuses the upgrade or
  nobody adopts the socket. Nothing is sent on
  it before adoption, and frames that arrived early are replayed to the
  client's handlers in order. A failed early socket is never handed over, so
  the client dials at once instead of starting on a backoff. The gateway
  registers a socket for broadcasts at the handshake, so when the adopted
  socket was open before boot read settings, project presentation and the
  inbox, the first `open` skips re-reading them.
- **Early reads.** At the same moment `launchReads.ts` sends the reads the first
  screen will ask for, three at a time in the order they are needed: the
  reopened chat, the settings, the projects, the package list. The code that
  asks for them later takes the answers (`@polyth/contracts/early-reads`, inside
  `fetchWithReadRetry`), so no caller changes. They only save time: an answer is
  handed out once (a few for a moment, to the parts of a launch that repeat
  them), one that failed or that nobody asked for is forgotten, a change sent to
  the resource drops it, and a move to another Space drops them all. The
  addresses must be the app's own to the letter; `launchReads.test.ts` runs the
  app's reads against the list.
- **Early subscription.** Until the store restores its selection, the client
  subscribes to the navigator of the project it will most likely open (URL,
  then last active). The rows arrive with the socket instead of after the
  project list and summary reads; a stale hint returns no rows.
- **Background grace.** A hidden page keeps its open socket (15 min on a
  desktop, 30 s on a phone or coarse-pointer browser, whose WebView is frozen
  soon after). Coming back inside the grace re-sends the same subscription on
  that socket: freshness goes stale until its receipt arrives (well inside the
  700 ms "Updating…" delay on a live socket) and any frame clears a 2 s probe;
  silence replaces the socket. A wall-clock check covers a frozen page whose
  grace timer never ran. Past the grace the socket is suspended as before.
- **Stalled and dropped sockets.** A handshake not open after 8 s is abandoned
  for a fresh one. The first retry after a connection that had settled (5 s)
  goes at once; the jittered backoff ladder starts from its base after that.
  A page served on this device (a Link proxy, this computer's own server) starts
  the ladder at 60 ms and stops it at 1 s (`dialRetryDelays`): there a refusal
  means the port is not listening for the moment, as when iOS took the listener
  of a suspended app, and asking again costs no network.
- **Remembered navigator.** The project list, the open project's newest 50
  rows plus pinned rows (summary fields only, `summary: true`, never archived
  rows, transcripts or detail) and the checkout's branch label are kept per
  connection and account (`navigatorSnapshot.ts`, under 192 KB for the Link
  store's 256 KB record cap). Boot paints them while the same reads are out:
  the project registry adopts the list as a `provisional` ready state under
  the boot request's own id, so that request's answer still publishes over it
  and a failure keeps it with a refresh error. The boot selection is restored
  from it; the server's list then waits for that restore and only revalidates
  the choice. The first complete summary answer for the project retires
  remembered rows it did not name, unless something newer (a socket
  projection) updated them or the chat is open. A deep link the snapshot does
  not know, a known different Space, or a registry that already answered skips
  it. The snapshot is saved only after the server's own list answered, a few
  seconds behind changes and at once on `pagehide`/hidden.
- **Local records first.** The snapshot, the last place (`restored-navigation`)
  and that chat's draft are read together, right after the account is known and
  before the reads of the launch (`readLaunchRecords`): on a phone they share the
  page's six connections with the server's answers, and used to wait behind
  them. The place is read before any project is activated, because activating
  one rewrites the record without its chat. While the launch veil is up the
  first render waits up to 150 ms for the restored screen, so the workspace
  renders once, with its chat.
- **Single reads.** A navigator that shows a project joins a summaries read
  already on its way (`ensureSessionsListed`); post-mutation callers still
  read again. Guardrails and limits come from one `/api/auth/me`; header and
  dock avatars share one passive GitHub status read.

## Navigator and client state

`GET /api/sessions/summaries` defaults to 50 rows, at most 100, ordered by
`updatedAt DESC, id DESC`. Search, archive, attention, date, worktree and
session-folder (`folderId`: the folder's own chats, not its subfolders'; a
malformed id is refused rather than dropped) filters run across the scoped
catalog. So does `openedBy=<source>:<id>`, the chats one automation opened
(`SessionProjection.openedBy`, ids only, written when a chat that has no parent
is created from another one; a fork drops it). Rows omit runtime binding, workspace/config
and draft payloads. A page carries completeness, continuation and a
Space-scoped catalog revision. A caller can pin `revision`; changes reject
the continuation with `catalog-changed`. Pages upsert rows and never imply
deletion of other cached sessions. Full metadata is available by ID. The
internal `ids` filter (WS only, at most 100, never read from HTTP) returns just
the named rows of the reader's Space; the socket's reconnect snapshot uses it
for the rows the client still shows as active (`refreshSessionIds`), because no
other query returns a row whose activity ended while the link was down.
A recency page never guarantees a pinned chat, so `pinned=true` filters the
catalog to the reader's pinned rows (their own pin, else the shared pre-v21
one; `pin_position -1` is an explicit unpin). The WS navigator snapshot and the
web client's project refresh read it next to the newest page, so an old pinned
chat stays in the Pinned group after a reload or reconnect. With the
navigator's *Pinned chats above projects* (`pinnedPlacement: "top"`) the web
client also reads `pinned=true` without a `projectId` (`refreshPinnedSessions`,
`apps/web/src/init.ts`, at most 100 rows), because that group lists the pinned
chats of projects whose own list was never opened. The WS snapshot also reads the rows the project rail counts (`railStatus`, internal, not an HTTP
filter): every chat that is working or waiting on a person, however old, and
each project's ten newest unread top-level chats. Unread chats pile up, so a
Space-wide newest page can hold nothing else. Rows are filtered by access above
the store, so a person with restricted access can see fewer than the true count. `updatedAt` is session activity: derived maintenance (runtime wiring, reconciliation,
Auto-Approve/Full access flag sweeps after a Space or project policy change or
at boot) writes the projection without touching it, so such a sweep cannot
reorder the whole catalog.
Summary fields form a complete navigator row: absent pin/folder/label fields
clear the cached value. The row's status-resolving fields (`resume`,
`runtimeControl`, `harnessTransition`) are summary fields too, so a limiter
pause or a dormant owned epoch shows its real mark before the session is
opened. Attention counts come with every projection from the server's durable
open-request table. Only the selected session, whose cached window is the one
kept live, re-derives them from events; another row's cached window (an
earlier visit, a hover warm) may be stale or bounded, so that row keeps the
server's counts and an approval shows as one before it is opened. A
selected session whose open requests are all ones its Auto-Approve/Full
access policy will answer is presented as working, not "waiting for you":
choosing the policy on a card publishes it before the server answers the
request (the server answers that session first, then sweeps the rest). Unsent
runtime/workspace details remain a cache only; opening a summary revalidates
the full row by ID.

New WS clients request summary projections; old clients retain the full
projection protocol. An unselected socket receives projections/notifications,
not all token events in its Space. Projection snapshots publish one batched
upsert and prune once. Runtime-feature refresh is limited to loaded sessions,
with two concurrent requests and a 32-entry queue. Desktop and mobile
navigators share a cancellable pager; revision conflicts restart at the newest
page once. Partial caches never authorize a bulk deletion.
An explicitly selected session receives one full metadata snapshot after
replay, including drafts, even outside the navigator page and when navigating
within the same project. Other rows remain summaries. This closes the metadata
gap between the initial HTTP read and subscription without waking a runtime.

Physical checkout ownership and dependency checks use a derived path index.
Projection create/rebind/isolation/delete transactions maintain it; old writers
leave durable dirty markers repaired in bounded batches before a lookup. This
host-internal check deliberately spans Spaces so a foreign session cannot
borrow a physically occupied checkout. It never exposes foreign identifiers.
Legacy projections without workspace manifests resolve the project root and
use an indexed per-project candidate.

Native quarantine maintenance acquires a bounded store reference lease in
addition to the physical runtime allocation lease. Projection transactions
reject a new reference to that checkout until removal settles; the fence is
released on success or failure. Old operation rows lack physical keys, so an
unresolved operation is located through durable session facts: a live
session's current binding (the usage index), a deleted session's tombstone
directory, and nothing for a transient runtime task (`runtime-task/create-intended`,
never reconciled). Any other unresolved operation conservatively holds every
cache. Under the same lease a cache whose checkout has been gone for 7 days
(a released isolate leaves one) is retired whole: renamed out of the lookup
namespace, then removed; a crash in between is finished on the next pass.
This maintenance lease does not authorize canonical event retention changes.

Event arrays use immutable shared segments. Existing incremental reduction
has an explicit changed-message frontier for text/reasoning-only batches;
timeline grouping reuses the completed prefix. Message revisions remain the
render invalidation signal. The ingestion queue flushes at 256 events or
512 KiB even when background timers stop. Paint scheduling never owns durable
acceptance. Inactive history caches are evicted whole, with 12 session,
8,000-event / 8 MiB per-session and 24 MiB aggregate bounds. These are estimates
of event allocation, not process RSS limits. Render-model caches are capped at
32 sessions and navigation hints at 64; optional pointer prefetch admits at
most four concurrent requests. Active history still requires a
semantic checkpoint before it can be truncated safely; shared segments alone
do not establish a lifetime memory bound.

### Opening a chat and its attachment tiles

On a phone the browser reaches one HTTP/1.1 origin, the app's Link loopback,
through six sockets, and everything shares them: API reads, the local draft
store and images. Two rules keep a tap on a chat independent of what is
downloading:

- The composer needs its draft before it mounts, so `openSession` awaits a
  local read even when the history is cached. It takes the opening claim first,
  so a read that has to wait for a socket shows the loading layer. The previous
  chat never stays on screen as if the tap had done nothing.
- Attachment tiles are full-size files. They start near the screen, load through
  one queue of `MAX_THUMB_LOADS` (`apps/web/src/attachmentThumbQueue.ts`), stop
  downloading when they leave the page, and try again after a dropped transfer,
  because an `<img>` never retries on its own. `/api/files/raw` answers a repeated
  read with 304 from its `ETag`.

## Migration and compatibility

Session schema v16 adds derived navigator/unread indexes and Space-scoped
revision triggers; v17 adds checkout references. The existing immediate transaction owns each migration;
canonical event bytes and retention are unchanged. Reopen is idempotent.
Index creation on a large database needs the ordinary controlled upgrade
window and disk headroom; this is not an online maintenance or VACUUM command.
Old HTTP array responses and old WS projection subscribers remain supported.
Rollback of code does not remove these additive indexes/triggers. Schema
downgrade is not provided; restoring a database requires the deployment's
separately verified backup procedure.
