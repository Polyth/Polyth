# Performance measurement contract

Use this document when a task asks for faster startup, catalog loading, harness switching, streaming, rendering or lower resource use. It is a measurement protocol, not a claim that any numeric budget has already been achieved.

## Define the workload

Specify operation, start/stop milestones, dataset/session size, cold/warm state, network/provider conditions, machine, build and sample count. Separate first usable UI from first token and final completion. Provider latency is not interchangeable with local orchestration overhead. Record whether data is real or mocked.

## Find removable work

Measure the critical path: discovery, auth/capability checks, IPC/network requests, parsing, event append, reconciliation, rendering. Count repeated requests and redundant work. Inspect cache identity, lifetime and invalidation before adding memoization. Existing state owners and lifecycle seams are preferred to a second global cache.

Safe optimizations include scoped single-flight requests, bounded reusable metadata, lazy nonessential modules, narrower subscriptions, incremental derivation and cleanup of inactive work. Each needs evidence that it does not leak across server/Space/account/project/runtime identities or show stale results.

Never trade away authorization, durability, release proof, idempotence or correct cancellation. A fast but incorrect response is a regression. Do not replace functional behavior with a placeholder merely to improve perceived latency. Preserve low-resource and user appearance preferences.

## Compare fairly

Run before/after under comparable conditions with multiple samples. Report sample size, observed range or appropriate statistics and memory/request count where relevant. One observation cannot justify a p95 claim. Include an erroring/slow-provider scenario and rapid selection changes. Avoid flaky millisecond assertions when work-count and state-invariant tests are more reliable.

Keep profiling output bounded and redacted. Add instrumentation only where the task needs it; do not permanently log user prompts or secrets. Document residual external latency and what was not measured.

## Client boot and transfer

Workload: `/` to composer rendered, headless Chromium with DevTools network
emulation (100 ms RTT, 20 Mbit/s), an agent-beta server, cold (empty cache) and
warm (same profile) reloads, plus a non-loopback hostname mapped to 127.0.0.1
for the ordinary browser path. 2026-10-17, shared ARM host under load:
warm 1.26–1.28 s → 0.90–0.97 s (n=2 → n=6), cold 3.16–3.19 s → 2.72–2.76 s,
warm transfer 1.33 MB → 70–190 KB. The rest of the warm path is mostly
evaluating the cached bootstrap closure (~300 ms CPU), not network.

Invariants that keep it there:

- Static responses (`sendStaticFile`): hashed chunks are immutable; any other
  URL whose `?b=` names the published build (`build-id.json`, written last)
  is immutable too; `index.html` and the generation markers stay `no-store`;
  everything else is `no-cache` with a weak ETag and answers 304.
- Fonts and the launch mark are addressed by their bytes
  (`/assets/fonts/inter-normal-<HASH>.woff2`, `/icon-512-<HASH>.png`, written by
  `apps/web/build.ts` into `dist/main.css` and `dist/index.html`), so a warm
  launch requests neither and a redeploy with unchanged bytes keeps the URL.
  The plain names stay in `dist` for a page from before a rebuild and for the
  native hub. Measured through a proxy at RTT ≈ 300 ms, warm reload: static
  requests went from 4 (shell, `packages-manifest.json`, launch mark, font) to
  the 2 that are `no-store` by design. The OS-fetched manifest and
  apple-touch icons keep stable URLs.
- Settings sync: a client that changes nothing sends no `PUT
  /api/settings/client`. `modelVisibility` is server-owned, so its absence from
  an account's record does not count as a local difference; counting it
  re-pushed the same blob on every echo of the client's own write, 7–11 times
  per launch on any account with no stored section.
- Boot round trips: the HTML shell inlines this request's auth status
  (`<script id="polyth-auth-status" type="application/json">`, no CSRF
  token, `no-store, private`; read once by `takeEmbeddedAuthStatus`), so a
  browser boot asks no `/api/auth/status` at all — A/B at 300 ms RTT, same
  build: median ~1.27 s vs ~1.61 s (n=7 vs 8). A `ui-session` status carries
  `accountId`, so no `/api/auth/accounts` read; a loopback shell (Link, local server) requests
  `/api/spaces` alongside the status; `/__polyth/client-context` is asked
  only on a loopback origin (only the Link proxy serves it); the bootstrap
  chunk alone is `modulepreload`ed.
- `GET /api/projects?iconRefs=1` replaces large raster icons with
  `/api/projects/:id/icon?v=<hash>`; the PATCH route treats an echoed ref as
  "unchanged". Clients without the flag keep inline data URLs.
- WS compression and replay pacing: [session reading](../architecture/session-reading.md).
- Polyth Link: `Accept-Encoding` is forwarded and WS frames are deflated
  between client and host ([Polyth Link](../architecture/polyth-link.md));
  measured boot API set 364 KB raw → 118 KB gzip, a 500-event page
  182 KB → 31 KB. Needs both a new host and a new app; not device-verified.

## Package boot

Warm module evaluate and compile are small (about 54 ms and 13 ms across all
modules, shell included; package frames about 71 ms). The cost was one shell
re-render per package install: 45–46 of about 80 React commits and about 9,800
of 15,100 component renders fell inside the install window. So
`apps/web/src/packages/registry.ts` runs installs that arrive together
synchronously in one task. A slow import holds the others back for at most
100 ms, the last import flushes at once, and a batch yields after 16 ms. A hidden
tab, which paints nothing and throttles timers, installs at once. Nothing is
deferred: every package still installs before `bootPackages` resolves.

Workload (2026-11-04): agent-beta, warm reloads in one context, builds
interleaved on one server, n=9, 4-CPU ARM host at load 6–9, medians [range] over
a fixed 5 s window from navigation:

| Metric | Before | After |
| --- | --- | --- |
| Scripting CPU | 643 ms [598–697] | 458 ms [424–522] |
| All main-thread CPU | 1178 ms [1111–1303] | 984 ms [851–1133] |
| React commits in the install window (at load about 16) | 47 [45–50] | 11 [6–15] |
| Long tasks, count and sum | 8, 826 ms [339–1353] | 7, 642 ms [397–1268] |

