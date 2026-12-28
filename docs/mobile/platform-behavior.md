# Polyth mobile platform behavior

## Navigation and lifecycle

- Cold launch restores the active validated Polyth host, then lets the
  canonical app restore project and session state.
- Foreground resume immediately nudges the existing reconnect-safe sync client.
  A New Chat worktree/branch read that lost its transport (no HTTP response)
  asks for a reconnect and reads again once the socket is back; only a second
  transport loss for the same location shows the connection error. This is
  for reads only (`apps/web/src/retryAfterReconnect.ts`); a mutation without a
  response keeps its unknown-outcome handling and is never replayed.
- Every GET/HEAD through `sessionFetch` or the `@polyth/web-sdk` API transport
  that fails with no HTTP response (WebKit "Load failed", a dead keep-alive
  socket after resume) is retried up to three times (250 ms / 1 s / 3 s),
  waiting while the page is hidden or offline and, before each retry, while
  the shell's WebSocket is connecting/reconnecting (at most 8 s per retry: the
  socket rides the same transport, the Polyth Link on a phone). The shell
  registers that gate with `setConnectionGate`
  (`@polyth/contracts/transport-retry`). Mutations are sent exactly once.
- Each time the shell's WebSocket opens it dispatches
  `CONNECTION_RESTORED_EVENT` (`polyth:connection-restored`, subscribe with
  `onConnectionRestored`). Views whose read failed for lack of a connection
  load again then instead of keeping the failure: the composer's workflow
  launcher (also re-asks when it is opened after a failed load; a lazy launcher
  closed mid-load no longer stays on "Loading"), the Workflows page (its banner
  offers Retry) and the model picker's harness tabs (an empty picker says
  Polyth was unreachable and offers Retry; such a read is never toasted as a
  raw "Load failed"). A toast whose whole message — or detail — is a bare
  engine phrase ("Load failed", "Failed to fetch") is presented as the lost
  connection (`errorPresentation.ts`). The same holds for an aborted or
  timed-out request (`isRequestAbort`): WebKit rejects every aborted fetch,
  deadline included, with "Fetch is aborted", which must never reach a toast.
- Opening a session awaits the native draft read (5 s deadline), but a failed
  or stalled draft read leaves the composer on its local copy instead of
  failing the open (`hydrateComposerDraft`); it is not cached, so the next
  open asks again.
- After the link breaks (background, Link stall) the screen keeps what it
  had, but stops presenting it as current until the server confirms it
  (`synced` receipts, see the WS protocol in `docs/dev/architecture.md`): a
  catch-up longer than 700 ms shows a non-interactive top pill —
  "Reconnecting…" while the socket is down, "Updating…" while it replays — and
  a quicker one shows nothing. The open session is replayed before the
  navigator list, and the shell's background reconnect reads (notifications,
  profiles, model catalog retries) wait for the open session to be current
  (at most 3 s) so they do not queue ahead of it on the Link.
- Connection-loss errors are held while the system heals itself: an error whose
  category is the lost connection, raised while catching up, stays hidden and
  is dropped once the screen is confirmed current (the failed reads have
  re-run via `CONNECTION_RESTORED_EVENT`); it surfaces only if catch-up is
  still failing after 20 s of foreground time. An unknown write outcome and
  every other error are never held (`apps/web/src/syncCatchUp.ts`,
  `components/ConnectionFeedback.tsx`).
- Session create is keyed instead: the client sends one random
  `clientOperationId` per New Chat send and the server derives the session id
  from (account, Space, key) with `@polyth/session/create-operation`,
  serializing requests per key. This covers both ordinary
  (`POST /api/sessions`) and isolated (`POST /api/isolation/sessions`, which
  also allocates the managed checkouts) create. When the response is lost,
  `apps/web/src/sessionCreateRecovery.ts` asks
  `GET /api/sessions/create-operations/:key` (≈24 s backoff) and continues with
  the created session, or resends the same key once the probe answers `absent`
  — a resend returns the first session (and its worktrees), never a duplicate.
  A New Chat send carries its first prompt in the same request (`start`, see
  [session start](../architecture/multi-harness.md)): once the server answers
  with a `queueId` or `turnId` the client owes nothing more, so a phone that
  goes to the background right after Send still gets its turn. A resend with
  the same key queues that prompt at most once.
  A managed checkout left for the key without a canonical session (crash
  between allocation and create) fails closed with `conflict` and is preserved
  for recovery, never re-allocated or rolled back by the resend.
  The server also rides out a *transient* runtime-acquire refusal on a new
  session's first acquire — a configuration-replacement fence
  (`restart-deferred`) or a harness still becoming ready — with a short bounded
  retry before it settles the create, so the first attempt is not turned into a
  rejected, `failed` session; only a terminal refusal (shutdown, identity
  recovery, an unsupported setup) fails, and its real code and message are kept
  in the operation ledger instead of the generic `runtime-unavailable`.
  A server without the probe (404) or a link that stays down still ends in
  "New chat not confirmed" (`composer.newChatOutcomeUnknown`: open the chat if
  it appears in the list, otherwise send again; the text is restored). Other
  actions with an unknown outcome use the context-free
  `settings.mutationOutcomeUnknown` copy, which names no session or draft.
  A new-worktree/branch New Chat is keyed the same way: `POST
  /api/worktrees/sessions` allocates the linked worktree on the server and then
  creates the chat in it, serialized per key, so a resend returns the first
  chat and allocates nothing. A worktree allocated for a create that then
  failed before its canonical row stays in place; the next send picks a new
  codename. Standalone worktree creation (`POST /api/worktrees`, the worktree
  manager) is not keyed and keeps that outcome.
- A composer model catalog whose request failed is asked again on Reconnect,
  sync reconnect, a return to the foreground or `online`; a network failure
  also retries every 10 s while visible and reads "Can't reach Polyth.
  Retrying…" instead of the raw fetch error. A live route that answers with no
  models is not cached: a transient runtime-empty answer retries at 1.2 s,
  3 s, 7 s and 15 s, then leaves only those manual/foreground/online retries
  armed; an authoritative account-hidden answer (`code: "models-hidden"`) is
  not retried or replaced with stale rows and offers Harness Settings instead
  of Reconnect (`packages/models/widgets/runtimeCatalog.ts`,
  `packages/models/src/serverEntry.ts`).
- Internal project/session links stay in the app. External HTTP(S) links open
  in `SFSafariViewController` or an Android Custom Tab.
- The `polyth:` scheme opens a project or session on the active host.

Android Back consumes exactly one layer per press:

1. the top Escape-stack popover, menu, or dialog;
2. the app overlay;
3. the navigation drawer;
4. a workspace pane;
5. a contextual rail;
6. in-app project/session history;
7. the session's project hero when a deep link has no prior history; then
8. the app backgrounds.

It never blindly calls browser history, so the user cannot back into the
packaged connection origin or out to an unrelated site.

### Battery saving

The `PolythPowerState` plugin (iOS `SceneDelegate.swift`: Low Power Mode;
Android `PolythPowerStatePlugin.java`: Battery Saver) answers `getState()` and
sends `powerStateChange` on each switch. The bridge (`nativeBridge.ts`) reads
it at install and again on every return to the foreground, since a switch made
while the app was suspended is not reliably reported, and the page marks
`html[data-low-power="true"]` (`apps/web/src/lowPowerMode.ts`). While it is
on, the navigation drawer appears at once instead of sliding in with its
staggered toolbar and list; it still slides out. App builds without the plugin
and the browser keep the full entrance. See "Motion" in
`docs/dev/design-system.md`.

## Launch and reveal

UX-LAUNCH: from the app icon to a usable workspace the user sees one picture,
brand night (`#07091c`) with the Polyth mark 112 pt/dp tall at the centre of
the screen, and then one reveal onto a settled screen. Nothing that is still
loading is shown in between.

- **Four renderings of one picture.** These must stay identical:
  - the iOS launch storyboard: a fixed 112 pt image, centred on the whole
    screen;
  - the Android 12+ splash: `windowSplashScreenBackground` and
    `windowSplashScreenAnimatedIcon` in its 288 dp box, plus the
    `polyth_launch` layer-list for the window background and the legacy
    splash;
  - the web launch veil, which `apps/web/src/index.html` paints before any
    stylesheet or script loads;
  - the Link bootstrap page (`crates/polyth-link-core/src/local_proxy.rs`).

  `apps/mobile/scripts/generate-assets.mjs` produces the native images.
  `apps/mobile/test/assets.test.ts` pins the shared numbers.
- **App icons re-frame the mark.** `resources/icon-only.png` keeps the brand
  margin, so the generator trims it and draws the mark larger: 78% of the iOS
  tile (on white), 84% of the legacy Android bitmap, and 56% of the 108 dp
  adaptive foreground layer — about 83% of the visible 72 dp, still inside the
  66 dp safe circle. The adaptive layers carry no inset.
- **Alternative app icons** (Settings → Appearance → App icon: original, flat,
  mono) go through the `PolythAppIcon` plugin (`getIcon`/`setIcon`, web wrapper
  `src/nativeAppIcon.ts`). iOS uses alternate icons: `AppIconFlat` and
  `AppIconMono` asset sets named in `ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES`
  (opaque 1024px; the mono set has a dark appearance, so iOS 18+ follows the
  system theme); iOS always shows its own "icon changed" alert. Android lists
  three launcher `activity-alias` entries (`.IconOriginal`, `.IconFlat`,
  `.IconMono`) and the plugin enables exactly one; `MainActivity` itself is no
  longer a launcher entry, which means a home-screen shortcut made before this
  change may need to be added again. The mono entry carries a monochrome layer,
  so Android 13+ themed icons follow the system theme. The alternative images
  are not generator output (`generate-assets.mjs` and its stamp are unchanged);
  `apps/mobile/test/appIcon.test.ts` keeps manifest, plugins, resources and the
  Xcode project in step. Source-inspected only; not built or run on a device.
- **The native splash is a curtain.** Each page lifts it once its own veil
  has decoded the mark (`releaseLaunchCurtain` from `apps/web/src/main.tsx`),
  so the hand-over cannot be seen. On iOS it is raised again
  (`SplashScreen.show`, no fade) before each page swap: Connection Hub →
  Link bootstrap → workspace, and the way back to the hub
  (`coverPageForLeave`). No intermediate document paints, and the next page
  lifts the splash again.
  - Android's re-show is an inset legacy window, so Android skips the curtain.
    There the WebView's brand background and the bootstrap page's own veil
    carry the swap.
  - On iOS the WebView's own background is the brand night only until a page
    has painted; then it follows that page's canvas colour, so a strip the
    page has not painted yet (under a closing keyboard) reads as the page
    ([mobile viewport](../dev/mobile-viewport.md), *Following the native
    keyboard*).
  - `launchAutoHide` with 10 s is only the safety net for a page that never
    lifts the splash.
- **Connection Hub.** When the hub opens a trusted server by itself (warm
  start, resume bounce, notification tap) it stays behind the veil.
  - After 1.2 s the mark breathes and the veil says
    "Connecting to <server>…".
  - The hub's controls appear only when the user has something to do or read:
    no server to open, pairing, a failure, an error, or an open still running
    after 8 s. The mark then flies into the hub's brand mark while the content
    rises in.
  - Leaving the hub reverses that flight before the curtain covers the swap.

  The decision is `hubPresentation` in `apps/mobile/src/connectionUi.ts`.