Long tasks are not clearly better: the ranges overlap. Measure over a fixed
window: stopping at "packages settled" flatters the build that settles earlier.
Not removed yet: `SessionSplitView.tsx` measures layout on every commit (about
70 ms of forced layout per boot), about 25 commits land before the first package
import, and a package import costs about 84 small browser tasks (about 95 ms CPU
in total; attributed to walking each package's module graph, unproven).

## Connect and reconnect

Contract: [Connecting and reconnecting](../architecture/session-reading.md#connecting-and-reconnecting).
Workload (2026-11-03): agent-beta with 30 empty titled sessions, headless
Chromium, warm reloads in one context, a node TCP proxy adding 150 ms each way
(RTT ≈ 300 ms, so the HTTP cache keeps working — CDP
`Network.emulateNetworkConditions` made cached package chunks refetch and
inflated every boot), builds A/B-interleaved on the same server, loaded 4-CPU
ARM host. Desktop 1280×860, medians of n=9 (range):

| Milestone | Before | After |
| --- | --- | --- |
| Composer usable | 1467 ms (1277–2332) | 1053 ms (980–2134) |
| Session list painted | 2008 ms (1746–2957) | 1053 ms (981–2134) |
| `/ws` open | 1485 ms (1293–2372) | 1044 ms (995–1306) |
| Navigator `synced` receipt | 1974 ms (1701–3066) | 1427 ms (1335–2381) |

The first paint is now the complete screen (before: an empty shell at
~1.0 s, rows ~1 s later). Tab hidden 3 s → visible (CDP 300 ms, n=4): before a
new socket and 327–443 ms to `synced`; after no new socket, 6–14 ms (CDP does
not delay frames on an open socket; on a real link this is one round trip).
Phone 390×844 launch veil via the proxy: 3.06–3.94 s → 2.79–2.81 s (n=4 each,
before the branch-label and package-grace changes; the remaining wait was the
package grace and git-backed holds, which those changes address). Not
device-verified; the native app also bundles the shell, so it needs an app
build to carry the web changes.

The fonts, package batching and settings fix on top of that (2026-11-04), same
proxy and server, builds interleaved, host at load 7–10, medians [range]:

| Milestone | Before | After |
| --- | --- | --- |
| Desktop composer and rows (n=9) | 1834 ms [1483–2280] | 1539 ms [1302–1724] |
| Desktop `/ws` open (n=9) | 1070 ms [902–1107] | 847 ms [773–1021] |
| Desktop `synced` (n=9) | 1985 ms [1662–2492] | 1753 ms [1517–1877] |
| Desktop fonts loaded (n=9) | 2429 ms [1971–3032] | 1614 ms [1366–1878] |
| Desktop scripting CPU, 5 s window (n=9) | 1178 ms [832–1706] | 878 ms [670–1477] |
| Phone veil starts lifting (n=11) | 2155 ms [1878–3118] | 2011 ms [1853–2448] |
| Phone fonts loaded (n=11) | 1989 ms [1669–2837] | 1252 ms [1192–1708] |
| Phone scripting CPU, 5 s window (n=11) | 836 ms [728–1800] | 654 ms [546–1069] |

A first phone batch at higher load (n=9) had composer 1537 → 1717 ms and `/ws`
994 → 1099 ms, against 1349 → 1220 ms and 829 → 774 ms in the batch above, so
those two phone figures are not clearly changed. Screenshots after 5 s are
byte-identical between the builds. In a native-style launch (fresh origin, the
store's route stubbed, settings answer delayed 2 s, single runs) the veil starts
lifting at 2230 ms with the remembered look instead of 3423 ms. Not
device-verified.

The Link connect itself, over the public relays (2026-12-24): the real client
process dials a real host from the same server, so the times are those of the
relay and the handshake, not of a phone's radio. Medians [range]:

| Case | Before | After |
| --- | --- | --- |
| The pairing names the relay near the host, and the host's home has moved to one on another continent (n=10 each) | 1742 ms [1708–1811] | 206 ms [164–254] |
| Another phone stands still in the middle of its handshake | 30.0 s | no wait |
| The pairing names a relay the host has left | 1315 ms, and again at every launch | 1315 ms once, then 232 ms [222–693] (n=5) |
| The network is back after a stretch without it | 7.8–16.5 s | 0.48–0.62 s |

The first row is a host 11 ms away from a relay that does not answer its UDP
probe ([The host's relay](../architecture/polyth-link.md#the-hosts-relay)). It
is often at home there when it starts, moves away half a minute later and comes
back only for moments, so a bench that dials at once sees nothing wrong. A dial
through the far home itself took 460 ms, against 98 ms through the near relay once
the host holds it. The launch records of one iPhone fit the first row: a connect
of 160–274 ms until 2026-12-21 and of 1180–1822 ms since. Not device-verified.

Traps: Playwright contexts keep the HTTP cache in memory and drop entries for
responses still loading when a page closes — let the warm-up load finish
(≥ 12 s through the proxy). The Resource Timing buffer holds 250 entries, so a
boot list read from it silently misses late requests.

## Launch timeline

Every launch of the shell writes one record of where its time went, so a real
phone's launch is read instead of estimated. It is the first thing to look at
before and after any change to launch or connect, and the only device-side
numbers this file has: the tables above come from a headless browser.

- Milestones are User Timing marks named `polyth:launch:*`
  (`apps/web/src/launchTimeline.ts` `markLaunch`; `launchReveal.ts` writes the
  reveal's own). Only the first of each name counts. A new milestone is one
  `markLaunch("name")` call.
- A moment after the veil lifts the page folds the marks, the Link client's
  connect phases (the `launch` object of `/__polyth/client-context`, see
  [Polyth Link](../architecture/polyth-link.md)) and the document's navigation
  and resource timing into one record and posts it to
  `POST /api/client/launch-timelines`. A launch that never lifts its veil
  writes nothing.
- The server keeps the newest 60 launches and the newest 60 returns (below)
  per person, inside the Space
  (`<space>/diagnostics/launch-timelines/<digest>.json`,
  `packages/server/src/routes/launchTimelines.ts`), and returns the caller's
  own, newest first, from `GET /api/client/launch-timelines?limit=20`. A record
  holds timings and flags only: no identifiers, addresses or content.
- Every document also leaves a note in its origin's storage about its own end
  (`apps/web/src/pageLife.ts`), and the next one reads it into `info`. A page
  of the phone app is replaced in several ways (the proxy watch's bounce, the
  launch failsafe, a native recovery load, WebKit ending the content process, a
  reload behind the veil) and each of them is a `navigate`: the note is what
  tells them apart. Code that replaces the page on purpose calls
  `notePageLeave("<cause>")` first; the mobile runtime announces its return to
  the hub with a `polyth:page-leave` event instead of an import.
- A return to a page that stayed alive writes a record of its own
  (`apps/web/src/resumeTimeline.ts`, phones and Link clients, after at least
  15 s away): `info.navigation` is `resume`, `at` is the moment the page was on
  screen again, and `link` holds the Link client's `resume*` instants on that
  clock. A return the person left again before it settled writes nothing.

Reading a record: `at` is the document's navigation start (unix ms); `marks`
are ms after it; `link` holds the client's phases on the same clock, so a
negative value happened before this document (in the native app: while the
connection hub was on screen).

| Field | Meaning |
| --- | --- |
| `link.runtimeStartedAt` | The Link client started in this process: the earliest instant the record knows |
| `link.connectStartedAt` → `identityLoadedAt` → `endpointBoundAt` → `linkConnectedAt` → `helloAt` → `proxyBoundAt` | The connect, phase by phase |
| `link.portReused`, `link.path` | The page kept its origin from the last launch; `direct` or `relay` |
| `link.prestart`, `link.openAskedAt` | The shell started the connect with its process, so `runtimeStartedAt` is within a few ms of process start and the span to `at` is the whole native launch; when the connection screen asked for a link that was already up. `openAskedAt` well after `proxyBoundAt` is a link that stood ready (the screen was the slower one); within a few ms of it, the screen was waiting for the handshake; no `openAskedAt`, the screen dialed for itself (no server remembered, or the launch connect failed). iPhone apps built before 2026-12-24 never have it: the shell asked for the app's state too early and always got `.background` |
| `link.earlyOpen` | The bundled page went straight to this page without rendering the connection screen (a plain cold launch with a launch session). The origin is then served before the link exists: `proxyBoundAt` precedes `linkConnectedAt` and `helloAt`, and those two are positive offsets when the page started before the handshake finished. `helloAt` minus `marks.script` is how long the page waited for the link; without `earlyOpen` on a cold launch the connection screen was loaded first (not a plain launch, no session yet, or an older app build) |
| `marks.script` | The entry chunk ran |
| `marks.native-ready`, `auth`, `app-graph` | Native launch state read; auth status answered; the app graph evaluated |
| `marks.client-context`, `navigator-state`, `push-ready` | The serial reads before the first render (`bootstrap.tsx`) |
| `marks.ws-open`, `synced:session`, `synced:sessions` | The socket and its catch-up receipts |
| `marks.hydrated`, `settings`, `look`, `packages`, `reveal:<reason>` | The reveal's conditions (`launchReveal.ts`). `reveal:changing`: everything was in place, but the screen had not stopped changing for 250 ms |
| `marks.hold:<what>`, `release:<what>` | A read the first screen waited for (`branch`, `branches`, `chats`, `fonts`) and its end |
| `marks.revealed`, `veil-gone` | The veil started to lift; its exit finished |
| `info.resources`, `resourcesCached`, `transferBytes` | Requests of the launch, how many the HTTP cache answered, bytes that crossed the wire |
| `info.resourcesLive`, `liveBytes` | Requests to `/api/`, `/ws` and `/__polyth/`, which are answered live every time, and their bytes: on the phone this is what crossed the tunnel (the proxy's own `/__polyth/` answers aside) |
| `info.resourcesFetched`, `resourcesRevalidated` | Files whose body was read again, and `304` answers where the browser reports the status (WebKit does not: there a revalidated file counts as cached) |
| `info.hidden` | The page was in the background during the launch: its timers were throttled, do not compare it |
| `info.cause` | Why the previous document left, when it said so: `proxy-down`, `proxy-silent` (linkProxyWatch.ts; `proxy-probe` in records before 2026-12-19), `link-session`, `unrendered-hub`, `unrendered-reload`, `reload`, `build`, `hub-resume`, `server-menu`, `deep-link`, `hub` |
| `info.prevEnded` | `unload`: the previous document was navigated away. `none`: nothing ran at its end, so the system ended its process (or the whole app: then `link.runtimeStartedAt` is recent) |
| `info.prevVisibleAgo`, `prevHiddenFor` | The previous document was on screen and had come there this long before this one started, after this long away. A few seconds after a long absence is a live page replaced under the person |
| `info.prevHiddenAgo` | The previous document was off screen, and had been for this long |
| `marks.resume:lost`, `resume:connected` | In a `resume` record: when the connection stopped being `connected` and when it was again, ms after the return |
| `info.outcome`, `hiddenFor` | In a `resume` record: `kept` (the socket survived), `reconnected` or `timeout` (not connected after 45 s); how long the page was away |
| `link.resumeStatusAt` … `resumeReplacedAt` | The Link client's last return to the foreground ([Polyth Link](../architecture/polyth-link.md#the-loopback-origin)) |

`resourcesCached` against `resources` is the direct measure of the remembered
loopback port and the static cache policy: on a second launch of the same app
build nearly every static request should be a cache answer.
Records written before 2026-12-21 under-report it on iOS: every launch of one
iPhone (2026-12-14 to 12-21) says `resourcesCached: 0` of about 600 requests,
while `transferBytes` falls from about 13 MB on a build's first launch to
0.5–1.5 MB on the following ones, less than the 1.3 MB stylesheet alone. The
counter took a cache answer to be `transferSize` 0 with a decoded size, which is
Chromium's report; WebKit has no such zero (`resourceKind` in
`launchTimeline.ts`). The cache itself was working: the shell's unhashed
modules (146 under `/shell-api/`, 75 package entries, `main.js`, `main.css`,
the React bundles) are all requested with `?b=<build>` through `index.html` and
its import map, and the Link client answers a current `?b=` as `immutable`.
What a launch of the phone app reads again by design is `index.html`,
`build-id.json` and `packages-manifest.json` (`no-store`, about 45 KB together,
from the local proxy), and what it revalidates with a local `304` is the
handful of files asked for without a version: `manifest.json`, `icon-192.png`,
`sw.js` and each project icon on screen.

That iPhone's 55 launches on screen, before the launch connect moved to process
start ([Polyth Link](../architecture/polyth-link.md#the-loopback-origin)), are
the baseline to compare a new build against:

| Launch | Link runtime start → navigation | Navigation → `veil-gone` |
| --- | --- | --- |
| Cold, `relay` path (29) | 0.54–0.78 s in 25, 1.2–7.2 s in 4 (QUIC connect: median 0.22 s) | 1.4–3.0 s, median 1.8 s |
| Cold, `direct` path (2, newest build) | 2.4–2.6 s (QUIC connect: 1.6 s) | 1.8 s |
| New document on a runtime minutes to hours old (23) | no connect | 1.2–2.8 s in 17; 6.0–8.3 s in 6, whose first tunnel answer (`auth`) came after 1.3–6.8 s |

The two `direct` launches are the only ones in which the host answered a
copy of the first packet that had come over an address saved at pairing, and
their connect took 1579 ms both times. The dial now goes through the relay
first ([Polyth Link](../architecture/polyth-link.md)), so a `direct` label on a
cold launch with a connect longer than about 0.6 s means the relay did not
answer in that time, not that the direct path was the faster one.

Process start to the Link runtime's start is in none of them: the runtime
started only when the connection screen first called the plugin. The veil's
exit took 0.50–0.73 s (median 0.52 s) of every launch, and the push reconcile
held the first render for a median of 47 ms, up to 0.95 s.

The page's own part of a phone launch, before and after the launch work of
2026-12-24. Workload: headless Chromium as a phone (390×844, touch), a warm
launch that reopens a chat of 60 turns on agent-beta with 40 chats, through a
real Link client and host with 25 ms added each way, the page served by the
client as in the app; builds alternated, three batches of 7 launches each, 4-CPU
ARM host at load 2–6; ms after navigation, medians [range]:

| Milestone | Before | After |
| --- | --- | --- |
| The veil lifts and the chat is there | 2770 [2206–3588] | 1477 [1304–1805] |
| Launches whose veil lifted without the chat | 9 of 21 | 0 of 21 |
| First rows of the chat in the page | 2465 [2063–3542] | 1307 [1175–1632] |
| Longest main-thread task | 944 [703–1621] | 489 [457–584] |
| Main-thread long tasks, sum | 2034 [1331–2616] | 774 [641–989] |

What it was made of, in the order of its cost: a remembered chat that came back
late or not at all, because activating its project rewrote the record of the last
place before anything had read it; the whole 150-row window mounted at once; a
veil that waited for packages and lists which do not change an open chat; a full
style and layout pass for each package stylesheet; local records queued behind the
server's answers. `phase:ready` is later in the new build (1282 against 791 ms)
and that is no regression: the workspace renders once with its chat instead of
twice. Of what is left, about 0.45 s is evaluating the app graph and 0.5 s the
first full render on this host. Not device-verified: on that iPhone the page part
of the last 14 launches before the change took 1.3–3.4 s.

## Notification tap to chat

Contract: [where a tap goes](../mobile/platform-behavior.md#notifications) and
the read order of a tapped launch described there.
Workload (2026-12-06): agent-beta, one project with 63 chats; the tapped chat
has about 3000 events (its newest 400 are 106 KB on the wire), the remembered
chat is another one. Headless Chromium 390×844 with the native path switched
on by a Capacitor stub (the push registration's two server calls stubbed as
round trips), warm HTTP cache in one context, a node TCP proxy adding the
delay each way, loaded 4-CPU ARM host. A run loads
`/?nativePushOpen=<notification id>` and stops when the launch veil is gone
with the chat's rows on screen. Control is a plain launch with that chat
remembered. Medians of n=7, before measured twice:

| Scenario, delay each way | Before | After |
| --- | --- | --- |
| Tap, 150 ms: chat visible | 4946 / 5005 ms | 3950 ms |
| Tap, 150 ms: chat's rows in the DOM | 4106 / 4096 ms | 2341 ms |
| Tap, 50 ms: chat visible | 5513 / 4943 ms | 2921 ms |
| Tap, 0 ms: chat visible | 5600 / 4357 ms | 2507 ms |
| Control, 150 ms: chat visible | 3395 / 3345 ms | 2828 ms |
| Control, 0 ms: chat visible | 4598 / 2973 ms | 3186 ms |

At 150 ms the runs of one build stay within 10% of each other; at 0 ms the two
"before" runs of the same build differ by up to 55% (host load), so the
zero-delay control row shows no measurable change, not a regression.

What dominated before, at 150 ms each way: the push registration's two round
trips ran one after the other and held the launch (600 ms); the inbox row was
read only after that; and the chat's two reads were then asked for behind
about 25 launch reads on six connections, waiting 1.1 s for one. Four tail
warms for navigator rows were among the reads in front of them. Once the chat
was restored, the veil waited the packages' 0.6 s again.

Still there: the veil's own lift takes 0.6–0.8 s on this host, and after the
chat is restored the reveal waits for the screen to stop changing, which the
chat's follow-up reads (queue, features, runtime catalog, commands, each one
more wait for a connection) keep it from doing for about 0.3 s. A launch
issues several reads twice (`/api/spaces` three times, `/api/git/status`
three times, `/api/auth/me`, the queue, the runtime catalog); each takes a
connection for a round trip.

Not device-verified. On the phone the page's connections end at the Link
loopback proxy, so opening one costs no round trip (the rig pays one per new
connection), and the native app bundles the shell, so it needs an app build to
carry these changes.

## Phone: opening a chat that has photos

Workload (2026-11-05): agent-beta, the real `polyth-link-host` and
`polyth-link-client` forced onto the public n0 relay (the transport both paired
iPhones last reported), headless Chromium at the loopback origin with a phone
context, a chat with six 2 MB noise PNGs left 300 ms after opening it for a chat
with text only. The relay leg ran between processes on one host, so a phone's
last mile comes on top. WebKit itself was not measured.

The relay passes the first 2–3 MB fast, then about 10 Mbit/s: 2 MB took 126 ms,
16 MB took 13.9 s. An idle 40 KB read takes about 30 ms.

| Over the relay | Before | After |
| --- | --- | --- |
| Tap until the tapped chat shows | 4.3–5.3 s, previous chat on screen, no loader (n=4) | 0.5–0.8 s (n=3) |
| Same tap between chats with no photos | 0.38 s (n=1) | 0.36–0.40 s (n=5) |
| All six photos of a chat shown | 9.4–9.7 s (n=2) | 5.4–5.6 s (n=2) |
| App returns to the foreground 1 s into a download | 0 of 6 photos, all cut 5 s after the probe (n=2, one with flipped priorities alone) | 12 of 12 over 18.9 s (24 MB, n=1) |

Raw QUIC probe on the same relay, five 2 MB bodies at once, one API read at a
time alongside, n=5 rounds per setting over two runs:

| Priorities | API read | Control Pong |
| --- | --- | --- |
| Files above API (the old inverted values) | 6.5 s, or none finished before the photos | 6.5–9.2 s |
| Files below API | 2.1–5.7 s | 2.2–5.7 s |
| Files below API, one body at a time (1 run) | median 0.85 s, max 1.25 s | not measured |

Priorities cannot reach what is already queued on the relay, which is why the
number of concurrent bodies matters as much as their rank, and why a Pong can be
more than 5 s late on a healthy link.

Invariants: tiles load through the queue; the higher `PRI_*` value is sent first
and file bodies rank lowest; stream data arriving keeps a liveness probe alive,
for at most `LIVENESS_BUSY_LIMIT`.

## Session spawn timing

`SessionService.create` and `SessionService.start` start a bounded, in-memory sample after validating the
canonical identity and workspace, before runtime acquisition. Authenticated,
Space-scoped session debug (`GET /api/agent/sessions/:sessionId/debug` or Polyth
`session.debug`) exposes it as the optional `spawnTiming` field. Debug reads do
not acquire a runtime. Samples hold only a timestamp, harness id, durations and
reuse metadata; they contain no prompt, path, tool input or error text.

| Field | Measurement boundary |
| --- | --- |
| `startedAt` | Wall-clock timestamp identifying validated session creation. |
| `runtimeAcquireMs` | First runtime lookup, including harness resolution, provisioning and waiting for an existing creation flight. |
| `nativeSessionCreateMs` | First dispatched native create/ensure operation, excluding canonical preparation and subsequent reconciliation. |
| `turnAdmissionMs` | First delivered turn admission attempt, from claiming dispatch through its settled receipt, including uncertain or rejected outcomes. Merely enqueueing a prompt does not fill it. |
| `startReplyMs` | A start only: from validated creation to its reply, once the row and the first turn's queue row are durable and before the runtime exists. Absent on `create`. |
| `firstRuntimeEventMs` | From validated creation to the first accepted runtime turn-content event after a Polyth admission attempt, at canonical ingress after persistence. Idle discovery, native lifecycle markers alone, duplicate/refused observations and stale generations do not supply it. |
| `warmRuntimeHit` | For OpenCode, reuse of an initialized physical runtime entry. Joining its pending initial creation is cold. This flag does not probe the daemon's health or certify that recovery will be unnecessary. Fresh session-lifetime factories report false; workspace providers without physical evidence leave it absent. |
| `runtimeSpawnMs` | Observed owned-local OpenCode physical launch to health readiness, excluding binary discovery, engine inspection, config preparation and capability readback. Absent on warm acquisitions, remote launches and uninstrumented providers. |

Durations use a monotonic clock and each stage keeps its first measurement.
Absent fields mean unobserved, not zero. The first-event interval includes any
delay before the first prompt and queued delivery; it is not first-token latency
from prompt submission. Physical startup is part of acquisition, so these
durations must not be summed. Concurrent cold callers may share the same
physical startup measurement. Initial-launch telemetry does not track every
later daemon recovery.

The default recorder retains the newest 256 created-session samples. Session
deletion and service disposal remove them; restart loses them. Replayed or
imported sessions do not invent historical timing. This telemetry adds no
canonical event, storage migration or change to admission/release semantics.
Deterministic clock-controlled checks live in
`packages/server/test/spawnTelemetry.test.ts` and
`packages/server/test/sessionSpawnTelemetry.test.ts`; physical reuse evidence is
covered by `runtimeOccupancy.test.ts` and the harness registry tests. These
fixtures establish measurement semantics, not provider latency benchmarks.

## OpenCode warm retention

`Harnesses → OpenCode → Runtime → Warm workspaces` controls retention in the
current Space. This is a policy over the existing physical OpenCode pool, not a
new pool or a change to session authority. It does not eagerly launch a runtime.

| Mode | Unused-runtime idle wait |
| --- | --- |
| Default | Ten minutes. |
| Keep warm | `idleTtlMinutes`, initially 60; valid range 1–1,440 minutes. |
| Off | No idle wait; release begins only after cleanup is proven safe. |

Default and Keep warm share `maxWarmWorkspaces`, initially 2, with a valid range
of 1–16. The least recently used unused workspace is reclaimed first when this
budget is exceeded, independently in each Space. A workspace is the existing
physical connection/project/resolved-cwd key; isolated worktrees count
separately. The limit applies to reclaimable unused runtimes. Canonical session
leases (including native creation before event wiring), bindings, executions,
runtime calls, live streams and uncertain reconciliation remain protected, so
the total number of processes can exceed the idle budget while work is active
or cleanup is blocked. Off has an effective idle budget of zero.
An unwired canonical session that still names this exact authority/generation
also protects its working, unknown or reconciling execution and pending
operations/requests/queue. A metadata lookup after boot does not establish
idle execution and does not eagerly materialize that session for cleanup.

Idle expiry and budget pressure use the same admission barrier, safety proof
and owned physical teardown as ordinary eviction. Activity or a policy update
during that proof invalidates it. Acquisition holds protect discovery/factory
completion; failed acquisitions release their hold. Off retries a blocked
cleanup at a bounded interval rather than continuously polling. Reclamation
leaves native databases and canonical history intact. Shutdown still disposes
all owned processes through the existing lifecycle.

The package owns `GET /api/opencode/runtime-policy` and revision-checked `PUT`
with `{ settings: { mode, idleTtlMinutes, maxWarmWorkspaces }, expectedRevision }`.
The server uses gateway-validated `rc.space`, never a Space id in the payload.
Settings persist atomically in that Space's
`packages/opencode/runtime-policy.json`; a stale revision returns 409, invalid
input returns 400, and unreadable storage returns 503 without overwriting it.
Policy updates apply to existing runtimes without a provider restart. Disabling
the companion package uses Default retention and preserves the saved settings.
If its policy service or storage is unavailable, the physical owner uses the
finite Default policy. The shared service is `SERVER_OPENCODE_RUNTIME_POLICY` in
`@polyth/plugins`, resolved after package registration and in runtime handlers.

`packages/opencode/test/runtimePolicy.test.ts` verifies validation, persistence,
revisions, Space separation and symlink refusal. The warm-policy and runtime
pool lifecycle suites verify deadlines, LRU pressure and racing activity,
acquisition and policy changes. They establish lifecycle behavior using
fixtures; they are not provider latency or native-device benchmarks.

## Synthetic session I/O

`node --experimental-strip-types scripts/bench-session-io.ts` creates an
isolated synthetic store under `.scratch/polyth-performance-reliability/`:
650 sessions, two million events, one 170,000-event session, periodic large
tool payloads and 30 warm read samples. It reports full-gap versus forward-page
reads, newest windows, full projections versus first summaries, response bytes
and query plans. Run it with the repository's bounded-check owner and enough
time for fixture generation; never point it at a live database. Generation is
excluded from read timings. This measures store I/O, not HTTP, provider,
browser paint, WebKit or long-running stream latency.

See [session reading](../architecture/session-reading.md) for paging,
activation, summary compatibility and current client-cache limits. Work-count
gates live beside their owners: forward-page continuity, batched projections,
changed timeline frontiers, ingestion queue caps, and server control paths that
must not replay a whole session log (`historyReplayHotPaths.test.ts`). They
complement, rather than replace, real rendering and resource-retention profiles.

Send and turn end (2026-11-17): a user send replayed the whole log twice
(pending context, epoch recovery plan, client-operation lookup) and every turn
end once (rate-limit anchors, Pause check, dialogue frontier, incomplete-turn
record). They now read the incremental `logFacts` fold and typed windows after
the last prompt. An already-restored `runtime/epoch-replaced` or
`session/snapshot-imported` marker is settled from the fold plus one operations
read, before any clone, redaction or git spawn. Only a pending epoch or
compaction recovery, or a rewind in the log, still replays. In-process bench
on a fake runtime, 32k events: send 2 → 0 whole-log reads, ~350 → ~36 ms
(the first send after start builds the fold, ~190 ms); turn end 1 → 0,
~160 → ~3 ms.

## Timeline scroll and composer typing

Workload: one synthetic session (120 turns: markdown, code, table, three tool
calls each; ~7k timeline DOM nodes in the 150-row window), canonical isolated
server, headed Chrome with hardware GPU, 1536×790 at 125% scale, 160 wheel
steps up and down, then ~100 typed characters plus `@` completion and
backspaces. i5-10310U / Intel UHD, 2026-10-24, n=3–4 per side.

- Scroll: renderer JS 0.88–1.02 s → 0.25–0.34 s, main-thread busy
  4.2–4.8 s → 3.1–4.0 s per 7.5 s scroll; p95 frame 16.8 ms both sides. The
  prompt-rail scroll-spy issued one `querySelector` per prompt every frame
  (mostly for rows windowed out of the DOM); `promptRowTops` reads all rows in
  one walk, and the latest-prompt visibility check keeps its row between
  scroll events. Keep per-frame scroll work O(1) subtree walks.
- `content-visibility: auto` on `.timeline > .msg` was measured worse for
  scroll (more layout/script, more dropped frames) and only ~12% better for
  typing; it is intentionally not used on timeline rows.
- Typing: ~11 ms main thread per keystroke, of which React's synchronous
  composer update is ~2.3 ms and the auto-grow measure ~0.75 ms; the rest is
  Chromium editing, paint and layerization. Splitting composer state was not
  worth its risk at this cost.
- Desktop software rendering (`app.disableHardwareAcceleration()`, WARP)
  moves every frame's raster and compositing to the CPU; on this machine the
  GPU process spent 3.5× the renderer's CPU time. It is a separate escape
  hatch, not part of low-resource mode ([desktop](../dev/desktop.md#low-resource-mode)).

Event Timing `duration` under CDP-synthesized input is not a latency signal:
a bare `<textarea>` on a blank page measured 30–100 ms. Start any CPU profiler
or trace before the frame probe; its startup stalls a frame by ~350 ms.

## Live server profile

`[polyth] event loop blocked for N s` ends with what the main thread got
meanwhile (`packages/server/src/stallCost.ts`): time it ran, time it queued for
a processor, time the VM's host took (summed over all processors), and which of
them explains the stall. Read that first: only `slow code` is worth a search in
this repository. `the machine did not run it` means load or steal on the host
(`sar -P ALL`), and `it waited` means disk, swap, a synchronous call or a
paused process. The two waits are counted on Linux only.

To name slow code, create an empty file `<data>/diagnostics/record-stalls`. Within 30 s the
server starts sampling its own main thread every 20 ms
(`packages/server/src/stallRecorder.ts`), and every stall of 0.4 s or more and
every stretch of 3 s or more without idle time gets a `held by <call path>`
line. Delete the file to stop. No port is opened, and the lines hold only
function names and source positions.

Switching it on walks the heap once: 23 ms at 5 MB, 940 ms at 850 MB. After
that a CPU-bound benchmark did the same work with and without it (100.8%), and
reading a stall back took 0.2 ms, because the next recording window opens
before the previous one closes.

For a full profile the live server can also be sampled from outside: `kill -USR1 <server pid>`
opens the inspector on 127.0.0.1:9229, and a CDP client records windowed
`Profiler` samples. Pair each window with the main thread's own CPU ticks
(`/proc/<pid>/task/<pid>/stat`, fields 14+15), since whole-process CPU also
counts GC and libuv threads. The inspector keeps listening on loopback until
that process exits, so profile only with the operator's consent. Keep profiles
under `.scratch/<task>/`; they contain code paths, not payloads.

## Isolation cleanup after a merge (2026-11-17)

A production host (4 CPUs, 3,316 sessions in 16 projects) logged 4–7
event-loop blocks of 1.1–3.8 s between `isolation cleanup {worktreePath}` and
`{done:true}`. The dependents scan in `packages/git/src/sessionIntegration.ts`
(`sourceDependentsAt`) called `projects.get` once per session row. For a
package that call is the governed proxy (`packageHostAuthority.ts` →
system Space context → `canonicalProjectService`), which runs control-plane
SQL synchronously, so thousands of awaits ran as one microtask chain.

Measured with a scratch bench and `packages/git/test/isolationCleanupWorkCount.test.ts`
(3,300 sessions, 16 projects; dev machine, idle test control DB):

- Governed `projects.get` per row: 190–280 ms per 3,300 calls (5 samples,
  59–85 µs each); once per project: 1.0–1.7 ms.
- Base `sessions.list(projectId)` across all 16 projects: 12–27 ms
  (5 samples, real SQLite, no Space wrapper). The listing was not the block.
- One merge+cleanup, before → after: `projects.get` 6,609 → 41;
  whole-installation `sessions.list()` 3 → 2; longest run of project reads
  with no macrotask turn 6,601 → 33. A cleanup-pending `getStatus`:
  3,302 → 18.

Invariant: a dependents scan resolves each project at most once and takes
one listing; the scan lives only for the call that took it. A listing may
feed a scan only while nothing changed in between: the child relocation
reuses its own listing, and the re-check after the rebinds takes a fresh one.
Production timing after the change is not yet measured.

## Idle request sources (2026-11-17)

A streaming or merely open chat must not poll on every event or while hidden:
`QueuedMessageList` refetches the queue only when `queueSignalSeq` (newest
`queue/*`, fallback-queued, `user/message` or turn-end seq) moves; `SubagentWork`
reads the child's passive tail (400 events) once, then every 1.5 s, only while
visible, just the events after the newest one it holds, and re-renders only
when something new arrived; the tunnel widget polls its status
every 5 s only while visible, and reads once on visibility or `online`.

## 2026-11-17 — Source control line counts: one git call, not one per file

The changes list and the pending-changes bar each fetched a whole unified
diff per changed file (up to two for the bar) only to count `+`/`-` lines: one
git process and one patch per file on every change of the status.
`GET /api/git/diff-stats` (`git.diffStats`, same root resolution and
`gitRead` capability as `/api/git/diff`) returns `{ staged, unstaged }` maps of
`{ additions, deletions }` from `status` plus `diff --numstat -z --no-renames`
(unstaged and `--cached`): three processes however many files changed.
Untracked files are counted by reading them (≤ 1 MiB, regular files, NUL ⇒
binary ⇒ 0/0), the way the synthesised `--no-index` diff counts them.
One request reads at most 200 untracked files and 8 MiB of them. Conflicted
files, symlinks, larger untracked files and those beyond that bound are left
out, and the widgets read just those paths' own diffs; an older server (404)
leaves every path to the per-file diff. Counts equal `summarizeUnifiedDiff` of
the per-file diff (`packages/git/test/diffStats.test.ts`): that counter skips
`---`/`+++` only as file headers before a hunk, so a removed `-- comment` or an
added `++i` is one line in both. Production timing not measured.

## Space-scoped session list (2026-11-17)
`GET /api/sessions?projectId=…` took 0.93 s to first byte on the production
host for 2,456 visible rows (≈0.38 ms per row, all synchronous), and every
server-side `sessions.list` paid the same. Profiled with a scratch bench on
`packages/server/test/support/sharingFixture.ts` (canonical + access layers,
real control-plane SQLite, 2,500 sessions in one project, `node:inspector`
CPU profile): the self time was point reads — native `StatementSync.get`,
the control store's `get` wrapper and row mapping — about 6.4 control-plane
reads per row: the canonical row twice in admission
(`sessionResourceAuthority.ts`), then row, principal kind, project ancestry,
membership and grant per row in `resourceAccess.access`, then share-root
grants per row in the sharing view (`sessionSharing.ts`).

Now a list reads canonical rows in batches (`resources.resourcesByIds`,
`sharing.grantsByResource`) and decides access through
`resourceAccess.accessPass`, which runs the same decision body as `access`
with the principal's kind, membership, grants and project policy read once.
Bench, 5 samples each, min/row (dev machine):

- owner, 2,250 rows returned: 275–308 ms → 54–60 ms (0.122 → 0.024 ms/row);
  control-plane reads per list 16,050 → 22.
- system principal, 2,500 rows: 116–125 ms → 21–26 ms; reads 5,001 → 6.
- member with no visible row, 2,500 evaluated: 270–282 ms → 49–57 ms.

Invariant: a list decides each row exactly as the per-row path does. Only a
row whose canonical row exists in this Space and project and whose lifecycle
already matches its projection is admitted from the batch; adoption, moves,
provisioning, lifecycle repair and recovery take the unchanged per-row path,
after which rows read ahead are discarded. Batched reads live for one
synchronous pass and never across an await or a write; membership and grant
expiry are judged at one instant per pass, not once per row.
`packages/server/test/sessionListBatch.test.ts` holds results and
control-plane writes equal to a per-row reference for six readers and caps
reads at a constant; `packages/control-plane/test/resourceAccessPass.test.ts`
holds `accessPass` equal to `access`, errors included. The rest of the 0.38 ms
seen in production (the store `list` in `sessions.ts`, people state, JSON and
compression) was not measured here; production timing after the change is
not yet measured.

## Full chat list, snapshot replay and lookups by type (2026-12-25)

On a server with 5,066 chats the stall recorder (see "Live server profile")
named three causes. Each was one synchronous pass with no return to the event
loop.

**A full `sessions.list()`** held the server for 0.44–0.48 s. Usage reports,
`agent.models`, checkout statuses, the expired-session cleanup and agent tools
all ask for one, often several in a row, and awaiting settled promises does not
return to the event loop, so a row of lists was one stall of seconds.

- `packages/session/src/projectionRows.ts` keeps every chat row parsed for one
  `session_catalog_revision`, which triggers move with each write to
  `projections`, whichever connection writes. A changed revision parses only
  the rows that differ. Rows are shared and frozen; `projections()` returns
  shallow copies, so copy a nested value before changing it.
- The resource registry keeps canonical rows for one `ControlPlane.version()`:
  `total_changes()` for this connection, `data_version` for all others. Access
  decisions rest on these rows, so never keep them by a weaker sign such as a
  timer. Neither memory is read or filled inside a transaction.
- `unreadFor` and `attentionFor` fix their join order (`CROSS JOIN`,
  `INDEXED BY`). SQLite 3.54 (Node 24, Desktop) planned the old text as a walk
  over every assistant message for each chat: minutes instead of 28 ms.
  `personState.test.ts` holds the plan.
- `sessions.list()` waits for an event-loop turn of its own before it reads
  (`packages/server/src/eventLoopQueue.ts`), so lists asked for together leave
  gaps in which others are served.

Isolated server, 5,001 synthetic chats, Node 22: one list over HTTP 479 → 226 ms
median, its synchronous part before JSON about 370 → 105 ms.

**`ingestSnapshot`** takes in a chat's whole native history again after every
reconnect, one observation per message part, nearly all of them known. For each
it parsed the same chat row again and read back events nobody used. A snapshot
now checks each binding it names once per transaction, and duplicates come back
without events. 5,000 known observations, about the longest chat there: 235 →
36 ms.

**Lookups by event type** walked the chat's whole log. SQLite plans
`session_id = ? AND type IN (…) ORDER BY seq` over the primary key, so for types
a chat hardly holds it reads every event, mostly from disk: a third of that
12.8 GB file is in memory. `eventsOfTypes`, the composer's prompt history (asked
at each chat switch), prompt navigation, epoch replacement and two retry lookups
did this.

- Name the index, `INDEXED BY idx_events_session_type`, or use `eventsByType`,
  which takes any list of types. `typedReads.test.ts` holds the plans.
- `eventsOfTypes` first asks how many events of the types the chat holds. Up to
  a page of them (500) are read by type. More are walked in order, where a page
  is soon full: 1,200 of 9,000 events took 81 ms by type and 48 ms in order. A
  range no longer than a page is walked at once.

First read of real chats nobody had opened lately, Node 22, median and longest:

| Read | In log order | By type |
| --- | --- | --- |
| 14 turn boundaries among 16,000 events | 144, 844 ms | 1, 5 ms |
| Prompt history of a chat with 1,000–2,500 events | 35, 139 ms | 4, 85 ms |
| Prompt navigation in a chat with 3,700 events | 72, 349 ms | 2, 7 ms |
| Rewind markers of twelve chats (a Space's history) | 363, 471 ms | 9, 95 ms |
| Epoch replacement in a chat with 6,500 events | 99, 1,508 ms | 25, 304 ms |

## Prompt history of a whole Space (2026-12-28)

`listPromptHistory` with the scope "space" skips what other people wrote. For a
person with few prompts of their own it went on through most of the database in
one synchronous pass, and read every tool call on the way (288,000 rows) only to
learn that a composer-shell command did not write it. On the live 13 GB file,
read-only and from disk, 20 s covered 5,040 of 16,468 prompts and 67,000 reads.

- Each statement is cut to a number of rows before anything is filtered out
  (100 tool calls, one page of prompts), with `nextTurn()` between them.
- One request looks at 20,000 tool calls at most. Older composer-shell commands
  are not recalled; prompts always are.
- Same person and data afterwards, mostly from memory: 0.3-0.5 s in all, 14 ms
  at most in one piece.

## Message search (2026-12-26)

Three agent searches at once held the server for 7.3 s. The text index
(`events_fts`) finds and ranks from its index alone, but it keeps a message's
chat, number and role beside its whole text. `searchMessages` read them, the
event row and the chat row for every match before it sorted, and read the 4,000
newest messages the same way when it looked for a word inside a longer one. All
of it was one synchronous pass, mostly from disk.

- `idx_events_fts_keys_row` on `events_fts_keys (fts_rowid)` answers which
  message a hit is, so join the key table and check the scope on indexes. Never
  filter by `f.session_id`, `f.seq` or `f.role`: that reads the text.
- Sort by the hidden `rank` column. The index then hands its hits over best
  first, and only the returned ones have their text, snippet and time read.
  Sorting by `bm25()` reads every match first.
- A unary plus before the scope's `IN` list keeps SQLite from trying every chat
  of the scope for each hit: 125 → 37 ms.
- The walk over the newest messages reads one text at a time and returns to the
  event loop after every 100.
- The index is created when the store opens, not by a numbered migration. It
  holds no data and an older server works with or without it, while a migration
  makes the server copy the whole database before it starts (13 GB here).

The real database, 298,000 messages, Node 22, read-only, 40 hits; each page is a
disk read when nothing is in memory. The order and text of the hits are equal:

| Search | Before | After |
| --- | --- | --- |
| `test`, the largest project | 29,176 pages, 172 ms warm | 1,378 pages, 30 ms |
| `restart`, the largest project | 9,046 pages, 39 ms | 987 pages, 9 ms |
| `test`, a project of 16 chats | 27,808 pages, 133 ms | 1,231 pages, 48 ms |
| Walk over the newest 4,000 | 3,750 pages, 27 ms at once | 364 pages, 1.8 ms at once |

A one-letter word still ranks tens of thousands of matches: about 160 ms, was
440 ms. `messageSearch.test.ts` takes the text of the other matches away, so a
search that reads one fails.

## Personal notes: who works in a project is read once (2026-12-26)

Opening "My notes" held the server for 0.5 s. Each of 1,942 notes asked who can
read the chat it came from, and each answer read every active chat of the Space
again to say who works in the project.

- The notes route asks once for each chat (`fromMyPrivateChats`).
- `projectPresence` keeps the rows it read for one `control.version()`. Which
  project a private room belongs to is the registry's word, which changes
  without a control-plane write, so that is looked up every time.

A made-up store of the live size (5,100 chats, notes from 975 of them), Node 22:
2,783 → 299 ms, with the same answer for every chat.

## Server start and stop (2026-12-26)

Each restart took the live server (5,110 chats, 93 packages, 45 isolated chats)
away for 61–90 s: 5–20 s to stop, 1 s of supervisor pause, 9–11 s until the
packages' code was loaded, 42–66 s to enable the packages, 2–5 s more until the
first answer.

The log says where the time goes, once per start and stop:

```
[polyth] started in 5.9 s (6.8 s of processor time): code 1.4, chats 0.2, services 0.7, package code 1.9, routes 0.1, packages 1.5, capabilities 0.0, port 0.0; slowest packages: backend-antigravity 0.3, git 0.3
[polyth] stopped in 2.1 s (0.4 s of processor time): turns 0.0, requests 0.0, packages 0.4, chats 0.0, runtimes 1.5, data 0.2; slowest packages: ssh 0.2
```

Much less processor time than wall time means that it waited for the disk or
for other programs, not that code was slow. `packages/server/src/stageTimeline.ts`
holds the stages. Work that packages started and did not await runs during the
next `await`, so a slow package in that line may be paying for an earlier one: a
processor profile tells them apart.

What the start no longer waits for:

- **Every isolated checkout compared with its branch** (13–22 s of each start).
  `ServerPackage.onEnable` holds the start, one package after another, so it only
  registers and finishes what must not be seen half-done; checks and upkeep
  belong in `afterStart`, which runs while the server answers. Git splits its
  recovery that way: `recoverInterrupted` before the port, `recoverAll` ten
  seconds after it, one chat at a time under that chat's lock.
- **One read per chat for a question about few of them.** Ask the store which
  chats qualify, then open those: `sessionsWithUnknownOperation` (1,195 of
  196,722 operation records; 908 → 12 ms), `sessionsWithEventOfType` (goals
  opened 2,161 chats for ten that ever had one), `sessionsWithOpenRequest`
  (1,532 chats had once asked for a permission and none had a request open;
  folding their logs read 247,000 events, 24 s from a cold disk). The tool
  watchdogs read the end of a log first: nearly every turn is over there.
- **The TypeScript compiler**, 9 of the 28 MB of code the server read, loaded by
  the editor's language routes for nobody. Load a large library inside the
  request that needs it, and with `import()`: a bundle (Desktop, the packaged
  server) moves every import line to its own start, also from a module that is
  loaded on request. `startCode.test.ts` in `packages/server` and in
  `apps/server` refuses any file over 1 MB.
- **Remote route rules compared pairwise with their paths split each time**:
  2,040 → 85–177 ms for 279 rules.
- **The Polyth Link host's connection** (1.3 s). The package starts the host and
  goes on; the host reports its own state.

What the stop no longer does: each leaving package reports that its instructions
changed, and the server provisioned every live chat again for each of them (3.7–5
s of work nobody could read); `ssh -O exit` ran twice for connections that were
never open. The supervisor starts a server that ended cleanly at once and keeps
its pause for crashes.

Measure a start on the whole store. In a copy with the old events trimmed the
port opened after 5.9 s (15.8 s before); the live server then took 32 s, because
that copy left the permission check nothing to read. A guard preloaded into the
test server gives it the live file itself: `open` forced to read-only, writes
refused so that commits stay in a private `-wal`, no locks taken. It also counts
the first reads of the file and can make each as slow as a cold disk. With 0.3 ms
for each the port opened after 44.8 s with that check and opens after 8.8 s now.

Node 22 on a 4-CPU ARM host. Loading code is what remains: 4 s of processor time,
1.6 s of it Node 22 stripping types again at every start, which its compile cache
does not keep (0.3 s gained). Node 24 keeps it: with `NODE_COMPILE_CACHE` set the
same start takes 3.3 s. From a cold disk the code adds 0.5–2 s; loading all
packages at once instead of one by one did not help.

## Streaming Markdown: finished blocks are not rendered again (2026-11-17)

`MarkdownDoc` re-parses the whole answer on each streamed flush, and used to
build a new element for every block, so React diffed the entire message each
time. `renderBlocksReusing` (`apps/web/src/markdown/render.tsx`) now hands back
the previous element of each top-level block whose parsed content is unchanged
(same key base and locale); React skips a subtree whose element is the same
object. The document's image list keeps its identity while its images are the
same, so the document context does not change per flush either. The parse
itself still runs over the whole text. `apps/web/test/markdownBlockReuse.test.ts`
checks element reuse and that every streamed prefix renders the same DOM as a
fresh render. Not timed in a browser.

## Session store: compiled statements (2026-11-17)

`packages/session/src/index.ts` compiles SQL once per connection on the hot
paths: transaction control (`BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`, a cache
built before migrations) and the queries whose text varies with a list length
or filter set (`eventsOfTypes`, `eventsAtSeqs`, the session summary query)
through `prepShaped`, a 64-entry LRU. Only `.get()`/`.all()`/`.run()` callers
use it, never an open iterator; `close()` clears every cache before
`raw.close()`. `statementReuse.test.ts` counts `prepare` calls. A list that can
name every chat is passed as one JSON parameter (`json_each(?)`) instead, so
its text and its plan stay the same.

Synthetic store (300k events, 200 sessions, one 30k-event session; median of
3 runs in one process, interleaved before/after copies of the same DB):
`eventsOfTypes` x2000 1,449 → 1,332 ms (about -5%, query-dominated);
30k-event fold 90 → 83 ms; 5,000 appends 1,353 → 1,371 ms (no change; the
cost is the write); `attentionFor` x2000 191 → 85 ms (-55%).

Connection settings measured and **not** adopted: `cache_size=-65536` and
`temp_store=MEMORY` (alone and together) moved every figure by less than the
run-to-run noise (about ±8%); the benchmark DB (360 MB) fits the OS page cache,
so a gain on the 8 GB live store is not shown. `PRAGMA optimize` was not
adopted: SQLite's guidance (lang_analyze §4–5) is to run it at close or
periodically with a bounded analysis, but it writes `sqlite_stat1`, which can
change query plans on the live database, and no benchmark here can show it
helping. `mmap_size` and `busy_timeout` are deliberately absent. Other
`new DatabaseSync(` openers (server preflights, tenancy migrations, knowledge,
tunnel) use default settings; not changed.

## Live projection frames and running clocks on the client (2026-11-18)

A projection frame (`handleProjectionBatch`, `apps/web/src/init.ts`) arrives
for every change of any running chat and in whole pages on every reconnect.
Two things made it cost more than the change it carried:

- **Unchanged rows.** `upsertSessions`/`upsertSession`
  (`apps/web/src/store.ts`) replaced every row object, so each list rendered
  again even when the server repeated what the client already showed. A row
  whose merged content is structurally equal (`jsonEqual`) now keeps its
  object, and a frame that changes nothing publishes nothing. Per frame the
  handler also built a map and a set of every known chat; a batch of up to 8
  rows now scans for its rows and the runtime-feature sweep builds its set
  only when a tracked chat is missing.
- **The phone navigator's clock.** `MobileNavigator` set `now` every second
  while any chat was working, which rendered the whole navigator to move one
  label. The label is its own component (`WorkingClock`) on the shared
  one-second clock in `apps/web/src/nowTicker.ts` (the desktop list's ticker,
  moved out of `SessionList.tsx`); the navigator keeps a 60 s interval for its
  date headings. The shared clock notifies nobody while the page is hidden and
  catches up in one step on `visibilitychange`. The navigator's project order
  is scored once per project, not once per comparison, and a row's status
  rank is cached per projection object.

Measured with a node benchmark over the real modules (happy-dom, React
development build, 1,000 sessions in 18 projects, this host; a mounted
`MobileNavigator` inside a `Profiler`), before → after:

| Case | Before | After |
|---|---|---|
| Store work per frame, no React | 239 µs | 71 µs |
| One clock tick, navigator open, 2 working chats | 39 ms render | 0.26 ms |
| A page of 50 rows re-sent unchanged | 14 ms render, 1 commit | 0 commits |
| A changed row, navigator open, same project | 21.9 ms | 19.6 ms |
| A changed row, navigator open, another project | 15.8 ms | 13.8 ms |
| A changed row, navigator closed | 2.4 ms | 0.8 ms |

The development build of React inflates render times; a production browser
was not measured, and neither was the real rate of projection frames. What a
changed row still costs is the navigator rendering as one component: only
splitting it into memoized project sections removes that. Measured and left
alone: the navigator snapshot write (`navigatorSnapshotBoot.ts`) costs about
0.1 ms once per 2.5 s. The other one-second timers (`AgentLiveStatusDock`,
`ToolPulse`, `SubagentActivityDock`, `SessionActivityDetails`, `ExecutionRow`
status mark) each drive one small component and were not changed.

Tests: `sessionRowIdentity.test.ts`, `nowTicker.test.ts`,
`mobileNavigatorClock.test.ts` (asserts the open navigator registers no
interval under 60 s).

## JSON stores: compact files and skipped no-op writes (2026-11-18)

`projects.json`, `notifications.json` and `client-settings.json` are each
rewritten whole, synchronously and atomically, on a change. That stays: no
deferred writes, no split files, no format change, so an older build reads
them unchanged. What changed:

- All three are written compact. On the live data that was 965 → 510 KB for
  the project registry, of which per-project `presentation` is 80%.
- The project registry remembers the text it last wrote and skips an
  identical rewrite; an unchanged presentation PUT keeps its revision (the
  client accepts an equal revision, `projectPresentationSync.ts`). Synthetic
  0.8 MB registry, 200 iterations: a changed persist 25.6 → 6.7 ms, an
  identical one 21.8 → 2.7 ms (what remains is `JSON.stringify`).
- `projectCompositionAgentGate.ts` re-read and re-parsed the whole registry
  for every provisioning batch. It now reuses its parsed id → composition
  lookup while the file's inode, size, mtime and ctime are unchanged.
- A permanently deleted chat's notification recipients are dropped
  (`SessionDeps.onSessionDeleted` → `NotificationStore.forgetSession`). They
  used to stay for the life of the file: 1,049 rows, 270 KB of the live
  590 KB. Rows of chats deleted before this change are not swept.
- `patchSection` (server-written settings sections) skips a write that would
  store the value already held.

**A client settings PUT still advances the revision for an identical blob, on
purpose.** `settingsSync.ts` confirms a push only by a higher revision;
answered with the same one it keeps the blob as unsent and sends it again on
every later change, and shells already installed on phones behave that way.
Skipping the write server-side would trade one file write for a PUT per
change.

## Quadratic patterns in the icon sanitizer and push excerpts (2026-11-18)

Three text passes rescanned the rest of their input from every opening token
that had no closing one, so a run of openers cost the square of its length on
the server's event loop:

- `sanitizeProjectIconSvg` (`packages/server/src/projects.ts`, mirrored in
  `apps/web/src/projectIconPicker.ts`): the `<?xml…?>`, `<!doctype…>` and
  paired `<script>`/`<foreignObject>` patterns. One-pass scanners
  (`withoutSpans`, `withoutPairedElements`) replace them; the attribute
  patterns were already linear and are unchanged.
- `plainTextExcerpt` (`packages/server/src/push.ts`): the three markdown link
  patterns, replaced by `unwrapLinks`.

Same output as the patterns: each fuzz test keeps the old patterns as its
oracle and compares on the fuzz corpus, hand-picked malformed inputs and
4,000 random bracket strings. This host, one run:

| Input | Patterns | Now |
|---|---|---|
| `<?xml` ×20,000 (98 KB) | 946 ms | 1.2 ms |
| `<script>x` ×20,000 (176 KB) | 1,160 ms | 8.5 ms |
| `<!doctype` ×20,000 (176 KB) | 1,842 ms | 0.9 ms |
| `[` ×8,000 (the excerpt's input window) | 217 ms | 1.7 ms |

The three tests that recorded these as known findings (`{ todo }`) now run as
ordinary tests. The sanitizer's outer loop still repeats until nothing
changes, so deeply nested openers (`<scr<scr<scr…`) cost one pass per level.

## Child processes from a large server: the command helper (2026-12-04)

Node starts a child with `fork()`, which copies the caller's page tables on
the calling thread. The cost grows with the server's memory and the event loop
stands still for all of it: every chat's stream and every socket wait.
Measured on this host (arm64, Node 22, `git --version` ×20):

| Parent process | One `execFile` |
|---|---|
| 48 MB | 2.4 ms |
| 1.35 GB (the live server's size that day) | 72 ms p50, 142 ms max |

The live server started about 0.7–2.5 short children a second (mostly
`git status`), and each turn brackets itself with two workspace checkpoints of
about ten git commands in a row. In the event log of the three days before the
change (381 Claude turns) the `before` checkpoint held the prompt back 0.50 s
p50, 1.29 s p90, 3.1 s p99, out of 0.80 / 1.70 / 3.70 s from `user/message` to
the confirmed `turn-submit`.

`execFileBuffered` (`@polyth/kernel/buffered-exec`) sends such commands to one
small helper process over IPC. The helper runs Node's own `execFile`, so
timeout, `maxBuffer`, abort and the error fields are the same as a direct
call. Synthetic check, a 1.35 GB process taking eight snapshots of this
repository (7,398 tracked files):

| | Snapshot | Longest event-loop stall |
|---|---|---|
| Direct `execFile` | 535–576 ms | 72 ms |
| Through the helper | 121–128 ms (243 ms the first time, while it starts) | 4 ms |

Rules:

- Use it for commands whose whole output is collected. Harness runtimes,
  terminals and anything streamed keep their own owners.
- A command runs directly while the helper starts, when it cannot start, when
  a request cannot be written to it, and with `POLYTH_EXEC_HELPER=0`. A helper
  that fails young is not retried for 30 s.
- A command whose helper died rejects with `code: "EXEC_HELPER_LOST"`. Whether
  it ran is unknown, like any killed child: never repeat a mutation on it.
- The helper exits when its parent's channel closes and stops the commands it
  still runs.

Using it today: the git service's `run`, workspace checkpoints
(`packages/git/src/checkpoints.ts`), `continuityWorkspace`, and every question
to an installed agent (`queryHarnessCli`: version, sign-in, models). Checking
all agents starts about 17 programs in one go; from the live server that was a
pause of 0.4–1.0 s, 18 of them in one night (2026-12-26). One real round in a
900 MB test process held the thread 81 ms at most before and 12 ms after, with
the same answers. Other `execFile` call sites still fork from the server; move
one when a measurement shows it on a hot path. Not measured: the live server after deployment, the
Desktop app (the helper starts there through `ELECTRON_RUN_AS_NODE`), Windows.