- **Workspace reveal.** `apps/web/src/launchReveal.ts` lifts the veil once,
  when all of these hold. A phone that reopens a chat has its whole first screen
  once that chat is in place, so it skips the packages and the first-screen
  reads; a fresh chat, a page and a wider window wait for them too:
  - the projects and the restored session or fresh chat are in place —
    painted from the remembered navigator when there is one (see
    [Connecting and reconnecting](../architecture/session-reading.md#connecting-and-reconnecting)),
    otherwise from the server's answer;
  - the synced settings (theme, wallpaper) are applied. When the last launch's
    look was restored (below), they get up to 0.6 s after hydration, so a slow
    link shows the workspace in the person's look instead of holding the veil,
    and an ordinary link still reveals with the server's answer in place;
  - the web packages have booted (they get up to 0.45 s from the moment the
    workspace committed, which is when they start loading; a composer
    launcher that arrives later fades in). The time is not counted again from
    hydration: a first screen that took long to restore, such as the chat of
    a tapped notification, has already given the packages theirs;
  - first-screen reads have landed: the branch label, the composer's
    worktrees and recent chats (`holdLaunchReveal`, up to 0.6 s after
    hydration). A read whose answer is already on screen from the last
    launch (the remembered branch label, remembered rows) does not hold;
  - the fonts of the text on screen are loaded. The faces of the opened chat
    are asked for as soon as its record is read (`launchFonts.ts`), not when
    the first layout meets their letters;
  - the DOM has been still for 100 ms, or 250 ms have passed since the last
    thing waited for arrived.

  Sign-in, setup and the unreachable-server card show as soon as they stop
  changing, after at most 0.6 s.
  - Caps: everything shows 3.2 s after hydration, and the veil never stays
    past 9 s from navigation start.
  - A boot still running at 1.6 s gets the breathing mark and "Opening your
    workspace…".
  - The reveal clears the night while the mark swells and fades. Reduced
    motion, and the in-app reduce-animations setting, get a short fade
    instead.
  - While the veil is up each milestone is a User Timing mark
    (`polyth:launch:phase:<name>`, `hydrated`, `settings`, `look`, `packages`,
    `hold:<what>`, `release:<what>`, `reveal:<reason>` with the time the screen
    last changed), so `performance.getEntriesByType("mark")` shows which
    condition cleared last when a reveal came late.
- After the reveal, a composer launcher that a package registers late fades
  in (`data-arrived` in `MobileComposerRail`) instead of popping into the row.
  The resting row's one launcher comes when every package has joined, so it
  never shows a button only to replace it.
  The project registry's loading state uses the same transparent canvas as
  the fresh-chat screen, not an opaque phone stage.
- Desktop browsers (fine pointer, wider than 620 px) remove the veil before
  their first paint.
- **A page that never renders is never left blank.** Before its first render
  the shell waits on reads with no deadline of their own. The Link proxy holds
  an `/api/auth/status` answer for up to 120 s (`response_head_timeout_ms`), and
  a native bridge call can stall. Lifting the veil onto the empty `#root` showed
  a blank white page with nothing to tap, so the app no longer does that
  (`apps/web/src/launchFailsafe.ts`, armed in `main.tsx` before its first
  await):
  - The phone app's page from its Link proxy goes back to the hub after 15 s
    with `?resume=1`. The hub opens the server again over a fresh connection,
    at most once a minute (`RESUME_COOLDOWN_MS`), then shows its server list.
    The inline script in `index.html` does the same at 20 s for a page whose
    scripts never ran.
  - The bundled hub reloads itself once a minute at most, then shows what is
    underneath. Browsers and the desktop app still lift the veil.
  - On iOS, `PolythPageRecovery` (`SceneDelegate.swift`) sits in front of
    Capacitor's navigation delegate. When WebKit kills the open server's page,
    Capacitor only calls `reload()`. If that reload cannot reach the proxy
    because its listener is still coming back from the suspension, the page
    goes to the hub's `?resume=1` instead of staying blank.
- The Link client remembers the loopback port of each connection
  ([Polyth Link](../architecture/polyth-link.md#the-loopback-origin)), so a
  launch normally reopens the origin of the last one and the WebView keeps its
  HTTP cache, compiled code and origin storage. The origin is still empty on
  the first connect, after a reinstall, and on a launch whose remembered port
  another process held, so nothing may depend on it. The synced settings
  arrive from the server, and the first render does not wait for them: the
  look of the last launch is restored from the app-owned client-context store
  before it
  (`apps/web/src/settingsSnapshot.ts`, record `settings-look-v1`, per
  connection and account).
  - It holds the settings that shape the first screen: theme, accent, text
    sizes, the wallpaper preset, the shell and message chrome, the phone
    composer's buttons and the new-chat hero widgets. It holds no secrets,
    model picks, notification templates or MCP servers. A browser, whose
    origin storage works, does not use it.
  - The server's answer replaces it through the ordinary merge. Restoring
    never pushes, an edit made meanwhile wins for its own field, and a part the
    server has no word on goes back to what the client had, so the memory never
    seeds the account.
  - It is written after every server answer and after every local edit
    (2 s later, or at once when the app leaves the screen), not only after a
    confirmed push: with **Sync appearance with server** OFF a look edit is
    never pushed, and the app is often killed without a `pagehide`.
- A custom wallpaper image has its own record in that store
  (`apps/web/src/customWallpaperMemory.ts`, `custom-wallpaper-v1`, per connection
  and account). The uploaded image lives in origin storage and can reach about
  1.9 MB as a data URL, against a Link store of 256 KB per record and 4 MB in
  total. So when the person picks an image the app also keeps a JPEG copy of at
  most 200 KB (longest edge up to 1600 px), which the next launch restores before
  the first render, as the wallpaper or only as the picker's custom tile. The
  running document keeps the uploaded image until then. The image never reaches
  the server. Replacing it clears the old copy first, so a reduction that fails
  or is cut short leaves no image rather than an older one.
- The navigators' open projects, shown-session counts, project sort and custom
  project order are device-local, so they are restored from the same store
  before the first render (`apps/web/src/navigatorState.ts`, see
  `docs/dev/ui.md`). Usage limit alerts remember what they announced on the
  server, per person, so a launch does not repeat them
  (`packages/usage/README.md`, "Usage notifications"). Other localStorage-only
  state still starts empty on every launch.

Verification status: the web veil, the reveal and the hub transitions are
checked in Chromium filmstrips, and the veil matches the generated iOS launch
image within 1 CSS px. The unrendered-page fallbacks are unit-tested
(`launchFailsafe.test.ts`, `launchVeil.test.ts`). The native halves
(storyboard layout, Android splash attributes, curtain timing,
`PolythPageRecovery`) are source-inspected only and need a device check.

## Safe areas and keyboard

Both platforms render edge-to-edge. Native safe-area values map to
`--safe-top`, `--safe-right`, `--safe-bottom`, and `--safe-left`. The existing
shared shell uses those values for headers, drawers, sheets, bottom navigation,
and the composer.

Left and right insets are handled per edge, never folded into one symmetric
`max()`: a landscape notch and a foldable's side strip sit on one side only.
In the compact shell (≤960px or a coarse landscape phone) the header, the
drawer (on its inline-start screen edge), the timeline and the composer each
clear their own edge, with `:dir(rtl)` swapping the physical sides. A device
with no side inset (every iPad, portrait phones) is unchanged by construction.

### iPhone Duo (foldable)

iPhone Duo needs no device detection; the existing width seam already gives the
right shell. What the app gets depends on the SDK stamped into the binary
(Apple pages and developer simulator reports; unverified here): built with the
iOS 26 SDK it runs in a 375×667 pt phone window on both displays; built with
iOS 27.1 (Xcode 27.1, which signed builds pin, see
[releases](../operations/releases.md#ios--testflight)) it runs edge to edge —
outer display 466×678 pt → `phone`, inner display 951×669 landscape and
669×951 portrait → `compact`, the tablet drawer shell described in
[tablet UX](../dev/tablet-ux.md). Folding or unfolding is a live viewport
change through `responsiveShell.ts`. On Duo the system puts the status items
(and, folded, the front camera) in an 84 pt column at one side, reported as
that side's safe inset; the per-edge rules above keep content out of it, and
the launcher strip moves into the column instead of leaving it empty
(`sideSafeStrip.ts`, [tablet UX](../dev/tablet-ux.md#foldables-iphone-duo)).
Turned, the inner display's status band is on top, so no side column. The
iPhone orientation list includes portrait upside down so the app can join
Split View the way iPad multitasking requires. A 50/50 Split View half
(~313 pt) falls in `phone`. Device evidence: none yet — how WKWebView reports
the column's inset on real hardware is unverified.

Capacitor uses native keyboard resize. Keyboard show/hide events also publish
the reported height through `apps/web/src/mobileViewport.ts`, which remains the
single owner of `--visual-vh`, `--visual-bottom`, `--visual-offset`, and
`--keyboard-inset`. This covers Android WebViews where visual viewport geometry
reports only the already-resized content box. Because the resized WebView is
itself the frame, the native app publishes those variables once as the
WebView's `100dvh` (`html[data-keyboard-frame="native"]`) wherever a probe
measures the two as equal, so a keyboard resize no longer restyles every
element ([mobile viewport](../dev/mobile-viewport.md), *Following the native
keyboard*).

## Files and attachments

The composer Add → upload action opens the native system document picker on iOS
and Android. It accepts documents and images, converts the selected native URLs
to browser `File` objects, then reuses the existing `_inbox` upload and
attachment-pill path.

- A photo that may be reduced ([Photo size](../dev/ui.md)) is read into memory
  and its staged copy freed before the question appears, because a staged file
  no draft refers to would count against staging permanently. Such a photo is
  not recoverable across an app restart and is picked again; every other file
  keeps the staged path.
- Cancellation is silent and preserves the draft.
- A denied or unreadable selection shows a bounded existing UI error.
- The picker grants only scoped access to user-selected files; Polyth requests
  no broad storage or photo-library permission.
- The existing attachment count, server path jail, upload, event-log, and send
  validation remain authoritative.

A direct camera action is deferred. Capacitor 8 separates camera and gallery
selection and requires a dedicated user choice plus camera permission
explanation; adding an ambiguous camera prompt to the existing upload action
would regress the scoped-permission model.

## Downloads, sharing, clipboard, and haptics

- Download links fetch with the authenticated same-origin session, write a
  temporary cache file, and open the platform share sheet. They do not expose a
  server filesystem path to the phone.
- Text copy uses the native clipboard when running in Capacitor and retains the
  browser clipboard/fallback path elsewhere.
- Words selected in a conversation have Polyth's own strip of actions beside
  them, so the app leaves out the system's selection menu (Copy, Look Up,
  Translate) there. The selection and its handles stay the system's. Text
  fields and all other text keep the system menu; so does a browser, where a
  page cannot leave it out. The page says which words are its own when a touch
  lands on them (`apps/web/src/systemSelectionMenu.ts`), over a channel that
  carries one switch and answers nothing, `polythSelectionMenu`: a script
  message handler on iOS (`PolythWebView` in `SceneDelegate.swift`), an object
  on the page on Android (`PolythSelectionMenu.java`), where the Link page has
  no Capacitor bridge. Every new document starts with the system menu. An app
  built before this keeps showing both.
- Light haptics confirm a successful connection and a successful native file
  selection. Navigation and routine taps remain silent.
- All web-shell haptics go through `apps/web/src/haptics.ts`: six semantic
  kinds (`selection`, `tap`, `press`, `success`, `warning`, `error`). The
  native app plays them through Capacitor Haptics (`tap` a light impact,
  `press` — a long press that switches a mode — a medium one, iOS Taptic
  patterns for success/warning/error); Android browsers use `navigator.vibrate`.
- iOS browsers and Home Screen web apps have no vibration API. The one thing
  they play is the system tick of a native switch
  (`<input type="checkbox" switch>`), and since iOS 26.5 only for a real finger
  tap on the switch or its label: a timer or a script's click is silent.
  `TapHaptic` (`components/ui/TapHaptic.tsx`) lays that switch, transparent, over
  a control and passes the tap on once it has toggled. A control opts in with
  `haptic` on `Button`, `IconButton` or a `Menu` action; use it for a tap that
  changes a mode or confirms something, and give a timed gesture that must be
  felt such a tap to end on. It renders only where `hapticsReach()` is `"taps"`
  and vibration is not off. Holds, drags and events stay silent there.
- Settings → Notifications → **Vibration** is a per-device choice kept in
  `localStorage` (`polyth.haptics`, never synced): *Touch and events*
  (default), *Touch only* or *Off*; an iOS browser is offered the last two
  only. The row is disabled on a device that cannot vibrate (desktop Chromium
  exposes `vibrate()` without a motor, so a browser counts only with a coarse
  primary pointer).
- Touch haptics follow a completed local action: gestures crossing their
  threshold, sheet menus, drops, hold-to-draft, Stop (`tap`), approving (`success`) or
  rejecting (`warning`) a permission request, and copying (`selection`).
- Live events vibrate through `eventHaptic()` from the notification router
  (`notify.ts`), only for the kinds chosen in "Notify about": turn finished
  `success`, turn failed `error`, agent question or permission request
  `warning`, delegated agent finished `selection`, mention or person message
  `tap`. They play only while the page is visible (in the background the push
  notification speaks), never on the device where the person is not active,
  never for a chat's first sighting or a replayed event (the router primes and
  deduplicates), and within 700 ms a later event plays only if it is stronger.
  Connection loss and recovery do not vibrate: a phone resume shows the
  catch-up pill on every unlock and false liveness losses happen.
- Outbound Share uses the platform share sheet for downloaded artifacts.

Receiving arbitrary files/text from another app ("Share into Polyth") is
deferred to Phase 4. A complete implementation needs Android intent ingestion
and an iOS Share Extension with an app-group handoff, target project/session
selection, size limits, and durable pending-item recovery. Wave 4 does not ship
a partial intent handler.

## Notifications

Mobile push is a native-controller flow that turns itself on: the first time
the app has loaded a connected server for an account, it asks the OS for
permission and registers (`autoEnableNativePush`, `apps/web/src/nativePush.ts`).
From then on only the Phone notifications setting changes it; once push has
been on, or the user turned it off there, the app never enables it again for
that server and account. A refused prompt is not repeated: the OS reports
"denied" and the setting shows it as unavailable. Android requests
`POST_NOTIFICATIONS` only on Android 13+; a fresh install remains actionable
until that request has been made. iOS registers APNs only after authorization.

`enable` files the registration natively under a fresh subscription id and
hands the page that id and the device token (iOS: the APNs token and the
build's APNs environment; Android: the FCM token with `platform: "android"`).
The page registers them with its own server (`POST /api/native-push`) over the
same Polyth Link connection it uses for everything else, and re-sends them on
every foreground so a rotated token arrives. The phone never talks to a push
service itself. One token is one app install: registered under another person
or another Link device identity (the phone changed account or re-paired), it
replaces the older registrations of that token and the Live Activity rows of
those identities, so a phone never keeps getting an account's alerts after it
moved on. The same person and device in another Space keeps its own row.
Duplicates a server stored before this rule go when it next starts (the
token's most recently updated owner stays).

A registration belongs to one Space, and the server pushes a Space's notices
only to devices registered in it. The phone shows one Space at a time, so the
page registers the same token in each of the person's other Spaces on that
server too (`X-Polyth-Space`, best effort, after the open Space's own
registration), every time it registers. A chat in a Space the person joined
reaches the phone without that Space ever being opened there, and a Space
joined later is covered from the next return to the foreground. Each Space
checks membership and the device's notification grant itself. Turning push off
on the phone removes the registration from every Space. Spaces joined on
another server are not registered separately: their notices land in the
person's own inbox here (`joinedSpace`).

The server sends through [Polyth's push service](#polyths-push-service)
(`https://push.polyth.app`), which holds the app's APNs key and Firebase
account; a server whose owner placed the app's own APNs key sends iOS pushes
to APNs itself ([Own APNs key](#own-apns-key)). Only the last hop, server →
APNs/FCM → phone, leaves Link: a suspended phone has no connection, and only
APNs/FCM can reach it. Users set up nothing beyond allowing notifications.

Provider data is strictly limited to version, subscription id, notification
UUID, kind, and opaque tag. Receipt validates and displays an OS notification
but never writes navigation state. A user tap persists one bounded trusted
connection/account/notification mapping. It never turns provider data into a
URL or assumes a session/project. Exact foreground mapping suppresses the OS
alert so canonical WebSocket/in-app delivery wins; a different trusted
server/account retains its OS notification.

Where a tap goes depends on the page on screen:

- **The workspace page of the tap's own server** keeps running. The native app
  raises `polythNativePushOpen` on its `window` (the event carries nothing);
  the page claims the id with its account (`claimPendingOpen`), asks its
  server for that inbox row and opens the row's chat where it is. A chat that
  is already the one on screen is brought to the front and not opened again
  (`focusSession`, `apps/web/src/init.ts`); the live subscription keeps its
  transcript current. Native hands out the notification id alone, only to the
  exact active Link proxy of the tap's connection and only for the tap's
  account, and a claim removes nothing: a page of another server can neither
  read nor discard the tap. The page releases the tap when it is done
  (`settlePendingOpen`), so a page that is loaded again in between (its
  process was ended in the background, the connection was rebuilt) claims it
  once more while it boots (`claimNativePushOpenAtBoot`).

  A notice is kept in the inbox of the Space its chat belongs to. When the
  Space open on the phone does not have the row, the page asks the person's
  other Spaces on the server for it, each by name, and a found row moves the
  phone into its Space and onto the chat (`switchSpace`); it is marked read in
  the inbox that holds it. A notice from a Space joined on another server goes
  the way the inbox takes it (`openNotificationRecord`,
  `apps/web/src/notificationTarget.ts`). Boot restoration lands only on a chat
  of the Space it restores; the other Space's chat opens after hydration.

  What a tap opens stands in front (`clearTheWay`,
  `apps/web/src/noticeLanding.ts`): the navigator drawer, the phone's Workspace
  menu and a package window close first, whatever was open when the person left.
  A chat is shown at its newest message even when it is on screen already and
  was scrolled up (`requestTimelineTail`). A notice whose `origin.source` names
  a package that registered `host.sessions.registerNoticeOpener` is handed to
  it: Agents shows the agent's page, at the end of its conversation, instead of
  the run's bare session, which stays the fallback. The same holds for a row of
  the inbox, an in-app card and a browser push.
- **Everything else** (the app was not running, the hub or another server's
  page is on screen) returns to the bundled Connection Hub, which consumes the
  mapping and reconnects that saved server before the authenticated server
  looks up the canonical notification. So does a page that does not claim
  within 3 s; on iOS a page that is loading at that moment gets 8 s more.

Sending every tap through the hub replaced a live page with a reconnect and a
second full page load, to arrive at a chat that was often already open.

A launch that lands with a tap (`?nativePushOpen=<id>`, or a tap claimed while
the page boots) puts that chat's reads first (`apps/web/src/nativePush.ts`,
`bootstrap.tsx`):

1. The foreground reconcile starts as soon as the account is known, beside the
   launch's first reads, and its token upsert and status read go out together
   (`NativePushController.resumeForeground`). The status is read again after
   the upsert only when the server had lost the registration.
2. With the registration confirmed, and never before, the tap's inbox row is
   read (`tappedRecord`). The launch gives it a head start of at most 0.6 s
   (`NATIVE_PUSH_HEAD_START_MS`) before it starts its own reads.
3. The moment the row names the chat, its record and newest window are asked
   for (`preloadSessionOpen`, `init.ts`). They are plain reads kept outside
   the store; the open takes them instead of asking again, and reads afresh
   when one failed or is older than 20 s.
4. While the first screen is being restored, and for 2 s after it, warming
   other chats' tails waits (`holdWarmsForLaunch`); this holds for every
   launch, not only a tapped one.

The order matters because the page has six connections to its server and a
launch queues several dozen reads on them. Asked for after boot restoration,
the tapped chat waited three to four round trips for a connection
([measurements](../agents/performance.md#notification-tap-to-chat)).

The hub hands the id to the workspace in its landing address
(`/?nativePushOpen=<id>`). The page reads it while it loads
(`landedNativePushOpen`, `apps/web/src/nativePushOpen.ts`): boot restoration
rewrites the address to the chat it restored before hydration ends, so a later
read finds nothing and the tap would open whatever the app showed last. With
this device's registration confirmed during the launch, the page asks its
server for that inbox row while the launch loads, and boot restoration lands
on the row's chat instead of the remembered one (`startNativePushOpen`; it
waits at most 1.2 s, and a launch without a tap does not wait). A slower
answer shows the remembered chat first and moves to the tapped one after
hydration. The app has only just reconnected at that point, so a registration
check or inbox read that fails is tried again (after 1, 3 and 6 s) before the
tap is given up; a row the server refuses ends it at once.

The app uses `polyth_activity` for completed/subagent activity and
`polyth_attention` for failed/question/permission events. Existing local and
browser notifications remain the fallback when native push is unavailable or
not successfully claimed. A confirmed registration keeps the page's local
notifications off while the app is in the background too: the page does not
re-read the native status when it leaves the foreground (the native side
reports a page that is not its foreground account as disabled), or a task
ending before the OS suspends the page would be announced by the push and by
a local copy. Inside the native app, Settings shows only the Mobile
push row: browser Web Push can never subscribe from the WebView, so its row is
hidden there. An iOS build without `POLYTH_PUSH_ENVIRONMENT`, an Android build
without `google-services.json`, or a server with neither the push service nor
an own APNs key (`POLYTH_NATIVE_PUSH_RELAY_ORIGIN=off`) reports `unavailable`, and the row says local
alerts still appear while the app is open. The app's Firebase
project is `polyth-a1c10` and the push service holds its FCM key (checked
2026-11-30: health says `android: true` and FCM itself rejects a fake token);
how builds get `google-services.json` is in
[releases](../operations/releases.md#android--google-play). Delivery to a real
phone, signing and device lifecycle behavior remain external-verification work;
the repository tests do not make provider calls.

### Only the device in use

While a person works on one of their devices, only that device alerts them.
Every open page tells the server over `/ws` whether its person is using it
(`presence {clientId, active, idleMs, hidden, signals}`, `apps/web/src/devicePresence.ts`):

- **On screen:** in use while it was touched (pointer, key, wheel, touch) in
  the last 5 minutes. Opening or showing the page counts as a touch.
- **Behind another tab or window** (`hidden: true`): still in use for 15
  minutes after its person left it, if it was in use at that moment. Leaving
  counts as the last touch: the person is most likely at the same device. A
  page that had already gone idle gains nothing by being hidden (a screen
  that locks by itself), and a hidden page sees no touches, so the server
  treats this as a guess (see "Sent on" below).

The page reports when that changes, at most every 15 s while it is touched,
and every minute while in use.

The server (`packages/server/src/devicePresence.ts`, memory only) keeps each
report for 150 s and names, per person and Space, the device touched most
recently. A device is the paired phone's Link endpoint, a browser's
remembered device, or for a loopback page (the desktop app, a browser on the
host) the install id the page keeps in local storage. Only a page allowed to
read notifications counts: a restricted device could otherwise silence the
person's other devices.

While a device is in use:

- native push and browser Web Push go only to that device (an older browser
  subscription that does not name its device counts as another device); a
  test push the person asks for still goes everywhere;
- browser Web Push is also skipped for a subscription whose Polyth window is on
  screen: each window reports `{endpoint, windowId, visible}` to
  `POST /api/push/presence` (visibility change, focus, pagehide with keepalive,
  a 20 s heartbeat while visible), the server keeps up to 8 windows per owned
  subscription in memory for 45 s and sends nothing while one is fresh; unknown
  and foreign endpoints answer alike, and the test push ignores it;
- a phone that is not in use loses its Live Activity at once (the server
  pushes `end` with immediate dismissal, and that phone's page ends it
  locally when open);
- every other open page plays no sound and shows no OS notification for
  task outcomes and messages (`presence/state {activeElsewhere: true}`); the
  inbox row, the bell and in-page cards still reach every device.

**Told once.** An alert the device in use has shown is never repeated on the
person's other devices, whether or not they reacted to it. Shown means one of:

- a push was accepted for that device, or waits there for its own retry (while
  it is in use pushes go nowhere else);
- its page rings for or shows that kind by itself. Each presence report lists
  those kinds (`signals`; `signalledKinds` in `apps/web/src/notify.ts`): the
  ding for completed and failed turns, the page's own OS notification, and the
  cards for people's messages and reminders on screen. A page that sends no
  `signals` (an older one) is taken to show everything.

**Sent on.** An alert that showed nowhere (OS notifications off, a push the
service refused, a question on a silent page) is kept for up to 15 minutes
(`packages/server/src/deferredAlerts.ts`, memory only, the newest 20 per person
and Space) and goes once to the person's other devices when either:

- nobody has been in use for 20 s (the device went idle, was closed, or its
  report ran out; a page reload or a reconnecting socket is back sooner), or
- the device in use is only a hidden page, and 2 minutes have passed since
  both the alert and the person leaving that page.

It stays put for good once the person has given it any attention since:

- they touched Polyth in that Space, on any device (opening or leaving the
  page counts; `touchedSince` in `devicePresence.ts` outlives the page);
- the inbox row was read;
- the question or permission request was answered;
- their read cursor in the chat reached the event the alert reports (the
  closing reply, the failed stop; server-only, never sent to a device).

The same check runs before a phone push the service refused is tried again, so
a retry never repeats what was dealt with meanwhile. The consequence to know:
a person who walks away from a computer that has just shown or rung an alert
is not told again on their phone; the inbox row stays unread.

With no device in use (all idle, or no page open) every device is alerted at
once, as before. A restart forgets presence and what was kept for sending
on; the inbox rows stay. A phone whose app went to the background counts
like any hidden page, for as long as its last report lasts (150 s), and a
device touched later takes over at once.

### Voice cues on the phone

A person's approved voice cues (one short phrase per notification kind, kept
by their server) and their one-off clips (below) are copied into the app, so a push can name one as its sound.
The name is opaque (`NOTIFICATION_SOUND_NAME`, a hash of the WAV). It arrives
as APNs `aps.sound`, or on Android as the `sound` key of a data-only FCM
message. The native side (`PolythPush.getSounds` / `setSounds`) checks each
name, a 2 MiB limit and the RIFF/WAVE header, and writes through a temporary
file.

| | Files | Presented as |
|---|---|---|
| iOS | `Library/Sounds/<name>` in the app container | APNs plays the file by name; the Notification Service Extension keeps the push's sound |
| Android | `filesDir/notification-sounds/<name>`, readable by the system UI through the app's `FileProvider` | one channel per installed cue, `polyth_cue_<20 hex>`; one-shots share `polyth_voice` |

**When they sync** (`apps/web/src/notificationSoundSync.ts`): when the app
opens, on every return to the foreground, after push is turned on, and after a
cue changes in Settings, and only while push is confirmed on for the server on
screen. Only missing clips are downloaded. The phone then keeps exactly that
person's cues: other `polyth-cue-*` files, and on Android their channels, are
deleted. The app holds one set, so after opening another server or account it
holds that one's cues. A change made on another device reaches the phone the
next time the app is in the foreground.

**Android channels.** A cue's channel is named after the notification kind ("Polyth
voice: …"), is high importance for failed, question, permission, mention,
message and reminder and default otherwise, and vibrates. People can change its sound,
importance or blocking in system settings; those choices, not the kind's
`polyth_activity` / `polyth_attention` channel, govern a push with a cue. A
changed phrase is a new clip and so a new channel with default choices; system
settings may count the removed ones as deleted categories. Android does not let
the app raise the importance of an existing channel. The system UI's read
access to a clip ends at reboot and is renewed on each sync and each received
push. Before Android 8 the notification itself carries the sound.

**One-shots (spoken reminders).** A clip prepared for one notice, such as a
scheduled reminder, is listed as `oneShots` by `GET /api/notification-sounds`
until it expires. The sync installs it with the cues (`oneShot: true`); it runs
on the times above and also when the open app receives the server's
`notification-sounds/changed` message. So a clip reaches the phone only if the
app was open, or was opened, between its creation and its push. The phone takes
64 sounds; when there are more, cues and the one-shots that expire first are
kept, and the first sync after a clip leaves the list deletes it. A push of kind
`reminder` is attention, like a question.

- iOS needs nothing further: APNs plays the installed file by name.
- Android gives a one-shot no channel of its own. A push naming an installed
  one-shot is posted on the `polyth_voice` channel ("Polyth voice reminders":
  high importance, no sound, vibration) and the app then plays the file itself
  as notification speech. It plays only with Do Not Disturb off, the ringer in
  normal mode, app notifications on and that channel not lowered below default
  importance or blocked. A failed playback leaves the notification in place.
  Before Android 8 the notification carries the file, like a cue.

In the open app, a live notification with a `sound` plays that clip in place of
the completion ding while the page is visible and its kind is chosen under
"Notify about"; if the clip cannot be loaded or decoded, the ding plays.

**Fallback.** A clip the phone does not have never costs the notification: iOS
plays the default sound for a missing file, and Android posts on the kind's
usual channel, with its usual sound. The system's rules still apply: the Silent switch or mode, Focus
and Do Not Disturb, volume and per-app notification settings can mute a cue.
iOS plays the default sound instead of a custom one longer than 30 seconds.

Device behaviour (playback, channels, the fallback, one-shots and Android's own
playback while the app is closed) is not device-verified; the repository tests
cover the sync logic and pin the native sources.

### Polyth's push service

APNs and FCM deliver only for keys of the team that publishes the app, so the
publisher runs one stateless forwarder for every server
([`packages/push-relay`](../../packages/push-relay/README.md)). A server
sends it `POST /v1/send` with the device token and either an alert (version,
subscription id, notification UUID, kind, opaque tag, and text sealed for the
device) or a Live Activity update (state, counts, times): never a chat's words,
names or ids. It stores nothing, logs only provider/status/latency and limits
each device token and each sender address. Only a server the phone registered
with knows the token. `POLYTH_NATIVE_PUSH_RELAY_ORIGIN` points a server at
another deployment of the same service; `off` turns it off.

A server sends to all of a person's devices at once, or only to the one in
use ([Only the device in use](#only-the-device-in-use)). A send the service
provably never received is tried once more after a second. That covers a
DNS failure, a refused or unreachable connection, a connect timeout, and the
service's own `503`, which it answers before calling any provider. A reset,
a response timeout or any other answer may have reached the phone already,
so the server never repeats those and does not send a second notification.

An alert that still did not arrive, or that the service or provider refused
before delivery (a limit, a missing or rejected APNs/FCM credential), waits
in the server's memory and goes again after 5 s, 15 s, 30 s, 1, 2 and then
every 5 minutes until its [lifetime](native-push-content.md#push-service)
ends. A send that succeeds on the same route sends what waits at once. A
newer alert for the same transition replaces the waiting one, a new
registration of the phone or the person sitting down at another device drops
it, and at most 500 wait (oldest dropped). A
restart forgets them; the inbox row stays either way.

Each change in the service's health is logged once (`[native-push] push
service … is not delivering: …` and later `… delivers again`; `own APNs key
…` for [Own APNs key](#own-apns-key)). The log line names the cause, for
example a network code or a missing APNs/FCM credential, and never a token or
payload.

Settings → Notifications shows **Delivery to phones** once the person has a
registered phone, on the computer as well as on the phone
(`GET /api/native-push/delivery`, any signed-in principal, own account only).
It is what the server last saw for each route and platform the person's
phones use: real sends, plus the service's `GET /v1/health`, checked when the
page asks and the last observation is older than a minute. That answer says
whether the service is reachable and holds an APNs key / Firebase account; a
key Apple or Google rejected shows only after a send. The row names the
problem (unreachable, rate-limited, no usable key, key rejected) and how many
alerts wait. A server with neither route reports `route: "none"`.

### Own APNs key

The team that owns the app's bundle id (`com.polyth.mobile`) may also place
its APNs key on a server, which then sends iOS pushes to APNs itself instead
of through the push service. The server reads two files from its data
directory and re-reads them when they change (no restart):

- `<dataDir>/native-push/apns.json`: `{"teamId": "<10 chars>", "keyId":
  "<10 chars>"}`, optionally `"topic"` (default `com.polyth.mobile`);
- `<dataDir>/native-push/apns.p8` (mode 0600): the key from Apple Developer →
  Keys → Apple Push Notifications service (APNs). A copy flattened onto one
  line by a form field is accepted.

One key serves both APNs environments: development builds register as
`sandbox`, TestFlight and App Store builds as `production`. An unusable pair
is logged without its contents. The push service reads the same two files.

## Live Activity (Dynamic Island)

On iOS 16.2+ the app shows one Live Activity — in the Dynamic Island and on the
Lock Screen — for a chat that is working: the open one first, then the most
recent. It shows nothing else. A question, an approval, a finished or a failed
turn reaches the phone as a [notification](#notifications), which carries the
words and stays in Notification Centre; the activity ends at that moment, with
no card left behind, so one event is never shown twice on the Lock Screen (it
used to be: the notification and a "Reply needed" or "Done" card). The other
way round, a turn whose chat is working again within two seconds sends no
"finished" alert beside a Working activity, and a fork's turns are announced on
the fork itself, not as "delegated agent finished" on the chat it came from
(both seen together on a device, 2026-12-08; see the push notifier in
[architecture](../dev/architecture.md)). Child (subagent/workflow) chats never
compete with their parent. The pure projection lives in
`apps/web/src/liveActivity.ts`, the host wiring in
`apps/web/src/nativeLiveActivity.ts` (installed after hydration), the bridge in
`apps/mobile/src/nativeLiveActivity.ts`, and the native side in
`App/PolythLiveActivityPlugin.swift` + the `PolythLiveActivity` widget
extension (shared `PolythActivityAttributes.swift`).

- **Content.** Localized status word, chat title, the current task and task
  progress (only for the active chat, whose events the page actually streams),
  and a line counting the other waiting and working chats: a chat that waits
  for a person is a number there, never the card itself. Working shows a system-drawn elapsed timer from the
  projection's turn start, so time passing never crosses the bridge. Chat text
  is `privacySensitive`, so iOS may redact it on a locked device.
- **Look.** iOS adds no app icon to a Live Activity, so the widget draws
  Polyth's mark itself: `PolythMark`, a SwiftUI `Shape` simplified from the app
  icon (a bold hexagonal ribbon whose tail crosses the right strand), filled
  with the app icon's gradient. The mark leads the compact island, the expanded
  island and the Lock Screen; the state glyph (approval, question, failed,
  done; none while working) sits beside the status word, or on the compact
  island's right in place of the timer. The minimal presentation is the mark
  alone in the state's colour (the gradient while working). Android's
  monochrome `ic_stat_polyth` is a separate, older glyph.
- **Freshness.** Local updates are throttled to one per second and sent only
  when the snapshot changes. The page's socket closes the moment it hides, so
  without push (below) nothing can tell the activity that a turn ended or a
  question was answered elsewhere while the phone is locked. Every update
  therefore carries a stale date two minutes (`LIVE_ACTIVITY_TRUST_MS`) after
  the server last confirmed
  the store current — the sync receipts for both the open chat and the list
  (`getSyncFreshness`). While they hold, a 30-second heartbeat moves the date
  on, so a long quiet turn never goes stale under an open app; once they stop
  (page hidden, link lost) the date stays put and iOS marks the activity stale:
  dimmed, "Open Polyth to update", and no running timer (a ticking clock would
  claim the work goes on). A snapshot never confirmed is stale at once. Native
  caps the date at 15 minutes and uses that cap for a page that sends none.
  The rows are the ones the navigator shows (`overlaySessionProjection`), and on
  reconnect the socket re-reads every row the client still shows as working or
  waiting (`refreshSessionIds`, see the [architecture](../dev/architecture.md)
  subscribe contract), so a chat that ended in another project while the phone
  slept no longer keeps the activity on "Working".
  When no chat is working any more the page ends the activity without a final
  snapshot, so native dismisses it at once. The first evaluation after a page
  load always reaches native, so an activity left by a previous process or
  server is replaced or ended. (Native still accepts a final snapshot and
  keeps one card for it; no current page sends one.)
- **Push while suspended.** The server keeps the activity current while the
  app is suspended, over the same path as alerts: the phone talks only to its
  own server over Polyth Link, and the server sends through
  [Polyth's push service](#polyths-push-service) (or its [own key](#own-apns-key)). A Live
  Activity push cannot be decrypted on the device (no service-extension step),
  so **no words leave the server**: a push carries only the state, the work's
  start, and how many other chats wait or work. The widget draws the words
  from the copy the App keeps in a Keychain group it shares with the widget
  (`PolythLiveActivityStore`, `com.polyth.mobile.live-activity`): the last
  snapshot the page showed, plus the page's status word per state and count
  lines pre-rendered for 1–99 (plural forms stay the page's job). The question
  or task line and progress are drawn only while the pushed state equals the
  one they were written for. When that copy cannot be read the widget uses
  its own (`keepOwn`/`readOwn`, in the widget's container): it saves the
  title, lines and status word of every full update the page sent, and a
  state whose word it has never seen gets a plain English one. Before this a
  push on such a phone drew only the state glyph over the word "Polyth"
  (reported on a device 2026-11-16; why the shared copy was unreadable there
  is not established). The flow:
  1. `setContext` (before the first update) gives native the account and the
     texts; the activity is then requested with `pushType: .token`. An
     activity another connection/account started is ended first, so a server
     the page no longer talks to cannot push into the island.
  2. Native reports each push token as a `pushToken` event; the page
     registers it (`POST /api/native-push/live-activity
     {providerToken, environment}`) when `GET` says the server can send.
  3. The page then sends `PUT …/live-activity` with `{sessionId, others,
     shown}` whenever the shown chat, the chats its line counts (at most 20)
     or the shown state change, and `DELETE` when the activity ends.
  4. The server (`packages/server/src/nativePush.ts`) re-evaluates those chats
     about 1.5 s after any of their events or row changes, as the person sees
     them (same Space, visible project, readable row; `liveActivityState`
     mirrors `resolveSessionStatus`), and pushes a change at APNs priority 10
     (`ApnsProvider.deliverActivity` from `@polyth/push-relay`, in process).
     Unchanged live content is re-sent every 4 minutes at priority 5, so an
     accepted track earns the page a 10-minute stale date
     (`LIVE_ACTIVITY_PUSH_TRUST_MS`) instead of two. When the shown chat is no
     longer working (it asks, finished, failed, vanished or became
     unreadable) the server sends `end` with immediate dismissal, whatever
     the counted chats do, and so it does for every island while the person
     uses another device
     ([Only the device in use](#only-the-device-in-use); re-evaluated as soon
     as that changes). Tracking survives a server restart and lapses after 8
     hours (iOS ends the activity then); a token APNs retires is dropped.
  A push cannot switch the island to another chat (that needs its title), so
  after the shown chat stops there is no island until the app is opened, even
  while another chat works; a question from another chat moves only the count,
  and an alert announces it.
- **Trust.** Only the bundled shell or the page on the current Link proxy may
  drive the plugin (same gate as the push semantic reader). Native re-validates
  state, session id and bounds every string.
- **Tap.** The activity opens `polyth://live-activity/<sessionId>`. That is not
  a general deep link (`mobileDeepLinkPath` ignores it, so the hub never reloads
  into a server picker): the page opens the chat only when its own store knows
  that id; otherwise the app just comes to the foreground.
- **Build.** The extension target is added at build time by
  `apps/mobile/scripts/configure-ios-live-activity.mjs` (run from `native:ios`
  after the Notification Service patch; the two compose in either order).
  `POLYTH_IOS_LIVE_ACTIVITY=0` builds without it and the plugin then reports
  unsupported. Signed builds fetch `com.polyth.mobile.LiveActivity` signing
  files best effort; `scripts/ci/remote-build.mjs` drops the newest extension
  and retries when signing or the archive fails, so TestFlight never breaks
  over it. The person can turn Live Activities off in iOS Settings → Polyth.
- **Evidence.** Projection, payload bounds, publisher ordering and stale-date
  anchoring, the reconnect re-read, the Xcode project patch, the APNs
  `liveactivity` request shape, the key loader and the server's
  registration/track/push cycle are unit-tested; the Swift stale-date, timer,
  push-token, owner and widget store changes are checked as source text only.
  The Swift sources were not compiled here (no Xcode on Linux), and push is
  device-verified only once a server holds a key.

## Apple Watch app

Polyth for iPhone carries a watchOS app (`PolythWatch`, watchOS 10+, SwiftUI,
bundle id `com.polyth.mobile.watchkitapp`) with watch face widgets
(`PolythWatchWidgets`, `….watchkitapp.widgets`). It is a client of its own and
works without the iPhone: what waits for the person with the answers on the
card, the day with the coach, the agents and their reports, the chats, and a
microphone on every page.

- **Two ways to the server.** watchOS allows neither the link's QUIC transport,
  a WebSocket, nor a device identity on the watch.
  - *Directly.* The watch calls the server's public HTTPS origin
    (`POLYTH_PUBLIC_ORIGIN`) with `URLSession` and a companion token, over
    Wi-Fi, cellular or the iPhone's own network. It gets origin and token in
    one of two ways ([Polyth Link](../architecture/polyth-link.md#canonical-api)):
    the paired iPhone hands them over, or the person connects the watch with a
    one-time code from Settings → Polyth Link → Apple Watch and no iPhone takes
    part. A code connection goes first and never falls back to the iPhone; it
    ends on the watch, on the Link page, or when the server refuses it.
  - *Through the iPhone.* Without a public origin, before the first token, or
    while the direct way does not answer, a request goes over
    WatchConnectivity to `App/PolythWatchBridge.swift`, which answers through
    `PolythLinkRuntime` as the paired device it already is. The bridge relays
    only `GET`/`POST` under `/api/watch/` and the notification read below.
    A message and a new chat carry a key made on the watch, so one sent again
    the other way lands once.
  - *Between the two* (`WatchLink.reach`). Only Polyth's own words count as an
    answer: JSON, and a refusal that names itself (`WatchAnswer.fromServer`). A
    page of a tunnel, proxy or firewall is no answer. A page that has waited 3 s
    for the direct way is asked of a reachable iPhone as well, and the first
    answer counts. After a silence the iPhone goes first for 45 s, twice as long
    with each further silence and at most 10 min; when it cannot help, the
    direct way has its turn after all. The iPhone replies within 20 s, so a
    server that is gone is not taken for an iPhone that is.
- **How the route gets there.** The iPhone does not wait to be asked: when the
  watch app is installed, a server is connected or changed, the app comes to
  the front or the watch comes near, it asks the server for a token and queues
  `op: "route"` with `transferUserInfo`, which arrives even if the watch is out
  of reach at that moment; failures are tried again after 5, 15, 45 and 120 s.
  Both sides keep each other informed by application context without secrets:
  the phone says which server it uses (an opaque key), whether that server has
  no public origin (`relayOnly`) and the language Polyth speaks; the watch says
  for which server it holds a route and whether that route was refused. The
  watch asks too (`op: "direct"`, or `direct-wanted` when the phone is away),
  also when its route is silent while the iPhone's way works, once an hour at
  most: the server may have a new address. Only a server that answers 403 or
  404, or names no origin, is `relayOnly`; one in trouble is asked again.
  It waits for the iPhone to become reachable (up to 4 s after launch or a
  raised wrist) and listens for that change instead of reading
  `isReachable` once, and it shows "Connecting…" for the first 6 s.
  The route lives in the watch's Keychain under a group shared with its widgets
  (`PolythWatchShared/WatchVault.swift`).
- **Staying current.** On the direct way a page asks with the `tag` of what it
  shows and lets the server hold the request up to 20 s until something
  changes; through the iPhone, or with an older server, it asks every few
  seconds. The last overview is kept on the watch, so the next launch shows it
  at once, marked with its time when no answer comes.
- **Server side.** `@polyth/watch` (`packages/watch`) serves `/api/watch/*`.
  `?v=2` selects the shapes of the current app; without it an older app gets
  the first ones. Each route asks for the capability of the core route that
  does the same, `watch.agents` for agents and `watch.coach` for the coach, so
  a narrowed device can do no more through the watch than through the phone.
  Agents and the coach answer through their packages' companion services
  (`agents.companion`, the coach's counterpart) and are absent from the answer
  where the package is off. An answer arrives as blocks a wrist can draw
  (`blocks.ts`); a chart, diagram, picture or page is named, not drawn.
  Answers stay under 48 KiB because an interactive WatchConnectivity message is
  small. A server without the package answers 404 and the watch says the server
  needs an update.
- **Answering.** `packages/watch/src/requests.ts` decides once what may be
  allowed from the wrist, for the page that shows a request and the route that
  takes the answer. An ordinary request takes one tap. A high-risk or manual
  one opens in full, asks a second time and carries proof of what was shown
  (`seen`). Something that goes out in the person's name, a request that can't
  be allowed just once, one too long to show whole, and a secret are answered
  on the iPhone or a computer; denying is always possible. Questions take
  options, several picks and own words, checked like the web form's.
- **Voice.** One tap on the microphone listens, a tap anywhere (or Double Tap
  on watchOS 11) ends it. The watch records at most 55 s of 16 kHz mono PCM;
  the server writes it down with the dictation engine of Settings → Voice. The
  text is shown before it goes out and can be added to or changed; a recording
  whose upload failed is kept for another try. The `audio` background mode lets
  a recording and an answer read aloud go on when the wrist goes down. In the
  watch app's settings words can go out at once, a recording can end after a
  pause, and the answer to spoken words can be read aloud. Without a dictation
  engine the microphone opens the watch's own text input.
- **Sending.** `Outbox.swift` keeps words the server does not have yet on the
  watch, also after the app was closed, and sends them in order when a way
  opens. One not delivered within an hour waits for the person's decision.
- **Language.** The app speaks the twelve languages of Polyth: the person's
  choice in the watch app, else the language chosen in Polyth on the iPhone,
  else the watch's. Every text goes through `tr("…")` and
  `PolythWatchShared/Localizable.xcstrings`;
  `apps/mobile/test/watchWords.test.ts` holds the catalog against the sources.
- **Notifications.** Polyth's notifications already reach the watch through
  the iPhone, with the text the Notification Service extension opened. A tap
  opens the chat, or for an agent's notification the agent at its newest
  report: the payload carries only the opaque `notificationId`, which the
  server resolves from the person's own inbox (`GET /api/notifications/<id>`,
  the one core route the bridge relays and a companion token reaches besides
  `/api/watch/*`). No push is sent to the watch itself, so nothing arrives
  twice; a watch whose iPhone is off gets no notifications, its widgets still
  refresh.
- **Watch face and Siri.** `GlanceWidget` (circular, corner, rectangular,
  inline) shows how much waits, else the day with the coach; it looks at the
  server itself every 15 to 30 minutes over the shared route and shows the
  app's last glance otherwise. `TalkWidget` opens the app listening. Settings,
  On the watch face draws both with current data and says how to add them. App
  Shortcuts: talk to Polyth, new chat, what is waiting (answered by voice
  without opening the app).
- **Build.** `apps/mobile/scripts/configure-ios-watch.mjs` and
  `configure-ios-watch-widgets.mjs` add both targets at build time (run from
  `native:ios` after the Live Activity patch). They compile every Swift file
  and string catalog of `ios/App/PolythWatch/`, `PolythWatchWidgets/` and
  `PolythWatchShared/` (compiled into both), embed the app in `Watch/`, and add
  `PolythWatchBridge.swift` to the iOS app. Both bundles carry
  `PolythWatchShared/PrivacyInfo.xcprivacy`: a new use of an API that needs a
  reason (`iosWatch.test.ts` knows them) has to be named there.
  `POLYTH_IOS_WATCH=0` builds without
  all of it, `POLYTH_IOS_WATCH_WIDGETS=0` without the widgets. In
  `scripts/ci/remote-build.mjs` they are the last entries of `IOS_EXTENSIONS`,
  widgets last: their signing files are fetched best effort and the last one is
  dropped first when the archive fails, so a watch-side compile error cannot
  break TestFlight.
- **Screenshots without a watch.** A debug build started with
  `-PolythDemo <screen>` (`<screen>-end` for the lower end of its page) shows
  invented data through the real models (`WatchDemo.swift`). The
  `watch_simulator` input of `build-apps.yml` builds the watch app for the
  simulator and runs `apps/mobile/scripts/watch-screenshots.sh` over every
  screen: in Ukrainian on a large and a small Series watch and an Ultra, and on
  the large one also in English and in Arabic (right to left).
- **Limits.** A server without a public HTTPS origin is reached only through
  the iPhone. The watch shows the person's default Space of one server at a
  time. Siri phrases are English only.
- **Evidence.** Tested: the server's routes, the code connection (also live on
  an isolated server), the Link page, the build scripts and the catalogs. The
  client's logic (`WatchLink`, `Outbox`, the page models) ran on Linux against
  the real routes, with and without an iPhone. The `watch_simulator` job built
  the app and the widgets with Xcode 27.1 and drew every page with the demo's
  data. Source-inspected only, a watch has to confirm them: WatchConnectivity
  on both sides (the bridge in the iPhone app was checked only against
  stand-ins for Apple's frameworks), the shared Keychain group, recording,
  reading aloud, the widgets on a watch face and the App Shortcuts.

## Permissions

Declared permissions are pinned by `apps/mobile/test/nativePermissions.test.ts`.
Every prompt follows an explicit user action.

| Resource | Android | iOS | Used by |
| --- | --- | --- | --- |
| Camera | `CAMERA`, hardware optional | `NSCameraUsageDescription` | Pairing QR: iOS native scanner and WebView fallback. Android's Google code scanner needs no camera permission; `CAMERA` serves only the WebView fallback |
| Microphone | `RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS`, hardware optional | `NSMicrophoneUsageDescription` | Dictation and voice mode (WebView `getUserMedia`) |
| Local network | `CHANGE_WIFI_MULTICAST_STATE` | `NSLocalNetworkUsageDescription`, `NSBonjourServices` `_polyth._udp` | Nearby server discovery |
| Notifications | `POST_NOTIFICATIONS` (Android 13+) | runtime authorization, `aps-environment` | Mobile push: asked after the first connection, then the Phone notifications setting |

Capacitor's Android `BridgeWebChromeClient` requests `MODIFY_AUDIO_SETTINGS`
together with `RECORD_AUDIO` for every WebView audio capture and denies the
request unless both are granted. An undeclared permission is never granted, so
removing it silently breaks the microphone on Android. Merged plugin manifests
add `VIBRATE` (haptics) and `WAKE_LOCK`, `RECEIVE_BOOT_COMPLETED` and
`SCHEDULE_EXACT_ALARM` (local notifications). There is no storage,
photo-library, location or contacts permission: files come through the scoped
system document picker.

## Old and weak Android phones

The app runs on Android 7 and newer (`minSdkVersion` 24), drawn by the system
WebView: Chrome itself on Android 7–9, the Android System WebView app on 10
and newer. An unupdated phone may carry an engine older than the styles need
(Chromium 111). The shell detects that by feature tests, keeps the page
legible and offers the update in Google Play (`apps/web/src/legacyEngine.ts`;
"Later" stays quiet until the engine version changes). Google Play still
ships Chrome 119 to Android 7, so the update always exists there.

Weak hardware (Android 9 and older, under 4 GB of memory or four cores or
fewer) gets Light effects by default: no backdrop blur, denser tints
(`apps/web/src/deviceTier.ts`). Settings → Appearance overrides it per device.
Both are described in `docs/dev/styles.md` next to the glass material rules.

## Platform identity

Both native projects use:

- app id `com.polyth.mobile`;
- display name `Polyth`;
- Polyth generated icons and a launch screen (the 112 pt/dp mark on brand
  night, see "Launch and reveal"); and
- platform data markers (`ios` or `android`) available to the shared shell.

The projects do not retain Capacitor's default app name, package id, icon, or
splash artwork.
