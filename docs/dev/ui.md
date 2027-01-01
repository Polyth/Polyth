# Polyth UI extension architecture

Authoritative guide for **where web UI code belongs and how it gets into the
running app**. Read this before adding or changing any feature web UI; read
`components.md` before creating or modifying a component, `widgets.md` before
adding a widget, and `styles.md` before touching CSS.

The rule in one sentence: **the host (`apps/web`) owns the shell and the
shared primitives; feature UI lives in its package and registers through
`@polyth/web-sdk`.** If you are about to edit `apps/web` to expose a feature,
you are almost certainly on the wrong path — re-read this document.

## 1. Core host vs package UI

`apps/web` owns:

- the application shell (`App.tsx`, `Main.tsx`, `Sidebar`, `Header`,
  `ContextRail`, `Timeline`, `Composer`, dialogs/overlays);
- the extension registries (`slots.ts`, `widgets/catalog.ts`, `surfaces.ts`,
  `capabilities.ts`, `settings/registry.ts`,
  `packages/reducers.ts`, `packages/projectContext.ts`) and their hosts (`components/slots/SlotHost.ts`,
  `components/workspace/WorkspaceHost.ts`, `components/ContextRail.tsx`,
  `widgets/WidgetCanvas.tsx`);
- shared UI primitives (`components/ui/*`, `components/a11y/*`,
  `components/EmptyState.tsx`, `components/CopyButton.tsx`, …);
- canonical tokens and core CSS (`tokens.css`, `theme.ts`, `styles.css`);
- host-level behavior (navigation, routing, sync, mobile shell, auth).

Feature packages own:

- their feature UI components and views (`packages/<feature>/widgets/`);
- their package CSS (`packages/<feature>/widgets/styles.css`). That
  stylesheet is attached only while the package is active. A package component
  the shell imports directly (e.g. `@polyth/models/model-picker`) must import its
  own stylesheet from the component module so it ships in the shell's
  `main.css`; name it `*styles.css` so the UI font-scale transform applies;
- their registrations (settings pages, surfaces, widgets, capabilities, slot
  contributions) — declared in `packages/<feature>/widgets/index.tsx`.

`@polyth/web-sdk` is **the supported feature/package UI integration seam**.
It is a bounded host handle: feature packages receive a `WebPackageHost` and
never import the host's internal registries to register themselves. The
`WebPackageHost` type and every registration shape are defined in
`packages/web-sdk/src/index.ts` — that file is the public API contract for
package UI, and the host implementation that backs it is
`apps/web/src/packages/webHost.ts`.

Feature packages **must not** patch host internals to expose their UI: no
edits to `App.tsx`, `Main.tsx`, host registries, or the host's built-in
contribution files. A feature's UI is "integrated" only when it is registered
through the web-sdk seam (see §3).

## 2. How a package's UI reaches the running app

1. The package declares `"polyth": { "webEntry": "./widgets/index.tsx" }` in
   its `package.json` (enforced by `apps/web/test/packageContainment.test.ts`).
2. The build (`npm run build`, `apps/web/buildPackages.ts` +
   `apps/web/webPackages.ts`) bundles that entry into
   `packages/<id>/dist/web/entry.js` (+ CSS) and the shell publishes
   `/packages-manifest.json` listing every package entry.
3. At boot, `apps/web/src/packages/webEntries.ts` loads `/packages-manifest.json`
   as catalog metadata only. `apps/web/src/packages/registry.ts`
   (`bootPackages()`) then fetches `/api/packages` and **activates only enabled
   packages**: attach CSS, import the module, create an activation scope, invoke
   the factory and installer. Disabled packages are not imported, styled, or
   executed. Disable disposes the activation scope, package cleanup, and that
   activation's styles.
4. The installer runs its registrations and **must return a dispose function**;
   registry.ts calls it when the package is disabled or unloaded.
5. A failed catalog boot or package activation is not final. A page can load
   while the server rewrites its web build, or over a flaky phone link, and a
   missing package (the approval card, for one) would otherwise stay absent
   until a manual reload while server-side status keeps reporting the wait.
   registry.ts retries failed work with backoff (1 s, 3 s, 10 s, 30 s, then
   every 60 s), and at once on `visibilitychange` to visible, `pageshow` and
   `online`; a hidden page waits for the foreground. A retried entry is
   imported as `entry.js?retry=<generation>` because the browser memoises a
   failed module URL.

Each package web entry is a separate esbuild bundle. Imports of the
documented generic shell modules (see §10) are externalized to the shell
bundle, so package code shares the shell's stateful stores, registries, and
helpers instead of cloning them.

### Frontend build freshness

Every completed web build writes `/build-id.json` and compiles the same build
id into the shell. `apps/web/src/buildFreshness.ts` checks that id only after
a real hidden/pagehide → visible/pageshow resume; cold boot and ordinary focus
changes never trigger a freshness reload. A stale standalone PWA navigates once
toward the current build generation so iOS cannot keep using a frozen
pre-rebuild shell with freshly rebuilt package assets. The check uses
`cache: "no-store"`; the service worker does not own application asset
caching.

Reloading is not enough on its own. esbuild emits `/main.js`, `/main.css`,
the importmap-ed `/shared/react*.js`, the `/shell-api/*` modules and package
`/packages/<id>/entry.{js,css}` without a content hash. Only `index.html` is
guaranteed to be revalidated by an intermediary: a reverse proxy that rewrites
asset `expires` (an openresty front end in one deployment sent a
fixed-time-of-day `expires`, observed as `max-age` ≈8–15h, on every
`.js`/`.css`, overriding the server's `no-store`/`no-cache`) pins the previous stylesheet and bundle, so a reloaded
shell boots old CSS while live API data looks current. A stale `/shell-api/*`
module is worse: it links packages to the previous build's chunk, so packages
read a second, empty store beside the shell's (no projects, no active project).
`versionUnhashedShellUrls` in `apps/web/buildConfig.ts` therefore appends
`?b=<build id>` to the shell URLs and adds every `/shell-api/*` and package
entry module to the import map with the same query when `build.ts` emits
`dist/index.html`; `packages-manifest.json` carries versioned package
stylesheets. Content-hashed chunks remain immutable within a build. Shell and shared chunk
paths also include a digest of the build id, because the public OpenResty proxy
has returned persistent 504 responses for otherwise unchanged chunk URLs;
a new release must not reuse those failed cache keys. The proxy owner should
purge the affected keys and prevent 5xx responses from being cached. Covered by
`apps/web/test/buildFreshness.test.ts`.

A rebuild replaces `dist`, so the previous `chunks/g-<digest>/` generation is
gone. Eagerly loaded assets survive in the immutable HTTP cache, but a tab that
was never suspended keeps running the old shell and 404s the first time it
lazily imports a chunk it had not fetched before (the model-details panel is
the common one). `recoverFromChunkLoadFailure` in
`apps/web/src/buildFreshness.ts`, called from
`ViewErrorBoundary.componentDidCatch`, recognizes the engine's dynamic-import
failure message, fetches `/build-id.json`, and navigates once to the server's
current generation; the same "already targeting this build" guard that bounds
the resume watcher prevents a reload loop. A chunk failure under the current
build is a genuine error and still renders the boundary.

The generated shell preloads the importmap-ed React modules and the static
imports needed by `main.js`. The bootstrap graph loads when `main.js` enters
the app; preloading its entire closure created a burst of roughly 100 asset
requests before the first render.

The watcher is explicitly controllable. Runtime code may call
`setBuildFreshnessEnabled(false)` / `setBuildFreshnessEnabled(true)`; turning
it off immediately cancels pending retries and suppresses any in-flight reload.
For deployments that never want automatic freshness navigation, build with
`POLYTH_WEB_BUILD_FRESHNESS=0` (also accepts `false`, `off`, or
`disabled`). Production builds remain enabled by default. The development
supervisor defaults its rebuilds to freshness disabled because every watch
rebuild creates a new generation; set `POLYTH_WEB_BUILD_FRESHNESS=1` on the
supervisor process to opt back in.

### Package web entry skeleton (current API)

```tsx
// packages/<feature>/widgets/index.tsx
import "./styles.css";                       // bundled with the entry; applied only while the package is active
import { defineWebPackage } from "@polyth/web-sdk";
import MyView from "./MyView.tsx";

export default defineWebPackage((host) => () => {
  const off = [
    host.settings.registerPage({ id: "myfeature",
      label: "My Feature", group: "Workspace", icon: "◈", order: 50,
      component: MyView }),
    host.capabilities.register({ id: "myfeature", label: "My feature",
      plainDescription: "One-line description for search.",
      keywords: ["my", "feature"], standardTier: "more", standardRank: 20,
      // Where the launcher starts per project kind; unlisted kinds: More.
      // `personal` (a person's Personal project) is opt-in and kept short:
      // only everyday tools a non-technical person needs ask for it.
      defaultRails: { engineering: "right" },
      open: () => host.navigation.openSettingsPage("myfeature"),
      available: () => true }),
    host.projectContext.register({
      id: "myfeature.context",
      getSnapshot: (projectId) => ({
        title: "My feature",
        items: [{ label: "Project", value: projectId }],
        recommendedWidgetIds: ["myfeature.board"],
      }),
    }),
  ];
  // Host-owned contributions are also tracked by the activation scope, so a
  // forgotten unregister still disappears on disable. Still return cleanup
  // for timers, subscriptions, and non-host resources.
  return () => off.toReversed().forEach((dispose) => dispose());
});
```

Note the shape: `defineWebPackage(entry)` where `entry(host)` returns an
**installer function** (the outer `() => { ... }`); the installer itself
returns the dispose function. Every `host.*.register*` call returns an
`Unregister`. Unregister order matters for dependencies (dispose
registrations in reverse order), and `combineUnregister` in
`apps/web/src/packages/settingsPage.ts` is the host's reference
implementation of the same pattern.

A package that owns durable display preferences registers one adapter per
stable preference id:

```ts
const off = host.preferences.register("acme.display", {
  read: getDisplayPrefs,
  write: replaceDisplayPrefs,
  subscribe,
});
```

The host owns the JSON mirror, account scoping, debounce, reconnect hydration,
and WS fan-out; the package owns parsing and its local subscription. Do not put
secrets, drafts, last-open windows/sessions, recent-item history, or project/Space
identifiers in this account-scoped registry. Those navigation choices stay on
the device; project data stays with its owning project.

## 3. Decision table: which mechanism

| Need | Correct mechanism |
|---|---|
| Package settings page | `host.settings.registerPage(...)` (web-sdk) |
| Searchable rows inside any settings page | `host.settings.registerItems(...)` or `settingsItems` on the page |
| Small UI at an existing injection point (message actions, header, composer, timeline…) | `host.slots.register({ slot: <existing UiSlot>, … })` |
| Package home/window (dynamic, pinned, or fullscreen) | `host.surfaces.register(...)` with required system presentation metadata |
| User-placeable dashboard block | widget — `host.widgets.register` / `host.widgets.registerPlugin(...)` (see `widgets.md`) |
| Discoverable "open this feature" navigation entry | `host.capabilities.register(...)` |
| Widget Library ranking / recommended widgets | `WidgetDefinition.recommended` plus `host.projectContext` `recommendedWidgetIds` for the active project (never identity, never a firewall) |
| Live per-project package context | `host.projectContext.register` — a sync snapshot of package-owned state; core aggregates, packages persist |
| Client-side handling of a package event type | `host.reducers.register(eventType, reducer)` |
| Interactive rendering of a fenced block in Markdown (chat answers, file preview) | `host.markdown.registerFence(...)` (§4.11) |
| Shared app-wide visual primitive (button, dialog, menu…) | host core UI (`apps/web/src/components/ui/` + `styles.css`) |
| Feature-specific reusable component | package-owned component in `packages/<feature>/widgets/` |
| New global extension seam (a slot that doesn't exist) | host/web-sdk change (§5) — not a per-feature decision |
| REST endpoint | feature `RouteHandler` via `polyth.serverEntry` (see `README.md`) |
| Model-visible durable state | session event (append before display) |
| Durable account UI preference | `host.preferences.register(...)` (or the core settings registry) + the server-backed client settings blob; localStorage is only the synchronous/offline cache |
| Project presentation preference | Widget layout, mobile Workspace panel layout, capability order, and whether the project offers Canvas are cached under the project key, mirrored through `/api/projects/:id/settings`, and broadcast over WS |
| Device navigation or recovery state | `localStorage`/sessionStorage only for active route/session/profile, Chat/Canvas mode, open windows/tabs, Files/Git/Terminal selections, drafts, recent-item history, auth/account recovery, scroll/pending interaction, the workspace Edit toggle, and per-device terminal touch input (pinch size, extra keys, bell vibration; [terminal.md](terminal.md#preferences)) |
| Shared server setting (other devices must see it) | server/package settings persistence + route |

One appearance-specific exception to the "durable account UI preference" row:
the Appearance settings page's **Sync appearance with server** toggle
(`settingsSync.ts`, device-local key `polyth.appearanceSync.v1`, default ON).
ON preserves the account-owned behavior above. OFF keeps this device's own
look: the sync boundary neither applies remote appearance changes nor pushes
this device's, while every other setting keeps syncing. The appearance fields
are enumerated once as `APPEARANCE_PRODUCT_KEYS` / `APPEARANCE_UI_KEYS` /
`APPEARANCE_PREFERENCE_IDS` in `settingsSync.ts` and derive from the Appearance
page's own controls (theme, appearance mode, style, accent, density, text and
rail sizes, rounding, glass, hide-borders, shell look/layout, wallpaper preset
and custom themes). Turning OFF freezes the current look; turning ON adopts the
server's look (not the frozen local one) with no flicker and no push of the
frozen look. While OFF, the pushed blob carries the server's appearance — never
the local one — so a server that ignores the flag neither loses its account
appearance nor receives this device's. The flag itself never reaches the blob.
The phone app's shell origin storage starts empty on every launch, so OFF is
also kept in the app-owned client store (`appearance-sync-v1`, per connection
and account) and read back by `restoreRememberedLook` before sync starts;
without it a restart turned sync back ON and took the other device's look.
The toggle only exists where this window is a client of another Polyth
(`onServerHostSurface` is false in `desktopBridge.ts`): a browser, native mobile,
or a desktop window showing a remote or Link server. The desktop shell that runs
this computer's own server is that server's own client — one app, not two sides
— so the row and its search hit are not rendered there, and the stored flag
counts as ON so an "off" saved before the row was hidden cannot freeze that
window with no switch left. An unplaceable surface (`null`: a dropped Link
address, a redirect, an IPC failure) is treated as a client and keeps the row.

When two mechanisms look plausible, prefer the one with the smallest blast
radius: slot contribution over surface, surface over workspace surface,
settings page over new overlay. A widget is for user-configurable content;
if the content is not user-placeable/duplicatable, it is not a widget.

### Composer draft contributions

The composer Add menu uses the shared anchored `Popover` for Quiet Glass,
viewport bounds and its single vertical scroll area. Its content fills the
measured width without another material or fixed-width scroll container. Every
outcome appears exactly once. Attach sources are one row of equal tiles —
**Camera** (touch devices only: `capture="environment"`, the platform capture
sheet in browsers and the native shell), **Photos** (`accept="image/*"`; native
`FilePicker.pickImages`, transcoded so iOS HEIC arrives as JPEG) and **Files** —
with one quiet note under them: the `_inbox` destination (or "open a project
first" when there is none). The tiles are never disabled by what the agent can
read or reach: an upload always lands in `_inbox`, and any other format is
delivered, by path when the engine cannot take its content (named as kept in
the Polyth workspace when the agent's host cannot reach it). A pending link is
plain text and never shows an incompatibility note.
Dragging files: while they are anywhere over the window the composer card
firms its contour (`is-drop-ready`, an accent border and `--focus-wash`
outline, so each style recipe keeps its own rim); over the card an opaque
accent sheet with the dashed drop-target edge, an upload mark and "Drop to
attach · Any format · up to 50 files" fades in (`is-drop-target`,
`.composer-drop-overlay`, always mounted and never taking the pointer). A chat
row dragged from the navigator lights the card the same way; over it the
sheet shows the chat mark and "Drop to mention this chat", and the drop writes
that chat's mention ("A chat's id is that chat" below). Below them come the
labelled rows: **Agent** (package rows with `section: "agent"`, such as the
Context package's Tools and Skills; the group is absent without one),
**Context** (File or chat `@`, then package contributions) and **Compose**
(Commands `/`, Snippets `#`, Previous prompts, Shell command `!`). Each row is
an icon and one short label; the longer outcome is its tooltip and accessible
description, and only a capability reason or a catalog that is not ready
(loading, empty, unavailable) adds a visible second line. A ready catalog is a
quiet count in the trailing lane, before the sigil. A row whose contribution
has a `panel` shows a chevron and opens that panel in place of the first page,
in the same Popover: the host draws a back button, the label and the
contribution's `summary`; Escape steps back first, and going back focuses the
row that opened it. There is no settings detour in the menu (the old "More
composer tools" row only opened Settings). A contribution's `marker` mounts in
the trigger; one accent dot stands for every mark that renders (the Tools row
marks a chat that keeps tools or skills out). Labels wrap with the menu font
setting.

**Drafts.** Pressing and holding Send (idle Send and the running-turn delivery
button alike) keeps the message as a draft instead of sending it. The gesture
is a preference, not a constant (Settings > Chat > Send with): **Hold Send to
save a draft** switches it on or off, and **Hold length** moves it between
250 ms and 2 s in 50 ms steps (install default 500 ms; `sendHold.ts`). Turning
it off makes every press send at once and removes the "hold to save" hint from
Send's tooltip, while the chosen length is kept for when it is turned back on.
The row's summary names the current state ("hold 500 ms" / "no hold") for the
device the row is read on, and its length row carries a specimen Send that runs
the composer's own press and ring (`composer/sendPress.ts`), so the
duration can be felt before leaving Settings.
The ring around Send winds from the top over the chosen length
(`--send-hold-ms`), on both Send variants. It is a bordered box in Send's own
shape (`--radius-round` + its 4px offset), not an SVG circle: a circle cut
across the corners of a rounded-square Send, and the phone's 18px glyph rule
once shrank it into Send's corner. The sweep is a `clip-path` polygon keyframe
(`send-hold-wind`), which every engine animates; the cone mask it replaced
turned an `@property`-registered number and stood still where that did not
animate. The press sets `data-send-hold` on the
control (`arming` → `full` → `release`) without a React render, and starts the
ring at the press's real age, so it closes exactly when the hold is reached.
A quick tap ends before the ring fades in. When the hold is reached, the ring
stands whole, Send springs back and turns to a check; the draft is kept at the
release, or a moment later if no release is heard. A release fades the ring
where it stood. The
gesture is pointer-only: there is no keyboard
equivalent for "keep as a draft" yet, and the trial Send is decorative for
assistive tech because the track announces its value. A draft is an ordinary
canonical session, never a separate list or menu. On a new chat the hold
creates the chat through the same path as Send (route, workspace
target, lane, auto-approve), moves the text and attachment pills into that
chat's scoped draft record, saves the draft to the server at once
(`saveDraftToServerNow`) and stays on the cleared new chat; no turn, echo or
spawn surface starts. In an open chat the text stays in the composer and is
saved at once. Once kept, Send keeps its check for a beat.
What the hold did is shown away from the finger, which covers the ring and the
check (`composer/draftFlight.ts`). A chip with the message's first line lifts
off the composer and flies on an arc to where the draft now lives: the chat's
row in the navigator, or, with no row on screen (a phone, a closed drawer), the
control that opens the navigator. Landing spots declare themselves with
`data-draft-landing` (a row with its session id, a navigator toggle with
`"navigator"`); the composer never names the navigator's markup. A new chat's
text leaves the composer with the chip once the chat exists; an open chat's
stays, so a copy flies at once, beside the server save. The spot answers for
one beat (`data-draft-landed`, 1.2 s): a row's highlight pill lights in the
accent wash, a navigator button bounces and takes the accent (on phone the
island's buttons are the island's full height, so the wash fills the island to
its corners). The words do not
wait for the flight or the server: the moment the hold is decided a success
notification says "Saved as a draft" with the first line (the text is already
in the local draft store); a new chat's notice gains an **Open** action
(`focusSession`) once the chat exists. It is also what assistive tech hears.
With motion reduced (OS, in-app setting or low-resource desktop) nothing
travels: the spot holds the same lit frame, still, for the same beat. With no
spot on screen the chip only lifts and fades. A draft the server did not take
withdraws the notice and shows the error instead.
An empty composer or a queued-message edit never starts a hold.

**The Send press.** One controller owns a press on Send from the moment it
lands to the one thing it does (`attachSendPress`,
`apps/web/src/composer/sendPress.ts`; both Send variants and the Settings
specimen attach it through a `ref` and have no pointer, touch or click handler
of their own). Send is an ordinary button to the platform: nothing cancels
`pointerdown`, `touchstart` or `touchend`, the tap's click is synthesised as
for any button, and the editor keeps its focus through the composer's
`data-keep-keyboard`. The controller listens on `window` in the capture phase,
where no other listener can hide an event from it, and every press ends in
exactly one outcome: **send** (released before the hold length, still on
Send), **draft** (held for the hold length, `sendPressOutcome`) or **none**
(the finger slid off Send, another press began, or the page went to the
background). These rules make a lost event harmless, and a change to the press
must keep all of them:

- Any end is an end. `pointerup`, `touchend` and the tap's `click` each settle
  an open press; whichever arrive afterwards belong to a spent press. The click
  of a press that took effect is cancelled at the window
  (`SEND_TRAILING_CLICK_MS`), also after Send was replaced under it, so it
  cannot act on what stands there now (Stop).
- A click with no press behind it sends: the keyboard and assistive path, and
  the whole of a tap whose other events never came.
- A hold does not wait for the finger. The cue comes when the hold length has
  passed, and the draft is kept at the release or `SEND_HOLD_GRACE_MS` after
  the cue, whichever is first. A release stamped before the hold length still
  sends and takes the cue back, however late a busy page delivered it: presses
  are timed between the input's own stamps (`inputTime`), never by when a
  handler ran.
- A touch the system takes away (`pointercancel`, `touchcancel`) is a press
  whose lift will not be heard, not an outcome: its click still sends and its
  hold is still kept.
- A new press anywhere ends the one before it.

Send keeps `touch-action: none`: with panning allowed, a finger that rolled a
few pixels while holding was taken for a scroll and the browser cancelled the
press. `sendPress.test.ts` states each rule as the exact event sequence a
device produced; `composerSendTouchTarget.test.ts` runs them with real touches
in Chromium, with lifts withheld from the page.

History, so the same repairs are not made again. From 2026-09 touch Send acted
on its own `pointerup` alone, the click was swallowed (later cancelled outright
with `touchstart`), and from 2026-11-14 a hold was judged only when that
release arrived. On iPhones the release of a press beside the end of the draft
did not always reach the page (2026-11-22: Send left on its check with the
message unsent), so the press did nothing at all, neither a send nor a kept
draft. Six repairs each fixed a defect reproduced in headless Chromium or read
from WebKit source (IME gate, dead ring of the touch box, pan cancel, marked
text beside Send, a window-level end watch) and none was verified on the
device. Why the iPhone drops that release is still **not device-verified**.
The controller therefore keeps a trace of the last presses (`sendPressTrace`,
also in `localStorage["polyth.sendPress.trace"]`): event names, millisecond
offsets, the outcome, and presses that landed beside Send on something else;
never the message. Presses Send could not take are traced too, gathered into
one line while they follow each other within 2 s: `blocked` on a switched-off
Send, with what switched it off (the composer's `blockedBy`: `admitting 42s`,
`empty (field has text)`, `model loading`…), and `covered` for a press squarely
on Send's place that landed on something over it while a text field had focus.
A tap that still leaves no line at all never reached the page near Send.
If Send fails on a device again, read that trace from the
device before changing the press. The person copies it from **Settings > Chat >
Advanced > Send diagnostics** (`SendDiagnosticsButton`, `sendPressReport`): the
trace with the web build id, the browser's user agent and the viewport, on the
clipboard, to paste to the agent or into a bug report. The trace is carried
across a reload (`localStorage`), so it can be copied after the app was
reopened. That row is **temporary**: remove it (with `chat.sendDiagnostics` in
the settings registry and `CHAT_ADVANCED_ITEMS`, and its four
`settings.chatPage.sendDiagnostics*` strings) once the phone report is closed,
or move it to a debug menu when the app has one.

**What counts as on Send.** The disc is 36px; its touch box is larger (the
`::after` grown to `--hit-min`), and the browser also gives Send a press that
lands a few pixels outside that box. Since touch Send does not wait for the
click, `releaseSends` (`apps/web/src/composer/sendRelease.ts`) decides what the
click would have, for every kind of pointer: a finger that did not travel (`SEND_TAP_SLOP_PX`) sends
wherever the browser let it land, and one that travelled sends if it lifted over
Send's hit-tested box. Never judge the release against the drawn disc alone:
that left the ring between the disc and the touch box dead, about 40% of the
target, with Send showing the press and sending nothing.
`composerSendTouchTarget.test.ts` taps the box with real touches.

**IME composition.** Phone keyboards (Gboard and others) keep the word being
typed in an open IME composition, and `AdaptiveTextInput` commits draft edits
(`onTextChange`) only when it ends. Send, the mode and People send buttons
therefore gate on the live text (`onComposingText`), so a one-word draft
enables them before the keyboard commits it. Every send path first calls
`finishComposition()`, a same-task blur/refocus that makes the browser commit
the word (focus changes are not reported for it), so the sent text and the
submit-time clear see the final draft. A composition the browser drops without
`compositionend` (Chromium does so when script writes `value`) is closed by the
next non-composition `input` or by blur, never left to ignore later typing.
Enter during a composition still never sends.

The composer keeps its editor focused through a tap on its controls
(`data-keep-keyboard`), so nothing else ends the composition before a tap is
released, and iOS gives a tap within 66px of a word still being composed to its
text interaction even when the tap lands outside the field (WebKit
`isNearMarkedText`). The rail sits one row under the end of the message, so
with the last word still marked Send did nothing until a new line committed
the word and moved it away. Two rules close that. A touch or pen that lands on
any composer control outside a text field first calls `finishComposition()`
(`commitComposingWordOnPress`, a capture handler on the composer root), so the
word is ordinary text before the platform decides what the tap was. Send is
the exception to that rule: `send()` commits the word itself, and Send does not
refocus the field mid-touch, because `finishComposition()` blurs and refocuses
it, which restarts the iOS input session under a finger that is still down.
Whatever the platform makes of a tap beside marked text, the Send press takes
any end it reports (above). `composerSendTouchTarget.test.ts` covers this with
a CDP IME composition; the iOS classification is read from WebKit source and
is not device-verified. Text the platform writes without
any `input` event (dictation and some phone keyboards have) is committed at the
field's next caret move, key release or focus, so Send's enabled state cannot
stay behind a draft the field visibly holds.

**Focus when a chat opens.** On a mouse or trackpad screen
(`primaryPointerIsFine`), opening a chat — an existing one from any path, or a
new one — puts the caret in its composer, so typing can start at once. The chat
composer (not a widget composer) runs this whenever the chat it shows changes
(`session.id`, or the new chat's `newSessionOrigin`) and on mount
(`focusOnChatOpen`, `apps/web/src/components/composerOpenFocus.ts`). It waits a
few frames for a closing menu or palette and never takes focus from a text
field, dialog, menu, listbox or popover (`openFocusIsFree`). A chat that is
starting is skipped: the start's focus carry already keeps the writer in the
field. Touch screens are left alone, because a focused field raises the
keyboard there.

Both navigators and the new chat's recent list show drafts among all chats
with an accent **Draft** `Badge` (`apps/web/src/sessionDraft.ts`). A chat that
never ran a turn is named by the first line of its draft (navigator, title
bars, island, chat tabs, search) and stays marked while open; a chat with history shows
the mark only while it is not the open chat. Navigator summaries carry the
reader's own draft only as `draftPreview` (first line, at most
`SESSION_DRAFT_PREVIEW_MAX` characters); the draft text stays on the full
projection. Opening a draft chat puts the message back in the composer, and
sending it clears the draft and the mark. Admission itself also consumes the
author's matching draft on the server (`consumeAdmittedDraft` in
`packages/server/src/sessions.ts`): the client's clear is a debounced PATCH
that a reload, a killed tab or another device can lose, and a leftover draft
would keep a started chat marked **Draft** and restore its prompt. A draft the
person typed after the send, or another person's draft, is never touched.

Composer mini-widgets receive `context.composerDraft`, the browser-safe
`ComposerDraftContext` exported by `@polyth/web-sdk`. It carries project/session
identity, draft text and revision, conversation sequence, and busy state.
`read()` returns the current draft; `replace(text, { caret? })` edits without
sending (the caret lands at the end, or at the start with `caret: "start"` so a
long inserted draft opens at its first line).
`offerSuggestion({ sessionId, text, preferred? } | null)` puts a suggested next
prompt on the host's suggestion chip (the one harness hints use: click or Tab
fills the draft, × or Esc dismisses it); `harnessSuggestion` and
`harnessSuggests` tell the contributor whether the harness offers its own,
which wins unless the offer is `preferred` (a preferred offer with empty text
holds the chip while that source answers; `composerPromptSuggestion`). An
automatic source belongs on the headless `composer.suggestion` slot, which an
agent composer mounts for every session with the same `composerDraft` context
whatever the person placed on the rail; its contributions render nothing. A
composer that writes only to people (a conversation, a view-only reader)
neither mounts that slot nor shows the chip.
`offerCompletion({ revision, suffix, onDismiss? } | null)` offers a
continuation of the draft being typed, which the field draws inline after its
last character in the placeholder's ink (`input/ghostCompletion.ts`, a second
layer beside the quote mirror). Tab, ArrowRight or a tap on it inserts what is
drawn, Ctrl/Alt+ArrowRight its first word, Esc dismisses it and calls
`onDismiss`; typing through it keeps what is still ahead, any other edit or
caret move clears it. What is drawn is what an accept inserts: the field draws
only the whole words that fit without growing (it may use a line the field
already has, never a new one) and never ends them on a stray one- or
two-letter word; the call returns that text. Nothing is drawn for another
`revision`, while the caret is not at the end of the focused draft, during an
IME composition, or while a command, mention or history popup, shell mode, a
composer mode or a queued-prompt edit is open. A drawn continuation is
announced once to screen readers (`composer.completionHint`). Sources belong
on the headless `composer.completion` slot, which every composer mounts, a new
chat's and a people conversation's included
([Predictive Input](../../packages/predictive-input/README.md)).
Async contributors must compare identity, revision, text, and sequence again
before replacing, withdraw offers that went stale, and discard responses after
unmount or package disable.
The host supplies this generic context; prompt inference, Undo and regeneration
belong to [Session Assist](../../packages/recap/README.md).

Packages add composer behaviour through `host.composer` (web-sdk; host side
`apps/web/src/composer/contributions.ts`), never by the composer importing
them: `registerAddMenuItem` adds one Add-menu row (after the mention row, or in
the Agent group at the top with `section: "agent"`; `shortLabel` is no longer
drawn) whose `activate` gets project/session ids, the draft,
`openDialog(render)`, `insertText` and `error`. Optional `summary` (a
trailing component: a count, "2 off"), `panel` (a submenu component given the
same context plus `back()` and `closeMenu()`; current hosts open it instead of
calling `activate`, which stays the fallback for older hosts) and `marker` (a
component mounted in the trigger; any element it renders lights the trigger's
dot); `registerPasteHandler` sees pasted text before the default paste and
consumes it by returning true (GitHub URLs); `registerSessionStartExtension`
adds a start step: its `collect({ projectId, text })` is asked once per Send on
a new chat and its payload rides that chat's single start request as
`start.extensions[id]` (handoff imports); `legacy(context, payload)` runs only
when an older server ignored `start`. `registerSessionCreatedHook` runs, in
registration order and awaited, after a send creates a new session on that
older-server path. Registrations are disposed with the package activation.

**Composer modes.** `registerMode(mode)` adds a `ComposerMode`: a package-owned
destination for the draft (By the way's side questions,
[packages/btw](../../packages/btw/README.md)). While a mode is on, the host
composer shows its chip (icon, label, × to leave) at the start of the input
area, tints the card with the accent wash and ring
(`apps/web/src/composer/composerModes.css`), and uses the mode's `placeholder`
and `submitLabel`; Enter and Send call `mode.submit(context, trimmedText)`
instead of the session. A mode submission is never queued, steered, parked as a
draft or blocked by a running turn and never creates a session; the draft
clears once `submit` resolves and stays (with a notice) when it throws, and the
mode stays on for a follow-up. A mode is entered by its `trigger` as a word of
its own, which is then removed and leaves the rest of the draft as the mode's
draft: at the very start of the draft followed by whitespace (typed or pasted),
typed after text already in the draft and followed by a space, or as the word
at the caret or the draft's last word on Enter/Send, so `/btw` + Enter never
reaches the chat. Inside a ``` fence or a `!` shell draft it is plain text, and
a restored draft never enters. A slash trigger (`/name`) is also a row of the
`/` menu, in its own *Modes* group first, with the mode's `description` (or
label) and icon; picking it enters the mode instead of inserting text (none are
listed while a mode is on). A mode is also entered by an Add-menu item calling
`context.setMode(id)`, or by `host.composer.setMode(id, { sessionId })`, which
asks that chat's mounted composer (`null` leaves). It is left by ×, Esc in an
empty draft, Backspace at the start of an empty draft, or a session change.
`isAvailable(context)` false keeps it off (and leaves it), and a composer that
writes only to people (a conversation, a view-only reader) offers no modes.
`host.composer.activeMode(sessionId)` reports the mode a chat's composer is in;
changes notify `composer.subscribe`. The pure decisions (trigger detection,
leave keys) live in `apps/web/src/composer/modes.ts`; the registry and the
request/active-mode bus in `apps/web/src/composer/contributions.ts`. On phones
an active mode keeps the composer engaged like shell mode, and Send keeps the
disc (the label stays its accessible name). While the agent works, a quiet Stop
button sits beside the mode's submit control, so a mode never hides Stop.

### Conversation prompt bookmark

The host-owned `Timeline` exposes a conversation prompt history bookmark with
one switch per side of the 1100px rail breakpoint (Settings → Chat → Prompt
navigation): `pinLatestPrompt` for phones and narrow windows (on by default; the
persisted field keeps its migration name, and a record saved before
`promptBookmarkMovable` existed reads as on, because its `false` was the old
default rather than a choice) and `promptBookmarkDesktop` for wide windows
(on by default since `promptBookmarkDesktopVersion` 2: a record without that
version reads as on, because its `false` was the old default rather than a
choice; one saved since keeps an explicit off). The component mounts when either is on and carries
`data-narrow="off"`/`data-wide="off"` so CSS hides it on the disabled side.

By default the bookmark is the prompt island (`PromptBookmark` `mode`
`island`): each prompt bubble scrolls on past the top of the reading area, the
island surfaces from behind that line in its place, and it stands in for that
prompt until the prompt comes back.

- **Past the line, then out.** The bubble is never pinned, clipped or
  restyled: it scrolls away like the rest of the transcript (pinned to the
  line, a prompt taller than the reading area would lie over the header with
  a hole under it). The dock
  line is the top of the reading area: the transcript's scroll padding, below
  a floating header. The island's resting top is that line. **The hand-over
  follows the scroll** (`promptHandoff`): as the bubble goes up behind the
  line, the face comes out of that same line at the same pace, cut exactly
  along it, whole once the bubble's bottom is a rise (`--prompt-island-rise`,
  the island's height plus 8px) past the line; the next prompt's bubble
  coming up to the line pushes it back in the same way, and scrolling back
  the pill goes into the line as the bubble comes out of it, so the island
  and a bubble never overlap. The component writes the fraction
  (`--prompt-island-reveal`, 0–1) straight to the island's style once a frame
  and keeps only its phase as state (`data-phase` `in`/`partial`/`out`); the
  face's `translate` and cut are computed from it, with no transition,
  animation or fade of their own (`data-exit="handoff"` when it goes in that way).
  Out any other way (looking back up, resting after a departure, keyboard
  focus), it surfaces on its own time (`data-surface`):
  `prompt-island-surface` (620ms) slides the face
  (`.prompt-island-button`) down from `--prompt-island-rise` above its place
  with a `clip-path` cut kept exactly on its resting top (the inset is always
  the distance it still has to go, so no part of it shows above the line),
  runs 3px past, settles, and breathes out to its width (`scale` X 0.92 →
  1.012 → 1); once whole the cut steps up out of its shadow's way, and the
  animation fills only backwards, so nothing is left on the face at rest.
  `prompt-island-dive` (220ms, `--motion-window-exit-ease`) slides it back up
  behind the line when the reader reads on. When its prompt comes back
  without the scroll carrying it in (a jump, `data-exit="return"`) it
  instead melts into that bubble where it stands
  (`prompt-island-melt`, 160ms: 4px down, 0.97, with a 140ms fade and no
  delay), so it never slides up across the returning bubble's words. Only the
  face moves, by its own `translate` and `clip-path`, so its glass keeps
  sampling the transcript; `.prompt-island` itself only fades. Reduced
  motion, the reduce-animations setting and low-resource mode leave the fade
  alone, with the face whole. Open or focused from the keyboard
  (`data-held`), the face is always whole.
- **When it shows** (`apps/web/src/promptBookmarkReveal.ts`). `promptReveal`
  finds the prompt owning the top of the reading area (the last one starting
  above the dock line; unrendered prompts sit above the rendered suffix) and
  calls it away once its bubble's bottom has passed the line. Bubble edges come
  from the untransformed row plus the bubble's offset, never from an entering
  row's `transform`. A returning prompt takes the place back once it is
  `PROMPT_RETURN_SLACK_PX` (16px) back below the line, a fixed distance so a
  tall bubble never comes back a long way under the island, and so a prompt
  resting on the line never flickers it.
  `followScrollIntent` tucks the island away after 12px of downward travel
  (reading on, or a followed tail streaming in) and brings it back after 4px
  of upward travel; travel restarts at each reversal. Only the reader's own
  way counts: offsets are clamped to the scroll range, so a rubber-band
  overscroll and its return move nothing, and an offset that went up while
  still resting on the end (the content got shorter) is not a look back, so
  reaching the end of the chat never drops a tucked island back in. Offset the
  transcript wrote itself, for rows that mounted or left above the reader, is
  no way of theirs either: `timelineShift` (`timelineLift.ts`) says how much of
  it there is, and the island takes it out. A prompt
  that has just gone up past the line still surfaces while tucked, once the
  reader holds still for `SURFACE_AFTER_REST_MS` (360ms,
  `surfaceScrollIntent`; travel restarts, so reading on tucks it again); only
  a departure does that, once per prompt, and not when a followed tail
  growing at the end carried the prompt away (the answer streaming in, told
  apart by the scroll height growing with the offset on the end). A
  departure the reader's own scroll made is the hand-over: the island comes
  out with it even while tucked, and stays out for `HANDOFF_HOLD_PX` (280px)
  more reading down before tucking, so it is seen; its departure then needs
  no rest to surface. The island is out while its prompt is away, its face is
  not all the way in, and the transcript is not going down (or the hand-over
  holds it), or has rested since the prompt went; open, or focused
  from the keyboard (`:focus-visible`), it stays; a tap's focus does not hold
  it. The component measures on scroll and resize, once a frame at most.
- **The island** (`.prompt-island`) rests on the dock line at the bubble's
  inline-end edge (`--prompt-island-end`, `--prompt-island-w`, measured). It is
  one of the floating islands, not a small user bubble: the
  `--prompt-island-fill/-line/-ink/-corner` tokens (tokens.css: the glass
  island's material, edge, `--text-dim` and `--radius-island`) give it their
  material, contour and quiet ink, glass where Glass is on. Borderless
  appearance keeps its edge (`--prompt-island-line`: the theme's contour, as
  on the glass islands, or a look's line). On a phone the
  rules that paint the header islands name `.prompt-island-button` too (no
  shadow in the base style, `--shadow-md` in Fluent, the `--lg-rim` in Liquid
  Glass, the floating chrome glass), and the elevation sits on
  `.prompt-island .prompt-island-button` so the core `button:active` wash never
  replaces it. A press is the header islands' colour change (`--accent-text`
  at once, no plate or settle), hover lifts the ink to `--text`. Interface
  styles restate the tokens: the shared look defaults use the look's float,
  float edge and control corner (flat, on `--look-float-a`); Paper keeps the quoted passage's 2px rule on its
  inline-start edge; Monolith shares `--look-island`/`--look-island-radius`
  with its header islands and has no edge, and because that veil is
  translucent it lies on the sheet (`--prompt-island-under: var(--look-sheet)`)
  so no text reads through the words. The island shows the prompt's opening words on one line; a dot marks
  package-tab content. It
  surfaces, dives and melts as described above. Its words come in
  (`prompt-island-words-in`) when it surfaces or they change, never again when
  the history folds back onto it.
- **Open and close.** A tap unfolds the island itself into the history: one
  soft surface in the theme's own popover material, untinted
  (`.prompt-island-panel`: a radius of the pill's plus 5px, 300px wide).
  Themes shape popovers through tokens, so the panel sets `--radius-surface`
  and `--look-float-radius` locally rather than outranking theme rules. Its
  first painted frame is clipped to the island's rect, in the island's
  computed corner, and lifted (`clip-path` + `translate`, WAAPI, 460ms) so
  the first line of the prompt that folded in lies exactly under the island's
  words (`writeLift`: its start edge on theirs, line centre on line centre;
  without that line in view, the surface's top on the island's). The surface
  only lifts; that line and the face carry the sideways move
  (`--prompt-island-seed-dx`), so the surface keeps its inline edges and never
  swings past the island's or the screen's edge. The pill is
  a window onto that line, and the surface grows out of it. The prompts inside are quiet lines of
  text (`.prompt-island-row`: no box, muted ink, two lines, a wash on hover),
  newest last; the prompt that folded in (`data-here`) reads in full ink on a
  soft wash, up to three lines, and takes focus (`data-focus`, else the
  newest). The list fades into the bubble's edges where it runs on (a
  scroll-driven mask). The island's face (`.prompt-island-seed`, only its
  edge and words over the surface's own material, placed on the island inside
  the lifted frame by `--prompt-island-seed-top/-right/-w/-h`) hands its words
  over to the same words beneath (140ms crossfade), then its edge leaves
  (160ms after 40ms); the own line's wash comes in under it. The window
  widens while the line rides to its place; nothing is scaled, so no bubble
  is squeezed into the pill or crosses another. The other lines are there
  from the first frame at 0.35 and brighten outward from the own line (260ms,
  16ms apart), so the growing surface is never an empty frame.
  Closing measures the lift again (`--prompt-island-seed-dx/-dy/-clip`) and
  marks the surface `data-fold="island"`, so its exit ghost plays
  `prompt-island-fold` (340ms): the window narrows back onto the island's
  rect while the own line rides back under the island's words. The other
  lines fade as the window closes over them; the own line keeps its words
  until the face, coming in over it (edge first, then words), takes them
  over, and loses its wash so the landed frame is the island itself. Ghost
  children cannot animate, so they read the registered
  `--prompt-island-fold-fade` (linear). The island waits (`data-open`)
  underneath and takes over without its own fade (`data-landed`) just before
  the ghost's settled last
  frame ends. A jump closes with the ordinary popover exit.

`promptBookmarkMovable` (Settings → "Movable bookmark (legacy)") restores the
earlier bookmark: always on screen, at the conversation's inline edge below the
phone menu, even while the latest prompt is visible. In a compact
shell it rests on the conversation frame with the floats' diameter, so its icon
stands under the last floating action; that frame is also the area it drags within. It
opens a compact shared `Popover` beside the icon with the desktop navigator's
heading, material, type and plain rows, safe-area/keyboard collision handling,
outside dismissal and Escape support; the island opens the same `Popover`
under itself.
Both prompt-history panels use the menu text size. Opening focuses a prompt;
dismissal restores the bookmark, while a successful jump focuses its message.
The list is chronological, starts at the newest eight prompts, and has earlier
and later page controls. At most eight prompt rows are mounted.

Above 1100px the desktop prompt rail (`PromptNavigator`, tick "stripes") is the
prompt history unless `promptNavigator` is `off` (the Settings "Prompt rail"
switch writes `auto`/`off`; a stored `on` still forces it for short chats). An
enabled desktop bookmark shows alongside the rail; a narrow-only bookmark
instead mounts the rail from the first prompt. The rail hugs the
edge chosen by `promptNavigatorSide` (`right` default, or `left`; Settings →
Chat). Its offset is measured, not a constant: `promptRailInset`
(`apps/web/src/promptRail.ts`) adds a 4px gap to whatever `.railbar` or
`.sidebar` chrome is drawn over that edge of `.timeline-viewport` (full-height
launcher strip, the 961–1400px floating cluster, a slide-over pane), while
in-flow chrome beside the chat (expanded/collapsed navigator, pinned pane) costs
nothing. A ResizeObserver re-measures on every collapse/expand. A left rail also
reserves its gutter in the transcript's left padding. A classic (layout)
scrollbar is measured separately (`scrollbarThickness`, `scrollbarRailBox` in
the same module) and treated as chrome on the scroller's inline-end edge: the
rail clears it only when it sits on that same side, overlay scrollbars cost
nothing, and a launcher strip already reaching past the scrollbar is not
counted twice. The scroller itself is observed too, because a scrollbar
appearing or disappearing changes its content box without resizing the rail's
viewport.

Packages add tabs beside the prompt list through `session.prompt.tabs`
(`meta.promptTab`, `PromptTabSlotMeta` in `@polyth/web-sdk`; host side in
`components/promptTabs.ts`). The tab strip appears only when a tab has content
for the chat (`hasContent`); until then each contribution renders once with
`promptTabPlacement: "footer"` under the list, one quiet row or nothing. Content
also fills the icon and shows it in that chat though both settings are off. The
last tab used is remembered per device. With no contribution the popover is the
plain prompt list. The context's `promptReadingPosition()` names the answer being
read and the heading above the reading line.

The rail's hover panel and the bookmark peek share `.prompt-nav-row`: text two
pixels above `--font-meta`, clamped to two lines, with no leading mark (the tape
ticks carry the active and pointed-at state). Both
render previews through `promptRowLabel` (`apps/web/src/promptRail.ts`):
whitespace collapsed, leading heading/quote/list markers dropped and an
ordinary lowercase first word capitalized; commands, mentions, paths,
identifiers and camelCase keep their spelling. This is display-only — stored
prompts and the server's `preview` are unchanged. The client-side rail preview
skips code-fence lines and uses the same 128-character cap as the server.

Opening fetches `GET /api/prompt-history/navigation?sessionId=…&limit=40`.
The gateway validates session ownership in `rc.space`; the store reads only
`user/message` candidates and rewind markers. Responses contain newest-first
`{id, seq, preview}` entries (previews capped at 128 characters), plus an exclusive
`beforeSeq` cursor or `null` at history start. Attachment-only prompts are
included; hidden recovery/conflict prompts and rewound/replaced ranges are
excluded. Complete leading internal recovery blocks are stripped using the same
display helper as the transcript. Composer shell submissions remain in composer
recall history and are not conversation prompt rows.

Only reaching the oldest cached page fetches the next 40 previews. Component-local
caches include Space/session identity and are invalidated by new prompts or
rewind state; stale responses are ignored and requests are aborted on identity
change/unmount. Merely browsing the list does not hydrate assistant/tool output.
Selecting a cached prompt uses the existing window/jump path. A distant selection
backfills the contiguous canonical tail in bounded event pages, stopping at the
selected sequence, then reveals/focuses it. Keeping that tail contiguous preserves
replay and existing history-completeness checks. There is no fixed page-count cap;
changing sessions cancels further work. Failures keep the history panel available
with an error/retry state. Navigation is presentation-only and appends no events.

The core session navigator keeps its initial page size in the account-owned
product settings (`defaultVisibleSessionCount`, default `6`) and uses that value
for both desktop and phone presentations when no worktree-local expansion is
stored. A value above `20` is allowed, but changing it in the UI first shows a
warning about the possible navigation/rendering cost. `Show more` / `Show less`
are quiet local-presentation labels at the end of the applicable main or linked
worktree session group; they do not change the account default. The chosen
expansion is remembered per device: desktop stores a count per project, view
and worktree (`polyth.sidebar.visibleSessionCounts`) and keeps loading summary
pages after a reload until the primary checkout can fill it; the phone
navigator stores which projects show all their chats
(`polyth.sidebar.showAllProjects`). The phone navigator's separate remote
`Load more sessions` link continues the summary catalog and is offered only
while a session list is on screen (a project is open, or search is active), so
an all-collapsed project list never ends in a link that reads as loading more
projects. Which projects are open
(`polyth.sidebar.expandedProjects`, shared by both navigators), the project sort
chosen in the list options (`polyth.sidebar.projectSort`: recent activity,
frequently used, name or custom) and the custom order (`polyth.sidebar.projectOrder`, every known
project id) are stored the same way. These keys are navigation presentation, so
they stay out of the synced account preferences. Each time the phone navigator
comes up (tap or swipe peek), and when the current chat changes while it is
up, the project that chat was created in is added to the open set and scrolled
into view: nothing moves when the project row and the chat's row are already
visible, otherwise the project row leads the list (pulled further when the
chat would sit below the fold). The placement is instant and happens once,
before the drawer moves; only the chat's own row, arriving with a late
session list within 1.5 s, may place it once more. The user's touch, wheel
or key in the list ends it, and a fold made while the navigator is open
stands until it next opens (`mobileNavigatorRelaunch.test.ts`).

While the phone navigator's list scrolls, the project being read keeps its
header and one line on the bottom edge names the project that comes next
("one edge"). Nothing in it follows the scroll from a script, so nothing can
lag the list, on a throttled CPU included:
- Every project header is the browser's own `position: sticky` on the list's
  top line (`.mobile-nav-scroll[data-pins]`; the offset is the list's top
  padding negated, `--nav-scroll-lead`, because sticky offsets are measured
  inside the padding). The header a finger presses is the real one, with its
  New chat and ⋯. The project's body is a stacking context of its own
  (`isolation: isolate`), so nothing in it (chat rows, ⋯, a package's Agents
  group) rises over the pinned header: a tap there is the header's under
  every motion setting (`mobileNavigatorLayout.test.ts`).
- The chats pass behind one plate, `.mobile-nav-stick`: a sticky strip
  rendered before the first project, under the headers and over the bodies.
  It paints the sheet's own opaque material (`--nav-stick-surface`; a look
  paints its phone layer's colour, `--look-phone-base`), solid for the whole header so the header's ink is
  centred in it, and fades out below it (`--nav-stick-fade`). A backdrop blur cannot stand
  in for it: nested in the sheet's own blur it left the rows readable under
  the header. On a translucent sheet the plate and the bottom line are
  therefore a shade denser than the sheet, so each runs on to its edge of the
  screen: while a header is pinned the toolbar takes the plate's material and
  drops its rule (`:has(.mobile-nav-stick:not([data-off]))`), and the two are
  one bar, not a strip under the toolbar. The driver switches the plate off
  (`data-off`) while no project is pinned, so the sheet shows no bar at rest.
- The bottom line, `.mobile-nav-next` (`NavigatorNextLine.tsx`), lies over
  the list's last tap of height in the same material. It names the first
  project whose header is still below it; a tap goes there (the project
  opens whole and the list scrolls to it). Its chip counts the projects
  after that one (`+k`, a list glyph when none) and opens All projects. With
  no project left below, the line steps aside.
- The driver (`navigatorEdge.ts`) reads the sections' places only when the
  list's layout changes (a fold, rows arriving, a resize) and, per scroll
  frame, compares numbers it already has. It writes nothing that moves: the
  line's text when another project becomes the next one, the plate's
  `data-off`, and the spare room a fold left at the list's end.
  `edgeNextIndex` and `edgeHereIndex` are pure (`navigatorEdge.test.ts`). The
  line owns the driver and its own state, so a scroll re-renders the line
  alone.

*Pinned while scrolling* in the list options turns this on or off
(`polyth.sidebar.pinnedProjects`: `0` is off, any other stored count is on;
default on). It is also off during a search, while a project is being moved,
and for the lone personal project.

Folding is one motion, mirrored (`NavigatorFold.tsx`): a project's chats under
its header, and the chats past *Show more*, which are a part of their own
(`.mobile-nav-more-fold`) directly above the control. A part opens in 260 ms
and closes in 220 ms on the stack curve, by height, and only what is on
screen moves: a long body opens as far as the bottom line and closes from
what was showing. What the finger pressed stays where it is. A pinned header
keeps its line while its chats close under it (the part already scrolled
under the header is taken out of the scroll offset at the start); *Show
less* stays under the finger while the rows above it come down; a project
opened at the bottom edge brings the list up until three of its rows show.
A fold that shortens the list near its end leaves spare room
(`.mobile-nav-fold-room`), which the driver gives back as the list moves on,
so the list is never pulled down under the finger. The body stays mounted
through its exit. No motion: reduced motion, a phone saving battery (a
height animation is laid out on every frame), a search opening every
project, the drawer placing the current chat, and a jump from the bottom
line. While a part folds the list has `overflow-anchor: none`.

Chats that change places glide there (`navigatorReorder.ts`): a chat that
starts working and rises, or one pinned. After each render the rows' places
in their project are compared with the render before; when the same chats
are in another order, each moved row plays the way from its old place
(transform only, 300 ms). The row that travelled farthest passes over the
others on a plate of the sheet's material (`data-reorder-lift`). Rows
appearing, leaving or folding are not a reorder (`navigatorReorder.test.ts`).
A tapped chat row lights at once and stays lit while the drawer leaves
(`is-opening`).

The drawer travels on the stack clock (`--motion-stack`, 300 ms), like every
full-screen phone layer, by tap and by swipe.

*All projects* (`NavigatorAllProjects.tsx`) reaches every project from the
bottom line. A tap on its `+k` opens it as a glass sheet on the bottom edge,
over the list's box; its rows are the projects' closed headers with their
status pills, in list order, the project the list is in marked. Holding the
line (350 ms without moving) opens it under the finger, which then scrubs
the rows without lifting: the row under it lights as a press does, with a
selection haptic on each change, the sheet scrolls when the finger nears its
edge, and lifting on a row goes to that project. Lifting elsewhere leaves
the sheet open for a tap. The line is `touch-action: pan-x` (not `none`,
which `contentOwnsSwipe` reads as content owning the drawer's swipe), and
the drawer's close swipe stands down while the sheet is open. A tap on the
scrim, Escape or Back, or a swipe on the sheet's title toward its edge
closes it.

A browser keeps them in localStorage. The mobile app cannot: it serves the shell
from a Link loopback port that changes on every launch, so localStorage starts
empty. `apps/web/src/navigatorState.ts` owns these keys. Every write goes
to localStorage (the synchronous cache the navigators read at mount) and, once
the app-owned client-context store has been read, to that store as a
best-effort `writeClientPreference` record scoped to the connection and
account. `bootstrap.tsx` restores the records into localStorage before the app
first renders, waiting at most 1.5 s, and `sidebarPrefs.ts` re-reads the ones it
caches in memory. A page that did not read the store never writes it, so
defaults cannot replace saved state, and a navigator write never joins the
`flushClientPersistence` barrier that a send waits on. Anything that reads these
keys must go through `readNavigatorState` / `writeNavigatorState`; a bare
`localStorage` access is forgotten at the next launch of the app. The desktop
app keeps its loopback port across launches (`apps/desktop/src/serverPort.ts`,
[Desktop](desktop.md)), so plain origin storage is durable there as in a browser.

Projects are moved by direct manipulation, in both navigators, with the
`workspaceArrange.ts` engine the phone Workspace editor uses: a touch lifts a
project's row after a 340 ms press without moving (`ARRANGE_LIST_LIFT_MS`; a
finger that moves first scrolls, a tap still opens the project), a mouse after
4 px. The phone navigator and the wide tree lift a copy of the project's row;
the project's own place stays behind as a quiet well with its sessions folded,
and the list keeps its scroll room meanwhile, so the fold never slides the list
under the finger. The project rail lifts its tile. Neighbours glide aside, the
list auto-scrolls near its edges, Escape puts the project back, and a press on
a session row, a project action or the rename field never lifts the project.
While a project is up the lists take no hover, tooltip, peek, text selection,
system long-press menu, image drag, pull-to-refresh or drawer swipe. The order
is saved once, on landing, through `permuteManualProjects`, which keeps
projects a filter hides in their slots. Any sort allows a move: one made under
*Recent activity*, *Frequently used* or *Project name* keeps the order on screen
and switches the sort to *Custom order* (announced). Alt+Shift+↑/↓ on a project row moves it one
place the same way. Covered by `apps/web/test/projectArrange.test.ts`.

### Moving a chat to another project

Dragging a chat row onto another project moves it: a project's card or anything in
its open list in the tree, or its tile on the rail. Only that project's card or tile
lights up (`data-session-drop-over`, `--accent-wash` and `--accent-line`), so the
source project and private rooms never do. A row carries `SESSION_MOVE_MIME` beside
the split view's `SESSION_MIME`, because the open chat can move yet can't open beside
itself. One drop listener on the navigator serves every row
(`useSessionMoveDropZones`, `apps/web/src/sessionMove.ts`).

A parent's delegated children list one batch (the top-level page size,
`defaultVisibleSessionCount`) with the list's Show more / Show less row inside
the children container; a child that is, or holds, the open chat stays listed.
A detached `HEAD` is never a branch or worktree label (`namedBranch`,
`worktreeSessions.ts`): the stored worktree name stays. The row menu's
*Export as Markdown* (`exportSessionMarkdown(id)`, also the palette command for
the open chat) loads the session's earlier history first and marks the file
partial, never silently cut, when that fails; children are not included.

The row menu's **Move to** list (*Project…*) is the keyboard and touch way, in both navigators
and the phone's ⋯ menu: `MoveSessionDialog` lists the projects (a Sheet on the phone).
Both ways end at the same `requestSessionMove`: it asks for the server's preview
first, words a refusal from its stable reason, and otherwise confirms with
`confirmAlert`, which says what can't be seen from the navigator: subagents coming
along, files staying behind, the agent carrying on in the other folder, and who gains
or loses the chat. A chat whose agent read the person's personal notes is not refused
when the move would add readers: `blocked.reason === "personal-context"` turns the
same confirmation into the person's choice — the reason and the warning in the
message, plus a checkbox (`confirmAlert`'s `acknowledge`, a `role="checkbox"` button
because a dialog can swallow a native label's activation) that the confirm button
waits for. Only a confirmed move sends `acknowledgePersonalContext: true`. A move that
adds nobody asks nothing. The offer (`canMoveSession`) hides what the server would
refuse anyway; the server still decides.

The moved chat stays open if it was open, and the workspace follows it
(`followActiveSessionTo`, on this device and any other), unless the person has already
gone to another project. The transcript gets a seal, *Moved from A to B*, from the
names recorded in the event. Mechanics: [architecture](architecture.md#moving-a-chat-to-another-project).

### Moving a chat to another checkout of its project

The same drag onto a worktree's heading in the chat's own project, or onto the
*Move to the main checkout* strip that appears above the main chats while a chat
from a worktree is dragged, moves it between checkouts. Those zones carry
`data-session-drop-checkout` (the worktree path or `main`) and
`data-session-drop-checkout-project`, are asked before the project row around
them, and never accept the checkout the chat already works in; another project's
checkout is that project, a project move as above. A row is draggable for this
when the project has a linked worktree (`canMoveSessionAnywhere`). The host only
records the drop (`usePendingCheckoutMove`) and mounts the
`session.checkout.move` slot; the Git package's contribution renders the
confirmation (target branch: keep, the chat's own, another, or a new one; and,
when the chat was the worktree's last, an unchecked *Remove this worktree*), asks
the server and words its answer. The package's *Checkout…* row in the menu's **Move to** list is the
keyboard and touch way. Server mechanics: [workspace](workspace.md#branch-changes-and-checkout-moves).

The project row's highlight is the whole row — its glyph and title together
with the new-chat and ⋮ controls beside them — painted by
`.project-card-shell::before`, not by the card button: the card occupies only
the leading grid track, so a highlight scoped to it stops at the title and
leaves those controls on the bare list. It takes the chat pills' extents
(`--nav-pill-air` before the glyph, `--nav-trailing-inset - --nav-pill-air`
past the row's end), so a project row is exactly as wide as the chat rows under
it, and its actions end where the ⋮ glyph centres on the chats' trailing column
(`--nav-trailing-axis`, which `--session-trailing-axis` repeats). The rail
header row (`[data-tools]`) adds its own `--nav-gutter` padding to both extents
and reserves the scrollbar's gutter as the chat list does, so its ⋮ stands on
that same column; the ⋮ box steps 5px under the filter's so the visible air
between search, filter and ⋮ is even. A worktree heading follows the same
rule: its highlight is `.session-worktree-head::before` (the whole heading,
+/− sign through its new-chat and delete actions), not the toggle button's,
with `--nav-pill-air` before the sign and the same trailing extent, and its
last action glyph centres on `--nav-trailing-axis`.

The rows above the list (`.sidebar-nav-block`: New chat, the package actions,
an unfolded section's agents) are list rows vertically: one
`--nav-row-session` slot each with no gaps and a pill 2px inside it, so they
and the chats keep one pitch at every density. A key hint ends on
`--nav-trailing-inset` like a chat's branch name, and a section's chevron and
the block's edit pencil centre on `--nav-trailing-axis`. The block's bottom
padding, its rule and the list's top padding make one section break (10px at
Balanced), which leaves the same air above the Team heading as below it.
An unfolded section's rows are the action row's children, not more rows of
its level: the agents package indents them one column (mark under the row's
label), sets their names in the row's size at a regular weight, and drops a
hairline thread in `--borderless-edge` from the row's glyph to the last agent,
the way a subagent hangs under its chat.

On touch-capable screens (`any-pointer: coarse`) project row actions stay
hidden at rest, except on the focused project: its new-chat and ⋮ actions stay
visible because touch tablets have no hover and iPadOS fires no `contextmenu`
on long-press, so it is their only route to the project menu (New
conversation, Project settings…, Repositories…, Memory). New chat is a row
action (and a toolbar or rail-header control); New conversation lives only in
the menu.

#### Finding chats

There is one chat search, and every place that finds chats uses it with the
same text rule (`@polyth/session/search-text`): Unicode case, diacritic and
apostrophe folding; every typed word must occur somewhere among the fields, in
any order; a word also matches by a conservative stem («пошуків» → «пошук»,
at least four letters kept); a `"quoted phrase"` stays one exact term. The
entry points differ only in what they open with:

- **Mod+Shift+O** (`SessionSearch`, overlay `search`) is the full search:
  titles, branches, labels and message text across projects, archived chats
  included, facets `is:` / `from:`. `openSessionSearch({ query, projectId })`
  opens it with a query already typed; server hits on chats the client has not
  paged in still show.
- **Mod+K** lists up to six chats from that search (message-only hits show
  their excerpt) and ends with *All chats and messages for “…”*, which opens
  the full search with the same query. A chat row shows its title and either
  project · branch or the matching excerpt; pin, rename and archive live in
  the row's ⋯ menu (Tab, or the inward arrow at the end of the query, opens it
  for the active row; Escape returns to the field). Projects, commands and
  files keep their own palette sources.
- **The sidebar and phone navigator field** stays a filter of the list it
  shows (title, branch, worktree; project name/path). The same query asks the
  chat search in the background (`useChatSearchHits`): projects holding a
  server title/branch hit stay visible, and chats that match only in their
  messages are offered too. The sidebar offers them as one *Found in
  messages: N* row (`ChatSearchMessagesRow`) into the full search. The phone
  navigator lists them in place under the filtered list
  (`ChatSearchMessageHits`): a *Found in messages: N* divider, each chat with
  up to three excerpts in the full search's own rows
  (`SessionSearchRows.tsx`; a chat row opens it, an excerpt opens it at that
  message), and *All chats and messages for “…”* into the full search for
  facets and scope. While the next keystroke is answered the last hits stay,
  and *No matching sessions* waits for that answer.
- **The archive view** filters one project's archived chats with the same
  engine (summaries `query` + transcript hits) because it is a management view
  with restore/delete selection.

Find in conversation (Mod+F), workspace file search (Mod+Shift+F) and
previous prompts (Ctrl/Cmd+↑) are separate intents, not chat search.

#### Server zones in the navigator

**Polyth Desktop with a server of its own shows no zones.** Other servers are
joined Spaces there: the Space switcher and Settings → Spaces list them, and the
window never moves to one unless the person chose *Open in window* from the
server list. The desktop hides zones whenever this computer runs its own server
(`zonesEnabled`, `apps/desktop/src/serverZones.ts`; the shell also checks
`desktopJoinsServers()`), so what follows applies to a **connect-only desktop**
(no server of its own, where the window is always on one server and the chip
(`DesktopServerSwitcher`) shows) and to the phone apps. The chip also shows on any
page that is another server's code, which in the normal flow never happens: it is
the marker that the page on screen is foreign.

In a connect-only Polyth Desktop and the phone apps the navigator lists the other
servers the app can open (on Desktop servers paired through Link and servers
saved by address; on a phone the other paired servers), each as a **zone**: a quiet heading (`--font-meta`, weight 600, `--muted`, the server's
mark in the glyph column) over its projects as 34px rows on the navigator's own
axes. While other zones are on show, the projects of the server on screen get
the same heading with that server's name, so the list reads as one sequence of
zones. A zone's projects are the ones that server listed the last time it was
open ([desktop.md](desktop.md#server-zones),
[phone apps](../mobile/polyth-link.md#server-zones)); nothing in the row says
"live".

- A project row moves the window to that server at that project. The clicked
  row holds the hover wash and every zone row is disabled until the page
  unloads.
- The heading folds its zone; the chevron shows on hover and focus, and stays
  while folded. A zone shows six projects, then *Show N more*.
- A server not opened here yet shows one muted row, *Open it to see its
  projects*; a revoked pairing shows *Access revoked. Pair again.*, which opens
  the server list.
- On another server's page the zones appear only after the person allowed that
  server; before that there is one muted row, *Show my other servers here*,
  and the app asks.
- The project icon rail draws each zone after this server's icons: a hairline,
  the server's mark (opens the server) and up to six project icons, whose
  tooltips name project and server. Zone icons carry no arrange id.
- The phone Navigator (the phone apps, and a desktop window narrowed to the
  phone layout) lists the zones under *Add project* on its own axes: the
  server's mark and a project's tile in the lead column, names on the title
  axis, rows at the 44px tap floor. A zone's projects stay one step quieter
  than the ones that are here (session-size names, regular weight). The server
  on screen gets no heading there: the Navigator's title already names the
  place.
- Zones hide while the navigator is searching, and on a phone while rows are
  being selected. They are absent in a browser tab and in the workstation
  edition.

Archived sessions are not listed inline in the navigator. When a project has any
archived session (a loaded row, or one bounded `archived=true` summary probe), a
quiet `Archived` entry under its session list — and `Archived sessions` in the
phone project menu — opens the per-project archive view
(`ArchivedSessionsDialog`, overlay `archived-sessions`; dialog on desktop,
tall sheet on phones). It pages `/api/sessions/summaries?archived=true`
(server-side title/branch/path `query`, the shared chat-search text rule) and
merges archived transcript hits from session search. Archive-date presets (today / past week / past month /
older) and the branch filter apply to loaded rows, using `updatedAt` as the
archive time, the same clock archive retention uses; paging continues on scroll
and stops early once a recency window is satisfied. Rows open read-only, and
restore (`bulkSessions("restore")`) or permanent delete work singly or on a
selection. Pure rules live in `apps/web/src/archivedSessions.ts`.

Session confirmation follows intent and activity. Row-menu and swipe actions
ask first; holding Shift over a wide desktop row reveals the quick
archive/delete buttons, which are deliberate: an idle row acts immediately —
including archive even while the *Confirm before archiving sessions* preference
is on — while a session that is working, waiting, reconciling, unknown, epoch
pending or holding pending questions/approvals still confirms. A delete that
also removes a package-owned isolation workspace always confirms.

Session and project verbs are optimistic: delete, archive, restore (single and
bulk), rename, pin and labels for sessions, rename and close for projects, and
queued-message removal reflect the action before the server answers. Session
verbs go through `store.beginOptimisticSessionChange` (via
`withOptimisticSessionChange` in `init.ts`): while a request is in flight, list
pages and WS projections pass through the pending hide/patch, so a stale view
cannot resurrect or revert the row. A rejection restores the previous fields
(a deleted open chat reopens if the person has not navigated elsewhere) and the
caller shows the usual `setUiError` notice; requests are sent once and never
replayed. Guarded background deletes (`expectedLastEventSeq` /
`expectedUpdatedAt`, failed-startup cleanup) stay confirm-then-remove because
their precondition can legitimately fail. A user delete still runs the
composer's local draft flush before the chat closes. Security-sensitive actions
(credentials, device grants, permission replies) and model-visible history
facts are not optimistic.

The same rule covers package and settings surfaces that hold their own list
state: non-sensitive settings toggles and list removals (Behavior policies, MCP
servers, packages), task-tracker card archive/delete, column rename/remove and
status changes and task title/description edits, goal pause/resume/stop,
Coach goal edits/status/primary, scheduled-agent pause/resume, walkthrough
step decisions, review-loop pause/stop and inline-AI settings saves change
locally first and restore with an error notice on rejection; a refused edit
returns to its editor with the typed text. Adds whose id the server allocates
(tracker comments and columns, Coach goals and actions) show at once as a
pending row with no actions; a rejection keeps or returns the text so it is
one click from resending, never silently dropped. Creation that must allocate server
resources does not keep its modal open: *Work in isolation*
(`launchIsolatedSession` in `apps/web/src/isolatedSessionLaunch.ts`) closes
the dialog, shows the project's spawn surface and focuses the new chat only if
the person is still there; a failure returns to the previous chat and offers
to reopen the dialog unless the create outcome is unknown. A model-visible toggle may still show the requested
state as display-only intent until its canonical event lands (message
pin-to-context, `components/messagePin.ts`). Project appearance and
workspace-composition saves close their dialog at once through
`saveProjectAppearanceOptimistic` (icon inlining runs before the single PATCH).
Project defaults in Settings → Projects (harness, model, model memory,
isolation) go through `saveProjectDefaultsOptimistic`; `null` clears a default
in the preview exactly as on the server.
Settings → Projects also lists every page a package registers with
`host.projectSettings.register` (Repositories, Git identity, Memory,
Approvals…) under *Project settings*, for the project picked on that page; each
Open button shows that page in the same project settings dialog the project
menu uses, so the host names no package page.
A person's own default harness (Settings → Harnesses → *My default*, Spaces
§13) outranks project defaults for chats they start: while it is usable and
nothing was chosen for the new chat (`newChatRouteChosen` in
`apps/web/src/personHarnessDefault.ts`: harness tab including Auto, model,
thinking, agent or profile), the composer shows that harness and the create
names no harness, model or agent, so the server pins it. An isolated create
runs without the person's context, so it names the harness instead. Any pick
keeps the old route; with no usable default nothing changes.
Fork, whose child id only exists after the server answers, takes a placeholder
`openingSessionId` claim so the chat enters its loading layer immediately, and
does not open the child if the person navigated meanwhile. The first-run
project setup flow stays blocking: its finalize step has an explicit retry and
recovery contract.

### Shared chats: who wrote a prompt

Conversation rows carry no role labels ("You", "Polyth") or avatars; the role
is the article name. In a chat several people share, a prompt **someone else**
wrote shows that person's name once, quiet (`--font-response-meta`, muted),
above its bubble (`.msg-person`), and its article label becomes "Message from
{name} sent at {date}". One's own prompts and agent responses stay unnamed.
The name comes from the message's server-recorded author
(`SessionPerson`, see [Spaces §14](../architecture/spaces-and-tenancy.md));
a missing name reads "Someone else". A message a judge sent for its owner
(`author.via: "judge"`) is always labeled "Sent by a judge" (after the person's
name when it is someone else's judge), and its article label ends with
". Sent by a judge"; the row carries `data-via`.

### Shared chats: who can open a chat

Sharing UI appears only when a projection carries `sharing` (the server's
per-reader view, §14.3); a legacy single-user install shows none of it. The
rules the shell applies live in `apps/web/src/sessionSharing.ts`; the server
stays the authority and refuses anything the UI should not have offered.

- **Share dialog** (`ShareSessionDialog.tsx`, the `session-sharing` overlay,
  dialog on desktop and sheet on phones): the audience — Only you, Specific
  people, Everyone in this Space, limited to `allowedVisibilities` — and the
  people list with one access select each (capped by `maxGrant`), an
  add-person select and Save/Cancel. Save sends the whole list with
  `expectedRevision`; a 409/403 reloads and says what changed. Without share
  rights it is a read-only "Who has access" view; a delegated subagent only
  explains that it follows its parent and opens the parent's dialog. A name
  wraps to a second line before it truncates.
- **Personal notes already read**: a chat whose agent read the owner's
  personal notes (`projection.personalContext`) still says so, but widening it
  is the person's choice: a wider audience, an added person or a raised level
  shows a checkbox ("I understand — open this chat to others") and Save stays
  disabled until it is ticked, sending `acknowledgePersonalContext`. The web
  mirrors the server's `widens` (audience order, new grant, higher level), so
  one specific person becoming the whole Space asks again. Narrowing never
  asks. The server refuses without it (§14.6). A chat in Only me stays private
  and only explains that.
- **New shared chat** (`SharedChatDialog.tsx`, from the project menu on
  desktop and phone): the same audience choice and people list as the share
  dialog, for a chat that does not exist yet. It reads
  `GET /api/sharing/new-chat` (people, access levels, allowed audiences, and
  whether this person may share at all), then creates the chat with
  `CreateSessionInput.sharing` and opens it ready to type. Because the
  audience exists before its first message, its agent works with those people
  from the start and never reaches the creator's personal notes. Nothing is
  created when the audience is refused.
- **Entry points**: "Share…" (or "Who has access" below manage) in the
  desktop row menu, the phone recent-row menu and the session overview lines
  (desktop status popover, phone overview sheet); "New shared chat" beside
  "New conversation" and "New chat in Only me" in the project menu.
- **Navigator marker**: a quiet `SharedIcon` (Lucide `Users`) on a row only
  when `sharing.shared`; its label names the owner of someone else's chat,
  otherwise says whether the Space or specific people can open it. Private
  own chats carry no marker.
- **Header**: someone else's chat names its owner — the desktop caption
  ("Shared by {name}"), on the phone the name alone in a quiet line under the
  title.
- **Access-shaped chrome**: rename, archive for everyone, delete, the
  desktop quick actions and double-click rename need `manage`; below
  `collaborate` the composer is people-only (see "People in a chat").
- **Getting a chat out of one's way** (`chatExits.ts`; server rules in
  [Spaces §14.8](../architecture/spaces-and-tenancy.md#getting-a-chat-out-of-ones-way-implemented)):
  every chat menu (desktop row, phone row, the open chat's ⋯) ends with one
  group built by `chatExitEntries`, as far as the reader may: Restore, Archive,
  "Leave chat…", "Ask to archive or delete", Delete. Someone who cannot archive
  a chat for everyone gets "Archive for me", which moves it to their own
  Archived list. The owner (or a manager) of a chat others read gets Archive
  as a drill-in: "For everyone" or "Just for me". "Leave chat…" appears when
  `sharing.canLeave` (added by name, not the owner) and asks first; the row
  disappears at once. "Ask to archive or delete" drills into "Ask to archive…"
  and "Ask to delete…": a prompt names whoever answers
  (`SessionSharingDto.requestsGoTo`) and takes an optional note. A direct chat
  and a delegated subagent offer none of these. Mute ("Mute chat", or "Mute
  conversation" in a conversation) is offered on every chat someone else
  reads. On a phone the Archive swipe archives for the reader alone where that
  is all they may do, and Mute swipes work on those chats too. Restore of a
  chat archived just for oneself (row menu, Archived dialog, the archived
  chat's "Restore and continue") brings it back only for that person; the
  Archived dialog shows Delete only to someone who manages the chat.
- **Requests and departures in the chat**: a request reads "Asked Max to
  archive this chat" ("Asked you to…" for the person asked), as the bubble
  when it has no note and under it otherwise; the person asked answers there
  with Archive (and Delete for a delete request) or "Not now", and the answer
  replaces the buttons ("Chat archived", "Chat kept"). Someone leaving is the quiet centred
  seal "Bea left the chat", the same seal as a project move.
- **Lost access**: the `session/removed` socket message removes the row; if
  that chat was open the shell leaves it and shows a transient notice.
- **Space policy**: Settings → Users → Sharing; Space admins edit it with
  autosave guarded by its revision, everyone else sees it read-only.

### People in a chat

Contract and server rules: [Spaces §14.8](../architecture/spaces-and-tenancy.md).

- **Person colours** (`personIdentity.ts`): each person has one of eight
  tones, `data-person-tone="0…7"` → `--person-tone`, derived from the
  theme's signal colours (red, orange, amber, green, teal, blue, purple,
  rose around the wheel). `assignPersonTones` takes everyone who can open the
  chat, the reader included, so every reader sees the same colours: no two
  people share a tone while tones are left, and up to four people use only
  the even tones (no near neighbours, and a person keeps their colour from
  chat to chat). A monogram on a tone (`.person-mark[data-person-tone]`) is
  filled with it, lettered in `--bg`. The same colour marks a person in the
  chat (name and monogram), the `@` list, mention chips, the conversation
  header ("With Ann, Max", each name in its colour — the chat's legend), the
  message card and the notification centre.
- **Mentions**: the composer `@` list shows a "People" group (who can open
  the chat: identity mark, full name, access), then a "Not in this chat yet"
  group (the rest of the Space, name only), then files. Everyone can be
  mentioned, in a private chat too. Picking a person inserts `@FirstName`, or
  `@First_Last` when another person listed shares the first name
  (`mentionTokenFor`); deleting the token drops the mention. The outside list
  (`GET …/sharing/outsiders`) is read when a mention starts, not when the chat
  opens. A new chat, with no session yet, asks `GET /api/sharing/new-chat`
  instead and works the same way.
- **Mentioning a chat**: in an open chat the desktop placeholder says so
  ("Message the agent. Type @ for files and other chats, / for commands and
  skills") and the Add menu row reads "Mention a file or chat…"; a new chat,
  which has no other chats to offer, keeps "Mention project file…". The same
  `@` list shows a "Chats" group between People
  and Files: chats of the same project, newest first, matched by title, never
  this chat or an archived one (`GET /api/sessions/:id/chat-mention-candidates`,
  read when a mention starts; `chatMentionOptions` in `composer/discovery.ts`).
  In a chat other people can read, only chats every reader can already open are
  offered, so a private or personal chat never appears; in a private chat, any
  chat the author can read. Picking one inserts `@Title` in the composer and
  remembers `{ label, sessionId }` in the draft record next to the text
  (`chatMentions`, `drafts.ts`; `composer/chatMentionDraft.ts`), so a reload
  keeps it. The send rewrites the first unused `@label` of each entry into the
  plain-text token `[@Title](polyth://session/<id>)`, which travels through the
  queue, steering and retries as ordinary message text; a label edited away is
  dropped and sends as plain text (not while "Draft cleared. Restore it?" is
  offered, so a restored draft keeps its links). A recalled prompt (Up arrow or Previous
  prompts) turns its tokens back into `@Title` plus entries. The server draft
  carries the token form (`expandChatMentions` of the record at save), and a
  device applying a server draft collapses it back to `@Title` plus refs
  (`adoptServerDraft`); local and server text are compared in the token form,
  so an unedited round trip is neither a conflict nor dirty. The send reads the
  refs from the draft record (`draftChatLinks`). The record keeps refs only
  beside a text, and the text is otherwise saved after a short delay, so a link
  is remembered through `rememberChatLinks`: the text is saved first, and the
  composer's own list covers a record that could not hold them yet. An older
  client shows the raw tokens. The timeline renders it as a chip
  (`SessionChatChip`, `markdown/render.tsx`) with the LIVE title when the
  reader's own chat list contains the chat; a chat glyph tells it from a
  person's name, and the tooltip says "Open <title>" and adds "Working" /
  "Waiting for you" while the chat's agent works or waits for an answer. The
  chip is a link with the chat's address (`a.chat-mention`), so a long title
  wraps with the sentence around it and the browser's own ways to open a link
  (Ctrl-click, middle click) work; a plain click opens the chat here with a way
  back (below). A chat of
  another project is not in that list, so the chip reads it once as the reader
  (`useReferencedChat`, `sessionRefs.ts`: `GET /api/sessions/:id`, at most four
  at a time, the answer kept for the page's life) and opens it in its own
  project. Anyone who cannot open the chat sees a plain "a chat", no title, no
  link. Accepted trade-off: the label inside the
  token and the raw text still contain the title the author saw at send time.
  Agents are told to name a chat by that token, never by an id or a branch (the
  `chat-links` section of the global behavior text).
- **A chat opened by a link leads back.** A chat's chip wherever it is drawn,
  the card of a chat that a message started, *Open* in a tool call, the row of
  what another chat sent, a task's chat and the chats an agent's page opens
  pass `openSession(id, { back: true })`: the place on screen (the page with its
  resource, else the open chat) is noted as that chat's origin, and the chat's
  header leads with Back to it (`SessionBack.tsx`, §4.1). A delegated child
  needs none of it: its Back is the parent chat, however it was opened. A chat
  chosen from a list, a tab, the palette or a notification was not left for
  another, so opening one that way clears its origin. The browser's own Back,
  the other pane of a split view and a restored chat leave origins as they are
  (`back: "keep"`). Back to a chat spends the origin, so two chats that name
  each other never loop. Back to a page takes the browser's own step when the
  page's history entry is the one before, which also returns what the page
  noted there; the browser's Back from such a chat leads to the page too.
  Origins (`sessionOrigins.ts`) are presentation state of one tab
  (`sessionStorage`, never an event, never sent): they survive a reload, a
  second window starts with none, and a Space switch forgets them. Pinned by
  `apps/web/test/sessionOrigins.test.ts`.
- **A chat's id is that chat**: every chat menu has one copy row,
  `sessionCopyTarget` (`apps/web/src/sessionLink.ts`): "Copy chat link" gives
  the chat's `/p/<project>/s/<chat>` address, and only a page with no web
  address (a native shell's own scheme) gets "Copy session ID", a bare UUID.
  The two are never offered side by side, since both name the same chat
  wherever they are pasted. People and agents pass such ids around. One scanner finds every way a text names a
  chat (`sessionReferences`, `@polyth/contracts`): the mention token (also as
  an agent types it by hand, without the `@` or with a longer title), a bare
  `polyth://session/<id>` link, in angle brackets too, and a UUID that is not
  glued into a longer word; `standalone` says whether it is a word of its own or sits inside a
  path, an address, a query or a file name. Four places act on it:
  - **Pasting into the composer** (`composer/sessionPaste.ts`,
    `linkPastedChatsRef` in `Composer.tsx`). A paste that is nothing but
    references (ids, links, mention tokens, addresses of this app — the
    address bar's `/p/<project>/s/<chat>` or `?session=<chat>` on any host and
    under any base path, and the same chat as `polyth://open/p/…/s/…` or
    `polyth://open?session=…`; up to 8, separated by spaces, commas or line
    breaks) is written as `@Title` and remembered exactly like a chat picked
    from the `@` list, so a copied browser URL and "Copy session ID" give the
    same object. A sentence, a log line or code that merely
    contains an id is pasted as written, and so is an id pasted into a shell
    command, a code fence, inline code, or right against the characters of a
    path, a query or a quoted string (`pasteLandsInProse`): there it is an
    argument. Which chats may be linked follows the picker's rule: in a chat
    other people read, only what the server's own list for that chat offers
    (same project, open to every reader); in the reader's own chat, anything in
    their chat list, and a chat of another project after one read of it as the
    reader. A new chat counts as the reader's own once `GET
    /api/sharing/new-chat` says nobody else will be in it. What is already
    known is linked inside the paste event, with no request; anything else is
    pasted as written and swapped in place when the answer arrives, the caret
    kept where it was (`confirmPastedChats`). The chat's own id, an id that is
    no chat, and a chat the rule does not allow stay as pasted.
  - **Dropping a chat row on the composer** is that paste without the
    clipboard: a navigator row's `SESSION_MIME` drag (`dragKind` "chat",
    `dnd.ts`; `dropChat` in `Composer.tsx`, `droppedChatInsert` in
    `composer/sessionPaste.ts`) writes the chat at the caret with the same
    lookup and the same later swap. Unlike a paste it never lands glued to the
    word before it: a space keeps it a word of its own (an opening parenthesis
    may stay before it). Inside a shell command or code it is the id. The card
    takes the drag (`preventDefault`, drop effect `link`), so the split view
    around it shows no "open beside" zone there (it skips a dragover an inner
    target already took). The open chat's own row carries no `SESSION_MIME`,
    and a drop of the composer's own chat writes nothing.
  - **The draft shows the link.** The field draws each linked `@Title` as the
    transcript's pill (accent ink on the accent wash) through the quote-mirror
    text layer (`mentionSpans` on `AdaptiveTextInput`, `.quote-mirror-mention`):
    ink and a fill only, because padding, weight or an icon would move the
    layer's glyphs off the field's own. The spans drawn are the spans the send
    rewrites (`chatMentionSpans`), so a label edited away loses the pill the
    moment it loses its link. The expanded editor draws the same. A pill is one
    object to the keyboard (`mentionKeyEdit`, `composer/chatMentionDraft.ts`):
    Backspace or Delete at its edge, or anywhere inside it, removes the whole
    `@Title` (and closes the gap it leaves between two spaces), ArrowLeft and
    ArrowRight step over it instead of walking its letters, and either arrow
    moves to its edge from inside it; a selection and a modifier chord still
    edit as usual. Inserting one always leaves a space after it — picked from
    `@`, pasted, or swapped in after the server confirms an id — so the next
    word does not glue to the label.
  - **The timeline.** A chat id standing alone in a message's prose, or a code
    span that holds nothing else, becomes that chat's chip (`ChatIdText`,
    `chatRuns`) when the reader's own list holds the chat and it is not the
    chat being read. It never asks the server (a UUID may be anything) and an
    id that is no chat of the reader's stays as written, as does one inside a
    path, an address, a file name, a longer code span or a code block. The
    beginning of an id, the way agents and logs shorten one
    (`shortSessionReferences`: 8 characters, or the 12 that name an isolated
    workspace, with or without an ellipsis), becomes the chip too, but only
    when exactly one chat of that list begins with it, for a commit or a date
    has the same shape. So does a Markdown link whose address is a chat's
    ("Copy chat link", `chatOfAddress`); only an address of the page's own
    server may ask for the chat once. Person
    messages draw the token and a bare id the same way; before, a chat mention
    in a message to people showed its raw token.
  - **Words that are no Markdown** (what an agent asks for, a question card, a
    ` ```ui ` block) go through `TextWithChats`, which draws the same chips.
    Where no link can be (a button, an answer to press, a picture's caption, an
    accessible name, a notification) the link's own title stands in its place
    (`withoutSessionLinks`, `@polyth/contracts`): never a raw token. A ui row
    whose link is a chat opens it here, with the way back (`ChatLink`).
  The agent gets the same recognition on the server, whatever the composer
  did: the `<polyth-mentioned-chats>` block
  ([multi-harness](../architecture/multi-harness.md), "Package turn context")
  names every chat a message refers to by token, link or bare id.
- **Projects and chat folders are mentioned like chats**: the token is
  `[@Name](polyth://project/<projectId>)` or
  `[@Name](polyth://folder/<projectId>/<folderId>)` (`projectMentionToken`,
  `folderMentionToken`, `placeReferences` in `@polyth/contracts`), and the
  draft keeps `{ label, place, projectId, folderId? }` beside the chat refs
  (`placeMentionInsert`, `composer/chatMentionDraft.ts`); the field marks the
  `@` with a project (layers) or folder glyph (`.quote-mirror-project-glyph`).
  - **A folder heading** in the navigator drags with `PLACE_MIME`
    (`setDragPlace`/`getDragPlace`, `dnd.ts`; `dragKind` "folder") when the
    active container definition says the container is a core folder
    (`SessionContainerDefinition.folderIdOf`, implemented by
    `session-folders`). Its own buttons are no handle. Elsewhere the drag's
    text is the folder's link.
  - **A project** cannot use the browser's drag: its row already moves under
    the pointer to change the order (`useArrange`, which blocks native
    `dragstart`). The same gesture carries on past the list: the engine's
    `outside(id, point, phase)` option (`workspaceArrange.ts`) asks
    `placeDrop.ts` on each move whether the pointer is over a registered
    target (the composer card registers itself), keeps the list's order while
    it is, and on release there hands the project over and restores the order.
    The card shows "Drop to mention this project" meanwhile
    (`usePlaceDropHover`).
  - **Dropping** writes `@<live name>` (`placeLiveName`: the project from the
    registry, the folder from the active container definition; the drag's own
    name only as a fallback) with a space before when glued to a word; in a
    composer mode, or with no name, the link goes in as text.
  - **Pasting** a project or folder link alone, where the draft reads as prose,
    becomes the same `@Name` when this person has it; otherwise it pastes as
    written and the server still recognises the bare link.
  - **Copy link** in a folder's ⋯ menu (also opened by a right-click or the
    context-menu key on its heading: the host bumps
    `ContainerActionsSlotContext.menuRequest`) copies
    `polyth://folder/<projectId>/<folderId>`.
  - **The timeline** draws tokens and bare links as chips (`PlaceChip`,
    `markdown/render.tsx`; `chatRuns` cuts them out of running text, and the
    UUIDs inside them are never read as chats) with the reader's live name;
    a click opens the project, or opens it with the folder revealed
    (`revealContainer`). A project or folder the reader's lists do not hold is
    a plain "a project" / "a folder".
  The agent gets a `<polyth-mentioned-projects>` block
  ([multi-harness](../architecture/multi-harness.md), "Package turn context").
- **A typed or pasted path is a path, not a command**: command names cannot
  hold a slash, so a `/` token with a second slash (`/Users/me/a.zip`), and a
  `~/…` token, is a `path` token anywhere in the draft (`parsePromptTokens`,
  `composer/language.ts`) and never opens Actions. While the caret is in it,
  the composer asks `GET /api/browse/stat` (150 ms after typing settles; a
  sentence's closing punctuation is left out, `hostPathQuery`). Only when the
  server host has a file or folder there does the popup show one read-only
  card: "File"/"Folder", the name, the size and the containing folder
  (`hostPathAutocomplete`/`hostPathDetail` in `composer/discovery.ts`). A path
  that isn't there, a lookup still running, a hosted deployment and a paired
  device all show nothing. The card is a fact, not a choice: it is not a
  listbox, so Enter still sends, arrows and prompt history behave as with no
  popup, and Esc hides it. A one-segment `/Users` is still a command being
  typed. A typed path is sent unchanged.
- **A pasted path the host has becomes `@Name`**: a paste that is one path and
  nothing else (`pastedHostPath`, quotes and edge whitespace dropped) lands as
  written, and the composer asks `GET /api/browse/stat` at once. When the host
  has a file or folder there and the pasted text is still where it landed, it
  is swapped for `@Name`, whose `@` is drawn as a file or folder mark — the
  same ref a dropped folder makes (`{ label, path, kind? }` in
  `composer/chatMentionDraft.ts`, kept with the draft). The send writes the
  absolute path, quoted when it holds whitespace; a label edited away sends as
  written. A path that isn't there, shell mode, a code span, a hosted
  deployment and a paired device keep the pasted text.
- **Mentioning someone outside the chat**: one plateless line of the pending
  stack above the composer (`MentionAccessLine.tsx`, decisions in
  `composer/people.ts`) asks once, with a wrapping sentence, a primary action
  and ×, and never blocks typing:
  - It says "{names} can't see this chat yet" with "Share"; for someone who may
    not share, "{names} can't see this chat. {name} can share it" with "Ask";
    with nobody able to share (`action: "none"`) it only says so and the
    message still goes.
  - Answering sends and opens nothing: the answer takes effect with the
    message, so a token deleted from the draft has opened nothing. The line
    then says what the message will do, with a level menu (share only; "Can
    view" by default, "Can collaborate" in a conversation) and × to undo. In a
    line under 34rem wide the menu takes its own row under the words, so they
    are never squeezed into a column.
  - × on the question leaves the words as plain text and tells nobody; the
    message stays in people mode, because words written for a person must not
    become a prompt by being declined.
  - A send with a question open sends nothing: the line pulses and, with a fine
    pointer, focus moves to its action, so a habitual Enter cannot open a
    private chat. Focus stays put on touch, where moving it would close the
    keyboard. The Send label already names whoever the message will reach.
  - Switching to Agent removes the line: nobody will be told.
  - If what the sender can do changes meanwhile, a given answer is cleared and
    the question returns: "ask" never becomes "share" by itself. A person given
    access meanwhile simply stops being an outsider.
  - It names the personal MCP servers the chat's agent would stop loading when
    sharing would take a private chat out of private
    (`personalMcpDetachedOnShare`).
  - Mentions and answers live with the open composer, not the draft: a restored
    draft comes back as plain words, so it can neither notify anyone nor open a
    chat.
  - A send owns its words from the moment it leaves. The message's own event can
    arrive before the response and, in an empty chat, replace the new-chat
    composer with the transcript's. So the draft empties at send and no blur,
    autosave or unmount writes those words back; a failed send gives them back;
    and the server consumes a stored draft still holding them
    (`consumeAdmittedDraft`), as it does for a prompt. On a mouse or trackpad
    screen the writer stays in the input across that swap.
  - In a new chat, Send makes the chat for the message, with no agent turn and
    no model needed: the chat holds the words as its draft, the message goes,
    then the chat opens. Making it can take seconds and there is no echo, so the
    words stay in the field and Send reads "Creating…". An unanswered question
    makes no chat. If the chat cannot be made everything stays where it was; if
    only the message fails, the chat opens with the words in place. "Pass to the
    agent" is not offered there; choosing Agent makes it an ordinary first prompt.
    The chat's first words to a person name it, as a first prompt would.
- **People mode** (a collaborator mentions someone): the model/effort row
  steps aside and one quiet line above the editor holds a People | Agent
  segmented choice (radio semantics; People by default) and, with
  `collaborate`, a "Share with the agent" switch (off by default). The send
  action becomes a pill naming the recipient ("Send to {first name}",
  "Send to N people"); it posts a `person/message` and never queues behind or
  steers the agent. Pending attachment cards travel with that message exactly
  as they do with a prompt (an attachment alone is a message), and the pills
  leave the composer only for the refs that were sent.
- **Instant send**: the words, pills and mentions leave the field the moment
  the message is sent and its bubble stands in the transcript at once
  (`PendingPersonMessage` in `apps/web/src/store.ts`, never a `PendingSend`:
  it must not make the chat look like agent work). The stand-in is keyed by
  the send's `clientOperationId`, which the `person/message` event carries
  back; `applyEvents` retires it in the transition that stores the event, and
  the canonical row keeps the stand-in's row id (`pendingPersonRows.ts`), so
  one DOM row shows both and nothing remounts or enters twice. A reply that
  arrives without the event retires it once the log reaches the returned
  `seq`. Sending returns the author to the tail. A message already on its
  way never blocks the next: posts to one chat run in the order written
  (`postPersonMessageInOrder`), and the same words sent again while the first
  copy travels get their own operation id. A failed send removes the bubble
  and gives the words, pills and mentions back to the field unless newer
  typing replaced them (the operation id stays, so a retry is idempotent).
  Pinned by `personMessageBubbles.test.ts` and `composerPeopleSend.test.ts`.
- **People-only composers** (a conversation; a reader with only `view`): no
  model row, Add menu, shell, stop/queue or agent toggle. The rail passes
  `context.agentless = true`, and the host leaves out widgets that declare
  `agentOnly` (goal, approvals, workflows, recap, voice with the agent,
  conversation tools); dictation stays. There is no Add menu, so files still
  arrive by paste or drop, but they travel with the person message like any
  other pill. Viewers get one quiet line, "You can
  view this chat · Ask {owner} if you need the agent". The placeholder says
  the agent will not see the message (a short "Message people…" on phones).
- **Timeline**: a person message is a chat bubble in the Messages manner
  (`--radius-bubble`, which Paper and Monolith set to the corner of their own
  prompt bubble), prose at the response caliber. The reader's own sit at
  the inline end on `--accent`/`--accent-ink`; everyone else's at the start
  on `--bubble-person-bg`. Consecutive messages from one author within five
  minutes form a run, 2px apart: the author's name opens its first bubble
  (inside it, semibold, in their colour), a 28px monogram in their colour
  and the bubble tail (a masked flare, so it matches the fill on any
  wallpaper) sit beside its last (reducer flags `continuation` /
  `continued`). A one-to-one conversation (one other person can open it and
  only they have written) shows no names or monograms; a group names its
  voices from the first message; agent chats always name. A
  centered time divider ("Today 3:19 PM", `chatDividerParts`) opens the first
  message, any message after 15 quiet minutes or on a new day (`timeBreak`;
  never right after agent work); the exact time sits beside each bubble and
  shows on hover/focus. One to three emoji alone render large without a
  bubble (`emojiOnlyCount`). A live arrival rises from its tail corner.
  A mention chip wears the mentioned person's colour (a lighter pill of the
  ink on one's own bubble); the reader's own mention is the one solid
  accent. A carried
  message says "The agent gets this with the next message", then "Shared
  with the agent" once a prompt has delivered it; its attachment cards ride
  that same prompt. It is not a prompt: no
  prompt recall, title, queue or activity grouping. Attachment cards stack
  under the bubble in the same read-only form a prompt uses, wrapped inside
  the bubble's column so they never widen the row; one's own keep to the
  inline end when they wrap, as a prompt's do. A message of attachments and
  no words draws no bubble (`is-media-only`): the cards are the message, a
  photo shown large (240px wide, 4:3, 152px each when there are several) in
  `--radius-bubble`, and the run's last photo squares its tail-side corner to
  a quarter of it; file cards stay cards. A group's run name stands above
  them with a bubble's inset, as over a jumbo emoji, and a live arrival rises
  the cards from the tail corner. An agent prompt of attachments alone likewise
  shows its cards with no empty bubble (`.msg.user.is-media-only`).
  A message that asks to open the chat to someone carries one quiet note under
  the bubble, for the two people it concerns (`PersonAccessNote`): the asker
  reads "Asked {name} to share this chat", the person asked reads "Asks to
  share with {names}" with "Share" and "Not now", and both then read "Shared
  with {names}" or "Not shared with {names}". Everyone else sees only the
  message. A name in a pending request is plain text; it becomes a mention chip
  once the chat opens to them.
  `conversation/session-started` is a centered link row with the agent glyph
  that opens the new chat.
  `session/seed` (the message a chat was started from) is the same folded
  preview the unsent chat showed, at the chat's top.
- **Navigator**: an `@` mark while `attention.mentions` is set; conversations
  use a people glyph in the status slot (also in the phone hero's recent
  list), no shared marker (a conversation is shared by nature), and list
  beside ordinary chats (`lanePurposeOf` treats `conversation` as the
  ordinary lane). An unread conversation shows its count as a filled accent
  pill (`.session-unread-count`, `conversationUnread`; "99+" past 99) and a
  bold title in both navigators and the phone hero list, whose time is the
  last message's. Rows update live: every message republishes the chat for
  each reader. Conversations have Mute/Unmute in the row menu.
- **New-message alerts** (`notify.ts` `alertPersonMessage`, routed by the pure
  `planPeopleAlert`): a live `mention`/`message` inbox row
  - for the chat the person is reading on screen: no alert; the row is
    marked read;
  - Polyth on screen, another chat: a **message card** in the notification
    stack (`notify/ConversationCard.tsx`, record field `conversation`), one
    per chat so a burst updates it in place and brings it forward. It reads
    like a messenger: the newest sender's monogram in their colour (a small
    accent `@` when the burst mentions the reader), then the sender's name
    over the chat's title — or, once several people wrote, the chat's title
    over "Mentioned you · N new messages" — then the newest three lines, each
    voice named in its colour ("+N earlier" above them). The head is one
    button that opens the chat. Under the text, a reply field ("Reply to
    Ann", "Message Release planning") posts an ordinary person message as
    the reader (idempotent `clientOperationId`) and marks the chat read; a
    started reply keeps the card (sticky) until it is sent or cleared,
    "Reply sent" shows briefly, a failure keeps the words. Escape clears a
    draft, then closes the card. A request to open the chat to someone replaces
    the reply field with "Share" and "Not now" and says "Asks to share with
    {names}" (a failure keeps the card); the same answer stays available under
    the message in the chat. Lifetimes: 8 s (`message`), 10 s
    (`mention`); the desktop stack widens to 360px while one shows. Plus the
    completion sound, a light event vibration (phones; see
    [haptics](../mobile/platform-behavior.md#downloads-sharing-clipboard-and-haptics))
    and, with "Only in background" off, the OS alert, when the kind is chosen
    in Settings → Notifications;
  - Polyth hidden: the chosen OS alert (one per chat, `renotify`), unless
    Web Push is active, which covers it from the service worker.
  Reading a chat (on screen) clears its card, unread people inbox rows and
  OS notifications. Notification-centre rows of people kinds show the
  sender's monogram in their colour instead of the kind glyph. A chat is marked read only while the page is visible;
  coming back marks the open chat read. `message` alerts are on by default.
- **Conversations**: "New conversation" in the project menu opens a
  dialog/sheet: people with check marks
  (search appears above six members), the first message, then an optional
  title whose placeholder is the people's names. In a conversation,
  collaborators get "Start session" in the composer rail (a glyph on
  phones). Choosing messages replaces the editor with "N selected · Cancel ·
  Continue" in the same dock (a round check leads each row; rows toggle by
  click, Space/Enter, or a long-press on a phone; Escape cancels; state in
  `conversationSelection.ts`).
  Continue opens a dialog that quotes the chosen messages, then asks for an
  optional instruction, a title (the conversation's), a model (project
  default unless picked) and a one-time editable copy of the participants;
  with nobody left the new chat stays private.

### Team in the navigator

Contract and server rules: [Spaces §14.9](../architecture/spaces-and-tenancy.md).
Owner: `apps/web/src/team.ts`, `components/team/`.

- **Where**: in the wide desktop navigator, a row of the header block
  (`.sidebar-nav-block`) after the package action rows: a peer of the Agents
  row, drawn by the same `.sidebar-nav-row` rules with the same trailing
  chevron, its people hanging one column in under a hairline thread as the
  agents hang under theirs (`TeamSection layout="action"`). The compact
  drawer has no header block, so there Team is the first section of
  `.side-scroll`, above the pinned chats and the projects; the phone list
  (`MobileNavigator.tsx`) keeps it at the top. It is host shell, not a package
  contribution. It renders only while the open Space has other people
  (`useTeam().people`); someone alone in a Space never sees it, the same rule
  as every other people surface.
- **Rows**: the other people of the Space by name, each a monogram in their
  colour (`.person-mark[data-person-tone]`, tones assigned once for the whole
  Space so a person looks the same in every row). The rows reuse the
  navigator's project-card and session-row rules, so interface styles,
  density and hidden borders apply without their own CSS. The trailing zone
  shows, in this order: a check while the person is addressed, the unread
  count of the direct chat, or the title of a chat of theirs that is working
  now and that the reader can already open. Nothing says who is online.
- **Disabled accounts**: a member whose account is not active (disabled,
  suspended or offboarding) keeps the membership; the members route marks
  them `disabled` (`SpaceMemberDto.disabled`, `personAccountDisabled`).
  Team hides them, with their direct chat, unless the reader turns on
  *Disabled accounts* under *Show in list* in the navigator's list options
  (offered only while the Space has one; device-local,
  `polyth.sidebar.teamShowDisabled`). Shown, the row is gray
  (`--control-disabled-ink`, gray mark) with a neutral *Disabled* tag; it
  reopens an existing direct chat and is inert without one. Nobody can
  address a disabled account: the "To" picker, the new-conversation dialog
  and Ctrl/Cmd-click skip them (`addressablePeople`), while a direct chat
  with them still takes their name.
- **Pressing a person** opens the reader's direct chat with them. Without one
  it shows the unsent chat addressed to them. While an unsent chat is being
  addressed, a row adds or removes that person instead; Ctrl/Cmd-click always
  does. The section folds from its header (`polyth.sidebar.teamFolded`): in
  the header block the whole Team row is the one toggle (←/→ fold and unfold,
  as on the Agents chevron) and its chevron only shows the direction; a
  folded header carries the sum of unread direct messages.
- **Chats under the people**: conversations that belong to no project (the
  people room, `Project.people`) other than direct chats, which their person
  row stands for. Desktop draws them with `SessionList` (`hidden`,
  `quietWhenEmpty`), the phone with its own rows. The room is never a project
  in a list, a picker, a move target or the fallback active project
  (`rootProjects`, `replacementActiveId`).
- **The workspace stays put**: a chat in the people room has no project, so
  opening one does not switch the active project (`activateProjectSession`).
  New chat, the project marks and every pane stay on the project the person
  was in; `homeProjectFor` covers a boot that lands on the room itself. Panes
  and project-scoped widgets read the open chat through one host seam,
  `workspaceSessionId()` (`store.ts`, `@polyth/web-sdk`, `webHost.ts`), which
  is null while the open chat lives in the people room: they behave as on the
  new-chat screen of that project. A package that pairs the workspace project
  with `activeSessionId` directly sends a chat the server refuses for that
  project.
- **"To" on a chat not yet started** (`NewChatPeopleRow` on the composer
  card): the addressed people, each removable, and an Add people menu. With
  recipients the composer is the people-only conversation composer (no model,
  no agent controls, no project or worktree chips), the screen names who the
  chat is with and says who can open it, and Send creates the conversation in
  no project (`sendToPeople`; one person is `direct: true`) and opens it. The
  navigator's New chat row clears recipients; so does opening any chat. Typing
  `@Name` in an ordinary new chat keeps its meaning (a mention in a chat with
  the agent) and never fills "To".
- **A direct chat** is titled with the other person's name in its header and
  wherever it is listed or named (`sessionDisplayTitle`: rows, phone header
  and island, the delete confirmation); its header has no "With …" line. Its
  audience cannot change and it cannot be archived, so its menus offer no
  Archive, Share or Rename (`sessionVerbs`) and mentions offer no sharing.
- **A person row with a direct chat** has the chat row's trailing menu
  (`PersonChatMenu`): Mute or Unmute notifications, and Delete chat for whoever
  may delete it. A person without a direct chat has no menu.
- **Start session from a project-less conversation** asks for the project the
  agent will work in (`ConversationStartDialog`, default: the home project);
  the conversation itself stays in no project.
- **The Start dialog's Model field** is the composer's picker with the same
  inputs: the models of the agent the project routes to, the agent tabs in its
  header (`modelPicker.header`) and, while searching, the models of every other
  agent that can run there (`useOtherHarnessModels`). Nothing picked starts on
  the project's route ("Project default"); an agent alone starts on that
  agent's default model and the field says so ("Pi default"); a model starts
  on its own agent. Changing the project clears both.

Known limits: the phone layout is source-changed and screenshot-checked in a
phone-sized browser, not device-verified. People have no presence. A person
row cannot be reordered, pinned or hidden.

### Team tasks in a chat

Owned by `packages/team-tasks`; the host names none of it. Rules:
[Spaces and tenancy §14.10](../architecture/spaces-and-tenancy.md). Source-inspected
and unit-tested; not live-verified.

- **Entry:** while choosing messages of a conversation, **Make task** sits in the
  selection bar before Continue (disabled with nothing or more than 50 chosen).
  Person messages have no action bar, so there is no per-message action. The
  bar wraps on a narrow screen.
- **New task dialog** (dialog; sheet on phones): Title (first chosen message,
  one line, ≤80), Brief (the chosen messages, one per line), Builds (the
  conversation's people and You; default: the first message's author), Reviews
  (Nobody yet or anyone but the builder; default: You when not the builder),
  Project only for a conversation of no project (default: the workspace
  project). One primary button, **Create task**.
- **Block** (`team-task/created`, folding later updates): the activity-block
  family, no plate, outline or shadow. Mark in the mark column, "Task · by
  <name>", title, brief clamped to three lines with Show more, "Builds — …" and
  "Reviews — …", then `Brief · Plan · Build · Review · Release` (passed stages
  dim with a check, current in ink, later faint; Done checks all). Actions: the
  builder's **Start** (the one filled button) while no chat builds it; **Open
  task chat** for a reader who can open that chat; **Move to…** for the three
  task people. A reader is named "You"; an unknown person "Someone".
- **One mention of the title.** Creating a task posts the title as a person
  message that mentions builder and reviewer (the ordinary mention, unread and
  notification chain; also what search, the row preview and a client without
  the package show) and records its seq on the task (`noticeSeq`). The block
  stands for that message and, once started, for the host's "started a session"
  link to the task's chat (`meta.covers`, below), so the conversation shows the
  title once; a jump to the message lands on the block. Without the package
  both rows are drawn again.
- **Start** opens the host's start-session dialog over the conversation with the
  task's messages, title, brief as the instruction and project, and an empty
  people list: the new chat is private (the dialog adds nobody; share it
  afterwards). The person still picks the model and confirms. The new chat is
  then attached to the task. Every Start of one task uses the same operation id,
  so pressing it again answers the same chat and attaches it.
- **The task's chat:** `Task · <Stage>` (`session.header.status`, registered
  as words): beside the title on the desktop, on the quiet line under the title
  on the phone and in the head of the phone's session menu, which is where it is
  found while the phone's title is hidden (the default). The stage word, dim,
  is on its navigator row (`session.list.badges`), desktop and phone. Rows show
  it for tasks the reader is on or has already loaded.
- **Host seams** (generic, `@polyth/web-sdk`): `host.conversation.registerSelectionAction`
  (`ConversationSelectionAction`: the host draws a quiet button and passes
  `sessionId`, `seqs` and `done`) and `host.conversation.openConversationStart`
  (`ConversationStartRequest`: `sessionId`, `sourceSeqs`, `title`, `prompt`,
  `projectId`, `participants` `"conversation"` (default) or `"none"`,
  `clientOperationId` sent to the start route in place of the dialog's own,
  `onStarted(sessionId)`; false when the reader may not start from that
  conversation).


### Long tool calls and incomplete answers in the timeline

Host-owned (`apps/web`), not a package seam.

- **Running tool pulse.** The server's live-only `tool/progress` frame
  (`{ sessionId, callId, at }`, Codex/Claude/ACP, at most every 2 s per call,
  never in history) is handled in `sync.ts` and kept in `toolProgress.ts` as
  ephemeral client state: only the time *this client* received the newest
  frame. The frame's `at` (adapter clock) is never displayed. Frames for
  another session are dropped and none reach sync listeners. An entry is
  cleared by the call's `tool/result`/`tool/error`, by `turn/stopped`, by a
  subscription to another session and by `close()`.
- A running call shows its elapsed time from the call's start event (the
  status mark switches to minutes from 60 s: `8m 50s`, not `530.0s`). Each fact
  appears once (`ToolPulse.tsx`). The collapsed activity line appends
  `· 4m 14s · last output 6s ago` after the step. While the block is open, that
  tail is hidden, because the row's status mark carries the time. Once a frame
  for that call has arrived, the expanded row adds one line under it: "Last
  output 6s ago". Without frames nothing about output or silence is claimed,
  since "quiet" would only restate the elapsed time. In the last two minutes
  before the server's silence watchdog (`TOOL_SILENCE_HINT_MS` 8 min,
  `TOOL_SILENCE_STOP_MS` 10 min), the line becomes the countdown. That is
  "No output for 8m 25s · Polyth stops it in 1m 35s unless it prints
  something" once frames exist, or "Polyth stops it in 1m 10s unless it
  finishes" without them (the watchdog counts from the start there). The line
  names who stops it and on what condition in place, because a bare "stops in
  1m" read as "finishes in 1m" and a tooltip reaches neither touch nor a
  screen reader. The collapsed tail reads `· 8m 50s · auto-stop in 1m 10s`.
  While the countdown shows and the call is not kept, a small ghost
  **Keep running** button follows the text (host `Button`, 44px hit area on
  touch via negative block margin). It calls `api.keepToolRunning`; the
  countdown goes away when `tool/keep-running` arrives (the reducer sets
  `ToolMsg.keptRunning`), focus moves to the replacing line, and a failure
  shows a short inline alert. A collapsed block, or a block holding a single
  call, never draws that line (its header names the call with the compact
  tail, inside the header's toggle), so there `ToolKeepRunning` puts a bordered
  **Keep running** into the block's live-Stop slot, before Stop so Stop never
  moves; on success focus returns to the block's line. Without it the countdown
  had no action in the most common view. A kept call reads "No output for 8m 25s · kept
  running" (collapsed tail: `kept running`) with no countdown; when a judge
  kept it (`tool/keep-running` with `via: "judge"`, `ToolMsg.keptBy`), "No
  output for 8m 25s · a judge kept it running" (tail: `kept by a judge`), so
  nobody thinks they pressed it. From 50 minutes
  after the start (`TOOL_HARD_HINT_MS`) every call, kept or not, reads "Polyth
  stops it in 5m: commands run at most 60 minutes" with no button, because the
  server's hard ceiling (`TOOL_HARD_STOP_MS`) applies regardless.
  While a person's card for the call is open (an approval, a question or a
  Credential Vault form of this session, correlated as the server's
  `toolAwaitingRequest` does; `apps/web/src/toolAwaiting.ts`), the server
  pauses both clocks, so the call shows neither countdown nor Keep running:
  the tail reads `waiting for approval` / `waiting for an answer`, and the
  expanded line "Waiting for approval · Polyth won't stop it while it waits".
  Once the card is answered or expires, the ordinary pulse returns.
  The policy sentence ("Polyth stops a command after 10
  minutes with no output.") is the tooltip. The countdown uses the strong ink
  at weight 500, with no colour signal. The pulse uses the summary row's text
  column and is words only: no dot, border or spinner of its own, and no
  motion. A test step's glyph is a flask: a check mark next to a running
  spinner would read as "passed". A block holding one call names it once: when open, the block header
  stays the only toggle and keeps the tail and Stop, and the call shows only its
  details (`ExecutionRow` `headless`). The agent's status line above the
  composer names the running call with the row's own words through
  `executionSummaryWords` (`execution.ts`), e.g. "Running tests · web".
- **The glyph names the action.** A step's line is its glyph and its content.
  Where the two already say what happened, the line carries no action word,
  so the content gets the whole row: a web search is the telescope and the
  quoted query, a page the globe and its address, a plain command its
  description or program, a code search its pattern, a file its name and
  folder ("styles.css apps/web/src", not "styles.css Edited · apps/web/src").
  The folder is relative to where the chat's files live (`sessionFilesRoot`):
  its own worktree for an isolated or worktree chat, else the project, so the
  row never opens with the copy's absolute path.
  `ExecutionPresentation.wordless` marks such a step and
  `executionLineWords` gives the row and the activity block's live line their
  words; the content then takes the name's ink (`.tool-preview.lead`,
  `.activity-ticker-preview.lead`). The word stays where it says more than the
  glyph ("Ran tests", "Reviewed changes", browser, MCP and subagent steps, a
  search scoped to a folder) and where a step has no content to show. The
  full words are never lost: they are the row's accessible name and the live
  line's part of the block's name (`spoken`). A line with no glyph keeps a
  word, in its shortest form: the status line above the composer says
  "Reading · example.com/page" for "Reading a web page"
  (`ExecutionPresentation.brief`, `McpCallView.brief`). Do not add a caption
  to a step whose glyph and content are enough; give the step a distinct
  glyph instead.
- **Action wording.** Every step has two names, never an imperative: the
  in-progress form while it is pending or running ("Searching", "Picking a
  subagent model") and the finished form once settled ("Searched", "Picked a
  subagent model"). `ExecutionPresentation.activeLabel`/`label` and
  `McpCallView.activeTitle`/`title` carry them; each message key `X` used as
  an action has an `X.active` twin (`ActionKey`/`actionWords` in
  `toolCallView.ts`, so a missing twin fails typecheck). Translations keep the
  finished form free of the agent's gender (uk "Прочитано", in progress
  "Читає"). A collapsed plain shell row shows the agent's `description` or
  only the program name, never the arguments: they can carry tokens and the
  words reach the status line and notifications. Harness transport is named
  by the tool it carries: Grok/Cursor ACP kinds (`other`, `tool`, `think`…)
  by `variant`/`_toolName`/MCP fields or, failing that, their argument shape;
  harness bookkeeping (TaskCreate, AskUserQuestion, Skill, ToolSearch) by
  what it did, never as a file operation or a raw tool id.
  `fmtDuration` drops zero parts ("1m", "2h 5m").
- **Incomplete answer.** `turn/incomplete { turnId, kind, autoContinued }`
  reduces to a `notice` row with topic `turn-incomplete`
  (`TurnIncompleteNotice.tsx`). It is a footnote of the agent's turn in the
  agent's column, set like the model line (meta size, no icon, disc or
  outline), so it never reads as a message from Polyth. `length` reads "The
  answer was cut off: it reached the reply length limit", and `empty` reads
  "The agent stopped without answering". With `autoContinued` it adds the
  muted "Polyth asked it to continue." (that hidden continuation stays
  hidden). Otherwise, while the notice is the chat's newest row and no turn or
  send is in progress, an accent text action **Ask it to continue** (it sends
  a message, so it never reads as "show the rest") follows the fact and
  wraps with it. It sends the ordinary visible message `Continue` through
  `sendMessage` (never `hiddenUserMessage`). Its hit area reaches `--hit-min`
  on coarse pointers without moving the line. Unknown fields are ignored and
  an unknown `kind` renders nothing.
- **Cancelled request.** Stop closes unanswered requests (`*/expired`, reason
  `turn-stopped`). The card leaves, and the conversation keeps its outcome: an
  approval or Vault form becomes a `request-cancelled` notice
  (`RequestCancelledNotice.tsx`), the same footnote with the redacted request on
  one ellipsized line; a question's record reads "Cancelled: the work was
  stopped". The call that waited is marked `neverRan`, so the activity header
  never counts it as run ("Not run"), and a cancelled block's mark is muted:
  red stays for failures. A subagent's mirrored approval is told in its own chat.

### 3.1 Host catalog pickers

The Canvas add-widget menu uses the host-owned compact catalog treatment in
`workspaceCatalog.css`. Catalogs with more than four choices keep search and the
package filter at the top, group results by the owning package, and use metadata
rows instead of oversized cards. A picker with one to four choices drops that
chrome and uses a compact action strip/grid instead. The Canvas picker adds
category, supported-zone, and capability details and toggles canvas visibility
in place. Package grouping/filtering is presentation metadata: it does not grant
package authority or change widget placement rules.

#### Phone Workspace editor

The phone Workspace (`WorkspacePanel.tsx`) is one live grid that is also its
own editor, the way an iOS Home Screen is; there is no Edit switch.

- **Entering.** Holding any item still for `ARRANGE_ACTIVATE_MS` (420 ms, any
  pointer) turns editing on and lifts that item at once, so the same press
  carries on as a drag (`useArrange` `activate`, which renders editing with
  `flushSync`; the copy rises from where the item sat under the finger, and
  whatever the mode change reflows glides there by FLIP). The held item sinks
  slightly while the hold builds (`data-arrange-pressing`, CSS `scale`). Holding
  an empty spot does the same without a lift, and the *Edit* button under the
  grid (with an "or hold any item" tip) is the way in without a long press. A
  moving finger is always a scroll.
- **Editing.** The header trades Back for Add (+) and Done (`dismiss="none"`,
  `headerTrailing`); Done, Escape or a tap on an empty spot ends editing, and
  the Back swipe is off meanwhile. Every item jiggles — CSS `rotate` only, a
  stable per-item phase (`--jiggle-phase`), smaller for full-width rows, paused
  under the Add page, under a package window and on exit, off with reduced
  motion — and carries its controls: a corner minus removes (the item shrinks
  away, the rest closes up), a widget's size pill cycles its sizes, headings and
  labelled dividers are edited in place, arrow keys (Home/End) move a focused
  item and Delete removes it. Widgets and layout elements get a card drawn just
  outside their box (`::before`), so nothing moves. A floating dock shows the
  hint until there is something to undo, then Undo; it is near-opaque, not
  blurred, so it never re-filters a jiggling grid. Undo walks back every change
  of the editing session (a burst of typing in one label is one step); *Reset
  to default* restores the project's default arrangement and is undoable.
- **Live widgets stay mounted** in both modes; while editing, launchers' and
  widgets' own content is `inert`, so a press reaches the item. A widget with
  nothing to show (a session widget with no chat open) is left out of the
  Workspace and shown dormant while editing, so it can still be moved or
  removed.
- **Add page** (`WorkspaceGallery.tsx`, `workspaceGallery.css`): a full-height
  page drawn as the sheet's own top layer, moving with the phone stack grammar —
  in from the inline-end edge; Back, Done, Escape or a swipe (the grid peeks in
  behind) pop it. A large search field needs every word of the query in the
  title, description or package and ranks title hits first, marking them
  (`searchPanelItems`); All / Widgets / Apps / Layout filters carry live counts.
  Without a query the page shows *Suggested for this project* (the kind's
  default widgets not placed when it opened), every app as a tile grid (three
  across up to a 420 px page, as the Workspace itself), each package's widgets
  A–Z, then the layout elements (`panelGallerySections`); sections longer than
  their preview (9 apps, 4 widgets) fold behind *Show all*. Apps already placed
  when the page opened sort last, fixed for the visit. Everything renders
  metadata only, never a live widget. A tap adds — an app joins the other apps,
  anything else goes to the end (`insertPanelItem`); a tap on an added
  single-use item takes it off; repeatable items add another. Back on the grid,
  the newcomers are marked once and brought into view.

Reordering is `workspaceArrange.ts`. While editing, a touch lifts an item after
a 220 ms press without moving (a swipe still scrolls); a grip (`gripProps`, for
a list that wants one) lifts at once (`touch-action: none`); a mouse or pen
drags after 4 px. A pointer move only transforms
the lifted copy (drawn inside the sheet) and re-aims; React renders only when
the hole moves. Aiming reads the resting geometry measured after that render,
in the scroller's content coordinates: an item counts as passed once the held
item's centre (a row's: the finger's inline position) is past its middle in
reading order, with a 10 px stickiness margin that cannot oscillate. Neighbours
glide by FLIP (Web Animations, `--motion-normal`) from wherever they are on
screen, on layers they keep for the whole drag; each move stops, reads, then
writes, so it costs one style and layout pass. The list auto-scrolls near its
edges (scroll anchoring is off meanwhile); once lifted, page scrolling, the
system long-press menu, text selection and the browser's own drag of an image
or link are blocked. Blocking the scroll needs the no-op non-passive
`touchmove` listener the engine keeps on the list: WebKit and Chromium decide at
touchstart whether a touch's moves can still be cancelled. Escape or a
cancelled pointer puts the item back; a kept touch move lands with a haptic tap.
The order is saved once, on landing, through `permutePanelItems`, which keeps
items this device cannot draw in their slots. The navigators move projects
with the same engine (see the navigator above).

### 3.2 Rail and zone editor

Every icon rail and shell zone (top rail, right rail, sidebar toolbar, header
actions, composer, status bar) opens the same editor from its Customize pencil:
`CustomizeZoneButton` → `RailEditor.tsx` (`railEditor.css`, model in
`railEditorModel.ts`). Desktop and tablet get an anchored panel (vertical rails
open beside themselves so the rail stays visible); phones get a tall sheet.
The panel shows "Shown here" as single-line rows in rail order (drag, or
Alt+↑/↓ on the handle, through the shared `railDrag.ts` engine; minus removes),
then compact tool and widget tiles. Search appears only past
`RAIL_EDITOR_SEARCH_THRESHOLD` items. A zone that is not a widget slot (the
navigator's New chat + quick actions block) omits `slot` and passes its own
`dragId` and entries.

The pencils are revealed by the workspace Edit mode or by Shift held with a
mouse (`useShiftArmed.ts`, which raises `body[data-shift-held]`). While a text
field has focus, Shift is mostly a capital letter or Shift+Enter, so there it
arms only after `SHIFT_HOLD_IN_TEXT_MS` (500 ms) held alone; any other key
cancels the hold. Without that, the new chat — whose composer keeps focus —
could never be customized with Shift (`customizeZones.test.ts`). The hold
applies only while the hand is on the keyboard: opening a chat focuses its
composer, so a hold every time delayed Shift+hover on navigator rows and read
as needing another mouse move. Once the mouse has travelled more than 3 px
since the last typed key or click, Shift arms at once even in a text field, and
travel during a pending hold ends the wait. Key events
are read in the capture phase, so a component that stops propagation cannot
hide them. They still miss a Shift pressed while focus is in an iframe or
another window, and a lost keyup leaves the mode on. So every mouse event
also reconciles the state from its `shiftKey`: released disarms, held alone
arms (with the same text-field hold, and not after another key made the hold
typing).

One home per icon (`railPlacement.ts`): a capability launcher lives in exactly
one place — the top rail (primary tier), the right rail (more tier) or one
zone as its launcher widget (`capability:<id>`, or a dedicated one: the header
bell `notification.bell` IS the Notifications launcher, so a bell and a
Notifications rail icon are never both drawn). Tiles of items shown elsewhere
carry that rail's name and adding them moves them (`placeCapability` /
`removeCapability` leave the old home first). Legacy layouts that still hold
both are drawn once: a visible launcher widget wins and the tier rails skip
it. A widget that is not `duplicatable` is shown in at most one shell area:
on load the first visible instance in `UI_SLOTS` order keeps it and later
ones stay placed but hidden. Nothing in a rail is pinned or locked: Terminal
and Workflow only *start* on the top rail (`defaultPinnedTop`, until the
person places them anywhere) and, like every launcher, widget and panel
button, can be reordered, moved to another rail or hidden (a hidden launcher
stays reachable from search, its shortcut and the rail editor's tiles).
Right-rail panel buttons that are not capabilities (slot-contributed panels,
`railPanelSurfaces`) reorder within the right rail and hide through a
Technical placement under their id. The account menu (Edit mode, Your
account, About, the tour, All settings) has a home the window layout gives it
(the bar, or a column's foot: `shellLayout.ts`) and can also be one rail item,
`shell.account` (`ShellDock.tsx`), hidden until the person drags it from that
home (an HTML5 drag carrying `widget:shell.account`) or adds it from a rail
editor. While a rail draws it, its home stands down; the home counts the
mounted rail item (`accountRailPresence.ts`), not the layout record, so a rail
the window does not draw (a collapsed or tree navigator, a tablet without the
launcher strip) leaves the account at home and the menu is never out of reach.
Edit mode's Undo/Done stay at the home.

**Four draggable rails.** The top rail (left of the header), the right rail,
the top-right header rail (`HeaderActionsRail` in `Header.tsx`, areas
`session.header.actions` then `app.header.actions`) and the navigator's
Project rail (`components/sidebar/ProjectRailTools.tsx`, area `sidebar.rail`,
drawn under the project icons) are `railDrag.ts` zones `top`, `right`,
`header` and `sidebar`. Each rail draws ONE order the person controls,
mixing its launchers, panel buttons and placed widgets
(`components/RailZoneWidgets.tsx`) as drag items: a launcher —
tier icon or launcher widget — under its capability id, any other widget as
`widget:<instanceId>`; legacy slot contributions render in place and do not
move. Drag (long-press on touch) or Alt+Arrow reorders; dropping on another
rail moves the item there through `commitRailZoneOrder`, which leaves the old
home first. A rail accepts a widget only where its definition supports one of
the rail's areas (`railWidgetFits`); Search, Settings, History, the bell and
the account support the header, top, right and Project rails. The bell
arrives on a tier rail as its own widget, not as a Notifications tier icon,
so it keeps its unread count; the header and Project rails accept any launchable
capability whose launcher widget fits them. The Project rail stores its order
as the `sidebar.rail` placement order. A header order is
mapped onto its two areas with the fewest moves (`headerRailSlots`). The top
and right rails store their whole mixed order (`railOrder.top/right` in the
capability layout record, written by `commitRailZoneOrder` together with the
launchers' tier ranks): a drop anywhere lands exactly where it was dropped
and survives reloads. `orderRailItems` reads it: stale ids drop, and an item
the order does not mention yet — a new arrival, or every item of a rail never
rearranged — keeps its place right after the item it follows in the rail's
natural order (tier launchers, then panels, then placed widgets), so an
existing layout looks exactly as before until its first rearrangement. A
launcher already living in a rail as its widget is only reordered there,
never converted to a tier icon. The keyboard path between rails is the zone editor: a tile shown
elsewhere moves the item here. The header editor lists and reorders the row
exactly as drawn. While Shift-customize is held, placed widgets in the widget
rails carry SlotHost's HTML5 drag instead of the rail's pointer drag (so they
can be dropped onto the Canvas, the status bar or another widget area) and
show even when unavailable; built-in tier launchers keep the pointer drag.

**Pulling an icon off its rail.** An icon dragged away from *every* rail and
released is removed, the way an icon leaves the macOS Dock. "Away" is farther
than `REMOVE_DISTANCE_PX` (50px, straight-line) from the edge of each drag zone
and of the project rail (`data-rail-region` on `.sidebar-project-rail`); between
a rail's 28px hit area and that line a release still puts the icon back, as
does one outside the window. The verdict is shown before the release: the
source rail closes over the gap (`RailDragState.removing`, so neighbours glide
together through the same FLIP as any preview), the ghost goes translucent with
a danger ring and carries a "Remove" pill (`raildrag.remove`, a sibling of the
ghost body so it stays level, and carried below the ghost within 44px of the
window's top edge so it is never cut off). A pointer already past the line
disarms only 6px closer (`REMOVE_HYSTERESIS_PX`), and returning onto a rail or
pressing Escape reverses it. On release the ghost swells and dissolves in a
puff of smoke (`playPoof`: a core and six puffs, transform and opacity only,
about 480ms, theme-aware ink, every node removes itself and a timer backs the
animation events; reduced motion, the in-app setting and low-resource desktop
just remove the icon) and the zone's `remove` runs. `removeRailItem`
(`railPlacement.ts`) is the editor's minus: a placed widget is hidden in place,
a launcher or panel button moves to Technical, so the icon stays one click away
in the editor, search and its shortcut. A zone opts in with `remove` (and
`canRemove`): `top`, `right` and `header` do; the editor's list and the view
tabs do not, and a widget its package marks `requiredVisible` is neither offered
the pill nor removed. A touch drag ticks (`haptics.ts`) when the verdict changes
and when the icon goes, since a finger hides the ghost.

**Dragging a launcher in from a window.** A launcher offered outside the
rails — today every Custom actions tile (`ActionTile.tsx`) — can be dragged
straight onto a rail. The source only calls `setDragCapability` (`dnd.ts`)
with its capability id; the host's document-level
`installExternalCapabilityDrag` (installed once in `init.ts`) sees the
`CAPABILITY_MIME` drag, arms the rails through `beginExternalRailDrag` and
lets the rail under the pointer show the same landing slot a rail-to-rail
drag does. Each rail opts in with `externalMime: CAPABILITY_MIME` and spreads
`useRailDragZone(...).dropProps` onto its drop container; only a rail whose
`accepts` really takes that id highlights and accepts, so an action scoped to
another project is refused. The payload is read on `dragover` (never in
`dragstart`, and never before the drop in Firefox), and the drop persists
through the same `commitRailZoneOrder` — one drag can therefore both reorder
within its own window and place the item on a rail.

**Curated header rail.** By default the top-right rail holds exactly Search,
Settings and Notifications (`HEADER_RAIL_DEFAULT_WIDGETS` in
`widgets/widgetLayout.ts`). Any other widget whose default area is a header
area — Session history, the header Goal and Auto-approve twins, package
header icons — starts hidden there (still placed, one click away in the
editor); their composer counterparts keep their own defaults. A layout saved
before this is curated on load (`curateHeaderRail`) only while its header is
still pristine — every pre-curation default it holds (Search, Settings,
Notifications, History, header Goal, header Auto-approve) still shown in its
default area; a person who already rearranged the header keeps it. Visible
header widgets still in the area the standard arrangement put them are then
hidden (still placed); anything the person moved into the header and unknown
ids are kept. An item whose package registers after the layout is read is
listed in `headerRailPending` and decided when its definition arrives
(`ensureWidgets`). The `headerRail` marker is only a fast path: an older
client that drops it makes the next load re-check, and a header changed since
is no longer pristine. The non-duplicatable dedupe runs after the curation. The account menu beside the rail is not a rail
item.

**Default arrangement** (`projectCompositionPlan.ts`). A project that was
never arranged — a new one, or one whose `capabilityLayout` record was deleted
to reset it — receives one complete, explicit placement for every capability
(`defaultCapabilityPlacements`), recorded with a `defaults` version marker.
Each package declares `defaultRails` on its capability: per project kind (each
of the project's directions, or `general` for a project without any) the
launcher starts on the `top` or `right` rail; an unlisted kind starts it under
More. Several directions take the most prominent rail any of them asks for. A
capability without `defaultRails` keeps its `standardTier` where its package
auto-places (`autoPlacesContribution`); an explicitly included package always
gets a visible rail. A private room (`Project.parentProjectId`) is never a
project of its own in any picker, list or rail: `rootProjects` removes it, and
anything about the project (settings, appearance) resolves through
`rootProjectId`.

A project says nothing about other people until someone else really works in it
(`Project.othersHere`); `sharedWith` only counts who could open it. Then its ⋮
menu offers New chat just for me, which starts a chat in the person's room. A room
with chats shows one row after the project's chat list (`PrivateRoomGroup`), with
or without anyone else around: Only me, its count, and a dot while it's closed and
a chat behind it waits. It opens in place, opens itself when the person arrives in
the room, and goes away with the last chat. There is no switch: shared and private
chats never hide each other, and search reaches both. A room's waiting chats count
toward its project on the rail and the phone's project row.

Silence is the norm: a chat only its person reads says nothing, and nothing sits
above the composer. `othersRead` decides whether a chat speaks: someone else's chat
or one given to someone by name always does, and one merely open to the whole Space
does once someone else works in its project. Such a chat gets `ChatAudienceChip` at
the far end of the composer's model row, which opens its sharing, plus the
navigator's shared mark and Continue privately in its menu and in that dialog, which
starts a room chat quoting only the title. What was already said stays where it was.
Which memory the agent has is one line in the context card
(`composer.context.details`), only among other people.

A note the agent offers for the shared memory asks nothing (`ShareOffer`). It works
as the person's note from the start. In a private chat among other people, one line
under the reply that saved it (`session.timeline.after`) says so and offers Share…,
which opens the exact text, who will see it and one Share action. That acts at once,
with Undo in the notification. The next message lets the line go: it only shows while
the note's `shareProposedAt` is newer than the latest prompt, so ignoring it leaves
nothing to clean up. A chat makes one offer of at most 600 characters; anything else
stays a plain note. Project settings → Memory → My notes offers the same Share… in
place under any note in Only me in this project. Alone in a project there is no line
and no Share…, and My notes appears only with notes in it (`othersHere`). While the
records are being searched My notes is hidden (a draft there survives): the search
does not cover it, so it must not read as more results.

A person's Personal project (`Project.personal`, §3.3) is
the `personal` kind whatever its composition says (`projectKinds(…, { personal })`,
`RailPlanOptions`): only launchers that list `personal` start on a rail —
today Files, Agents and Planner on the right rail, the top rail empty — and
everything else, standard tier or not, waits under More. While every project
shares one interface (§3.4) it plans as General like the rest. The same set
drives the phone Workspace (no default summary widgets for `personal`) and,
in that project, the tablet shortcut rail, which shows the project's rail
launchers, Notifications and Settings instead of the account's pinned
`mobileShortcuts`. Rails are capped — the top rail keeps
`DEFAULT_TOP_RAIL_LIMIT` (5) launchers by `standardRank` and spills the rest to
the right rail, which keeps `DEFAULT_RIGHT_RAIL_LIMIT` (6) launchers it can
draw (a right-pane destination); one launcher per package per rail. A rail
may start empty (a Home project has no right rail). Capabilities that arrive
later take the same per-project decision (`capabilityArrivals.ts`). Any
rearrangement by the person drops the `defaults` marker, so neither a later
plan nor project setup ever replaces it. The mobile Workspace panel, until
customized, lists the same launchers in rail order (an unarranged project gets
the standard launcher set), followed by its project kind's glanceable summary
widgets — each widget asks for that with `panelDefaultRanks` (per project
kind, lower first, ties by id; `defaultPanelWidgetIds` in `workspacePanel.ts`
names no package), taken round-robin across directions, capped at `MAX_DEFAULT_PANEL_WIDGETS` (4), skipping widgets
of disabled or project-irrelevant packages and showing none until the
project's composition is known. A widget that reports itself unavailable (`isAvailable`) is omitted outside
edit mode: a session card such as Session usage, or Usage limits in its
default `current` source, disappears until an active session exists instead of
drawing a "No active session" empty state (edit mode still shows it so it can
be reordered or removed). Full-surface views stay launchers. Agent
actions (`session.work-status`) and Activity timeline (`session.activity`) are
technical diagnostics and are never a default; they remain in the library.
The defaults are recomputed, never persisted: the first edit saves the layout.

**Command launchers** (`kind: "command"` on a capability). A capability that
acts on a press instead of opening a destination — every custom action is one
(`custom-action.run.<id>`) — may sit on any rail without a pane (the right
rail counts it as drawable, `railDestinationIds`), is never active (no
`aria-pressed`), never closes the open pane (`toggleCapability` only calls
`open()`), and is its own launcher rather than sharing its package's one slot
(`uniquePackageLaunchers`). A capability's own `icon` (a monochrome component
taking `size`/`strokeWidth`) wins over its package mark in `railIconFor`; it
renders as the rail's direct `svg` child so the rails' glyph sizes apply.
What a press shows is the package's: a custom action opens its Terminal tab
or shows its run as a result notification (`host.notifications`, §4.8).

<a id="view-tabs"></a>**View tabs** (`HeaderViewTabs.tsx`, model `viewTabs.ts`). Chat, Canvas
and every primary workbench profile (Tasks, Creative Studio…) form one
customizable rail beside the brand: drag a tab (long-press on touch,
Alt+←/→) to reorder it, and its Customize pencil opens the shared
`RailEditor` to reorder, hide or bring tabs back. Every tab can be hidden,
Chat included (the brand still returns to Chat). Visibility keeps its
owners: Canvas is the project's `canvasEnabled`, an optional profile its
`workbenchProfiles` offer; Chat and always-offered profiles are hidden
through `viewTabs.hidden`, and the order is `viewTabs.order`, both in the
project's capability layout record (setting them never drops its `defaults`
marker). The tab this device is on is always drawn so it can be left; a
switch with a single drawn tab is omitted unless the person can bring hidden
tabs back from it (`viewTabsRailMounted`): Edit mode, its editor open, or a
held Shift while some tab is hidden. Settings → Appearance → Density and
rails → *View tabs* opens the same editor (`ViewTabsSettingsButton`), the way
back on touch, which has no pencil outside tablet Edit mode, and in the
wide `bare` layout, which draws no tab rail at all. Drag ids are
`tab:<id>`, so a tab never lands on a launcher rail. The tab group wraps its
26px segments instead of taking `--control-h-sm`, so it is exactly as tall
as the top rail's pill beside it in every style and a selected segment never
spills out of it; selection is the plate and the label ink, never a heavier
weight that would widen the tab. There is no header ⋮
"More workspace tools" menu: the top rail draws exactly what was placed and,
short of room, scrolls sideways from its start while the session title keeps
240px.

Edit mode reveals the pencils on touch tablets too (`min-width: 481px` with a
coarse pointer; header pencils take a 40px target there); the transient Shift
reveal stays mouse-only. Edit mode is one switch (`header.editMode`) in the
account menu and, on the tablet bar, at the top of the More (⋯) menu, which
is tablet chat's only way in since its bar has no account menu; the plain
`workspace-edit` tool row is not repeated under More tools. Tablet chat in
Edit mode brings back the brand and view tabs, so their pencil is reachable.
While editing, **Done** (`EditModeDone`, `Header.tsx`) stands beside the
account menu wherever the layout puts it (bar, navigator foot; a check
button in a narrow rail) and on the tablet bar, and turns Edit mode off.
**Undo** (`header.editUndo`) sits just before it, disabled until there is a
step. Both stand at the height of the controls beside them, whichever bar
hosts them (`--shell-control-h`, [styles](styles.md)); Done keeps a finger's
reach through `::after` where that height is under `--tap`.
Ctrl/Cmd+Z does what Undo does outside text fields. Undo's history
(`editModeHistory.ts`) holds this editing session of one project: every
local write of a shared presentation record
(`subscribeProjectPresentationWrites`) keeps the raw records from before it,
and Undo restores the last snapshot as an ordinary local edit that the
stores re-read and that syncs (`restoreProjectPresentationSnapshot`). So it
covers view tabs, rail buttons and placement, Canvas widgets and the
Canvas/profile offers; leaving the mode or the project, or a change arriving
from another device, tab or the shared-interface switch, starts it over. The
new chat's touch edit mode (`HeroEditMode.tsx`, device-local hero board) and
the phone Workspace (its own Undo) are outside it. On touch, holding the top
bar for 550 ms — a tab, a tool or empty space, not a text field, open menu or
pencil — turns Edit mode on (`editModeLongPress.ts`) and swallows the tap that
ends the hold; coarse pointers get no text selection or callout in the bar.
Settings →
Appearance → Density and rails → Rail size and spacing → *Set each rail* → **Icon spacing** (`ui.railSpacing`, 0–20 px,
default 6; records saved before the setting existed keep 4) publishes `--rail-gap`, the gap of the left, right and top rails;
coarse pointers never go below 8 px. The left rail applies it between its
groups too (project list, placed icons, Settings dock, account;
`--rail-tile-gap`), so every tile sits one spacing from the next.

### 3.3 First-open interface tour

After sign-in, an account that has not seen it gets the interface tour
(`shellIntro.ts` model, `components/ShellIntroTour.tsx` + `.css`). A spotlight
cut out of the scrim frames the real control and a one-shot arrow runs from the
card to it: welcome → the composer card ("Start right here": no setup, work
starts at once) → the Navigator (chats, and projects added later) → the
add-project button, presented as optional → top rail → right rail
→ dragging icons between rails and off them → functional customization (Edit mode, zone
pencils, Settings) → visual customization (Settings → Appearance). Phones use
the `phone` variant of each step (navigation button, tools island; no right-rail
or drag step); a wide window whose tools left the top bar (`bare`, the
fresh-install layout) uses the `barless` variant: one **Tools** step on the
launcher strip instead of the two rail steps, and the appearance step finds the
docked Settings (`[data-rail-item="widget:shell.settings"]`) when it stands in
for the rail's gear. An account that may not add projects skips that step,
and without any project (none could be made for it) there is no composer, so
the start step is left out. Steps
resolve the first *visible* selector in `anchors` and centre the card when none
is on screen. `data-intro-anchor` marks controls whose class is ambiguous —
keep those attributes when restyling the rail. The card's buttons use the
normal control size (no `size="sm"`): the footer wraps a long locale's
buttons onto their own row rather than shrinking them.

Packages add steps for features a new person should meet early with
`host.onboarding.registerShellIntroStep` (`ShellIntroStepContribution` in
`@polyth/web-sdk`): an `after` host step, title and body keys from the
package's own catalog, optional anchors, `prefer` and a `phone` variant or
`skip`. A package step ranks just past the step it names, so it keeps its place
when that step is hidden, and leaves with its package; the host never names it.
Memory adds **Polyth remembers** after the start step: what memory is for and
that it lives in each project's menu → Project settings… → Memory, pointing at
the Navigator.

Admission (`decideShellIntroAdmission`, run by `App.tsx`) waits for the first
account settings snapshot (`isClientSettingsSettled`, 5 s fallback) and a
non-loading project registry, and never stacks over another overlay; while
open the tour owns the store overlay `"onboarding"` and ends if another overlay
replaces it. A new account normally has its personal project by then (below),
so no picker follows; when the folder picker is the fallback, it waits for the
tour. Any close (Done, Skip, Escape, a step's
button) records `{ seenVersion }` in the account preference `core.shell-intro`
(monotonic, synced by `settingsSync.ts`), so it is shown once per account, not
per device. Bump `SHELL_INTRO_VERSION` only for a substantially new tour. It can
be replayed from the user menu or the command palette ("Interface tour").

The add-project step's **Add a project now** does not end the tour: it
suspends it (`suspendShellIntro`, recorded as seen so a reload does not restart
it, and noting the project ids that exist) and opens the project dialog. Once
no overlay is open, `App.tsx` resumes it after `SHELL_INTRO_RESUME_DELAY_MS`
(`resumeShellIntro`). When a new project id appeared, the tour continues on
**Your project is ready** (`project-ready`, shown only then, pointing at the
active project's rail tile); a cancelled dialog continues with the step after
add-project. A resume lands by step id (`shellIntroResumeIndex`), so a changed
step list cannot shift it; replaying the tour drops a pending resume.

A step may carry art above its text (`ShellIntroStep.art`): the shell
schematic on welcome, the drag pass on drag, and on the chats-and-projects step
(phone too) a column of project tiles wearing the real status dot — same
corner and `--green` / `--amber` colours as `.sidebar-project-rail-status`,
each led to a translated label (`shellintro.statusWorking` /
`statusWaiting`). A new account has no project tile to point at, so the card
shows the dot itself. Change that art together with the rail dot. Art is
`aria-hidden`; the step text must say the same thing on its own.

Tour copy is written for people who have never used a developer tool: everyday
words ("buttons", "tools at the top", "add-ons"), no rail/composer/package
jargon in the main text, and Git/SSH only as a developer aside. Keep new steps
in that voice.

**First run without a project.** Nobody has to choose a folder to start. When
the project registry is truly empty (not a transient empty list during
recovery), `refreshProjects` (`init.ts`) asks `POST /api/projects/personal`
once per document for the person's **personal project** and publishes it as the
registry; meanwhile the registry stays `loading`, so the picker never flashes.
It is a private (`private` resource, owner only), non-Git folder in Space
storage with the `user` project icon, named with the localized
`personalproject.name`. The server refuses it to viewers, system principals and
project-limited accounts, and once the caller can see any other project
(`conflict`); then the folder picker opens as before.

While it is the **only** project (`soloPersonalProject`, `personalProject.ts`)
the shell carries no project chrome: the Navigator lists its chats flat (no
project row, no rail icon; Sidebar and `MobileNavigator`), the composer has no
project/checkout bar above it (`SessionContextBar` is not mounted), the tablet
header titles a fresh chat "New chat" and captions no project, the fresh
chat greets with `personalproject.greeting` instead of naming the project, and
starters keep to everyday ones (`StarterContext.personal`,
`PERSONAL_STARTERS`; General projects outside Git share them, §New Chat
Shortcuts). Its storage path is never shown as a detail. Adding a
real project turns it into an ordinary project group again, and all of that
chrome comes back. Its rails stay simple either way: it is the `personal`
project kind, so it starts with only Files, Agents and Planner on the right
rail — no Source control, Terminal or Custom actions — and the rest waits under
More (§3.2, Default arrangement).

### 3.4 New project flow and folder picker

Add project opens `ProjectSetupFlowDialog`. Step 1 asks "What are you working
on?" with `ProjectCompositionEditor` (`purposeHeading={false}`, since the step
header asks it). Per-package visibility sits in that editor's collapsed
Workspace accordion. The accordion lists only enabled, non-core packages that
own a rail launcher: a registered capability with `rail !== false`
(`railLauncherPackageIds`). It ignores the active project's relevance.
Background helpers, importers and settings-only integrations get no Show/Hide.
An earlier override on a package that is no longer listed appears as a
removable row. Below the step header, the directions scroll on their own
(`.project-setup-scroll`) with the Continue bar pinned under them; the
expanded Workspace list never becomes its own scroll box, so a short
(half-screen) window stays usable.

What follows depends on what the project is for. The step labels count the path
actually taken, and step 1 updates as Engineering is toggled.

| Directions | Path | The project is created |
| --- | --- | --- |
| Includes Engineering | Folder picker (`ProjectFolderDialog` with `onBack`), then the window. Three steps | When the folder is opened |
| Anything else, including General | The window, with files in the Polyth folder. Two steps | When the window is confirmed |

**Templates.** A package can offer a ready-made project kind
(`host.projectTemplates.register`, `apps/web/src/projectTemplates.ts`;
`ServerPackageHost.projectTemplates` registers the same id on the server). Step 1
lists them under the direction grid, only when at least one is registered (the
shared-interface flow has no step 1 and offers them on the window instead, see
below): a dim caption and one full-width `.project-template-card` per
template, built from the direction card's own markup and rules. A template is
single-choice and exclusive with the directions: choosing it deselects every
direction and General, choosing any of them deselects it, and while it is selected
the Workspace/Customize row gives way to a one-line note. With one chosen the flow
is two steps and never the folder picker. The window takes its heading
(`identityTitle`), name (`defaultName`, selected on a fine pointer only), icon (the
bundled project icon named by the template's `icon` key, when the starter set has
it) and a lock-marked line (`identityNote`) in the folder row's place, and creates
with `createManagedProject` carrying `composition.template`. A template
unregistered meanwhile surfaces the server's refusal in the window. Afterwards the
new project is activated, so its home page shows; ordinary projects keep today's
behaviour. The template id lives in `ProjectComposition.template`: set at creation,
immutable (a composition patch never adds, changes or removes it), retained when
unknown so disabling and re-enabling its package keeps the project's intent.
A project with a template that is not registered behaves as an ordinary project. The wizard keeps only the
chosen id and looks the definition up in the offered list on every render, so a
template that disappears clears the highlight, the identity step and the request
together. The folder row is never shown for a template: `identityNote` (or
nothing) is all that appears there. A `private` server template makes an owner-only
project that shares with the Personal project a canonical private resource, a
folder in the reserved personal storage, erasure with private data and no private
room, and differs in being several per person, carrying a template id and not
being `personal` (`docs/architecture/spaces-and-tenancy.md`).

**Home page.** When the canvas would show the plain new-chat screen for the
active project and its template resolves to a registered `homePageId`,
`WorkspaceHost` renders that page (the `PageCanvas` path, same failure isolation)
instead. The hero stays whenever `newChatWasChosen` holds: a `newSessionIntent`
for the project (New chat, a seed, a start from an answer, a title, a restored
draft), a first send in flight, a chat being opened, or stored unsent words or
attachments (read asynchronously, so until it is known the hero shows). An explicitly opened page still wins, and an open chat shows Chat.
At launch, while the template's package is still loading (`projectHomePending`),
the canvas waits with a spinner: the hero, which the page would replace, shows
only for unsent words.
Pinned by `apps/web/test/packagePages.test.ts` and `projectSetupFlow.test.ts`.

**Navigator entry.** A template with `navigator: "home"` (and a registered
`homePageId` of its own package; `apps/web/src/projectNavigator.ts`) makes its
project an entry into that page rather than a list of chats, in the phone
navigator and the desktop tree alike. Under its row folds a menu instead of a
chat list: only the owner package's `sidebar.project.leading` contributions
(other packages' sections such as Agents, the repository chips, pinned rows,
folders and chats are left out). A press on the row unfolds the menu and the next
one folds it (`toggleProjectHome`); neither opens the page nor closes the phone
navigator, so the person stays where they are until they pick a menu row. The fold has an entry of its own in the open-projects set
(`projectFoldId`), so entering the project another way (a notice, the rail, New
chat) never unfolds it, and it starts folded. While it is folded the row draws
the same contributions with `folded: true`, in the place of the status pills
when there are none: a short summary such as "1 of 3". Until its package has
loaded at launch the project shows neither list nor menu (`projectHomePending`);
a press then unfolds the menu, which shows with the package.
A project without an icon of its own shows the template's `mark` where others
show a folder. Every New chat button of that project (the navigators'
`startProjectChat` and the phone header's `startChatInProject`) opens the page
with resource `"compose"` (`PROJECT_HOME_COMPOSE`) in place of the new-chat
screen, so the page decides where the person writes. The new-chat screen never
offers the project (`newChatProjects`) and never stands empty for it: an intent
that carries nothing shows the page. The `cmd.new` command, its hotkey and a
chat started from Team are plain chats, so from this project they open in the
ordinary one used last (`startNewChat`). Entering the project from
the wide rail opens the page too. A search lists the project's
chats as any other project's, the status pills on the row still count them,
and the package must keep every chat reachable from its page. A template
whose page is missing or belongs to another package stays an ordinary
project, so chats are never stranded. The desktop rail view keeps the project
card's own click (focus) and shows the same menu in place of the chat list.
Pinned by `apps/web/test/projectNavigator.test.ts` and `sidebarFolderMode.test.ts`.

**The window** is `ProjectIdentityStep`: name, colour (`ProjectColorPresets`) and
icon, all with defaults from `projectIdentity.ts`, so one press is enough: a name
from the single chosen direction or "New project" (numbered if taken), a colour
no project uses yet, and the direction's first icon. Fourteen bundled icons per
direction keep it working offline; "All icons" swaps them for
`ProjectIconPickerField`, the picker the appearance dialog uses. A phone opens it
with focus on the heading, never a keyboard; a desktop selects the name.

It shares the flow's head and footer: a flow label with the X when it is a numbered
step, the title and hint (opened on its own there is no label line, and Cancel is
the way out), and a footer pinned outside the scroll region, so a keyboard or the
full icon library never hides the primary action. With a touch pointer or at phone
width, colours and icons sit in the same seven finger-sized columns, edge to edge
on the content column (thirteen colours, fourteen icons); on a wide fine pointer the
colours keep to one row.

- **Polyth folder.** A quiet line says where files go, with "Choose another",
  which detours through the picker (unnumbered, `onBack` returns with every choice
  intact). Nothing exists until "Create project", because the folder takes its name
  from the project. `POST /api/projects/managed` carries a `clientOperationId`, so
  a resend after a lost response finds the first project instead of making another.
  Escape and Cancel leave no trace. `GET /api/projects/managed` tells the flow
  whether a folder can be chosen: a `multi-tenant-sandboxed` deployment has no host
  browsing, so it offers no link and sends Engineering down the same path.
- **Chosen folder.** The project already exists and its directions are saved. The
  window shows the path, takes its name from the folder unless one was typed, and
  has "Skip" and "Done". Skip and Escape write nothing. Opening a folder that is
  already a project goes straight to it, with no window.

The directions step and the picker are one dialog box and one head grid
(`apps/web/test/projectFlowLayout.test.ts` measures it in a browser):

- **One box.** On desktop both panels are `min(608px, calc(100dvh - 96px))`
  tall, so advancing never resizes or re-centres the window. Phones keep the
  full-screen sheet. Both heads also hold one frame (`min-height: 140px`:
  step 1's two-line hint sets it, step 2 reserves it), so the body starts at
  the same y either way.
- **Head.** An icon-height line holds the flow label and the single X at the
  end column, then the title (`18px/700`, the same on both steps), then the
  hint (12px muted, `max-width: 62ch`). The label, the X, the title and the
  hint keep the same position and the same content column on both steps, so
  nothing moves when Continue is pressed.
- **Back.** Step 2 leads its footer with Back, not its head; the head has
  exactly one control. X leaves the flow from either step, Back returns to
  the directions without losing the chosen ones. The picker opened from the
  window's "Choose another" is a detour: no step label, and Back returns to
  the window with every choice intact.
- **One content column.** 24px gutters on desktop, 12px on phones, shared by
  the head, the cards/list, the toolbar and the footer. The Workspace
  accordion carries a package icon so its text starts on the direction
  cards' text column.
- **Footer.** Pinned outside the scroll region on both steps, one height and
  one primary action: step 1's compact Continue matches the picker's Open.
  On phones the flow's picker footer is one row too — Back (icon-only, named
  for assistive tech), New folder, then the flexible Open — so the bar keeps
  step 1's height. When clone or SSH join New folder and the picker is 520px wide
  or less, the ways to add become named icons; opening one shows the labels again. Only the directions scroll; the expanded Workspace list
  still never becomes its own scroll box.
- **Focus.** The X is never the opening focus (`initialFocus` is the first
  `.project-direction-card`), so Enter on an open step 1 does not dismiss it.
  Coming Back from the picker returns focus to Continue. On the picker the
  folder list keeps that role. Escape closes every step, except that it first
  disarms an open alternative source (SSH, clone) instead of ending the flow.
- **Short windows.** Full-screen panels clear the status bar and home indicator,
  "setting up" included, and the footer drops the home-indicator space while a
  keyboard is open. A floating panel stays inside the visible band. At 560px
  tall or less (a phone on its side, from 560px wide) the head loses its fixed
  frame and hint, a floating panel takes the whole band, and colours and icons each
  keep to one row.

When the account uses one interface for every project (Settings → Projects →
Interface across projects, `projectInterfaceScope.ts`), directions shape nothing,
so the flow opens the window directly as General: no step labels, Cancel instead of
Back, and the shared arrangement is never reseeded (`seedInitialProjectWorkspace`
is skipped). A template is a kind of project, not a look, so this setting does not
hide it: with at least one registered, the window opens with a **Project type**
row above the name (`ProjectIdentityStep` `kinds`, a `.seg` radiogroup of General
and each template's `label`). Choosing a kind re-applies the defaults the person has
not touched (name, colour, icon) as step 1 would, and a template then brings its
heading, `identityNote` and no folder choice, exactly as above. The row is absent
when no template is registered and once a chosen folder already is the project.
Settings reuse the same picker without `onBack`.

`ProjectFolderDialog` keeps its contract in its header comment. The main rules:

- **Escape inside an alternative source.** A source panel that closes itself
  on Escape marks its root `data-owns-escape` (the Git clone panel does); the
  picker then leaves the key to it. Any other armed source is disarmed by the
  picker first, so Escape never throws away the whole flow by accident.
- **A typed path that does not exist.** Enter, or the primary action, on a
  location that is not on disk reports it as a notice — "“{path}” doesn’t
  exist yet." — rather than a red error, and the primary action becomes
  **Create “{name}”**. Pressing it creates exactly that path (recursively) and
  selects it, so the next press opens it. A missing location is never silently
  replaced by the folder that happens to be on screen, including when Open is
  pressed while the path field is still open. Escape abandons the typed
  attempt and the offer with it.

- **No keyboard on open.** Initial focus is the `.folder-list` listbox,
  never a text field. Typing a path is opt-in: click the empty end of the
  breadcrumb bar (`.folder-crumbs-edit`), press Mod+L, type `/` or `~` in the
  list, or use the ⋯ menu. Escape returns to the breadcrumbs.
- **Simple first, pro behind a menu.** The location bar shows Home, Up, the
  breadcrumbs (home collapses to `~`) and a ⋯ menu with Go to path… and Show
  hidden folders. The list supports type-to-select. One bottom bar
  (`.folder-foot`) holds the ways to add (New folder plus
  `project.create.options` chips) and the primary button, labelled
  `Open “<folder>”`. On phones the chips become one swipeable pill row above a
  full-width primary.
- **Escape is layered.** The Dialog's Escape listener sits on its panel, so a
  bubbling React `onKeyDown` cannot stop it. Inline fields and source panels
  claim Escape in `onKeyDownCapture`, skipping open popups (`listbox`, `menu`,
  `aria-expanded="true"`). The first Escape collapses the field or panel; the
  next one closes the picker.

`project.create.options` contributions (`packages/git/widgets/GitProjectSource.tsx`,
`packages/ssh/widgets/ssh/SshProjectSource.tsx`) render a
`.folder-source-chip` with `aria-expanded`. When open, they also render a
`.folder-source-panel` with its own fields and confirm button. The slot context
provides:

- `busy`
- `browsedPath`
- `armedId`
- `arm(id, { soloBrowser })`. Solo sources such as SSH hide the local browser.
- `disarm(id)`. It only clears that id.
- `onProjectOpened()`
- `onConfigure`

Only one source is armed at a time, and it owns the primary action while open.
Mounted coverage is in `apps/web/test/projectFolderDialog.test.ts`.

### 3.5 First-run setup and sign-in screens

`SetupScreen.tsx` and `LockScreen.tsx` render before the app boots
(`bootstrap.tsx` phases `setup`, `restart` and `locked`). Setup asks only for
what cannot be defaulted:

- **Steps.** Polyth Desktop first asks how Polyth will be used: one quiet
  well of three radio rows (`.setup-usage`, the selected row carries the only
  accent besides the primary button) — "just me, on this computer" (default),
  "me, from my phone too", "with other people" — with a one-line foot under
  the button saying what happens next. The first two need no password: Start
  calls `completeLocalSetup()` on the desktop bridge (the main process takes
  the name from the OS account) and restarts into the workspace; "from my
  phone too" then opens Polyth Link (`/?settings=tunnel`). A quiet link under
  the foot, "Connect to Polyth on another computer", opens the app's
  [server list](desktop.md#connecting-to-another-polyth). The progress dots
  stay hidden (height kept) for this one-step start. "With other people" shows
  three dots and continues to the account (name, a password with a reveal
  toggle, and "Repeat the new password", which keeps Continue disabled and
  says so while the two differ: a slip in a password typed once surfaced only
  weeks later as "Polyth forgot my password") → recovery codes → automatic restart;
  Back from the account returns to the choice. A shell without
  `completeLocalSetup` starts at the account. A standalone server first asks
  for the setup code printed by `npm run setup:claim`, shown with a copy
  button. Nobody invents a login: it is proposed from the name
  (`loginFromName` in `apps/web/src/loginName.ts`: lowercase, accents
  dropped, Cyrillic transliterated, other runs become dots, `owner` when
  nothing is left), stated under the form as "You'll sign in as …", and
  "Change" opens the Login field for anyone who wants another. The
  organization defaults to "Personal".
- **No password, no form.** For a password-less owner (`accessMode: "local"`
  in `/api/auth/status`) a locked Desktop window asks its main process for a
  new session once per minute (`claimOwnerSessionRenewal`) and reloads; the
  lock screen shows no sign-in form but "Welcome back" + Continue in Desktop,
  or, in a browser, where Polyth opens and where to set a password. The desktop
  window on another server takes the browser's path on these screens and adds
  "Choose another server" (`DesktopServerExit`), since they show no shell. Settings →
  Users → your account offers "Set a password…" (`SecureAccountDialog`:
  password twice → recovery codes → Protect account); "Add user" opens the same
  dialog first, then the add-user flow (§3.6).
- **The lock screen shows who signs in; only the password is typed.**
  Accounts this browser signed in to before (`knownBrowserLogins`, at most 5,
  most recent first, with the display name from `/api/auth/me`) are tiles
  (monogram, name, login); the first is picked. The server never lists logins
  to an anonymous caller, so a browser that has not signed in here sees the
  Login field (prefilled with the best guess); "Use another account" and
  "Choose a saved account" switch between the two and move focus to the
  login or password field inside the tap (`flushSync`, then `focus()`), since
  a phone moves its keyboard only for a focus made during the gesture. Behind
  the tiles a hidden `autocomplete="username"` field carries the picked login
  for password managers; a login they fill there picks its tile, or opens the
  Login field with it, so a filled password is never sent under another
  account's login. The server answers the
  same for an unknown login and a wrong password, so a failure says "Login or
  password is incorrect".
- **A recovery code alone recovers the account.** The code (160 bits) is what
  identifies the account; the recovery form asks only for the code and a new
  password, `POST /api/auth/recover` accepts `login` but ignores it (older
  shells send one, a server older than this needs it, so the shell sends the
  picked login as a hint) and answers with the account's `login`. The shell
  then signs in with it; if that sign-in fails, the notice (accent, not red)
  says "Password was reset. Your login is …" and keeps the new password
  typed. Login and recovery-code fields turn off autocapitalization and
  spellcheck; the server ignores spaces, dashes (including macOS's en/em dash
  substitutions) and invisible characters inside a recovery code. In Polyth Desktop on its own server the alternatives under
  "or" start with "Continue as the owner on this computer"
  (`renewOwnerSession`, see [Desktop](desktop.md)). Every new-password form
  (setup, Set a password, Change password, the Desktop reset) asks twice.
- **A forgotten owner password is reset on this computer.** In Polyth
  Desktop on its own server, Change password and the owner re-authentication
  prompt show "Forgot your password? Reset it on this computer" under the
  password field. It opens "Reset password on this computer" (new password
  twice); the main process confirms the person with the operating system
  first, every sign-in ends and the window reloads signed in
  (`desktopPasswordReset.tsx`).
- **A claim never strands the flow.** Desktop requests its claim only when the
  person continues, and replaces a claim the server refuses once with
  `requestSetupClaim({ fresh: true })`. A claim that expired while the codes
  were open makes Create show new codes with a notice and a fresh
  acknowledgement, not an error. A server returns to the setup-code step and
  says whether the code expired. Back → Continue keeps codes whose claim lives.
- **Errors are sentences.** Server error codes map to `setup.error.*` copy
  (`problemFor`); a raw code such as `invalid claim` is never shown. All copy
  goes through `tr()`.
- **Recovery codes** are a monospace sheet in four-character groups (a code
  font exception to `html[data-font]`); copy and download produce unbroken
  codes, and a narrow card wraps a code into two even halves.
- **Fields read as fields** under the default borderless appearance: lock-card
  inputs keep a soft fill (`--lock-well`) and `--borderless-edge`, and the
  checkbox keeps its outline.
- **Scrolling and window chrome.** `.lock-screen` is its own scroll container
  (phones clip the document, the desktop app clips its body) and centres the
  card with auto margins, so a tall card stays reachable. In a hidden-titlebar
  desktop window its top band is the drag region.

Mounted coverage is in `apps/web/test/setupScreen.test.ts` (with the real
desktop claim broker, and the usage step); source guards are in
`setupRecoveryUi.test.ts` and `authBootstrap.test.ts`.

### 3.6 Settings → Users: adding and managing people

The page serves an owner who has never heard of a Space role as well as one
who adds people every week, so every step has a plain-language default and
every default is one Enter away (`UsersPage.tsx`, `AddUserWizard.tsx`,
`UsersGuide.tsx`, `UserDetail.tsx`; copy and presets in `usersModel.ts`;
feature CSS in `settings/UsersPage.css`, list and detail rules in
`styles.css`).

- **Guide.** While the owner is alone, "How adding people works" (four steps
  and, folded, what each role and Protected mode can do) *is* the People empty
  state and carries Add user. Once anyone else is listed it leaves the page and
  opens on demand from "How it works" beside Add user (`aria-expanded`). On a
  phone both buttons drop under the section hint as one row, Add user filling it.
- **Add user** is a three-step dialog (two when no invite method is
  registered) in the new-project flow's grammar: step
  label and X, title, hint, a progress hairline along the head's bottom edge
  (half, full, then green), one scroll region and a pinned footer with the way
  back first and the one primary last. On a desktop all steps share one
  `min(600px, …)` frame; a phone gets the shell's bottom sheet, 16px gutters,
  a split footer clearing the home indicator. A phone opens on the title (no
  keyboard), a fine pointer on the Name field; each later step focuses its
  title, step 2 its chosen option.
  1. *Who*: Name, Login (follows the name until edited) and a **temporary
     password already generated** and visible (`generatePassphrase`), with
     copy and regenerate. The `settings.users.invite.notice` slot renders here.
  2. *What they can do*: one preset in a radio well — Teammate (member),
     Protected (member + Protected mode), Viewer, Admin, Account only — each
     with its role as a quiet tag for people who think in roles. Owner is never
     a preset. Without the right to add members only Account only and Protected
     (account + guardrails) are offered. Create user runs
     `createAccount` → guardrails (when Protected) → `grantSpaceMember`, in that
     order: if Protected mode can't be set, no Space access is granted and the
     done step says so.
  3. *How will {name} connect?* — only when a package registers an invite
     method in `settings.users.invite.methods`. Each registered method is one
     choice with its `label` and `detail`, disabled with the reason its
     `available` returns, and the built-in Browser choice is always last, its
     detail naming the shareable address or saying the server opens only on
     this computer. The default is the first available method whose
     `preferred` is true, else Browser.
  4. *Done*. Create user runs the chosen method's `issue` instead of making a
     web invitation link, and the step shows the method's *Connection link*
     and message for "Copy invitation" plus its note, with the temporary
     password behind the existing disclosure. If `issue` fails, a problem
     notice is shown and the flow falls back to the web invitation link and
     password. The Browser choice, and any flow without a method, makes the
     invitation link: Create user also issues a one-time link
     (`inviteAccount` → `POST /api/auth/accounts/:id/invitation`). When the
     server's address or this page's is shareable (`invitationUrl`), the step
     shows the link and the access, "Copy invitation"/"Share…" send a message
     with the link and its end date, and the login with the temporary password
     folds under "Sign in with a temporary password instead". The link is
     `<origin>/#invite=<code>`: the code rides in the fragment, `bootstrap.tsx`
     takes it out of the address bar before the first render
     (`invitationLink.ts`, kept in this tab's sessionStorage until used) and a
     signed-out tab renders `InvitationScreen.tsx` in place of the lock screen:
     "Welcome, {name}", the login read-only, a new password twice, *Join*. A
     used, expired or replaced link reads "This link no longer works" with the
     way to sign in. After joining, a "You're in" card names the three things a
     newcomer looks for (chats shared with them, @-mentions and people-only
     conversations, Settings → Notifications) before *Open Polyth*.
     Without a shareable address or on an older server the step is the one
     below.
     Both forms end with *Connect their Polyth app* (`.user-wizard-connect`)
     when the person joined the current Space and the Polyth Link settings
     page is registered. Without an `https:` link its note says the address
     opens only on this network, and the button is the way in from anywhere.
     It closes the flow and opens the Link page at
     `openSettingsPage("tunnel", { sectionId: "pair-for", itemId: <accountId> })`,
     which pairs that person's app into their account
     ([Pairing for another person](../architecture/polyth-link.md#pairing-for-another-person)).
     *Done* without a link: the login, the temporary password (shown for the last time),
     the access and — when the page was opened through an address another
     device can reach (`shareableAddress`: not loopback, not a desktop shell) —
     the address, each with its own copy button; "Copy invitation" (and
     "Share…" where `navigator.share` exists) produces a ready message that
     ends the password without a full stop. At first sign-in the person must
     choose their own password (`passwordChangeRequired`,
     `PasswordChangeScreen.tsx`). Done returns to the list; "Fine-tune access"
     opens the person's page.
- **A person's page** keeps its header (back to All users, avatar, name,
  status) above three tabs: *Access* (role in the current Space, Protected
  mode), *Limits* (projects, assistants and their permissions, daily limits)
  and *Account* (name, login, sign-in pause, password, private data, disable).
  Limits and Protected mode are two settings records (`useSettingsDocument`)
  that autosave like every other page and report through the page's status
  line and row marks. On a phone the tabs share
  the strip evenly and a stacked Select reads as a field (soft edge under the
  borderless appearance).
- **List rows** keep one name line: a long name ellipsizes beside its status
  badges (Paused, Disabled, Managed, Protected); limits read as words in the
  summary, which wraps to two lines before it cuts. Lists narrower than 340px
  (`users-list` container) and your own card wrap the name instead.

Mounted coverage is in `apps/web/test/addUserWizard.test.ts` and
`usersPairedDevice.test.ts`; source and CSS guards in `usersSettings.test.ts`;
presets, addresses and invitation copy in `usersModel.test.ts`.

### 3.7 Spaces in the navigator and Settings → Spaces

A Space reads as a project one level up, "like an SSH project". There is no
Space switcher: the navigator lists every Space's projects at once
(`spaceZones.ts`, `sidebar/SpaceZones.tsx`), and every surface draws one glyph
(`spaceMenu.tsx` `SpaceGlyph`):

- **Only with a choice.** Everything appears once there are 2+ Spaces (this
  server's plus the ones joined on another server); one Space has no chrome.
- **Tree (desktop and phone).** Home (the first Space, this server's default)
  leads with its projects and no heading. Every other Space is a quiet section
  in Settings order, drawn like a server zone (`ServerZones.css`): its mark,
  its name, the server in faint ink when the name does not say it, and a
  chevron that folds it. The open Space, when it is not home, gets the same
  heading (`ActiveSpaceHeading`) above its own projects, which keep every
  navigator feature; Spaces before it in the order stay above it. Another
  Space's projects use the open Space's own rows (the tree's project card,
  the phone's project header, the rail tile) with no row cap, and Add project
  comes after every group, so the list reads the same whichever Space is
  open. A section that cannot be read says so ("Couldn't load its projects",
  "Offline") and stays.
- **Order.** A Space's group is listed in the order its own list would have
  if it were open (`spaceZones.ts` `orderSpaceGroup`): the same sort, over the
  same chats. For the activity sorts ("recent", "frequent") those are one
  bounded read of the Space's recent chats per Space (last 30 days, at most
  100; `projectRecency.ts` `refreshSpaceActivity`, `X-Polyth-Space` for a
  closed Space), which the open list also uses for projects whose chats are
  not loaded, so opening a project or its Space never reorders the list.
  Ties keep the order the Space was last listed in while open
  (`polyth.spaces.projectOrder.v1`, this device only). Without the read a
  group keeps that last order.
- **Rail.** Each other Space's group starts with its mark on a hairline
  (`.space-zone-rail-mark`), then its projects' icons. The mark folds the
  group into one tile, the Space's own mark at a project icon's size, which
  unfolds it. The fold is shared with the tree.
- **Reading other Spaces.** `api.listProjectsInSpace` asks `/api/projects`
  with `X-Polyth-Space`: the server checks membership per request and
  forwards a joined Space to its server, so the client decides nothing about
  tenancy. Lists refresh when the Spaces list changes and on window focus
  (at most every 30 s).
- **Opening.** A project of another Space opens through
  `switchSpace(space, /p/<project>)` like a project of the open Space: no
  reload. After the server activates the Space, `init.ts` `enterSpaceInPlace`
  moves the running app in one synchronous step: the next Space's projects
  (the navigator read them already) take the registry's place in the same
  publish that names the open Space (`store.enterSpace`), the left Space's
  projects, chats and recent chats stay with its group, the live socket is
  dialed again (the server binds it to the Space active at upgrade), the
  notification inbox (per Space) is read afresh, and the destination opens: its latest chat when a chat was open, else a new chat.
  Reads started for the left Space are fenced off by a Space epoch. Coming
  back paints the rows that Space last showed in this tab at once. If the
  move fails, or no handler is installed, `switchSpace` falls back to a page
  load. Module state bound to a Space must follow the switch: listen to
  `polyth:space-changed` or `subscribeSpaces` (as `team.ts` does), or key
  the state by Space.
- **Chats of a closed Space.** Which projects are open is one set for every
  navigator and every Space (`expandedProjects.ts`, project ids are unique),
  so leaving a Space folds nothing. A closed Space's open project lists its
  chats under it as the open list would: the same sort, date groups, row
  count and Archived entry (`SpaceZones.tsx` `TreeZoneChats` /
  `PhoneZoneChats`). The rows come first from the Space being left
  (`spaceZones.ts` `handOverSpaceRows`, with what its archive entries
  showed), then from one read of the project's first page and an archive
  probe naming the Space (`readSpaceProjectRows`, `X-Polyth-Space`, at most
  every 30 s); they live in this tab's memory, never in the store, and the
  Space takes them back when it opens (`takeSpaceRows`). The rows are
  read-only: a chat or Archived opens in its Space through `switchSpace`.
  On the phone a tap on another Space's project header opens or closes its
  chats, as on the list's own projects; the wide tree's card still enters
  the project. A project with its own menu (Navigator entry, `navigator:
  "home"`) lists neither menu nor chats there: on both devices a press on its
  row opens its Space on its page with the menu unfolded (the phone navigator
  stays open on it), and New chat on the page's composer.
- **What shows.** Settings → Spaces, "In the navigator": per Space All
  projects / Chosen (a project checklist) / Hide. A preference of this
  device (`polyth.spaces.navigator.v1`, per Space id), never sent to a
  server. It applies to the open Space too, so opening a Space does not
  change its rows: Chosen keeps the open project listed, and Hide never hides
  the open Space.
- **Names.** A Space is shown under the name the person calls it
  (`spaceName`): this server's Spaces keep their name; a Space on another
  server answers with `displayName` — the person's own label for it, else
  that server's label when it shares a single Space with them, else the other
  server's name. Every surface that names a Space uses it (title tooltip,
  menu, phone Navigator, the joined-Space note in Settings, notices).
- **Glyph.** An outlined monogram — a rounded square stroked in
  `currentColor`, the initial of the shown name inside — in the project
  glyph's ink (`.project-glyph`). The stroke is an inset shadow, not a border,
  so "Hide borders" keeps it. A colour the person chose (`space.color`) fills
  it. A Space with an icon of its own (`space.icon`, chosen on Settings →
  Spaces) draws that icon instead, at the monogram's size and with no
  outline, in the Space's colour when it has one (`.space-icon`). The glyph
  draws only an icon that passes `isSpaceIcon` (`@polyth/contracts`: a glyph
  or emoji, a bundled project-icon path, an SVG / PNG / ICO `data:` URL up to
  64 KiB) and, for an SVG, holds no script and no outside reference
  (`spaceIcon` in `spaceMenu.tsx`); anything else falls back to the
  monogram, because a Space on another server sends its own. An image is
  drawn as a mask or an `<img>`, never as markup. On a roomy row (Settings →
  Spaces) a Space on another server carries
  the SSH project's globe (`.project-remote-marker`, "On another server");
  the chat title and menu rows draw the glyph bare (`SpaceGlyph` `bare`),
  because at their size the globe would sit on the mark.
- **Chat title mark.** A chat of a Space other than home carries that
  Space's mark, bare, inside the leading edge of the title's capsule:
  "[W] <chat> ⌄" (`DesktopSessionStatus` `mark`, `ActiveSpaceTitleMark`). It
  is a sign, not a control; its tooltip says the Space and its server. The
  mark is the trigger's previous sibling: `.space-crumb--mark` is a square as
  tall as the capsule that takes its width in the row and gives it back with
  its margin, and `.space-crumb--mark + .desktop-session-status-trigger`
  keeps that square clear; that rule must stay after every rule that sets
  the trigger's inline padding (pinned by `spaces.test.ts`). The capsule's
  height and corner reach the mark as `--session-title-h` and
  `--session-title-radius` on `.desktop-session-status-row`, set beside each
  rule that sizes or reshapes the trigger (`styles.css`,
  `liquidGlassTheme.css`, `shellLooks.css`). Home chats have no mark.

Settings → Spaces (`settings/SpacesPage.tsx`, System group) lists this
server's Spaces in Users-list rows: mark, name, a Current badge, role and
member count. New space adds one (it joins the navigator as a section). Then
"In the navigator" (above). The ⋯ menu renames (a name prompt), changes the
icon (`SpaceIconDialog`: the project icon picker inside a
`.project-appearance-body`, the scope its grid is styled in; an image over the
Space cap is refused before the server refuses it; closing hands focus back
to the row's ⋯ button; admins only) and deletes (a
destructive confirmation saying nobody can open it or its projects and chats
any more). Delete stays in the menu disabled with its reason — only the owner,
never the default Space, never the one in use — and the server refuses the same.
The packages' sections follow (Polyth Link: the servers joined, rename and
leave, "Rename for me" for one of their Spaces, then a pairing link to join
one more). The page stays in a joined
Space: `/api/spaces` and `/api/tunnel` are this server's.

Coverage: `apps/web/test/spaceMenu.test.ts` (flat list, actions row),
`spaces.test.ts` (client state, source guards),
`packages/tunnel/test/linkPageUi.test.ts` (joining, the forwarded `join`
target), `packages/server/test/joinedSpaceHttp.test.ts` (`serverName`).

## 4. The seams in detail

**Package intents (`onPackageIntent`).** After a notification button opens one of
a package's projects, Polyth hands that package an intent:
`onPackageIntent(packageId, ({ projectId, intent }) => …)` from `@polyth/web-sdk`
returns an unsubscribe. One still waiting (at most 60 s old, newest 8) arrives
right after subscribing; each intent goes once to one subscriber of exactly that
package id. The host side is `deliverPackageIntent` (`@polyth/web-sdk/package-intents`,
`apps/web/src/noticeActions.ts`). The intent text is opaque to the host.

For repository scope, canonical file identity, preview tabs and workspace search,
see [Workspace repositories and resources](workspace.md). Repository pickers
belong to individual surfaces; they do not establish global repository state.

Source control keeps commit identity, Git transport, and provider API access
separate. Commit identity and hosting accounts belong to the signed-in person
([Spaces §14.4](../architecture/spaces-and-tenancy.md)): the repository-identity
control shows the instance owner the checkout identities below, and everyone
else their own commit identity (or "Set commit identity", flagged) with links
to it and to their accounts in Settings; the validated remote target is remembered per repository/session scope and is
the one used by Fetch, Pull, Push, and Sync; and
GitHub/GitLab account contributions describe the provider API account. A
identity label must never imply that it changed credentials or selected a
provider login, and the identity editor never stores or asks for a secret.

The desktop header says each fact once: the branch capsule (with ahead/behind),
the identity chip, then Sync, the remote menu and Refresh. The branch capsule is
also the branch switcher: a quiet caret, and a searchable list of the local then
remote branches the Branches tab shows; picking one checks it out, and a branch
already checked out in another worktree opens that worktree's chat instead. The
identity chip names who
commits, nothing more: a chosen profile by its label, System Git by the name
its Git config gives. Provider, source, e-mail and provider accounts wait in the
menu it opens. The header prints no remote name and no pull-request chip: Sync's
tooltip and the menu rows (Fetch, Pull, Push) name the remote, and with more
than one remote the choice is the menu's *Remote* drill-in, as on the phone. A
missing or unsafe remote is the notice under the header. The commit composer is
the message and one rail: the subject counter while typing, *Generate* and
*Commit*. Each change group's header counts its own files and the header names
the branch, so neither the composer nor the file card's summary repeats them.
Sync stays in the header only; it commits a typed message first, which its
tooltip says while a message is typed. Tabs show a count only when it is not
zero.

**Git identities** (titled *Repository identities* in Settings) are
Space-wide `SourceControlProfile`s (name, email, an
optional SSH **signing key** `~/.ssh/*.pub`, an optional **hosting account**
reference and an **auth method**). Each project picks one
(`repositoryProfileIds[projectId]`); a project without one uses the **default
for all projects** (`globalDefaultProfileId`), then System Git. The identity
dialog (`SourceControlIdentityDialog.tsx`) offers exactly the auth methods
Polyth carries out: *This machine* (host helpers, agent or CLI — nothing
written), *Account* (Polyth binds the project to the identity's service/host
account through `/api/git/account`; a personal account applies to its owner
without a binding; tokens only ever reach Polyth's own HTTPS fetch/pull/push),
*SSH* (`core.sshCommand` with that key) and *Anonymous* (`credential.helper=`
and a key-less `core.sshCommand`). Signing writes `gpg.format=ssh`,
`user.signingkey`, `commit.gpgsign`/`tag.gpgsign`; Polyth marks what it wrote
(`polyth.managedsigning`, `polyth.anonymous`) and removes only that. The
client reconciler (`sourceControlRuntime.ts`) applies the resolved identity to
the checkout through `POST /api/git/identity` (`signingKey`, `anonymous`
besides `name`, `email`, `sshKey`) for the instance owner only. Polyth-made
commits by the owner and system work carry the project's identity
(`projectCommitIdentity`, host-matched against `origin`) even before the
checkout was reconciled; other people commit as their own profile with the
checkout's signing turned off for that one Git child (`unsigned`), so they
never sign with the owner's key. Projects reconcile their checkout config when
opened in the UI: a changed default reaches an unopened project's Terminal and
agent shells only then.

The **project source-control account** is the one transport-credential choice
Polyth owns. Provider packages register a `SourceControlCredentialProvider`
(`@polyth/contracts/source-control`) with the Git package's
`source-control.credentials` registry: GitHub lists the host's `gh` logins
(local-trusted deployments only), GitLab lists its Polyth-connected accounts
(PAT accounts supply their token; `glab` accounts defer to the host's own
helpers). The clone panel lists the accounts whose origin matches the entered
URL, defaults to the provider's active account, and offers System Git. The
chosen account authenticates the clone and is then bound to the project
(`/api/git/account`, Space-admin to change; Source Control settings show it as
"Project account"); Fetch, Pull, Rebase, Push and Sync from Polyth authenticate
the bound host with it. Credentials reach exactly one Git child process through
an origin-scoped inline helper that reads them from that child's environment —
never argv, the URL, the repository config or logs. Only the account's login is
recorded as `credential.<origin>.username`, so the user's own helpers pick the
same account in Terminal and agent shells. SSH remotes always use SSH keys; the
account then only selects the provider binding. Source Control profiles with an
SSH key are offered beside the accounts (`identity: { profileId }` on
`POST /api/projects/clone`, Space-admin like an account): the server clones the
repository's SSH address (`git@<host>:<path>.git`, rewritten from an HTTPS URL)
with only that key, unattended (`BatchMode`), and writes the profile's
`core.sshCommand` before registering the project; the panel pins that profile
as the repository's commit identity, so commits, fetch, pull and push all use
the same identity. Choosing such a profile under "Commit as" selects it as the
account unless an account was chosen explicitly. The cloned project is
registered through the request's Space-scoped project service; if registration
fails the fresh checkout is removed so the clone can be retried. Agent shells
and Terminal still use the machine's Git credentials (§14.4 "Not covered"). If remote inspection is unsafe or
no remote is configured, keep local editing available and disable remote actions
until a safe target is available. Push, Pull and Sync always use the
checked-out branch's same-named branch on the selected remote: a missing
tracking ref, or one that names a different branch (a branch started from
`origin/main`), is published under the local branch name and its tracking ref
retargeted instead of failing with Git's own "upstream branch of your current
branch does not match" refusal.
Source control presents remote failures and
working-tree conflicts in one recovery region above its tabs, with one set of
agent draft actions. The failure reason and remote stay together; conflict
counts remain visible alongside the recovery hint. Without a remote failure,
the conflict recovery region appears only on Changes.

Line comments and Find in changes (`DiffComments.tsx`, `ChangesFind.tsx`) must be
discoverable without the docs. Rows show a faint comment glyph while the diff is
hovered (full on the row); the open editor says how to cover a range (Shift-click
a row; on touch tap a row, then *Extend to*). *Add to message* confirms in place
that the text is in the draft and not sent. The desktop Changes bar has a visible
*Find* button whose tooltip names the shortcut (Ctrl/⌘+F); the phone has the
search button in the Changes header. On touch or narrow widths the find field
takes its own row with the count and buttons beneath. Known gap: no seam moves
focus to the composer from a package (see the usability notes in the change that
added this paragraph).

On a phone (`useShellMode() === "phone"`) `GitView` presents through
`GitPhoneView`, which owns placement only: every request and mutation stays in
`GitView`, and `phoneOverview.ts` decides the state without touching the DOM.
The first screen answers what changed and what happens next:

- A title and one line (`5 files changed`, `+84 −12 · not committed`), then the
  branch row in plain words (`Isolated branch · based on devel`). There are no
  tabs, no Working tree / Branch vs base switch and no diff options.
- The branch row opens a sheet (a `Menu`): the exact branch name with copy,
  Sync, Fetch, Pull, Push, *Compare with*, Remote and Repository when there is a
  choice, Refresh, and the identity slot. Status is already polled, so Refresh
  is the only manual one and there is no pull-to-refresh gesture.
- Files are always listed, one row per path; a partly staged file is one row.
  History, Branches and Stashes are rows below them.
- One primary action sits at the thumb and follows the state: **Commit N files**
  with uncommitted work; **Integrate into …** for an isolated branch with
  committed work (`useLanding`, shared with `LandingBar`); **Push/Pull/Sync** for
  an ordinary branch out of step with its upstream; **Resolve with agent** for a
  conflict; nothing when there is nothing to do. ⋯ holds what is rarer in that
  state (stash, revert all, the integration target, stop the merge).

Committing does not ask for staging first. An untouched index means everything
is included; a non-empty index was chosen on purpose (hunks staged here, another
device, an agent), so only those files are, and a partly staged file commits its
staged part, which its row says. The commit sheet's file list and each file's
*Include* button change that; `commitStagePlan` applies the difference to the
index just before the commit (and before *Generate*, so the message describes
what will go in). A failed commit leaves the sheet and message in place.

A file, Compare, History, Branches, Stashes and Conflicts are full-screen layers
built on `Sheet` (`dismiss="back"`, `.git-phone-layer`): opaque, moving by the
phone stack's grammar, covering the window's head so there is one Back and one
title. In the installed app a swipe pops them; in a phone browser the browser
keeps that gesture (`swipeHost.ts`). A file layer has its options behind ⋯ (wrap
lines, ignore whitespace, which part of a partly staged file, copy path, revert),
previous and next, and Include or Mark resolved; hunk actions stay on the hunks.
Diffs are unified with one line number per row, and wrap by default through their
own `phoneWrap` preference. The log has no lane graph on a phone, and its branch
filter moves to the layer's ⋯. A cold open always lands on the first screen, while
a link to a file (`gitDiffPath`) and the isolation card's review hand-offs open
their layer directly. The all-repositories overview is unchanged.

Settings → Source control (`GitSettings.tsx`) is one page with five
`SettingsTabs`, one per job: **Accounts** (default), **This project** (only with
an active project), **Workflow**, **Display** and **Space** (only for Space
admins). A settings target picks the tab: `gitSettingsTabFor` maps every
`data-settings-item` to the tab that renders it, `sectionId` may name a tab
directly, and a new target on the open page switches tabs in the same render,
so the host finds the row. A tab that is not offered falls back to Accounts and
keeps the choice (an admin deep link opens once the role is known). The
Accounts tab label carries an amber dot while the person has no commit identity
and no installation fallback.

- **Accounts** — **Your commit identity** (`PersonGitProfileSection`,
  `GET/PUT/DELETE /api/git/profile`, any member): an autosaved form (the
  identity is sent once name and email are both valid; §4.5) and Remove in the
  section header. Then the `settings.integrations` slot
  (context `{ projectId?, spaceAdmin }`), where each hosting provider renders
  the person's own accounts as one `Section` through the shared
  `HostingAccounts` (`@polyth/code-hosting/accounts`): an `ItemList` row per
  account with the provider mark, a label badge, "On/Off in this Space" and the
  per-Space switch, Remove behind ⋯; an empty state whose action reveals the
  connect form (token in a password field cleared once sent, also on failure,
  optional label and server). Providers own their routes and every word of
  copy (**GitHub** `/api/github/accounts`, **GitLab** `/api/gitlab/me/accounts`).
  Last, for the instance owner only, **Repository identities**: the default
  for all projects as a `Select` row and the identities as an `ItemList` (open
  = edit, ⋯ = use for this project / make default / delete).
- **This project** — the repository as one `ItemRow` (name, branch, changes,
  ahead/behind) that opens Source control, or an empty state when the folder is
  not a repository; **Commits** (owner: the project's identity `Select` and
  what it commits as; anyone else: their own identity as a fact with
  *Change*); **Git access** (the selected remote as a fact, for Space admins
  the project account picker, which lists only service/host accounts because
  personal ones are never bound to a project, and the SSH/HTTPS guide behind a
  disclosure); then the `settings.integrations.project` slot (context
  `{ projectId }`; GitHub shows the repository and the gh sign-in there).
- **Workflow** — Commit messages (the Space's model and commit style: a Style
  select of ready-made rules, each with an example title, plus "Your own
  rules"; the Title rule and Details rule fields stay folded while the style is
  Standard; Details When needed/Always/Never; Follow recent commits; a static
  example for a ready-made style; the section autosaves as one record whose
  rule texts are `longText`, so an edit made elsewhere is never overwritten
  silently (§4.5); members without Space-admin
  rights get the same content as `ReadonlyRow`s, decided by the server's
  `canEdit`), Branch names (the template with a live example) and Merge
  conflicts (where the agent resolves them and the prefilled request), each
  section with a reset.
- **Display** — Changes (with an inert preview rendered by the real
  `ChangeSection` from sample files, so tree/list, line counts and density show
  their effect), Diffs and History, each section with a reset to
  `GIT_PREFS_DEFAULTS`.
- **Space** — **Space service accounts** (the "Agents may use Space accounts"
  switch, `/api/git/service-policy`), then the `settings.integrations.space`
  slot (context `{ projectId?, spaceAdmin }`; GitLab renders **Space GitLab
  accounts** there for admins).

Checkout identities show, and the background identity reconciler writes them,
only when the profile DTO's `usesInstallationFallback` is true or the profile
route is unavailable (`mayWriteCheckoutIdentity` in `personGitProfile.ts`).
Every project also has **Project settings → Git identity** (`git.identity`
contribution, `ProjectGitIdentity.tsx`): the owner picks that project's
identity or creates one for it; anyone else sees their own commit identity and
a link to change it. Search items: `git.personProfile`, `git.personAccounts`,
`git.sourceControlProfiles`, `git.defaultIdentity`, `git.projectIdentity`,
`git.authentication`, `git.commitMessageModel`, `git.commitStyle`,
`git.commitDetails`, `git.commitHistory`, `git.branchTemplate`,
`git.conflictAgentTarget`, `git.display`, `git.servicePolicy`. The identity
dialog's label/field grid becomes one column in narrow containers.

There is no separate "Integrations" settings page: the stub route that only
redirected here is gone, and an old `?settings=integrations` link falls back to
the first settings page like any other unknown route. Service integrations now
live where they are used (this page for hosting accounts, Settings → MCP for
servers).

Git action errors in the package go through `reportGitError`
(`packages/git/widgets/gitRefusal.ts`): the friendly toast plus, for
`git-identity-required`, a "Set commit identity" action and, for
`git-account-required`, "Connect account" (both `openSettingsPage("git", {
itemId })`). The route carries only the code, so a lost membership is
recognised by its message and gets no action. A refused remote step keeps its
inline status with the same button until acted on, and does not offer the
conflict-agent draft.

**SSH remotes** (Settings → SSH remotes, Spaces §14.6) group "Your servers"
(personal) above "Shared servers" once the person has or may add their own
(`canAddPersonal`); otherwise it is one list. The instance owner chooses
Shared / Only me when adding (`owner` on `POST /api/ssh/connections`); a
member adds only personal ones, and someone who may add neither sees a quiet
"not available to you" note instead of Add. Personal connections send no auth
fields and sign in only with an uploaded key: the key dialog (`SshDialogs.tsx`)
takes a masked textarea or a file, sends it once with
`PUT /api/ssh/connections/:id/key`, clears it immediately and never reads it
back; it opens right after adding one. Shared connections the caller cannot
edit hide Edit, Delete, Disconnect, installs and configuration choices. For the
instance owner a shared connection shows **Access**: a summary row and a dialog
(people in any Space, every member of chosen Spaces; empty = only the owner)
saved with `PUT /api/ssh/connections/:id/access`, a minimal copy of the harness
accounts Access dialog.

### 4.1 Slot contributions (`host.slots.register`)

```tsx
host.slots.register({
  slot: "session.message.actions",   // a UiSlot from @polyth/contracts
  id: "myfeature.quote",             // stable, unique within the slot
  render: (props) => <QuoteAction {...props} />,
  order: 20,                         // optional; order then id, deterministically
  meta: { /* host-defined descriptors, e.g. commandPalette.commands payloads */ },
});
```

- The `UiSlot` union lives in `packages/contracts/src/index.ts`
  (`UI_SLOTS` runtime array, `UiSlot` type, `isUiSlot` guard). A slot exists
  only if it is in that list.
- **Who renders:** host components mount `SlotHost slot="…"` (e.g.
  `Timeline.tsx` mounts `session.timeline.before/after` and
  `session.message.actions`, plus one `session.timeline.event` host per
  package timeline event. A contribution's `meta.eventTypes` both admits those
  event types into the timeline and routes each event only to contributions
  that list its type (`acceptsContextEvent` in `SlotHost.ts`); renderers
  should still return `null` for a malformed payload rather than draw
  placeholder values. Such a contribution may also register `meta.covers`
  (`TimelineEventCovers`, `@polyth/web-sdk`): the seqs of host rows its block
  already says. `Timeline.tsx` leaves those rows undrawn (`coveredTimelineSeqs`,
  `withoutCoveredRows` in `timelineEvents.ts`), and only a person's message or
  the host's started-session link can be covered, never agent output, an
  approval or a question; a person's run of messages keeps its name and time
  divider around the gap. The events stay in history, so unread counts,
  mentions and notifications are untouched, and the rows return when the
  contribution is gone. A projected activity group is one timeline row spanning
  its members' seq range, so a fact landing inside that range (compaction,
  harness switch) splits the group around itself (`splitRowsAtEvents` in
  `timelineEvents.ts`, `splitActivityGroup` in `utils.ts`) instead of sorting
  below the whole block. The permissions toast stays pinned at the
  timeline's lower edge so it remains reachable while history scrolls.
  Identical pending approval subjects share one row with a request count;
  each decision answers every request visible in that row through its own
  canonical request ID. Session, permission, tool, targets, preview and allowed
  scopes must match. The changes of Polyth's settings a chat asks for are one
  row too, which lists them by the place they change (`changesByPlace`); one
  that has just joined it holds **Allow** back for 0.7 s, so a press meant for
  the others cannot allow it unread. That list is what the person agrees to, so
  its title counts the settings and its card may stand taller than others, as
  far as the chat has room. Requests arriving after a click need a new decision;
  a partial failure leaves only unanswered requests available for retry.
  Each request row of that card mounts `session.permission.notes` between its
  scrolling explanation and its decisions (context: `sessionId`, `requestId`,
  and `sourceSessionId` for a subagent's mirrored request), for package notes
  about that one request such as a permission judge's check or verdict; a contribution
  renders `null` when it has nothing to say about the request. A note may also
  extend the card's policy action through `policyLevel` and `addPolicyEffect`
  ([permissions README](../../packages/permissions/README.md)).
  A page that shows one session's requests outside its timeline mounts
  `session.permission.requests` (context: `sessionId`, `requestIds`) and gets
  that same card with the same decisions, never a card of its own. The socket
  follows only the active chat, so the contribution reads the session's events
  through `refreshBackgroundSession` while it is mounted; the Agents
  conversation is the current host. A credential form follows the same rule in
  its own slot, `session.secret.requests` (context: `sessionId`, and `requestIds`
  to show only those): Credential Vault mounts the chat's own form there, so the
  value goes to the vault and never through the page. A page that tells of a
  session's requests must mount both, or a run that asks for a key looks busy
  forever. Both contributions read the session through `useSessionRequests`
  (`apps/web/src/sessionRequests.ts`).
  `Composer.tsx` mounts `composer.leading`,
  `composer.trailing`, `composer.meta`, `composer.pending`; `Composer.tsx`
  also mounts `composer.config` on the quiet configuration row beside the model
  chip, for package indicators about the effective next-turn route (context:
  `model`, `resolvedHarnessId`, `thinking`, `harnessSelection`, `sessionId`,
  `projectId`, `spaceId`). The row only mounts with the model/effort chips, so
  a contribution must render `null` when the route is not its concern. `ContextPie.tsx`
  mounts `composer.context.details` and `composer.context.share` inside its card; `Header.tsx` and
  `MobileSessionHeader.tsx` mount `session.header.status` through
  `SessionHeaderStatus.tsx` inside the shared session status control's button
  (on the desktop before its chevron; on the phone inline before the title text, like a
  browser address pill's lock, in the same centred line and baseline; marks
  take a muted ink and a glyph sized from the title. A contribution is a glyph
  unless it registers `meta: { form: "words" }`, a short phrase about the chat:
  the desktop still shows it beside the title, the phone gives words the quiet
  line under the title, shared with the owner's name (`.mobile-island-context`),
  so they never take room from the name. `MobileSessionMenu.tsx` mounts the
  same area, every form, as a quiet line under the title in the menu's head,
  where it is found while the phone's title is hidden. The title has no
  dropdown arrow and always keeps to one line, cut with an ellipsis at the end, so it sits at
  the same height for every chat). A click on a mark's own control, or in the
  dialog or sheet it portals, stops there and never also opens the session
  overview; a click on a plain glyph still does; both lead the title with Back from the chat
  (`SessionBack.tsx`, the `ui/SessionBackButton.tsx` control: a quiet
  `header-control` pill before the desktop title, an icon button before the
  menu in the phone's leading island). A chat a link opened goes Back to the
  chat or package page the link was pressed in (`sessionOrigins.ts`). Without
  one, a delegated child (subagent, workflow
  unit) goes Back to its parent chat when that chat is in the person's list;
  any other chat mounts `session.header.back` (context: `sessionId`,
  `presentation` `bar`|`island`), where the package that owns the session
  renders the same `SessionBackButton` or nothing; `session.header.corner`
  (context: `sessionId`, `presentation` `corner`|`island`) is one sign at the
  chat's top inline-end corner, the way to a package page about that chat: over
  the transcript on a wide shell (`.session-corner`, clear of the launcher strip;
  the pinned message leaves it room; where the chat's column runs under it, it
  floats on a plate), among the actions of the phone's header;
  `Header.tsx` also mounts `app.header.center`;
  `StatusBar.tsx` mounts `app.statusbar.leading/trailing` while the opt-in
  status bar is on (§4.10); `App.tsx` mounts `app.layers` once over the whole
  shell for package-owned floating layers (voice mode, Git's move-to-checkout
  dialog, or a renderless controller such as custom-action's result notifier):
  a contribution renders nothing until it has something to show, portals and
  positions itself (a window the person summons, like Git's move-to-checkout,
  stays until they hide it, sits under `--z-overlay` and keeps clear of the
  launcher strip and the phone's floating title), and
  stays transient — never a second notice system (passing messages go through
  `host.notifications`, §4.8); the
  composer's `ModelPicker` (`@polyth/models/model-picker`) mounts
  `modelPicker.header` for catalog-routing controls. Per-model facts from
  other packages (data handling, for example `packages/model-privacy`) enter
  through `@polyth/models/model-annotations`, not a slot: a source registers
  `{ id, annotate(model) }` in its enable hook and returns plain data (tone,
  icon, label, detail, dated meta, https source link, `inline`), and the models
  package draws it after the name in picker rows and Providers & Models rows
  and as a row in the hover/phone details cards. A source that throws
  contributes nothing; call `notifyModelAnnotationsChanged()` when answers
  change. It uses one anchored
  catalog surface on desktop and phone with provider headings; desktop adds a
  compact search field, while the phone surface has none (harness tabs and
  provider groups are its navigation, and a catalog past the render cap pages
  with "Show N more"). Favorite reordering is desktop drag-only and there is
  no edit-mode control. On touch every row and heading is one tap tall and the
  strip, headings and rows share one inline inset with fixed effort/star/check
  columns (`responsiveOverlays.test.ts` pins this in Chromium). The trigger's
  name and its provider mark come from one identity: while a route's catalogue
  is being re-read (a turn starting re-keys it) the chip keeps the last known
  name *and* mark, never a name that keeps its place while the logo blinks out
  and back. That primitive is the **only** surface for choosing catalog
  models: host settings (session/project defaults, Timeline route recovery,
  a member's allowed models), package settings (Judgment, Custom Titles,
  commit messages, Files inline AI, Memory utility model, schedule, workflow
  nodes) and feature widgets (OpenCode roles, Gallery, MultiRun, Fusion)
  render it instead of a native `<select>`, a free-text model id or a forked
  catalog list. `apps/web/test/modelSelectionUnification.test.ts` enforces it.
  Every model row displays and restores its last account-synced thinking effort,
  keyed by harness, provider and model. The shared reactive cache belongs to
  `@polyth/models/web-prefs`; changes from another picker, browser tab or server
  snapshot refresh open lists and the composer. While searching, the composer
  and the Start dialog also list the models of every other agent that can run
  there, from the catalogs this page holds (`useOtherHarnessModels`); a
  catalog the boot preload warms after the picker mounted reaches it at once,
  without a tab switch. An explicit current choice or
  `ModelRef.variant` takes precedence over the saved effort for the selected
  row. Explicit Auto is saved as an empty string, distinct from an untouched
  preference; unsupported saved efforts fall back to the advertised default
  and are never submitted. Opening a single-select picker, or switching its
  harness, puts the keyboard-active row on the selected model (a search starts
  on its first match); multi-select starts on row one and Enter toggles that
  row in place. After a harness tab switch, the composer and Timeline route recovery
  select the model last chosen in that harness (rule and memory:
  `docs/architecture/multi-harness.md`, the composer route paragraphs); other
  picker hosts keep their own selection.
  A set of models (Fusion sources, the workflow Auto allow-list, a member's
  allowed models) uses its multi-select mode: `selection` plus `onToggle`
  (optional `maxSelection`). Rows toggle membership and the popover stays
  open; there is no per-row thinking menu, and the empty row clears the set
  through `onPick(undefined)`. Only non-catalog speech presets (dictation
  STT/TTS/local speech models) stay outside the picker. Its optional empty row
  (`emptyLabel`) represents an explicit "no model" route without falling back
  to the first catalogue entry and is the first keyboard stop (ArrowUp/Home
  reach it, Enter clears the selection). Automatic routing does not invent a
  pinned highlight while its runtime target is unresolved: the enabled roster
  remains rendered with one roving keyboard entry, and a selected tab appears
  only after resolution or
  an explicit choice. `Sidebar.tsx` mounts the sidebar slots;
  `ContextRail.tsx` mounts `contextRail.tabs` and `workspace.rail`). `workStatus.sections` remains in the `UiSlot` vocabulary only as a deprecated compatibility identifier. The retired `WorkStatus` host is no longer mounted, so new packages must not target that slot.

The command palette
  consumes `commandPalette.commands` through the command bridge
  (`apps/web/src/commandBridge.ts`). A contribution is visible only where
  the host renders that slot. Results are ranked by
  `rankCommands` (`apps/web/src/paletteOrdering.ts`): every `group` renders
  once (registration order without a query; the group holding the best hit
  first with one), and label prefix/word hits beat keyword, group, id and
  hint hits. Selection follows the entry id, so late session/file results
  never move it; the first Escape clears a typed query, the next closes.
  Desktop has no title bar: the search field leads, the panel is anchored
  near the top and grows downward, and the footer lists key hints.
- **Ordering:** `order` then `id`, computed independently of registration
  time (deterministic across reloads).
- **Session-list badges:** desktop `SessionList.tsx` and phone
  `MobileNavigator.tsx` mount `session.list.badges` with `sessionId`,
  `questions`, and `permissions`. A badge is a glyph: the phone navigator
  gives each one an icon-sized box so they line up down the list. A badge that
  is a word (a task's stage) sets `data-mark="word"` on its root and keeps its
  own width. Git owns the isolation lock in this slot,
  including summary-only sessions and legacy `polyth/isolate/` branches.
  A session whose isolated branch was merged shows a green branch icon
  instead, from the durable `isolationMerge` receipt (a navigator summary
  field) — it outranks the lock while post-merge cleanup is still pending.
  The phone host renders its runtime status, unread mark and resting pin in
  the row's status slot; it must not add a second isolation lock.
- **Pinned chats above projects:** the desktop navigator's list options panel
  (Sessions) has a *Pinned chats above projects* switch, the account
  preference `pinnedPlacement` (`"project"` by default, `"top"`;
  `apps/web/src/sidebarPrefs.ts`, synced as its own preference id
  `core.sidebar-pinned` so an older client's `core.sidebar` snapshot cannot
  drop it). With `"top"`, `PinnedSessions`
  (`components/sidebar/PinnedSessions.tsx`, list rules in
  `apps/web/src/pinnedSessions.ts`) draws every live pinned chat of the Space
  in one Pinned chats group above the projects, in pin order, kept by the Needs
  attention and date filters and hidden while searching (search results keep
  each project's pinned rows). Project lists then leave their pinned block out
  (`SessionList pinnedAbove`); their subagents still ride under the pinned
  parent, and a project whose every chat is pinned says so instead of looking
  empty. In that group every row is pinned, so the state column carries the
  chat's project glyph (icon and colour, a private room as its project) in
  place of the pin, and its description names the project. A project without
  an icon shows its initial instead of the default folder, so several such
  projects stay apart: the first letter or digit of its name (or of its
  folder when it has none; `projectMonogram`) at `--font-meta` on a disc
  washed with the project's colour, or with the default project ink when it
  has none. Symbols and emoji are skipped; a name without a letter or digit
  keeps the folder. Live state stays on the glyph in the seal tones
  (`--seal-*` in `tokens.css`, see the rail in `styles.md`): a running or
  reconciling chat turns a thin ring around it; a reply, an approval, a
  failure or a runtime to confirm a corner dot of its seal tone, an unread
  result one in the unread dot's accent and a provider-limit pause one in
  quiet ink. The group's
  head is a dim caption on the navigator's axes (pin in the glyph column, like
  a server zone's head), with the same air below the group as above it. The
  phone navigator does not offer the option yet.
- **Desktop session row geometry:** the open button (`.session-btn`) is an
  empty, full-row hit surface; `.session-row-body` paints above it with
  `pointer-events: none` in three fixed columns — a state mark reserved on
  every row (running; needs reply, needs approval, failed or a runtime to
  confirm as the project's solid seal disc with its drawn glyph,
  `StatusSeal.tsx`; a provider-limit pause as a quiet timer; unread; a pinned
  chat at rest shows its pin there; empty when an unpinned chat is idle), the title
  followed directly by the subagent disclosure (a real button,
  ArrowRight/ArrowLeft on the row also toggles it), then meta: worktree pill,
  running clock, and the identity group (`session.list.badges`) at the
  trailing edge so those icons line up down the list. Live state always wins
  the state column; the pin returns when it clears, the row stays in the
  Pinned section, and the row's description names it pinned (the lead pin is
  `aria-hidden`). Pinning is a place, not a state, so the lead pin stays below
  the live marks that replace it: on desktop it is the trailing pin's size
  (`--icon-sm - 3px`), centred, in `color-mix(in oklab, var(--accent) 65%,
  var(--muted))` in the standard look (≥ 3:1 against the pinned, hover and
  selected fills in every preset, light and dark, measured in Chromium);
  shell looks use their quiet ink. Desktop and phone both draw the Pinned
  divider's slanted glyph (`Icon.pin`) in that same ink; the phone sizes it
  `--icon-sm` like its other status marks. One decision, `sessionLeadMark` (`apps/web/src/sessionLead.ts`),
  renders the mark and sets the row's `data-lead` (`mark` / `empty` /
  `select`) on desktop and phone alike, so the two cannot drift. The highlight
  pill (`.session-btn::before`: hover, press, selection, keyboard focus,
  Fluent's accent bar) keeps `--nav-pill-air` (10px,
  `tokens.css`) between its edge and the content on both sides: it starts at
  `--session-pill-start`, `--session-pill-inset` (= the air) before the state
  mark or, for `data-lead="empty"`, before the title
  (`--session-title-start - --session-pill-inset`), and ends
  `--session-pill-end` (`--nav-trailing-inset - --nav-pill-air`, -6px) past
  the row box, 10px after the trailing marks. Every state shares that one
  extent; only paint differs (focus is a 2px ring inside the pill). The pill
  grows outward into the list gutters (`--nav-pill-outset-start/-end` on
  `.sidebar`: 2px into the 8px start gutter, 6px into the end gutter), so no
  title or mark moves; 10px is the most the end side affords while staying
  2px clear of the scrollbar. Agent rows under the navigator's Agents action
  (`--agent-nav-pill`/`--agent-nav-pill-end`) and the action rows (New chat
  included; their own box is the pill, reaching the outsets with negative
  margins and padding them back) share those extents, and the unfolded
  section's scroll box reaches out the same way so it does not cut them. On
  coarse pointers the swipe clip is a `clip-path` widened by the outsets
  instead of the row box. Only the pill's start moves between the two
  starts, sliding with `--motion-fast` (off under reduced motion and the
  reduce-animations/low-resource settings); the columns never shift. Themes
  and shell looks restyle the pill's paint, never its extent. Only the current
  chat and a failing row take a fill; a pinned chat is marked by its Pinned
  chats caption and its pin, never by a second plate, so the current chat
  stays unambiguous (the looks and the phone already work this way). The
  phone row paints its fill (current, selected, failed) on
  `.mobile-nav-session-row::before` with the same rule: the same air before
  the status mark (or the title when the slot is empty) and after the ⋯
  glyph, reaching `--nav-fill-outset` past the row box (at most 2px short of
  the list edge, so 9px on phones up to 360px wide, and not at all where the
  grid already gives that air); the swipe clip
  (`.mobile-nav-session-swipe`) reaches out with it and pads back. Trailing
  marks end on `--nav-trailing-inset` (4px inside the row box), shared with
  the agent rows; the never-scrolling header block (`.sidebar-nav-block`)
  reserves the same scrollbar gutter as the scrolling chat list, so agent
  and chat marks end on one axis with classic
  and overlay scrollbars alike. The row hover card spells out the state the
  mark shows.
- **Delegated children (desktop and phone):** a session with a `parentId`
  (an `agent.spawn` subagent, a workflow unit) is listed only inside its
  listed parent's disclosure, pinned parents included, and never takes a row
  or a page slot of its own (`isNavigatorRoot`, `apps/web/src/sessionTree.ts`).
  A fork carries `parentId` for lineage plus `forkOf`, and `forkOf` makes it a
  chat of its own: its own navigator row, never a subagent row, never rolled
  into the source's subagent counts or notifications. A child whose parent
  has not loaded is withheld while
  `apps/web/src/sessionParents.ts` reads the parent once; it stands alone only
  when the parent is archived, filtered out or gone. Opening a child unfolds
  its ancestors and keeps its top ancestor in view. Search lists matching
  children as results, as before. The disclosure pill is live, folded or
  open (`SubagentCount.tsx`, `subagentActivity.ts`): a plain count while every
  child is idle, a pinging accent dot and *working/total* (`2/3`) while
  children work, and a steady amber dot and *waiting/total* while one waits
  for an approval or a reply (that outranks work). A grandchild's state counts
  for the listed child it hangs under; the pill's accessible name spells out
  all three counts.
- **Stable ids / replacement:** registration is replace-by-id within the
  slot; a later registration with the same id supersedes the earlier one.
- **Disposal:** the returned `Unregister` removes only its own registration;
  a superseded `off()` is a no-op.
- **Error isolation:** `SlotHost` wraps every contribution in its own
  `SlotBoundary` — one failing renderer disappears alone, never collapses the
  host or its siblings.
- **Context:** the host passes a bounded `props` record (e.g. the message,
  session summary, editing flag). Read the mount site to see what is
  available; never reach past it into host internals.

`sidebar.session.actions` renders after the built-in entries in both desktop
and phone session menus, including the phone header's ⋮ menu. Contributions
receive `sessionId`, `status`, and `closeMenu()` for dismissing the invoking
menu after an action succeeds. Use
the shared menu-item styling and semantics so keyboard navigation includes the
contributed action; unregister it when the package is disabled.

Every move a chat menu offers sits in one **Move to** drill-in row
(`useSessionMoveEntry`, `apps/web/src/components/sessionMoveEntry.ts`): the
host's *Project…* first (when the chat can go to another project), then the
`sidebar.session.move` contributions in order: the folder package's
*Folder…*, the Git package's *Checkout…* and *Isolated workspace*. The list
already says "Move to", so a row names only the destination. Contributions get
the same context as `sidebar.session.actions` and render through the Menu's
drill-in `content`; every host of `sidebar.session.actions` (both navigators,
the phone ⋯ and Recent row menus) hosts this slot too. With no contribution
registered the row stays the plain *Move to project…*. The chat row menus are
`flat` (no separators, in the main list or under the Move to Back row).

`sidebar.project.actions` renders in the footer of a project's action menu
(the desktop card menu and the project rail menu). Contributions receive
`projectId` and `closeMenu()`; close the menu as soon as an action takes over
the interaction. A footer contribution is unmounted with its menu, so content
that must outlive the dropdown (a dialog, a panel) belongs in `app.layers`.

**Navigator multi-select.** A select toggle (`SelectIcon`, `aria-pressed`)
sits beside the list filter in the compact drawer toolbar and right after the
search tool in the phone navigator header. On a wide navigator it lives in the
list options (Sessions select toggle removed from the header row); project `⋯`
→ Select sessions remains as a second entry. It enters and leaves selection;
Escape, and Android Back through the escape stack, end it. Desktop rows show checkboxes and a click
on the row title toggles the row instead of opening it (double-click rename and
long-press menu are off); phone rows turn their status slot into a check mark
and a tap toggles the row (swipe and long-press are off while selecting). `SessionSelectionBar` shows the count and
runs, per session, the same routes as the row menu: Pin/Unpin (Unpin only when
every selectable row is already pinned; archived rows are skipped),
Archive/Restore (`POST /api/sessions/bulk`; Restore when every manageable row
is archived), and under `⋯` Share with the Space / Make private (visibility
only, so named people keep their access on Share; Make private confirms first;
only manageable, non-inherited chats are sent). Refusals are counted and
reported together; one failure never stops the rest.

`sidebar.sessions.bulk.actions` renders package menu items in that `⋯` menu.
Contributions receive `sessionIds`, `closeMenu()`, `done()` (ends the
selection and refreshes the affected lists) and `report(operation, succeeded,
failed[{id, code}])`, which announces the result the same way as the host
actions. Custom Titles contributes *Regenerate titles* (its per-session
regenerate route, three at a time). Git contributes *Move out of isolation*
for selections holding isolated sessions: each status is read live and sorted
with the row menu's `isolationMenuChoice` — nothing to integrate returns,
changes are committed and merged, and conflicts, running agents, delegated
work or recovery are left isolated and reported as `needs-review`; one confirm
names all three counts, then sessions run one at a time (merges into a shared
branch never race) and the server re-checks each one.

`sidebar.project.leading` renders package rows at the top of a project's
session list, above its pinned chats, on desktop (`SessionList`, not in search
results) and phone (`MobileNavigator`). Contributions receive `projectId` and
`activeSessionId` (null while a package page owns the canvas, so no chat row
is current then) and `onNavigate()`, which a row calls after it opens
something so a drawer or the phone navigator gets out of the way; the desktop
list also passes its `query` and `attentionOnly` filter, and the phone
navigator passes `surface: "phone"` (its rows use the phone metrics). Rows
take their measures from the list's own tokens (`--nav-row-session`,
`--nav-session-size`, `--session-lead-size`, `--session-pill-inset`,
`--session-menu-size`) so they read as peers of chats: nothing is highlighted
at rest (no pinned-chat backing), hover uses the chat row's wash and the
current row the mode-aware selection wash (`--surface-overlay-strong`, the
fill the macOS, Liquid Glass and Fluent recipes already draw), state marks sit
in the leading column (spinner, amber shield, red `!`, unread dot), and
actions open from one menu reached by right
click, the ⋮ trigger, long press and Shift+F10/ContextMenu. A row that opens a
package page is current exactly while `store.getSnapshot().activePage` names
it. A row that only names a page is `ui.components.NavigatorRow`: the chat row's
own markup, so every theme and look marks it as it marks the current chat. The
Agents package draws its agents here as a foldable group (see
`docs/dev/architecture.md`, `schedule`).
A contribution with `meta.navigatorSection` (`NavigatorSectionSlotMeta` in
`@polyth/web-sdk`: `label`, optional `capability`) is a *section*: the list
options (desktop list options panel and phone sort/filter menu) list it under "Show in
list" and hide it from every list, and while its capability's row is among the
wide navigator's header rows it leaves that project's list and unfolds from the
row instead. Like Team's row, the whole row folds and unfolds it and the
chevron on its trailing edge only shows which way; folded, the row carries the
section's summary. A section with nothing to show has no chevron, and its row
opens the capability. There it renders with `placement: "action"`, `folded` and
`reportContent(hasContent)` (`NavigatorSectionSlotContext`); `false` drops the
chevron. A section whose meta sets `navigatorTop: true` also gets a second
switch under its own, "<label> from all projects on top" (shown only while the section is
shown): it then leaves every project's list and is drawn once for every
project — `scope: "all"`, no `projectId` — under its action row when that row
is shown, otherwise at the top of the list above Team and the projects
(`placement: "navigator"`, `NavigatorTopSections.tsx`): the desktop tree and
Project rail sessions column, the compact drawer and the phone Navigator alike.
Whatever that switch says, the same sections also stand on top of the new-chat
project list (`placement: "picker"`, `scope: "all"`, `query` from the list's own
search; `onNavigate` closes the list).
The choices are device-local under `polyth.sidebar.navigatorSections`
(`{hidden, folded, top}`, `navigatorState.ts`; Reset in the list options clears
`top` too); the host never names the package
(`apps/web/src/components/sidebar/navigatorSections.ts`, covered by
`apps/web/test/navigatorSections.test.ts`). Agents declares one for capability
`schedule` with `navigatorTop`; at the top it lists every project's agents in
the navigator's project order, names each row's project in its tooltip and
accessible name, and folds under its own key.
`host.sessions.claimListing(purpose)` lets a package present the sessions of
one `purpose` (and their delegated children) in its own UI instead of the
ordinary lists — an agent's runs are read from its diary. Claims are
reference-counted and released with the package; opening such a session is
unchanged. Claimed sessions are also left out of the project status marks
(rail tile, tree row), so a package that claims work reports it there with
`host.sessions.contributeProjectStatus({ read, subscribe })`: `read` returns
per-project counts (`working`, `permissions`, `questions`, `failed`,
`results`, each item counted once under the state it shows) and `subscribe`
calls back when they change. The host sums every source per project and adds
it to the project's chats (`apps/web/src/projectStatusSources.ts`, covered by
`apps/web/test/projectStatusSources.test.ts`); a source is released with its
package. Agents reports each agent under its navigator row's state
(`packages/agents/widgets/agentProjectStatus.ts`): working, waiting on you,
stopped or an unread alert, an unread report; a quiet check counts nothing.
`host.sessions.registerNoticeOpener({ open })` shows a pressed notification of a
session the package started (`origin.source` is its id) on the package's own
page; `open({ sessionId, projectId })` returns false to leave it to Chat
(`apps/web/src/noticeLanding.ts`, covered by `apps/web/test/noticeLanding.test.ts`).
`host.sessions.registerKind({ purpose, label, icon, surface })` gives the chats
a package starts with that `purpose` (`ConversationSeed.purpose` on
`host.conversation.startNewSession`, carried in memory on the new-chat intent
and sent by the composer) a **session kind** instead of a lane: they stay in
the ordinary session lists (a live kind is never a lane purpose), the row's
lead slot shows the kind's semantic icon at rest (`sessionLeadMark` `"kind"`,
ahead of the pin; live state wins), and opening one presents the kind's
workspace surface fullscreen over the chat. The surface stays across that
kind's chats and its new-chat start (`setSessionPaneKeeper`; a chat not
loaded yet is judged by the intent it was sent from), closes for any other
chat like every unpinned window, and an explicit close reveals the chat until
the next chat boundary. The owner is remembered with the profile purposes, so
a disabled package's chats leave the lists and its cleanup finds them.
Delegated children are ordinary chats. Host code: `apps/web/src/sessionKinds.ts`
and the session-kind block in `workbench/profileNavigation.ts`; pinned by
`apps/web/test/sessionKinds.test.ts`. Creative Studio is the reference. The Agents package reaches those sessions instead from the agent's
menus (a Conversations drill-in) and its conversation's heads, and leads the
header of its own session in Chat with Back to the agent's page
(`session.header.back`: the host Back with the agent's mark and name), as does
any other chat a link on that page opened (`PageDefinition.back`, §4.3); a
working agent's row shows its own glyph with a travelling arc rather than the
chat spinner.
A session an automation started without a person carries
`SessionProjection.origin` (`SessionOrigin`: owning package `source`, the
`wake` that started it — schedule, heartbeat, event, manual or alert — and a
display `label`). Trusted server code sets it through `CreateSessionInput.origin`
(the HTTP create route never accepts it); it is part of the summary fields and is
not inherited by forks or delegated children. The Agents runner sets it on an
agent's own sessions (label = agent name) and Monitoring on its incident chats
(`monitoring`/`alert`/"Monitoring"). Lists use it to leave automation out on
request and to draw it as automation rather than as a person's chat.
A notification about such a session copies `source` and `label` into
`NotificationRecord.origin` when its inbox row is made (the push notifier's
`send` in `indexCore.ts`; the store keeps only a well-formed one), so the
notification centre marks it apart from a chat's without loading the session:
the row's glyph is the agent mark in the kind's tone (`.ntc-agent`: a failed
run stays red) and its meta line opens with "Agent" (`notificationOriginLabel`;
"Agent · <label>" when the row's title does not already name it), ahead of
the kind in words. The host draws every
`origin` the same way and never names the package.

**Repository chips (multi-repository Projects).** A Project with two or more
registered repositories shows one chip row at the top of its open session
list in the desktop sidebar (`SessionList`, tree and rail), and in the phone
navigator below the project's leading groups (agents) and directly above its
chats (pinned caption or first chat row), because the chips filter chats
only. On the phone the chips sit one 8px step from whatever is above (project
header, folded or open agents group) and below (a caption's text or the first
chat row), at every density. While the chip row is shown the desktop project
header drops its "N repos" count; the count (and its alias · path tooltip)
returns when the project is closed or replaced by a search, and the chips'
tooltips carry the paths (All lists every alias · path, a chip its own). Chips:
All, then each repository in project order with the primary first,
each a coloured dot and its alias (`components/sidebar/RepositoryFilter.tsx`;
rules in `apps/web/src/repositoryFilter.ts`). One-repository Projects and
private rooms show nothing and their layout does not change. The row is a
`role="toolbar"` of `aria-pressed` buttons with one tab stop (arrow keys,
Home/End, mirrored in RTL); it never wraps or shrinks and scrolls sideways
without a scrollbar. Chips carry no counts: loaded pages are partial. A chip
lists the chats whose explicit repository subset includes it
(`sessionRepositoryScope`, [workspace.md](workspace.md)); whole-project chats,
and subsets covering every current repository, show only under All. Delegated
children follow their parent. The pinned section, worktree groups, Group by,
the date and Needs attention filters combine with it; under a chip a linked
worktree with no matching chat is hidden. The desktop list sends the chip as
`repositoryId` with its project's summary pages; the phone, whose own pages
span every project, reads one extra filtered page set for a project under a
chip and offers more once its loaded matches are shown. A search keeps a
chosen chip and shows its row so it can be undone; with All a search shows no
chips. The phone project's status pills still count every chat. The choice is
a device preference per project (`polyth.sidebar.repositoryFilter`, navigator
state, never history or synced settings); a chip whose repository is no longer
registered reads as All and its entry is cleared. A project's New chat actions
(sidebar project row, New chat row, compact drawer, rail and the phone's New
chat) start under the chip (`newChatOptions` → `startFreshSession`'s
`repositoryFilter`): an unsent chat without content takes `[id]`, or no scope
under All; a restored draft with its own scope keeps it, one without a scope
takes the chip. A subset chat's row carries a mark in its meta column: up to
three whole dots side by side (a 2px gap, never overlapping: overlapping dots
read as a half-moon status glyph) then `+n`, and the aliases joined by `+`
(`role="img"`, "Repository: api" / "Repositories: api, web", also in the row's
hover card and its button's description); whole-project rows carry none. Under
a chip the list already names its repository, so a column of identical dots
would only be noise: a row scoped to that repository alone draws no mark, and
a wider scope draws only its other repositories after a plus, with their
aliases (`+ • api` under `web`, `+ •• api, infra` for two; dots capped at three
then `+n`; `repositoryMarkParts`). The aliases follow the same narrow-width
rules as under All, so a tight row degrades to `+ •`. The accessible name, the
hover card and the button's description still list the full scope; with no
mark drawn the description is a hidden element. Phone chips are drawn at the
small-control height (28px in the macOS styles) with a transparent `::after`
making a 36px target inside the chip row's block padding. In a narrow sidebar the title keeps the room: below
17.5rem of list width the aliases drop when the worktree pill, running clock,
draft mark or subagent count shares the row, below 14.5rem always (container `session-list`); on
phones the aliases are capped at 9ch and drop for a running clock or draft on
screens up to 380px. Covered by `apps/web/test/repositoryFilter.test.ts`.

Session grouping and order live in the list options' **Sessions** section,
**Group by** and **Sort by**. The desktop list options panel shows each as a
segmented row (see *List options panel*). The compact drawer's and the phone
navigator's menus show two drill-in rows, each naming its current choice; selecting one opens its choices
in place of the menu, with a Back row (ArrowRight/ArrowLeft drill in and back,
mirrored in RTL). Built-in groupings
(`apps/web/src/sidebarPrefs.ts`): None, Date (newest day first; today draws no
heading) and Type — one type per chat, in this order: needs attention, in
progress, drafts (only a chat that never ran, so typing a draft never moves a
chat), shared with others, isolated, shared workspace. A date heading belongs
to the group beneath it: its air sits above the caption and only a hairline
separates caption from its rows, so a chat never reads as the next day's.
Sort: recent activity
(the default navigator order), date created, title (natural, case-insensitive)
or type. `arrangeSessions` groups then sorts before a list is paged, so the
first page holds the leading groups; pinned chats keep their own section and
order. The desktop sidebar and the phone navigator share these functions; the
compact drawer's and the phone navigator's menu rows come from
`useSessionArrangementEntries`. The choice is account
presentation, synced in `core.sidebar` (`grouping`, `sessionSort`); the former
"Date groups" switch reads as the Date grouping and `showDateGroups` is still
written for older clients. Packages contribute groupings with
`host.sessions.registerGrouping({ id, label, keyOf, labelOf?, rankOf?,
subscribe? })` — pure functions of a session and the package's own state; the
host draws headings and rows. When every chat in a list has the empty key (no
marker, no agent…), that lone group draws no heading. A stored package grouping waits for its package
to register and reads as None meanwhile. Chat markers add "Marker".

Containers are a second, structural layer that works whatever the "Group by"
choice: `host.sessions.registerContainers({ id, containersOf(projectId),
containerOf(session), pageQuery?, drop?, subscribe? })` (`SessionContainerDefinition`)
files a project's chats into nested, collapsible containers drawn at the top
of its list, under Pinned and above the loose chats, on the desktop list
(`SessionList`, in the worktree heading's form, on the chat rows' column grid:
a heading's sign sits in the rows' state column, its glyph on their title axis
and its name one column further; each level steps in by one column,
`--nav-container-step` = text axis − glyph inset, so a folder's chats and
subfolders stand under its glyph and their titles under its name) and the phone navigator (its body indented by `--nav-tree-indent`). One
definition is active at a time; a key that names no container leaves the chat
loose, and a container with an unknown or cyclic parent stands at the top.
A pinned chat filed in a container is listed in it, pinned to its top, and
leaves the project's Pinned section (`containerKeyOf`, `pinnedFirst`), so a
chat moved into a folder always shows there; the *Pinned chats above
projects* group still lists every pin. Containers hold their chats outside the paged worktree lists and sort them
without group headings; a search lists flat results; a narrowed list (chip,
date, attention) hides containers with nothing that matches. Each container's
open/closed choice is device-local (`polyth.sidebar.containerOpen`); without
one it is open only while it holds the open chat. A container draws only the
chats the project's pages have loaded; with `pageQuery(projectId, key)` (the
summaries filter of its own chats, `{ folderId }` for folders) an open
container, while the project list still has pages, checks its own pages for
chats the client does not hold (`sessionContainerPages.ts`, which walks by
cursor alone, ignoring the catalog revision, and stops after a few pages of
shown chats) and only then ends with a quiet "Show older" row
(`ContainerOlderRow`: chevron in the chats' state column, label on their title
line) that loads the next page and checks again. On the desktop list any row
of a project that draws containers is draggable (`SESSION_FILE_MIME`, the open
chat's row included): dropped on a container, its heading or its open rows
(the innermost under the pointer, whose heading lights up), it calls `drop`,
unless it already sits there, and the container opens.
`host.sessions.revealContainer(projectId, key)` opens a container and those
around it, so a package shows where it just filed a chat (the folder picker
does). Each heading mounts `sidebar.container.actions`
(`ContainerActionsSlotContext`: projectId, containerKey, surface, expand()),
and `sidebar.project.create` (`ProjectCreateSlotContext`: projectId, surface,
placement, closeMenu(), openList()) puts a package's compact button right after
a desktop project's New chat. The phone project header keeps only New chat and
⋯, identical to its pinned card at every scroll position, so there the slot
mounts with `placement: "menu"` as a text-only `role="menuitem"` row at the top
of the project's ⋯ menu; the menu is controlled and `closeMenu()` closes it
without returning focus to ⋯, so a field the entry opens keeps focus. `ConversationSeed.folderId` starts a
chat filed in a session folder (`CreateSessionInput.folderId`; the isolated
and worktree creates file it right after). Session folders
(`@polyth/session-folders`) are the first user.

`session.code.actions` adds a button to a completed code fence's header (see
*Code frame* in the markdown section); it is rendered by the host with
`CodeBlockActionSlotContext`.

`session.work.actions` offers what a package can do with the work another chat
holds, where a page asks the person to act on that chat. It is data only
(`meta.workActions`, `SessionWorkActionsSlotMeta`): `read(sessionId)` answers
with the actions of this moment, the page draws them as its own buttons, and the
contribution's `render` is never mounted. Git's contribution gives an isolated
chat with changes Review changes and Integrate into its branch, the same two as
on its isolation card; a conflict, delegated work or a destination that is away
gets none, because the chat's card has to explain it first. An agent's `Needs
you:` is the first page that asks.

`session.selection.actions` adds an action to a transcript selection, beside
Quote and Copy in the floating toolbar, and under them with its icon and name in
the touch strip. It is data only (`meta.selectionAction`,
`SelectionActionSlotMeta`): the host draws the button, runs it on its own copy of
the selection (`text`, `markdown`, `eventSeq`, `messageRole`, `sessionId`,
`projectId`, from `selectionSnapshot.ts`), then clears the selection. The
contribution's `render` is never mounted.

`settings.users.invite.methods` adds one way of connecting a person to the
Add user wizard (see *Settings → Users*). It is data only
(`meta.inviteMethod`, `InviteMethodSlotMeta`): `label`, `detail`, `icon`,
`available(context)` returning `true` or the reason the choice is disabled,
`preferred(context)`, and `issue({member, shareableAddress, accountId, name})`
returning `{url, expiresAt, message, note?}`. The host lists the methods,
chooses the default and calls `issue` when the wizard creates the person; the
contribution's `render` is never mounted. An optional `invitations()` returns
`{pending: [{accountId, expiresAt}], joined: [{accountId, at}]}`; the Users list
merges every method's answer (`inviteStatuses`, joining wins over a newer link)
and shows an **Invited** badge with "Invitation link until …" or "Joined …" in a
person's meta line. A throw shows nothing.

`settings.spaces.sections` adds a section to Settings → Spaces, below this
server's Spaces (see *Settings → Spaces*). The host mounts `render` with
`{ settingsTarget }`; a contribution whose `meta.joinsServers` is `true` handles
the page's `join` target, and only then does the user menu offer "Join another
server…". Polyth Link contributes the other servers joined and joining one.

`settings.voice.sections` adds a part to Settings → Voice, the one destination
for speech (`packages/dictation/widgets/VoicePage.tsx`). The page lists the
contributions by `meta.sectionId` and `meta.label` and mounts the slot once per
part, so a contribution draws only when `context.sectionId` is its own:
`{ part: "line", sectionId, open }` is its line on the landing (use `RoleLine`
from `@polyth/dictation/voice-runtime`; `open` goes to its page) and
`{ part: "page", sectionId, settingsTarget }` is its own page under the Voice
heading and back link. `openSettingsPage("voice", { sectionId })` opens any
view of the destination: `setup`, `listening`, `models` (the speech models
the server's computer can run), `voice`, `engines` or a contributed id. A package that used to own a settings page of its own keeps
the old id addressable with `nav: false` and a `redirect` to its section.

`host.conversation.revealEvent` takes an optional `passage`: text inside the
message to land on and light for a moment with the CSS Custom Highlight API,
without touching the message's DOM (`conversationPassage.ts`). The message alone
is shown when the text is no longer in it.

`session.message.actions` supplies `sessionId`, `projectId`, `spaceId`,
`kind` and `messageRole` (`user`/`assistant`), `messageId`, `messageText`, and
`eventSeq`; user messages also supply their attachment references. These are
presentation inputs, not server authorization. The host renders these
contributions inside the role's quick-action layout (`MessageActionBar`), so
the user orders them and places each on the bar, in the More menu or off.
Describe the button with `meta.messageAction` (`MessageActionSlotMeta` in
`@polyth/web-sdk`: label, description, icon, `roles`, `menu`, `available`,
and `menuLabel`, the More row for one message when it should say what a press
would do, read each time the menu opens);
without it the button is listed by its id and stays on the bar. A contribution
that sets `menu: true` must honour `MessageActionSlotContext`: with
`messageActionPlacement: "menu"` it renders no trigger, stays mounted, and acts
each time `messageActionRequest` increases (not on mount), anchoring any
popover to `messageActionAnchor()`. Render bar buttons with
`ChatActionButton` so they match the built-in actions. Sandboxed managed
message actions get this automatically from `pluginBridge.ts`. The composer supplies its existing execution context plus
`workflowDraftText`, `workflowAttachments`, `workflowBusy`, the current
`workflowModel`/`workflowHarness`/`workflowAgent` defaults, and conditional
draft consume/restore callbacks to the workflow widget. Server launch still
validates scope and attachment ownership. See [Workflow presets](workflows.md).

**Composer action discovery:** a leading `/` opens the host-owned action
catalog. It keeps one flat keyboard selection order while visually grouping
project, Space, personal, built-in, plugin, and current-agent sources. Rows
show the canonical description, command/skill identity, argument hint, and
specific provider or package provenance without turning every attribute into
a badge. A native runtime alias that replaces a portable skill fallback keeps
that skill's presentation scope. Commands, Skills, and Behavior are also
keyboard-selectable Settings destinations at the end of the catalog; Behavior
rules are applied automatically and must not be presented as runnable slash
commands. Loading, unavailable, empty, and no-match states stay distinct, and
empty/error states retain those Settings recovery destinations. `#` snippet and
`@` file suggestions share the popup chrome but their rows carry no leading
icon or provenance, so a row reserves the icon track only when it renders one.

**Built-in host actions:** a few built-in commands are host actions, not
prompts. `/compact` compacts the conversation — the active runtime's native
compaction, or Polyth's own summary-and-fresh-leg compaction when the runtime
has none or its native one refuses or fails — and renders the same expandable context-compacted block as the
Context rail control; it never creates a session, echoes the command, or
spends a model turn. The Compact controls (context pie, Context rail, "Compact
before proceeding") show for every agent session. While a compaction runs the
timeline shows a "Compacting conversation…" row (`CompactionProgress`, harness
package) and Send stays busy (`contextWindow.compaction.active`); a Polyth
compaction that fails after it started replaces that row with the reason until
the conversation moves on. A project/user
override or an explicitly selected native runtime command with the same name
keeps its own transport. A chat with no active session, native context, or
admitted conversation shows an immediate localized nothing-to-compact notice
without calling the runtime, and the server's matching refusal maps to the same
copy. Rules and tests live in `apps/web/src/composer/compactCommand.ts`.

**Composer draft admission:** Send clears the visible input immediately for a
prompt with an optimistic echo, while its scoped recovery draft remains staged
until admission settles. Server draft reconciliation waits for both admission
and the echo handover: a canonical message can arrive before the send response.
A send to a session outlives the composer that started it — the first send
remounts it hero-to-timeline, and a slow open remounts it again behind the
loading layer — so a session's unsettled admission is shared by every mounted
composer (`admittingSessions` in `Composer.tsx`), not held per instance. Any
mount during that window keeps the staged text out of its input, and the
created chat counts as admitting from activation, before its composer mounts.
Local autosave and lifecycle flushes also wait. A reload drops the hold, so the
staged copy is shown again for crash recovery while the admission is still
unsettled; once the turn was admitted, the server has already consumed the
matching draft, so the chat is not marked Draft and the prompt is not restored.
Boot reconciliation (`reconcileClientMutation`) also retires a local recovery
copy that only repeats the newest admitted prompt, so a killed tab cannot
replay it into the composer.
The input observer keeps the submit-time clear and any newer typing during
that wait, so a late autosave projection cannot restore the submitted text or
overwrite the next prompt. Rejected sends restore the submitted text only when
no newer input edit has taken its place; when the sending composer is gone, the
one now showing that chat takes the text back into its empty input.

**Echo handover:** the optimistic echo renders after every timeline row, so one
that never retires sits below the turn its prompt started. Each echo records
the newest seq the client had cached when it was sent (`afterSeq`). Each
canonical admission newer than that (`user/message`, or `queue/enqueued`
except interrupt parking) retires one echo, oldest first
(`retiredPendingSends` in `apps/web/src/store.ts`). A first send's echo binds
to its new chat at `afterSeq` 0, because the whole chat history follows the
send. Binding also retires the echo against that chat's cached events at once,
since the live socket can deliver the admission before the create reply. An
echo anchored before the first cached event retires on that load. A cold open
reads only the newest window, so its admission is already in the history
above. Gates: the echo tests in `apps/web/test/eventIngestion.test.ts`.

**First send is one request:** Send on a fresh chat makes one keyed create
that carries the first turn (`SessionStartRequest`: `firstTurn`, the
agent profile, the approval setting unless it inherits, and start steps —
`goals.attach` for the goal toggle plus every registered start extension).
Main or an existing worktree uses `createSession`, Isolate uses
`createIsolatedSession` (a picked isolation checkout still creates its
worktree first), a new worktree or branch uses `startWorktreeSession`. A reply
with `queueId` or `turnId` means the server owns the start; the client only
binds the echo and spawn, carries text typed meanwhile into the chat, clears the
new-chat draft and pills and reloads prompt history. A bare `{ id }` (an older
server) runs the old chain below plus each extension's `legacy`; a 404 from
`startWorktreeSession` falls back to the client worktree step. A lost reply is
resolved by the create-operation probe and, for a start, one resend with the
same key; anything else stays outcome-unknown. Neither the input nor Send is
disabled while the chat starts.

**A follow-up during the create is taken at once:** until the create answers
the chat has no id (an isolated chat waits for its worktree first), so there
is nothing to send to. Send on typed words then holds them
(`composer/spawnFollowUps.ts`, keyed by the start's `SessionSpawn.requestId`):
the field empties and the words show under the first prompt as an echo the
start adopts (`adoptSpawnFollowUp`, `SessionSpawn.followUpEchoIds`). The start
that made the chat sends them, oldest first, as ordinary sends the moment it
has the id, and stays open until they are out, so one sent meanwhile joins
them instead of overtaking; the server queues them behind the first turn.
Their echoes bind at the chat's tail (`bindPendingSend(…, "tail")`), so the
first prompt's rows already in the log do not retire them. One that does not
go stops the run and returns to the chat's draft with every later one, ahead
of anything typed since.

**Follow-ups belong to the chat they were written in**, sent or only typed.
Leaving that chat while it is still being created (New chat, or another chat)
never carries them into the composer opened instead: held ones are still sent
to the created chat, a refused one returns to that chat's stored draft
(`returnRejectedPrompt` reaches only a composer showing it), and words typed
but not sent become its draft. A create that fails made no chat, so the first
message, its follow-ups and the words typed since stay together as the unsent
new chat they were written in: back in its input while that surface is on
screen, on its shelf of previous drafts when a fresh new chat replaced it, and
in its stored draft when another chat is open
(`NewSessionSendHold.release(…, text)`). Only typed words are held: a repeated press on a starter or action
(an `override`), a shell or native command, a waiting photo or paste, a held
Send (draft chat) and a message to people wait for the chat as before, and
the "one create per send" latch still refuses a second create. Guard:
`apps/web/test/spawnFollowUps.test.ts`, and the leave-the-chat cases on the
mounted Composer in `apps/web/test/composerSessionStart.test.ts`.

**A first send owns its message:** from Send until the create settles, the
stored new-chat record still holds the sent words as that send's recovery copy
(a reload mid-create restores them), but in the page they are no longer an
unsent draft (`holdNewSessionSend`, `store.ts`). Entering New chat meanwhile
(its control, the shortcut, profile navigation, a metadata choice) starts
empty, never shows the sent message again and does not promote a shelved draft
over the copy; the start keeps running and the chat joins the list. When the
create succeeds the copy is dropped unless the record was given newer words;
when it fails the words return to the surface that sent them, or to the shelf
of previous drafts when a fresh new chat is on screen. Send-and-hold (the
draft chat) holds its message the same way.

**A reload mid-create asks the server:** a first send that carries the turn
chooses its create key up front and marks the new-chat record with it
(`ScopedDraftRecord.sending`: key, sent text, attachment ids, time). The page
that sent it never acts on the mark. A later page that finds it on a record
still holding exactly what was sent keeps the words out of the composer and
reconciles once (`interruptedFirstSend.ts`): `GET
/api/sessions/create-operations/:key`, then the chat's first events. A chat
whose `session/created` carries `start.firstTurnQueueId` owns the message: the
copy is dropped and the chat opens if its empty new chat is still on screen
(otherwise it is only listed). A bare chat (a server that ignored `start`), a
failed create, a server without keyed creates, or nothing created within 20 s
of the Send gives the words back; an unreachable server gives them back and
keeps the mark for the next load. `absent` is retried inside that window
because a create still running on the server (an isolated worktree) has no row
yet. It is never a resend. Words typed while the answer is pending stay: the
sent copy then goes to the shelf of previous drafts, or is dropped when the
chat exists. An outcome-unknown failure in the sending page keeps the mark;
any other settlement removes it. Send-and-hold carries no turn and no mark.

**Start from a message:** "Start a new session from this answer" (response
footer) and "…from this prompt" (prompt actions) open an unsent chat that
already looks under way (`startSessionFromMessage`, `chatActionHandoffs.ts`):
the message sits at the top of the transcript as a folded preview
(`SessionSeedPreview`: the prompt bubble or answer prose it was, four lines
and Expand, under "Continues from an earlier answer/prompt"; an answer keeps
a quote rail), the composer is empty, docked under it and focused. Words the
unsent chat already held move to its shelf (Restore previous draft). The
message rides `NewSessionIntent.seedMessage` (in memory only, like `purpose`;
a plain New chat drops it), the surface uses the conversation layout instead
of the hero, and the first send carries it as `SessionStartRequest.seed`. The
echo keeps the preview until the chat's own `session/seed` row replaces it;
the prompt bubble shows only the person's words (`displayText`).

A start swaps composer instances (hero, the transcript composer before the chat
has an id when the create is slower than the hero hold, the transcript composer
with it), and a chat's stored draft is hidden while its first prompt is in
flight. Text typed since Send therefore lives in `carriedStartInput`
(`Composer.tsx`), keyed by the spawn until the id is known and by the chat
after: each mounting composer takes it as live input, focus follows the same
key (`composerFocusCarry`), and the entry is dropped when draft autosave
resumes. It is also written to the chat's draft and synced, so a reload keeps
it.

While the chat starts, its first prompt waits on the server queue with the
`delivery/fallback-queued` reason `session-starting`: the timeline shows that
row as the prompt (the submit-frame echo hands over to it), the queue list
never shows it as a chip and never calls it stalled, and the "Spawning agent…"
dock shows while such a row waits — also after a reload or on another device.
A fork's copied log ends with `session/forked`, and a `session-starting` row
before that marker is the source's, never the child's: Fork and edit on a
started chat's first prompt copies the row but not its admission, which left
the child on "Spawning agent…" with the prompt stuck under its history.
A `runtime/epoch-replaced` ends the start the same way: after a harness switch
or restart while the chat spawned, a row still waiting is an ordinary queue
row (it runs on the new runtime, or shows held for review with its controls).
Once the prompt is admitted, its `user/message` retires the echo, but the
projection reads `working` only from `turn/started`. Until that turn starts or
ends, the startup dock stays on an `idle` or `reconciling` chat whose newest
exchange is that prompt (`admittedPromptAwaitingTurn` in
`apps/web/src/sessionActivity.ts`). Without it a cold harness left 15 s and
more with no activity anywhere.
The dock names the stage the prompt is in (`startupStageOf`, same file), each
from a fact the client already holds: "Spawning agent…" for a new chat's
runtime, "Returning the agent to this point…" while a harness transition runs
under an active rewind, "Restarting the agent…" for any other transition or an
`epoch-pending` chat, "Preparing the request…" while the prompt is still a
local echo, and "Starting…" once it is admitted. After `turn/started` the live
line reads "Waiting for the model…" until the turn's first output
(`TurnState.firstOutputAt`) in place of the invented activity fallback; a
task or a running tool the log names still comes first (`liveActionOf`).
The projection status is no guide while it does (`reconciling`, then `idle`
until the prompt is admitted), so `sessionStartingFromServer` reads the row and
only excludes `failed` and `archived`; tying it to `reconciling` flashed the
new-chat hero back twice per start. `session/start-failed` shows an error
`Notice` with the server's reason in the timeline; the server has put the text
back in the author's draft, which arrives through ordinary draft sync. Such a
chat has no message, yet it opens onto that timeline, never the new-chat hero
(`sessionSurfaceKind`, `sessionSurface.ts`): as a hero, an automation's chat
whose create stayed uncertain opened onto the New chat screen, so the tap
seemed to do nothing. The notice promises only what holds
(`startFailureText`, `sessionStart.ts`): "your message is back" only when the
event returned a prompt; then always "send a message to try again", because the
next send starts a `failed` or `unknown` chat again with a fresh create. A
failed or unknown chat that never ran is swept from the store only when it
holds no draft (`isEmptyZombie`), so a failed start stays listed as a draft.
Pinned by `composerSessionStart.test.ts`, `sessionStartEvents.test.ts` and the
session-surface case in `smoke.test.ts`.

**First send is detached from navigation:** once Send is pressed on a fresh
chat, the create (and, on an older server, setup and the first prompt) runs to
completion even if the user opens another chat or project meanwhile. Only a
changed connection, account or Space (`persistenceScopeIsCurrent`) aborts it;
the captured project/session name the target, not the current view. The new
chat is focused only while the user still watches its spawn surface; otherwise
it is listed and keeps working in the background. New chat counts as leaving:
while a start has no chat id yet it owns the id-less new-chat surface, so
`startNewSession` releases that unbound `sessionSpawn` and the surface becomes a
fresh, usable new chat instead of staying on "Spawning agent…" (a spawn already
bound to its chat id is kept for that chat's startup dock). The released start
takes everything it drew on that surface with it: its id-less prompt echo is
shown only by its own `sessionSpawn.echoId` (`pendingSendsForSurface`), and the
held startup dock is keyed by its request, so the fresh chat shows neither the
earlier prompt nor "Preparing request…". Send-pending holds are per surface, so
the chat the user moved to stays sendable; the new-chat surface's create hold is
keyed by its spawn request and counts only while that start is still the
surface's unbound `sessionSpawn`, so a fresh new chat in the same project takes
a send at once instead of waiting for the earlier creation. Pinned by
`composerSendDraftReconciliation.test.ts`, `eventIngestion.test.ts` and
`firstSendHandoff.test.ts`.

**Running composer delivery:** while a turn is active, an empty composer ends in
a standalone Stop. A sendable draft puts a pair there: the running Send, which
follows the configured steer/queue/interrupt preference (Queue by default) and
answers to the same press controller as Send at rest, and a bare chevron that
opens explicit `Send now` and `Stop` actions through the shared `Menu`. No
plate, contour or divider joins the two.

Settings → Chat → While the agent is working → **Send button and its menu**
(`sendMenuSide`) stands the chevron after the button (`end`, the default) or
before it (`start`), on every device. With the menu first the button is exactly
where Send is at rest and Stop is in an empty composer. The order is the DOM
order, so focus follows what the eye reads, and the chevron, a quiet glyph in
its own box, drops the stand-off the disc keeps from its neighbour. Since Stop
then appears under the finger that just pressed Queue, a press that lands on it
within `STOP_SETTLE_MS` of its appearing is the second half of a double press
and does nothing; without that, a double click queued the message and stopped
the agent. Both are pinned in `composerLongTurn.test.ts`.

The running send glyph draws its plane and badge in one SVG
viewBox, so the mark scales with the action on desktop and phone; the badge is
a single even-odd path whose plus is a real hole, so it shows the action's own
fill instead of a fixed colour that vanishes when the fill matches the ink.
The plane and fold are cut at the badge disc's edge (the plane outline closes
along the disc circle), so no stroke lies behind the hole: an uncut tip at the
disc centre shows straight through the plus and fills its middle.

**New Chat:** explicit New Chat actions automatically restore the newest unsent
text and attachments into the fresh composer. The restored draft stays in the
scoped local record across native renderer restarts, with older recovery entries
bounded to three. Returning to an existing unsaved new-chat surface through
navigation or a native reload promotes a legacy shelved entry when no newer
draft exists; newer text and intent metadata win. A page reload restores the
unsent new-chat text too: when the composer puts a stored draft back into its
input on a switch or first mount, that is a restore and is never saved as the
new chat's text (`composerNewChatReloadDraft.test.ts`). The worktree control stays
usable with the main checkout while branch/worktree choices refresh.

**New Chat Customize** (`components/mobile/HeroCustomize.tsx`): the fresh
chat's Customize panel has two entries, one per input. With a mouse, the
screen is one customization zone: Shift held over it or the workspace Edit
mode frames its content column (`.hero-stage`: greeting and widgets) with the
same accent wash and hairline as every other zone — drawn by a spread shadow and an outline,
so nothing moves — instead of washing the whole empty screen, outlines the
tiles and lets them reorder by drag. Centred under the frame hangs the zone
bar (`.hero-zone-bar`, a `zone-customize-trigger`, absolute so revealing it
never reflows; hidden, it waits inside the column and adds no scroll height):
*Add widget* (opens the panel with Add widget folded out) and the labelled
*Customize new chat* button, whose pencil turns accent once anything differs
from default. The bar stays up while its panel is open. On touch, a long press anywhere on the screen
(`HeroEditMode.tsx`, 550 ms, not on text fields, cancelled by a 6 px move)
enters the **edit mode** (`heroEditing.ts`, UI state only): the click that
ends the hold is swallowed, the tiles wobble and take no taps, each gets a
hide badge (built-ins join `hidden`, board items keep their settings) and a
grip that reorders shown tiles (`useSortable`, `HeroWidgetHost`), and a
toolbar offers *Add widget* (opens the panel with Add widget folded out) and
*All settings*. The phone header's actions island becomes *Done*; other
shells put Done in the toolbar. A tap on empty space, Escape, switching
project or leaving the screen ends it. The hero's handlers ignore events
whose DOM target is outside it, since React bubbles the portaled panel's
events through the hero. The panel opens as a compact `ResponsiveOverlay` dialog (sheet on phones,
Clear screen / Reset pinned in the footer) of switch rows in two inset groups:
*On this screen* — Greeting, Shortcuts, Recent sessions, Apps (the three
built-ins reorder by dragging their grip or with arrow/Home/End keys on it,
via `useSortable.ts`; a sliders toggle folds Recent's or Apps' options out
inline) and the widgets on the account's board (`heroBoard.ts`), listed in the
same sortable list because built-ins and items share one order
(`heroOrder`; moving one also mirrors the built-ins' relative order into
`heroWidgetPrefs.order` for older clients). Only items for the project in
view are listed; copies of one widget are numbered. An item's sliders fold out
Size (its `panelSizes`), *Only in this project*, the widget's own settings
(`settingsRender`, else `SchemaWidgetSettings`), Duplicate and Remove; its
switch hides it and keeps its settings. *Add widget* at the end of the group
folds out every widget that supports `session.empty.widgets`, grouped by
package, with search above four; a non-duplicatable widget already shown
reads *Added*, and a new item opens its options; *Composer* — Project and branch (the fresh
composer's `SessionContextBar`), Other projects (the icons beside it) and its
Isolate switch (both disabled while the row is hidden; hiding never changes
`workInIsolation`, so the project default applies), and the composer's `composer.leading/trailing` mini-widgets.
Capability launcher widgets stay with the rail editor's one-home rule. Composer
widgets are the project's shared widget layout, and the panel says so. Phones
show an *Arrange* row instead; it closes the sheet and asks the fresh-chat
composer to enter its rail editor (`requestMobileRailEdit` in
`composer/mobileRail.ts`). Clear screen hides the greeting and every screen
widget (board items of this project included) but leaves the composer alone.
Reset restores the shipped screen (`defaultHeroWidgetPrefs`, which keeps
Recent's chosen projects; board items are hidden with their settings kept, a
widget whose home is this screen returns to its place, and the board order is
cleared) and does not touch composer widgets. Screen choices live in `heroWidgetPrefs`
(`hidden`/`order`, `recent`, `chrome: {greeting, location, projects, isolation}`,
`apps: {ids, labels}`) and sync with `core.hero-widgets`; a synced value
without `recent`, `chrome` or `apps` keeps local choices, and a stored order
missing a newer built-in gets it appended.

**New Chat project row** (`SessionContextBar`, directly above the field): the
current project with its repositories, branch and Isolate switch is one lit field
at the start; every other project follows as its icon (a monogram without one),
most recently active first, and a tap makes it the current one. The line is one
sideways strip (`.context-strip`, the shared `ui-scroll-tabs`) that returns to
its start when the project changes; `⋯` stays at its end and opens the full
list, the same one the project chip opens: packages' navigator-top sections
above the projects, one search for both. On phones the field drops the carets
and the Isolate caption, and the lock itself is the switch. Projects written to
on their own page (`newChatProjects`) are not offered. With one project, or with
*Other projects* off, only the chips are drawn. Pinned in
`apps/web/test/projectRow.test.ts`.

**New Chat Agents** (`schedule.row`, `packages/agents/widgets/AgentsRow.tsx`):
the Agents package's home widget on this screen, and its section on top of the
project list. Every agent is a face in one sideways row: who waits for the person
first (amber dot), then who has news (blue dot), then the rest, paused and draft
last and dimmed. An agent has one conversation, so a tap opens it at the newest
(`requestAgentPage(…, "conversation", …, true)`) and never addresses the
composer to it. No agents, no row. Like the rest of the package it is absent in
a typed project the package is not relevant to. Pinned in
`packages/agents/test/agentsRow.test.ts`.

**New Chat Apps** (`builtin.hero-apps`, `components/mobile/HeroApps.tsx`):
package windows the user pins onto the screen as icon tiles (rail glyph on an
accent-tinted squircle, optional name under it) in a centred grid whose short
last row aligns to the columns. On a phone four tiles or more run from one
screen margin to the other, six bare tiles to a line or four with names, so the
outer ones stand over the composer's edges; the agents row
(`packages/agents/widgets/styles.css`) and the Recent list keep the same two
lines (`heroEdges.test.ts`). A tile opens the window through the
capability's `open()`. Candidates are `useWindowPackages()` (same set as
Shortcuts' *Package windows*); nothing is pinned by default, so the widget
renders nothing until the user picks apps. The Apps fold-out in Customize
shows pinned tiles (drag or arrow keys to reorder, × or Delete to remove), the
remaining packages as tap-to-add tiles, and a *Show names* switch. An unloaded
package keeps its place in `apps.ids` and reappears when it returns.

**New Chat Shortcuts** (`builtin.hero-starters`, model in `apps/web/src/starters.ts`):
pinned starters lead, then workspace-state suggestions; the `+` chip opens
`StarterPicker`. Built-ins follow the project's directions (code work only in
Engineering). A plain folder (`isPlainFolder`) gets only the everyday ones
(`PERSONAL_STARTERS`): the Personal project, and a General project (no
directions) once Git reports its folder is not a repository
(`StarterContext.repository`). A new project in the Polyth folder is one. Until
the status loads, General keeps every built-in. Besides prompts, commands and skills, the picker lists every
package that opens a window (*Package windows*: placeable, available
capabilities with a registered surface, minus Edit workspace —
`windowPackages` in `starterPackages.ts`). Their ids are `package:<capabilityId>`;
picking or tapping the pinned chip opens the window through the capability's
own `open()` instead of inserting a prompt, and the chip wears the package's
rail glyph. Package windows are never suggested, so they only appear once
pinned, and a pinned one whose package is unloaded or not relevant to the
project simply does not render until it returns.

**New Chat Recent list** (`builtin.hero-recent` in `session.empty.widgets`):
no heading and no chrome of its own. Its options live under the Recent row of
the Customize panel: count 3/5/8/12, Show
All/Active/Unread (Active = working, needs approval/reply, reconciling),
Subagent sessions (children with `parentId`, off by default because the
navigator nests them), Agent sessions (off by default: sessions an automation
started — an `origin`, a `purpose` a package claims for its own list, or a
child of one — are machinery the owning package already shows), Projects
Current/All/Selected (checkbox list; picking
Selected starts from the project in view; rows from another project show its
name), and text size S/M/L relative to `--font-label`. Choices live in
`heroWidgetPrefs.recent`. Selection is the pure
`selectHeroRecentSessions` (`apps/web/src/heroRecent.ts`) over sessions in the
client store, with `isAutomatedSession` deciding automation. Shown automated
rows read as automation, not as the person's chats: the lead mark is a tinted
tile (`--accent-wash`/`--accent-text`) holding the glyph for what woke it
(schedule/heartbeat/event/alert, or the agent mark for a legacy claimed
session), a muted meta after the title names it (`Monitoring · Alert`, or just
`Agent`), and the wake label is the row mark's accessible name; `working` keeps
the spinner and `needs-approval` the shield, so an automation waiting on the
person is never hidden. The count sets the list's height, not its length: the
rows scroll inside it, a bottom sentinel reveals another `heroRecentPageSize` rows,
and once the cached matches run out it pages older summaries through
`useSessionSummaryPages` with `heroRecentSummaryQuery` (server-side project
narrowing only for exactly one project; status/subagent/automation filters stay
client-side). Nothing is fetched until the cache cannot fill the next page.
A narrowed list (status filter or Selected) that matches nothing renders an
empty line; an empty default list renders nothing.

**Context liquid:** Stop is also the session's context gauge. Desktop and phone session titles
show no provider logo or context indicator (the former donut and logo modes and
their settings are gone); the session status popover/overview still reports
context percent and tokens. Chat settings
`chat.mobileSessionTitle` stores the account-synced `ui.mobileSessionTitle`
preference: `hidden` removes the title control while keeping navigation and
actions in place; `title` shows the transparent two-line title; `button`
restores the glass island with the original single-line title type role.
Missing or invalid values (including the retired `logo`) use `title`. Visible
attention cues add a leading status dot; live announcements remain
available when the control is hidden. Header clearance follows the chosen
mode and text size. `ContextLiquid` derives the session's context gauge and
renders inside Stop: a soft tonal disc with no outline while the context is
empty, a gently drifting liquid of a slightly stronger tone rising with usage.
Unknown usage stays the plain disc. The model
context limit still gives fresh sessions an estimated `~0%` gauge before the
selected harness reports live occupancy; an explicit unknown/compaction sample
remains unknown rather than being treated as zero. Stop publishes
`--context-liquid-tone/-ink`; a copy of the glyph inside
the liquid takes full ink along the wave, so it holds 3:1 on a full gauge, and
any rule that sizes the host glyph through a child combinator must also size
that copy. Stop is neutral at rest and turns red only on hover or press. Send is
always a solid disc with no ring or glow, in every look, including the running
Send beside its bare chevron, where the context pie reports the level. The level transitions through the registered `--context-fill`;
reduced-motion and low-resource modes keep a still level. The idle Send stays
solid. On phones the running primary draws its contour as one complete 40px
disc centred in the 44px tap box, and the split's divider is centred in the
visible gap between that disc and the chevron instead of sitting flush with
the disc, so the fill, the gauge and the space around them stay balanced;
desktop keeps the split's open edge. The contour is a state gauge, so
`hideBorders` keeps it while surface outlines clear ([styles](styles.md)).
`contextLiquid.test.ts` measures glyph alignment and tones through the real
cascade.

**Phone session menu (⋯):** in a chat the actions island holds ✎ New session
and, last (rightmost), the horizontal ⋯ (`MobileSessionMenu.tsx`); ⧉ Open tools
is the menu's first row, and the ⋯ carries `data-workspace-trigger` so closing a
tool returns focus to it. A new chat has no ⋯ and keeps ✎ then the ⧉ button.
⋯ opens a compact popover lined up under the island: a head with the chat
title and one status · model · context line (a tap opens the session
overview, which a hidden title would otherwise open; a conversation's head
only names it), then Rename (shared prompt), Pin, Share/Who has access, Fork
(not for an isolated chat), Mute for a conversation, Copy chat link (Copy session ID without a web address), Archive
and Delete, the same routes and manage gates as the Navigator row menu, and
the `sidebar.session.actions` contributions. Every island button presses and
stays open as an accent glyph colour only ([design system](design-system.md),
"Press composes"). `apps/web/test/mobileSessionMenu.test.ts` covers the menu
and the press/open rule.

**Photo size:** a composer given a photo over 1 MB asks how large it goes up
before anything leaves the device (`ImageSizePrompt`, `imageUploadSize.ts`;
Chat and an agent's page alike, by picker, camera, paste or drop). Small, Medium
and Large are 1024, 1600 and 2560 px on the long edge, each showing its real
encoded size; Original sends the file untouched. Other files in the batch do not
wait, and a size that would change nothing is not offered. In Chat, sending
before answering is the answer Original: the waiting photos go up untouched and
the message leaves once they are attached (a photo that fails to attach keeps
the draft unsent). **Settings → Chat →
Photo size** (`imageUploadSize`) keeps a standing answer. A reduced copy is a
canvas re-encode, so it carries no EXIF, and only that copy is uploaded.

**Composer attachments:** the next message's files are one row of the card —
the *attachment tray* — between the model line and the editor, in a new chat
and an open one alike (never above the project row). `AttachmentPills` draws
quiet cards: a file names its type with its extension in a neutral glyph (the
accent stays on Send), a previewable image is a bare tile, and remove shows
on hover or keyboard focus with a fine pointer (always on touch). Remove sits
inside the card's top-end corner, clear of the middle a click to open the file
aims at (never hung off the corner: the scrolling row would crop it); on a
phone a card gives it a whole tap target as its own end zone and a picture
tile its top-end quarter. A removed file keeps its place for 8 s
(`ATTACHMENT_RESTORE_MS`) as a *restore slot*: a dashed button of the card's
exact width, so nothing shifts under the pointer and a slip is one click to
take back, at the place the file had. Its glyph is a rewind in time
(`HistoryIcon`, Lucide `rotate-ccw-clock`, from `icons.ts`), not Undo: undo is
the editor's and the message revert's action. The draft drops the file at once
(`detachAttachment`; a send never carries a slot) and the slot's click puts it
back (`insertAttachment`); a browser capture is discarded only when its slot
goes. A click within 400 ms of the removal is the same double click and is
ignored. A slot waits while the pointer rests on the row or the keyboard's
focus is in it (focus moves from remove to the slot's button and, on restore,
back to the card), then collapses out of the row; a send, a recalled prompt or
another chat takes the slots with the files. The row does
not wrap: cards narrow to a readable name, then the row scrolls sideways and
fades into the edge it is scrolled away from (`data-overflow-start|end`); a
card that arrives past the visible end scrolls into view. The first file
*opens* the tray and a row left with only restore slots *closes* over them
once the newest has had its time; until then the slot holds the row (and a
phone row's engagement) as the file did
(`useAttachmentTray`, `apps/web/src/composer/attachmentTray.ts`;
composerAdaptive.css "Attachment tray"): the row's track eases between `0fr`
and `1fr` (`--motion-surface` open, `--motion-normal` close), so the card
grows and shrinks with it. The cards hold the row's bottom edge, so they sit
still on the text while the top edge and the model line rise off them; the
editor and Send never move and whatever sits above the card follows the edge.
A card waits until the edge has nearly cleared it, so the clip never cuts a
visible card; one added to an open tray enters on its own (`att-fresh`).
Nothing animates when the composer mounts or switches scope with files
already there (a restored draft, the hero → transcript remount), when a send
takes the files, under reduced motion (the hook settles when there is no
animation), or on a resting phone row: a file engages it and
`useComposerMorph` grows the card, treating the tray like the model line.
On phones the editor's cap leaves the tray its room. The iOS caret follows the
growing card through `iosCaret.ts` (`docs/dev/mobile-viewport.md`); the tray
does nothing for it.
`apps/web/test/composerAttachmentTray.test.ts` scrubs the real Composer
through both changes, and removes and restores files in place;
`iosCaret.test.ts` checks the caret through them.

**Context pie:** an open session also shows its context-window share as a
quiet pie on the model line, right after the thinking-effort chip (after the
model when it has no effort), on desktop and engaged phones. `ContextPie`
renders the same `useActiveContextGauge` value as the liquid: a thin ring with
the used slice inside, neutral below 70%, amber to 90%, red above (the session
overview meter's thresholds and tones, via `contextTone`, which also colours a
window known only as a fraction); a dashed empty ring when tokens are
observed but the window limit is unknown, and also while nothing is measured
at all (a fresh leg, a compaction, an epoch replacement, a catalog without the
window): the pie never leaves an open session, because its card is also the
way to the cache controls and compaction. It is dimmed while the last known
value of the same context awaits fresh telemetry. A new unsent chat has no
pie. Its accessible name and tooltip carry
percent and tokens; activation opens `ChatMemoryCard` ("Chat memory") in an
anchored `Popover`, which is the only way to read the numbers on touch. It speaks
in plain words, in this order:

- the breakdown picture, `ContextPicture`, the only component that draws it: the
  share, one bar with a mark where Polyth itself will compact or remind (Auto has
  none, because no harness says when it really compacts), the used and total
  tokens, and one row per kind of content (files and command output, tools,
  conversation, instructions, memory and skills, other) plus free space. The rows
  always add up to the total shown; what the agent cannot name goes to **Other**.
  Every row has its name and number, so colour is never the only carrier;
- "Earlier messages were shortened N times" with the time and reason of the last
  one, when it ever happened. The reminder to repeat what matters appears only
  after a loss (the agent restarted, the chat moved to another copy or project,
  another agent took over), not after an ordinary compaction;
- a **Compact now** button that runs the same path as `/compact` (disabled while
  the session works);
- one closed **More** row (`.chat-memory-more`) with everything else: one sentence
  on what will happen, the Earlier / Auto / Manual switch for this chat and its
  hint, a "How does this work?" disclosure, whether the chat follows the person's
  default (link to Settings → Sessions → Long conversations) or has its own choice
  (link back to the default), whether the agent was asked to delegate (the model's
  `contextPressureLevel`, from the server's context-pressure stamp), and the
  `composer.context.details` slot (Usage fills it with the session's cache warmth
  and the re-write a cooled cache costs; the `keep-warm` package adds its own
  **Keep warm** row, order 11, for 30 min–8 h or the automatic period; see the
  Usage and Keep warm READMEs).

A harness that cannot switch its own compaction off keeps Manual tappable, marked
`aria-disabled`, so a touch can still read why. The rules live in
[architecture](architecture.md) under Chat memory. With the row closed the phone
card does not scroll in any state.

The breakdown (`GET /api/harnesses/sessions/:id/context-breakdown`, numbers and
fixed group ids only) is requested when the card opens and the chat's features
report `contextBreakdown`; every other reading stays on the cheap summary. The
Claude adapter reports it only for a live process on Anthropic's own API with a
subscription sign-in, where counting is not a billed request, and keeps one answer
until the next turn ends or the chat is compacted. A process learns that it may count from the limits message of its
first turn, so the client loads the chat's features again when a turn ends
(`shouldRefreshRuntimeFeatures`): a chat opened before its first turn, or before a
restart, shows the breakdown after that turn without a reload. The rows keep their place while
it loads. Without it (another agent, no live process, an error or a timeout) the
card shows the total alone, and mounts the `composer.context.share` slot, where
Prompt context says how much of it Polyth added. The shortened count
(`GET …/memory-shortened`, `memoryShortened` in `@polyth/session`) reads only the
marks in the chat's log, never the whole history.

Without a session it falls back to the shared `ContextUsageCard` (also
used by the session overview). A manual chat from 75% gets one
`ChatMemoryReminder` row above the composer (Compact now, Continue in a new chat),
never a toast. A turn stopped with code `context-full` opens the same row in any mode
with its own sentence, and suppresses the generic failure notice, whose Retry could
not help. Picking a model whose window the chat no longer fits (the last measured
usage at or past the new window less its compaction reserve, and that window
smaller than the current one; `modelSwitchOverflow` in `chatMemory.ts`, the
client twin of the server's `compactionDueForNextModel`) opens the same row
before anything is sent: "This chat is too long for {model}. Polyth will compact
it before your next message." with no buttons, or, for a manual chat, "…Compact
it, or continue in a new chat, before you send." with both actions. Unknown
usage or an unknown window says nothing. The model picker says it before the
pick: with `usage` passed, every unselected row that the same rule flags
carries an amber "Chat won't fit" tag beside its name, styled like "Not connected" (`chatOverflowsModel` in
`packages/models/widgets/chatFit.ts`); the row stays selectable. A keyboard press on the pie moves focus to the
card's first action. Focus returns to the pie on close only when the pie
held focus, so a tap while the phone editor is focused keeps the keyboard and
the engaged composer. The resting phone row keeps the pie right after Add
(the model line dissolves with `display: contents` and only the pie stays).
`packages/browser/test/hostContextPie.test.ts` measures all three placements
through the real cascade.

**Phone composer launcher rail:** `MobileComposerRail` owns a mobile-only
arrangement below the editor, using the existing composer mini-widget catalog
and direct `composer.leading`, `composer.trailing`, and `composer.execution`
contributions. Desktop continues to use its independent slot placements.
An idle composer (no focus, draft, attachment, shell mode or rail editing)
*rests* as one `--composer-height` row: the resting row's buttons before the
editor · the context pie (when the open session has one) · placeholder · its
buttons beside Send · Send/Stop. Until the person arranges that row (the
`compact` record below) it shows Add before the editor and, beside Send, the
launcher the engaged rail shows nearest Send (the last one of the run beside
Send, else the last one of the leading run's unscrolled part, else its first
launcher besides Add). While packages still join after a page load, that one
is not known yet and its place stays empty, so no launcher shows only to be
replaced by the next. The resting row measures the engaged lane count from
the card, so both states agree before the composer has ever been engaged. The
model line and other launchers are hidden with CSS, not unmounted, so a
control in use (an active dictation) survives engagement; a resting button
the engaged rail does not carry keeps a hidden cell after the run beside Send
(`data-compact-only`). The row orders its cells with `--rest-order` (10+
before the editor, 30+ beside Send; the pie and editor are 20, Send 40). Only
rail editing, not the rail itself, decides an idle composer's look while it
lasts: arranging the engaged card holds it engaged, arranging the resting row
shows it resting even with the keyboard up or a draft written
(`composerLayoutState({ railEditing, railView })`). A running
turn does not change either geometry. The switch between the two does not
jump: `useComposerMorph` (`apps/web/src/composerMorph.ts`) eases the card's
height on the keyboard's curve (`keyboardMotion()`) with the content held at
the card's bottom edge (`data-composer-morph`), so the rail (Add, Send) stays
put while the top edge rises with the keyboard; the dock itself rides the
keyboard on the compositor (`keyboardRide.ts`; see
`docs/dev/mobile-viewport.md`, *Following the native keyboard*). Engaging, the
editor is the one row that opens: the model line holds the rising top edge,
and the editor, its content at its own top, is uncovered downward between the
two. The model line never moves against the card's top-left corner once it
shows: until the card is tall enough to hold it there it is pushed above the
edge and transparent, then it fades in in place (on the morph's clock).
Resting is the mirror, not a swap: the hook keeps the card presented as
engaged (it returns the presented state; `composer-expanded` and the rail's
`resting` follow it) while the card shrinks to the row's height — measured by
giving the root the resting class for one synchronous read — so the editor
closes under the model line, the model line fades out in place before the
falling edge reaches it, and the row is presented (with `flushSync`, in the
morph's `finish` frame) once the card is the row's size. Presenting the row
first left it floating in a tall, empty, shrinking card with the model line
and editor gone on the first frame. Both ways the controls the row and the
rail share (Add, the resting launcher, Send) glide between their row and
rail places on the morph's clock, the rail-only launchers fade, and the
editor's first line (its placeholder) travels between the row's line and the
engaged one — the editor row stops clipping for it while the transform undoes
the row's opening or closing — so neither presentation moves anything (Send
stands ~17px further right in the row; the placeholder used to vanish and
reappear both ways). An interrupted morph hands the card's height, the model
line's opacity and each control's and the editor's place to the next one. The
morph ends exactly where the card settles: anything that sizes the engaged
rows runs first (the editor's auto-grow is a layout effect declared before the
hook), no row but the opening editor grows or shrinks with the easing height
(the editor counts at its content's size), and a row that still changes
mid-way — the keyboard re-banding the shell, a late render — re-aims the
running morph instead of snapping the card at the end. Engaged, the model/effort line stays above the editor.

The rail is two runs of `--tap` launchers, not a grid of lanes: the leading
run reads from the inline start (and scrolls horizontally when it overflows),
and the run beside Send hugs Send/Stop, which cannot be removed. Both rails
keep the editor's 16px text gutter, so the leading tap cell and the primary
action's trailing edge line up with the editor's text edges. The space
between them is whatever the leading run leaves. Membership and order are what
is saved, so a narrower screen, a wider Stop/split action or a launcher with
nothing to show (`isAvailable` false, which gives up its place outside
editing) never moves another launcher; a launcher put beside Send stays beside
Send. The measured lane count (`mobileRailColumns`) only picks the resting
launcher and the drop zone beside Send.

Arranging works like the iOS Home Screen, but nobody lands in it by accident. A
500 ms touch hold on a launcher (`MOBILE_RAIL_HOLD_MS`; not on Send, not on
empty rail, not with a second finger down) opens a small menu that names the
button, says what it does and offers **Edit buttons**; only the tap on that row
changes the mode. The tap matters twice: a finger that merely rested there
changes nothing, and an iPhone web app can play a haptic for a finger's own tap
but not for a timer (see `TapHaptic` in
[haptics](../mobile/platform-behavior.md#downloads-sharing-clipboard-and-haptics)).
The release of a hold never presses the launcher. While the hold counts down
the held button sinks a little (`data-holding`); entering plays the `press`
haptic on every way in. A launcher with a hold of its own says so with
`data-own-hold` (a custom action's shortcuts) and keeps it. A mouse press never
holds (the mic uses it for push-to-talk); a right click opens the same menu.
Settings → Chat → Composer → **Hold a composer button** (`composerHold`,
phones) turns the menu into arranging at once, where the same finger goes on to
carry the button, or switches the hold off. Other ways in: **Edit buttons** in
the "+" menu on phones, the new chat's Customize panel
(`requestMobileRailEdit`), and, for keyboards and assistive tech, a visually
hidden "Edit composer buttons" button on the model line that appears on focus.
A hold arranges the look it was made on: the resting row (`compact`) or the
engaged card (`full`).

While arranging, `ComposerEditBar` stands in the model line's place and
`ComposerEditTray` under the rail (`MobileComposerEditor.tsx`). Everything hangs
on two lines: the look switch, the message, the first tile, the note and the
tray start on the 16px text gutter; Done and Reset end on Send's edge. The bar
holds the Compact · Full switch (one neutral thumb), Undo and Done, the only
accent of the mode. Undo appears once something changed, in a place kept for
it, and steps back through the last 20 changes of this arranging, Reset
included. The note over the tray says how arranging works until the person has
arranged once (`polyth.composer.rail-tip.v1`, this device), then "More buttons",
or that the resting row is full; Reset beside it shows only when there is
something to reset (the catalog defaults for the engaged card, the derived row
for the resting one, saved for this scope).

Arranging leaves the editor as it was: an open software keyboard stays open
(nothing blurs the editor, and the card is a `data-keep-keyboard` surface), a
closed one stays closed. Writing (`beforeinput`), Escape, Done or a tap
anywhere outside ends it. Live launchers and Send are inert. A new chat's
greeting fades out so it does not slide under the top buttons as the card
grows. On a short band (`body[data-band="short"]`: a small phone with its
keyboard open) the message folds to nothing, still focused, and the floating
top buttons leave, because they would cover Done.

Every button is the same quiet tile on the rail, in the tray and under the
finger; it settles in with a pop and sways slightly (still under any
reduce-motion source: the OS preference, `data-reduce-animations`, desktop
low-resource). Each carries a neutral minus disc on its tile's corner (none for
package-required controls on the engaged card; the resting row can drop any
button) whose larger tap box grows only outward, so the middle of a button is
always the drag handle. The badges overhang the row, so the phone rail never
clips and, while editing, gains top padding and stacks above the editor; a
launcher with nothing to show is drawn with its quiet catalog glyph.

A carried button is a ghost above the card (`.mobile-composer-ghost`); its place
stays on the rail, empty and outlined, and the others reflow live. On the
engaged card, reaching the last lane or Send puts it into the run beside Send,
anywhere else places it by reading order in the leading run, which wraps while
editing; on the resting row, the side of the editor's middle the finger is on
decides. The tray lists every button the arranged look does not carry (the
engaged rail's own defaults first, so one just removed is in sight; for the
resting row, the engaged rail's buttons first) in one row that scrolls sideways
behind a fading edge. A tap sends a button to the end of the leading run (the
engaged card) or beside Send (the resting row), gliding from its tile. Pulled
**up**, a tile comes along and lands exactly where it is let go; sideways the
tray scrolls. A rail button carried **down** into the tray leaves the rail. Only
a button that was over the rail can leave this way: the card grows as arranging
starts, so a hold that began it may find the tray under a finger that never
moved. Arrow keys move the focused launcher along the row and across the gap
(or the editor); Delete removes it. Only the drop persists; cancellation,
window blur and unmount do not.

A launcher that crosses between the runs is remounted, and the browser keeps
sending the finger's touch to the node that left the page. The hold therefore
listens for `touchmove` on that node itself, or the browser would pan and cancel
the drag. Two buttons with the same name get a wider tile whose second line is
their widget description. The resting row holds what fits beside a legible
one-line editor (`mobileRailCompactCapacity`: at least two, at most four); when
it is full the tray dims and the note says so.

The arrangement is one account-owned UI preference (`core.mobile-composer-rail`
in `composer/mobileRail.ts`), a map of Space + project key to arrangement that
`settingsSync` mirrors to the server blob, so a client that has never opened
the project still inherits the buttons the user arranged elsewhere. A scope
with no record of its own shows the arrangement most recently edited in the
same Space (`readEffectiveMobileRail`) and gets its own record only once it is
edited, so a project the user has not arranged yet does not fall back to the
package defaults. The Space part of the key is the active project's own
`spaceId` (`mobileRailSpaceId`), falling back to the Spaces store, which
`init()` loads at boot; a key never waits for Space chrome (the phone
navigator's title) to be shown, or a chat opened straight from launch would
read and write an empty Space's record. Records keep the `{v:1,slots}` shape: the leading run, then
`slot:gap` and the run beside Send. An arranged resting row adds
`compact: [before…, "slot:gap", beside Send…]`, which a client that predates
it ignores; without it the row keeps deriving its buttons from the engaged
rail, and moving or removing on the engaged card never touches it. A client that predates the runs reads the
gap as an unknown launcher id and keeps it, rather than stripping and pushing
back the record; positional records from such a client (`null` lanes) are
read with the last empty lane before a launcher as the start of the run beside
Send (`mobileRailFromSlots`). It never
changes desktop visibility or placement, and one project's key never touches
another's. `localStorage` (`polyth.composer.mobile-rail.v2`) is the synchronous
cache; the paired mobile app also mirrors it through the app-owned
client-context store, because its Link loopback shell starts from an empty
`localStorage` on every launch (`navigatorState.ts` hydrates it before the
first render). The older per-key `polyth.composer.mobile-rail.v1.<space>.<project>`
record is read once as a migration source and never wins over the map.
Unknown launcher ids survive package disable/re-enable; a malformed id or
unknown key from another client is dropped at the parse boundary (never read
as an empty lane). Resize changes only the presentation.
If browser storage rejects a write, editing remains usable in memory for the
current page lifetime. Widget
configuration continues through the existing widget service and slot renderers
retain their individual error boundaries. `MobileComposerRail.css` loads after
`composerAdaptive.css`; `mobileComposerRail.test.ts` covers the layout record,
Space/project isolation, the synced map and its hostile values, the legacy
migration, the hold menu and its setting, tray and rail drags, undo, mounted
add/remove and pointer cancellation, and
`settingsSyncBehavior.test.ts` covers the cross-client round trip.

**Phone composer glass:** the dock is a large surface sitting directly on the
workspace wallpaper. It keeps the shared gradient-glass shape but takes a
reduced share of the user's fill, so the wallpaper reads through it instead of
the dock looking like a solid slab next to the fading timeline. The top
navigation/action islands share this rule, contour and phone edge, so the
controls over the conversation read as one family with the composer (see
[styles](styles.md) for the per-theme edge). The override repeats the composer
identity and follows the chrome glass rule in `styles.css` because the railbar
`:has()` selectors inflate that rule's specificity. `data-glass="off"` and low-resource mode
keep the opaque fallback; reduced motion keeps the selected glass material.
`packages/browser/test/hostMobileComposerPosition.test.ts`
pins both the reduced fill and the glass-off fallback.

**Phone session overview:** the session status trigger opens a full-screen
neutral mobile surface rather than a top-origin drawer. The product header owns
the safe area and close target; live/attention sessions appear under `Active`,
while chronological history appears under `Recent` with relative day labels and
clock times. The current session is selected inside `Active`, optional context
occupancy is metadata only when known, and unavailable context does not create a
section. Rows use one 20px status slot, text metadata in the second line, and
the safe-area bottom reserve; compact desktop callers may continue to use the
shared top-sheet presentation.

A dormant session with an owned runtime epoch pending after a restart belongs in
`Recent`: opening or sending to it starts the existing automatic reconciliation.
Show the neutral "Reconnect on use" status where detail is useful, rather than
an attention warning on every historical session. A borrowed or unclassified
runtime identity break remains "Runtime changed" because it can require user
confirmation or further diagnosis. A failed planned harness transition also
keeps its warning.

A session stopped by a provider limit/quota with a pending server-owned resume
(`SessionProjection.resume`) resolves to `rate-limited`, not `failed`: an amber
Lucide `Timer` mark and "Resumes after limit" in the sidebar, phone navigator,
island and session header, and its own calm amber project pill instead of the
red error count. Attention and live work still outrank it; once the resend
starts or the wait is cancelled, the session shows its real state again.
The navigator's summary projection carries `resume`, `runtimeControl` and
`harnessTransition`, so every one of these marks is correct on the row before
the session is opened instead of flipping once its full projection loads.

**Waiting chats.** A chat with something armed to wake it
(`SessionProjection.waits`: a chat it watches with `wake` delivery, a
`polyth_wait`) resolves to `awaiting`: a calm Lucide `ClockFading` lead mark
(`AwaitingIcon`) in `--muted` (no disc), drawn at the pin's size in the sidebar
and at the running ring's 14px on the phone, so it reads quieter than live or
attention marks and keeps the round footprint of the running ring and the
limit timer, and "Waiting · continues by itself" in the sidebar, phone
navigator, recent list, canvas chat tabs and phone session header. Attention, live work, a
rate-limit resume, a failure and a reconnect outrank it; it outranks an unread
reply, which the project rail still counts as a result. At rest the pending
stack above the composer shows one `SessionWaitsLine` under the answer-later
line, built like the suggestion line on the stack's grid (composer card column,
the waiting clock on `--composer-stack-mark`, words from `--composer-stack-text` in
`--font-composer-stack`, no plate): "Continues after «Title»" with the title in
`--text` at weight 550 as the line's one stronger ink, then faint
"· until 2:30 PM" for a bounded wait (the locale's clock without a leading
zero; "tomorrow", a weekday or the date when it is not today) and "· +N more"
for several: that is a button (`aria-expanded`; a press never takes focus from
the composer) which lists the other waits under the line, one row each with its
own text and deadline, and a second press or Escape folds them (a `polyth_wait` reads "Continues after <label>"; a file wait names
only the file, "Continues when merge.done appears", its whole path on the
tooltip's second line). A `polyth_wait`
timer (`kind: "seconds"`) never shows its raw label ("14400 seconds"): it reads
"Continues in 3h 52m · 1:20 PM", the time left in whole minutes rounded up
(seconds only in the last minute) as the stronger ink, ticking on the shared
one-second clock, and the time it continues; once due, "Continues now". The waited-on chat's title
comes only from chats this client already holds, otherwise "another chat";
when it is held the line hugs its words and is a button that opens it
(cross-project too), with the suggestion line's hover. The line folds away with the other notice rows
(`ComposerNoticeRow`) once the wait ends or a turn runs. It never runs past
the dock: the notice row's single grid column is `minmax(0, 1fr)` (an auto
column grew to the unwrapped words and pushed the end and its time off a
phone), and the sentence with its trailing time and "+N more" is one run of
text that wraps onto a second line and then ends in an ellipsis, like the
suggestion line, with the clock centred on it. Every wait, the first and each
one in the list, ends with × ("Cancel wait") in the column of the × on the
lines beneath it. A press cancels that wait alone and asks nothing; the row
leaves at once and comes back, with the error, if the server kept it. It takes
no focus from the composer and leaves a phone's keyboard open
(`data-keep-keyboard`); pressed from the keyboard, focus moves to the first
wait left, then to the composer. Who may only view the chat sees no ×. What a
cancel does is in `docs/dev/architecture.md` ("A person can cancel a wait").

The same pause covers a provider that refuses the request itself (`4xx invalid
request`, `RateLimitScope: "request"`). That refusal is usually about the one
call, not the conversation, so the server retries it on a short backoff ladder
and stops after `REQUEST_RETRY_MAX_ATTEMPTS` auto-resends: the durable
`SessionProjection.autoRetry` budget is keyed to the prompt the chain replays,
so it counts real resends across the hidden auto-resume messages that
`turn/started` otherwise clears. Its row reads "Auto-retrying", and the
timeline's inline recovery card (the same dock card as a limit stop)
names the refusal with the provider's own error text in the heading
(`{provider} refused this request`, the error as the first meta line under
it, the template's separator dropped;
"retrying" only when the stop carried no error), shows `attempt n of m` and a
slim progress rail instead of a countdown only. Once the budget is spent the stop settles as an ordinary
failure — the generic failed-turn notice with its explicit retry — so a
persistent rejection can never loop resends. Provider capacity stops keep
their unbounded wait policy.

**When a capacity stop resumes** (`packages/server/src/resume.ts`): the
adapter's `resetAt`, else its `retryAfterSec`, else a wait the stop text states
("resets in 1h 51m"), else the 30 s → 15 min backoff ladder, which climbs with
each resend of the same prompt, so a repeated identical limit error does not
resend every 30 s. Provider wording belongs to its adapter. Codex App Server
puts no reset on the turn error, only in `account/rateLimits/updated` windows
and in prose ("try again at Dec 2nd, 2026 4:45 PM", or the time alone for the
same day). `backend-codex` never reports a `resetAt` earlier than either the
latest exhausted window or that stated time; the text drops seconds, so without
a precise window inside or after that minute it waits for the minute to end.
A time with no zone is read as the Polyth server's local time, the zone a local
Codex process formats it in (a Codex on a host in another zone can be off by the
difference when no exhausted window covers it). The soonest reset of a
non-exhausted window is only used when neither is available.

When the runtime reports the `compaction` capability, an auto-resumable notice
also offers **Compact before proceeding**: a row of the card in a quiet well
(label at the start, the canonical switch at the end, the whole row the switch
target), with its explanation in a tooltip and as the switch's accessible
description. The notice is a dock card ([design-system.md, Dock
cards](design-system.md#dock-cards)) like Changes ready under it: warning glyph
before the title, the countdown as meta, then Cancel wait, the model picker (a
quiet Button trigger) and **Resume now** as the forward action. On a narrow
card the first two share a row and Resume now takes the full row under them,
the same two-plus-one shape as the isolation card. The choice is stored on the server
plan (`SessionResumeState.compactFirst`, set via `setResumeCompact` /
`POST /api/sessions/:id/resume/compact`), so the timer honours it with no
client open. Before the resend (timer or **Resume now**), the server runs the
same native compaction as `/compact` and waits for it to end — including a
native compaction that finishes in the background — before it resends, so the
resend never queues behind it (a `failed` session would never dispatch that
queue). **Resume now** with compaction answers once it is under way; the
timeline's "Compacting…" row carries progress. When the native compaction is rejected, fails or never reports an end,
the server falls back to Polyth's own compaction with the **configured small
model first** (the session's model is the one out of quota); a runtime without
native compaction takes that path directly. The flag is cleared before
compaction runs, so a retried resend never compacts twice. Compaction only
saves tokens: if both fail, the failure is logged and the resend still runs. A
harness switch skips it, because the old runtime's context is not the one that
continues. The automatic resend of a `failed` session runs ahead of messages
queued behind the stopped turn; the idle session then drains them.

**Where the transcript rests:** one rule on every screen size
(`timelineFollow.ts` holds the geometry; `settleView` in `Timeline.tsx` is the
only place that applies it, after every commit, resize, send and gesture).

- A prompt sent from this view goes to the top of the reading area on the
  submit frame, one row gap below its edge, and stays there. Its answer fills
  the blank below it and nothing moves.
- Once the answer reaches the line above the composer (the tail clearance,
  `scroll-padding-bottom`), the view follows it there, line by line.
- Nothing the reader sees moves down because something below it got shorter (a
  step that folds, a status dock that leaves): that much blank is held under
  the tail instead, up to half the reading area, until new rows grow over it.
- Any move back up, however small, hands the view to the reader at once. They
  follow again by coming back down to within 48 px of the tail
  (`TIMELINE_REJOIN_PX`), with Jump to latest, or by sending. Jump to latest
  shows exactly while something is hidden below that line.
- A turn that starts or ends moves nothing: blank under a short answer stays
  until the next prompt.

There is no height a reader can choose for the live tail: the earlier
mid-screen line and the "rest anywhere above the blank" lock read as a bug.
Further cases of the same rule:

- A prompt taller than half the reading area shows its end, so its answer
  always starts in view (`promptLead`, taken once when it is sent).
- A follow-up into work under way (steer, interrupt, a second message) stays
  at the tail: at the top it would push the work it is about out of view. A
  prompt that was not sent here (the queue, another device, an agent, a server
  resend) is a row like any other.
- A card below the tail (an approval or secret request in
  `session.timeline.after`, an open question) rests on the composer edge and
  pushes the rows up only as far as it needs; answered, it gives the place
  back. It never counts as transcript, so it neither uses up nor ends a hold.
  A question that does not fit below the text it is about stops where that text
  begins (`timelineAskScroll`), clear of the prompt bookmark; right under its
  prompt, the text keeps the prompt above it.
- A jump to a prompt (the bookmark, the navigator) puts it where a sent one
  goes; any other target stands in the middle, with what led to it above.
- What a reader opens unfolds below the control they pressed, which stays
  under the pointer. Only where it would end under the composer do the rows
  rise to make room for it: by what it needs, half the reading area at most
  (`timelineReveal`). Following goes on by itself if the tail is still in view.
  Selecting text in a live turn holds the lines still until the selection is
  gone.
- A composer, or a card above it, that grows takes the tail up with it; in an
  idle chat it brings the tail back down the same way, line by line. During a
  turn, and for a second after it ends, the height it gives back is held blank
  like any fold. A scroll event that moved nothing (the echo of a write, or of
  the browser's clamp once the range is shorter) is no place anyone chose, so
  it takes no hold.
- The keyboard carries the transcript to where it will rest once the layout
  has changed (`timelineForecast.ts`): a prompt at the top and a reader up in
  the history keep their place, a followed tail rides with the composer.

**How the rows travel:** the canonical `scrollTop` is written first, then every
row it moved glides there from the pixels the reader saw it at
(`timelineLift.ts`, FLIP on the Web Animations API, so a main thread busy with
Markdown cannot make it stutter). One critically damped spring carries every
row: a line of an answer, a tool row, a sent prompt and the transcript above
it. A glide that starts while the last one still settles takes over its place
and speed in that same frame, so a stream reads as one even rise, not a step
per line, and nothing overshoots. A row the new layout pushed down lands at
once instead of sliding over the text that pushed it. A move further than one
screen is one page of travel (`playTimelineLeap`). While rows travel,
`data-gliding` on `.timeline` dissolves them over the clearance above the
composer, so a rising line never shows under its plateless lines. Reduced
motion, reduced data, a hidden tab and the low-resource profile write the same
positions with no glide.

Every glide starts from what the reader last saw: the engine records the
layout of each write, so content that changed above the visible rows before
the next refresh (prepended history, late layout, a browser clamp) moves
nothing by itself. The part of a move that only keeps pace with the composer
or the keyboard is written in that frame; only content glides. Layout that
moves the whole transcript from above — a long session's suffix window
(`timelineWindow.ts`) unmounting its oldest row as each new one arrives,
history landing above, late layout far up — is measured by the reader anchor
(`timelineReaderAnchor.ts`: the row at the top of the reading area and the
block of it that stands there, by layout offset) and shifts every
held coordinate with it (`foldLayoutShift`). The block matters because an
answer is often taller than the screen: a picture that loads further up in the
answer being read moves its paragraph and leaves the row where it was. What the
reader unfolds is the exception, held by its row. A scroll step takes the
anchor anew, so what changed above since the last frame is made up for first
(`onScroll`): a picture often loads right between the two. Rows arriving below the tail rise
from where they were inserted, and a fresh mount or session switch lands at
rest without a glide. Only rows whose path crosses the scrollport move: one
that starts and ends outside it on the same side lands at once, and touch
WebKit is never asked for more compositing layers than the glide shows; no
`will-change` is written for it. The blank below the tail is JS-held
(`--timeline-turn-sheet-space` under a prompt at the top,
`--timeline-extent-floor` for a hold) and written before the scroll that needs
it, so the browser never clamps the view in between.

A finger that scrolled owns the scroll from touchstart until its momentum has
come to rest (no scroll event for 150 ms after the finger lifts): nothing is
written in between, because touch WebKit stops a momentum glide dead (or
blanks the scroller, before Safari 27) on a scroll write. A tap moved nothing
and releases at once, so its own layout change (a card answered under the
finger) is followed like any other. The document hears the gesture's end too:
the touched node can unmount mid-gesture.

On send the prompt leaves from the composer's text line and joins the glide of
the rows above it, on the same spring, only from further away
(`chatMotion.ts`). Admission hands the running glide from the optimistic echo
to its canonical row on the same clock (`adoptTimelineLift`), together with its
pin at the top, so it moves nothing. A row that entered in the same commit
keeps only an opacity fade, never two transforms, whichever starts first
(`timelineLiftOwns` in chatMotion's entrance).
A queued prompt that enters the chat (steer from its row, empty-composer
promotion, or server dispatch) is never shown in both places: its row leaves
the queue in the same commit its echo or `user/message` (stamped with its
`queueId`) lands in the timeline, not after the runtime confirms admission and
the queue is re-read (`departedQueueIds`, `launchingId` in
`QueuedMessageList`). A refused admission (`turn/failed` without
`queue/dispatched`) or a failed promotion brings the row back from the next
read. A row that the server queued because the session's runtime could not be
recovered (`delivery/fallback-queued` with `runtime-recovery-unavailable`,
`reconciliation-blocked`/`-unknown`, `session-epoch-pending`/`-unknown`) is
first retried by the send itself, which starts the same recover-on-use pass
opening the chat runs; when that does not succeed the row does
not drain by itself, so the list leads with a status row that says so and
offers Resume, which promotes the oldest waiting row and retries the recovery
(`queueStalledOnRecovery`). Reasons that clear alone (a running turn, a pending
answer) show nothing. The leaving row folds in place — a 120 ms fade with a 6 px lift, its slot
closing over 220 ms — and the prompt row sets off from the chip's position on
that same glide (`queueLaunchMotion.ts`). Reduced motion removes the
row at once with no flight.
An optimistic echo handing over to its canonical row, and status updates to
the same pending send, never take the view back from a reader who scrolled
away meanwhile.
The existing agent activity block owns waiting feedback; no separate loading
message is added to the transcript. Answers and reasoning
render incoming provider chunks immediately, without a client-side typewriter.
A newly opened short chat starts naturally at the top.

**Opening a long chat:** a chat opens on a passive read of its newest 400
events (`INITIAL_EVENT_WINDOW` in `init.ts`; streamed answers and thoughts are
many chunk events, so the newest 40 were often one answer and the first frame
showed a row or two at the top of the screen). The first frame lands at rest
on the tail: a chat the reader switches back to shows its newest messages, and
only a reload or remount restores a saved reading position (`timelineAnchor.ts`;
if that row is gone, the tail; a saved row older than the opening window is
restored when its history lands, unless the reader has scrolled by hand
meanwhile, which drops it). Apart from the surface's one reveal, no lift,
entrance or fade for rows already in the log. On a phone the first frame has
only the newest 40 rows (`PHONE_OPENING_ROWS`), several screens of them, because
mounting the whole window was the longest single task of a launch. The rest of
the window follows by itself, 30 rows per `TIMELINE_FILL_MS` (600 ms), never
behind the launch veil, under a finger or during a glide, and lands held like
any reveal. A saved position, a jump or a link to a row above the opening rows
brings the whole window at once. A view that follows the tail goes on following
while those rows are held (only a finger, or a reader away from the tail, stops
the engine): a live line that changed its height meanwhile once let the browser
clamp the chat down, and the engine sprang it back up after every chunk. Pinned
by "a live chat goes on following its tail while the rest of a phone's window
mounts" in `timelineMotion.test.ts`. The background
backfill (2,000-event pages up to 4,000) then lands above without changing what is rendered: the suffix window
keeps its first row (`heldWindowStart`, located again by its first rows' ids
when history merges into it, `locateWindowHead` in `timelineWindow.ts`), so
nothing the reader sees moves and no long mount runs under them. The window's
earlier rows are revealed `TIMELINE_AUTO_CHUNK` (30) at a time once a reader on
the way up is within `TIMELINE_AHEAD_SCREENS` (8) of its first row, anchored
like Show earlier. A hard flick on a phone goes about six screens, and with
rows ready one screen ahead it ran into the end of what was mounted. A view
that follows the tail, or whose opening window still fills, keeps to one
screen. Nothing mounts under a finger, and the gesture's rest reveals the rows
(see "A finger owns the scroll" below); only a glide within two screens of the
first row gets them while it moves: they mount held and are in reach once it
has stopped. With
every cached row shown, scrolling pulls the server's next page from the same
distance, which lands held the same way; a page that failed or brought nothing
is not asked for again within 5 s. The explicit Show earlier / Load earlier
controls keep their chunk / everything reveals. A held window grows with the
live turn up to the 150-row window and slides from there, like a window the
reader filled by revealing history. While only part of a longer
chat is rendered, the earlier-history host takes the free space above it
(`margin-block-start: auto`), so a short partial transcript rests on the
composer edge and what is revealed fills the blank over it instead of
pushing the rows down. A user prompt that arrives with that history (a live
turn's prompt older than the opening window) is no send: nobody sent it from
this view, so it neither goes to the top nor takes the view back from a reader
who scrolled away. Treating it as one
scrolled the view to an unpainted position and lifted every row from there,
across the rows still in place. Pinned by the two "history that lands" /
"held history" cases in `apps/web/test/timelineMotion.test.ts`, the window
math in `timelineWindow.test.ts`, and the phone-over-a-slow-link case of
`timelineMotion.live.ts`. On the old code that gate fails every run (the
backfill mounted ~140 rows under the reader), and in most runs a row also
glided 800–2,000 px across the rows still in place, text drawn over text.

**A turn longer than the loaded events:** one agent turn can outgrow the whole
window, and then its `turn/started` is not loaded and the replay knows no turn.
`useSessionModel` lays the turn the projection reports over the model
(`turnBeforeWindow` in `sessionActivity.ts`, `TurnState.beforeWindow`): that it
runs and since when, nothing more. A turn boundary among the loaded events
always outranks the projection, which can lag the log, and a `waiting` chat
needs agent output in the window, because it can also wait with no turn of its
own. Read `model.turn` from `useSessionModel` / `useActiveModel`;
`reduceSessionModel` is the bare replay. Without this the composer offered Send
over a running turn, with no Stop and no queue, and the last action block looked
finished. Pinned by `composerLongTurn.test.ts` and `sessionActivity.test.ts`.

**A finger owns the scroll:** from touchstart until the glide has come to rest
(`touchActive` in `Timeline.tsx`), nothing writes the scroll position. Touch
WebKit scrolls off the main thread, and a write stops a glide dead. Rest is no
scroll event for `TOUCH_SCROLL_REST_MS` and then the same scroll position over
two frames: a busy main thread (history landing, a long mount) holds back the
glide's scroll events but not the timer, so the timer alone ends a gesture
that is still moving. It holds back the touches as well: a whole flick can
reach the page at once, before its first scroll event, so a finger that lifts
`TOUCH_SLOP_PX` or more from where it came down has scrolled and was no tap.
Layout that moves the transcript from above meanwhile
(a row settling, the window sliding, history mounting) is taken back out at
the top runway: `holdUnderTouch` measures the reader anchor's shift and sets
`--timeline-touch-hold`, the block-start margin of `.timeline::before`, so the
rows stay where they are read and rows mounted above wait beyond the scroll
origin. At rest `foldTouchHold` removes the margin and adds to `scrollTop` what
the anchor then measures, in one step that changes no pixel: the hold itself
misses a picture that got its size in that very frame. For a reader who scrolls by touch
(`touchReader`: the window's last scroll input was a finger, the tap that
opened the chat included) whatever moves the text from above is held the same
way, finger down or not, and folded at a confirmed rest: a picture that gets
its size between two gestures (`settleLayoutAbove`), and revealed earlier
history, which re-enters the gesture state until then unless the view follows
the tail. Such a commit can take long enough for the next swipe to have begun,
and WebKit reports neither that finger nor its scroll until the commit is over.
That covers the chunk a short opening window reveals right after its history
lands, which is when a reader starts scrolling up. A wheel or mouse reader
keeps the immediate anchored write. A deliberate placement (a jump to a
message, a restored reading position) folds the hold first: a row held above
the view is out of its reach.

**The view is moved by a distance, never put at a place** (`scrollViewTo`; only
a jump to a row that is no prompt goes through `scrollIntoView`). The position
the page knows is as old as its last frame. WebKit puts a written `scrollTop` over whatever the finger
did since, and adds a `scrollBy` to it; up to iOS 26 a report of the old
position can also arrive after the page's own write, and a place computed from
it is off by everything just folded in, several screens at a time. Read from
the sources of Safari 18 to 27, not measured on a device. In a model of the two
processes (Chromium, main thread at half speed) the old writes took back up to
880 px of a flick, about one in three; the new ones none. The same holds for
whatever brings a reader back in the chat: measure the row they left
(`returnRow` in `ExecutionRow.tsx`), not the scroll position, since older rows
can have mounted above it.

Pinned by the "a finger owns the scroll" cases in
`apps/web/test/timelineMotion.test.ts`. Not verified on a device, so the
transcript keeps a scroll journal for the three-finger overlay
(`scrollJournal.ts`, `viewportProbe.ts`; [mobile viewport](mobile-viewport.md)).
Until 2026-12-27 WebKit ignored every change of the hold but the first: it was
written to the scroller and the margin stayed
([registered lengths](styles.md#lengths-handed-to-a-spacer)), so history that
mounted under a touch reader showed them text eight to eleven screens up, and
the fold brought them back: a slight scroll up in a chat just opened was enough.
Chromium, which every check here ran in, has no such fault; WebKitGTK's
MiniBrowser shows it.

The mounted regression checks are in `apps/web/test/timelineMotion.test.ts`; the
overflowing-chat Chromium gate is `apps/web/test/timelineMotion.live.ts`. On phones
the floating session island covers the top of the
timeline scrollport. Its CSS clearance (`--timeline-pad-top`) also publishes
`--timeline-visible-top-inset`; a prompt at the top, a jump's target,
row entrances, and `scrollIntoView` use the area below that inset. The short
keyboard band keeps this clearance while its smaller visual viewport reduces
the available reading height. That phone mask ramps back down across one
fixed reading gap (`--timeline-fade-bottom`, message + group gap, 40 px at
default density), so a row leaving the scrollport toward the composer
dissolves instead of clipping against a hard line. The composer dock is a
normal-flow sibling and already defines the visible lower edge. Keep these
boundaries together when changing phone chrome or chat motion.

In the wide shell the idle launcher strip (and the tablet band's cluster)
floats over the workspace's inline-end edge, where the timeline scrollport's
scrollbar would otherwise sit under it. `timelineStripLane.ts` measures how far
the idle strip reaches into the scrollport, plus the shell's column gap, and
publishes it as `--timeline-strip-lane` (a non-inherited `@property`) on
`.timeline`. It becomes a transparent `border-inline-end`, inside which the
scrollbar sits, so the scrollbar stops a column gap before the strip; the
inline-end padding gives the same width back, so the reading column keeps its
place, centred on the whole workspace. An open pane (in flow, or a package
window laid over Chat on purpose) never moves it, and a scrollport that does
not reach the strip (a split pane, a mirrored shell) gets no lane. Pinned by
`apps/web/test/timelineStripLane.test.ts`.

**First-send surface handoff:** a prompt submitted from the fresh-session hero
replaces that surface with the transcript in one commit. The hero holds on
screen for one motion beat with `data-leaving` — its body fades to the composer
edge while the composer itself stays put — then the transcript mounts with
`data-first-send`. That attribute keeps the arriving `timeline-wrap` and
composer dock opaque instead of fading up from blank, and suppresses the
session reveal for the id the spawn produced so it does not replay mid-handoff.
The submitted prompt keeps the normal composer→timeline flight, and a replaced
status dock is a text handover rather than a fresh entrance, so a short turn
cannot blink back to "Spawning agent…". The suppression is bound to the spawn
request and resulting session and is cleared by the next session switch; a
recent send can therefore never animate another chat's mounted history.
Reduced motion skips the hold and still suppresses the blank fade. Pinned by
`apps/web/test/firstSendHandoff.test.ts` and the self-booting
`apps/web/test/firstSendHandoff.live.ts` geometry gate.

**Open questions:** a pending agent question is a row of the conversation at
the point it was asked (`QuestionCards.tsx`, rendered by `Timeline`), not a dock
between the timeline and the composer. It lives in the one timeline scrollport
at its full height — no internal scroll box or height cap — and its action
footer is `position: sticky` just above what floats over the scrollport's bottom
edge (`--question-rest`) while any part of the card is in view. Like a pending approval it is a trailing card, not a lift
row (`TIMELINE_LIFT_ROW_SELECTOR` excludes `.question-open`): it hangs from the
tail toward the composer. The text before it is what it asks about, so that text
reads as an answer directly above the card, before and after the answer
(`askedText.ts`): in full ink, with the asking tool's own call shown by the
question's row and not as a step. Real work between the two leaves it a quiet
progress update, unless it is the only text since the person's message. The same
ink holds while a permission, plan or secret request waits. A question that
cannot stand whole below its text shows its beginning there, and Jump to latest
(lifted clear of the sticky footer) goes to its end. Sending shows progress on the
pressed button and a failed send stays in the card as an inline error;
Cmd/Ctrl+Enter moves to the next step or submits. Choosing "Other" reveals its
text field; a ticked-but-empty Other is neither a valid answer nor sent.
An option may carry a `preview`: untrusted Markdown, bounded by
`questionPreview` in the contracts and drawn by the chat's own Markdown
(`QuestionPreview.tsx`). From 600px of card width a single-choice question shows
the focused, else the chosen, option's preview beside the options; narrower, it
opens under its option, and a multi-select always keeps each preview under its
option. The answered record keeps the chosen option's preview.

**Agent request cards:** whatever an agent asks of the person in the chat
reads as one family. A Credential Vault request (`packages/secure-safe`,
`CredentialVaultCard` in `session.timeline.after`) is built from the
question card's own frame classes, so every Look and theme style paints both
alike with no package-specific Look rule: `.question-card` as the frame,
`.question-head` with a `.question-badge` (a key instead of the help mark)
and a `.question-eyebrow` ("Agent needs a key"), and `.question-actions` with
`.question-reject` at the start and the one primary (Save) in
`.question-actions-end`. Between them the request stays quiet: the key's name
in `.question-prompt` (its handle only as the tooltip), the agent's purpose
in muted meta, one `.ui-field-well` (lock, a bare password input, the reveal
button only once something is typed) and one sentence, "The agent won't see
the key · only for you", whose last words are the partition picker for a
Space admin. Save stays disabled until there is a value; Enter saves, except
while an IME is composing. It offers no Later. The tool row of
`polyth_credential_vault_request` is titled "Credential request" with the
shield glyph (`toolCallView.ts`). These host classes are a shared contract for
framework packages: renaming one means updating its package users too.

**Answer later:** background work never moves what a person is typing. An
open question and the chat's approval banner both offer a quiet **Later**
at the end of their title (never beside Submit, where it would read as a
decision). Esc while focus is inside the card or banner does the same. A folded
item leaves the timeline, and every waiting item of the chat shares one pill at
the top of the pending stack (`AnswerLaterLine`): help mark, "1 question and 2
approvals waiting", then **Answer ›** in accent ink. The pill starts at the
composer card's edge, hugs its words and sits on an accent wash (13 %, 20 % on
hover, 27 % pressed). The whole pill is the target (44 px on touch). It opens
every waiting item, and the first one takes the focus on its first control (a
question's first choice or field, an approval's first decision). When Later or
Esc folds a card that held the focus, the keyboard moves to Answer. Neither
card takes the focus on mount. An item that first appears while the composer of
its chat holds unsent text (words or attachments) arrives already folded. It
never paints under the caret and the focus stays put. Sending or clearing that
draft opens these items again; items folded by hand stay folded until the person
opens them. A new item that joins a card already on screen never folds. The
state is client-only (`@polyth/web-sdk/answer-later`): per tab, keyed by the
session holding the request and its request id. It survives chat switches and
never enters session history. Attention (the session row's "?", unread and
approval badges, the phone) still counts folded items. Only the chat's own
banner placement folds (`deferrable`); the session row's popover and other
placements always show the request. Pinned in `apps/web/test/answerLater.test.ts`
and `packages/permissions/test/answerLater.test.ts`.

**Answered questions:** the open stepper owns a pending question only. Once
answered, declined or expired, the same row hands over to the record: the
question stays in the conversation where it was asked (`QuestionRecord.tsx`): a quiet
card at the response edge, then the answer as the person's own bubble with the
user-message action layout (copy, Revert & edit). It splits activity like a
prompt. Revert & edit on an answer cuts from the answer onward — the question
keeps its row, says the answer was reverted, and the composer receives each
question quoted above its answer to edit and send as the replacement turn.
Declined questions and a subagent's mirrored question offer no revert; Fork is
not offered because a mid-turn prefix has no exact native branch point.

**Revert & edit with files:** when rolling back to a prompt would change
files on disk, Revert & edit first asks once, in `RewindFilesDialog`
(`ResponsiveOverlay`: a small dialog on desktop, a sheet on a phone). The list
is the preview — "Will be restored · N" with each file's name, folder and what
the agent did (`edited +a −b`, `new — will be deleted`, `deleted — will come
back`, `changed by a command`), then a collapsed "Will stay as is · M" with a
reason per file (changed after the agent, another chat may have changed it…).
Uncertain files are never restored and the dialog offers no override. Two
buttons decide: "Roll back and restore files" (initial focus) and
"Conversation only"; Esc/scrim cancel; one standing note says commits, pushes
and ignored files stay. While the turn runs, an info notice says the agent
will be stopped and the primary becomes "Stop and roll back": files are
written only once the turn has stopped. The dialog stays open (busy) until
the server confirms; a failure shows in it and moves nothing. A rollback that
would change no file — nothing changed, not a repository, a remote project,
no snapshot — stays the instant, dialog-free action. Groups are told apart by
a fill, not a border, and red counts use `--red-on-wash`.

**Regenerate with files:** Regenerate on an answer is a rewind to its source
prompt plus a resend, and it always discards the files the replaced answer
changed (`files: "restore"`). When the same preview lists any file, it first
asks in `RewindFilesDialog` with `purpose="regenerate"`: "Regenerate and lose
file changes?", the list headed "Changes will be lost · N", and two buttons —
Cancel (initial focus) and a danger "Regenerate". There is no "conversation
only" choice. A running turn is stopped first, as above. Nothing to change
on disk keeps Regenerate instant and dialog-free (`ChatResponseFooter.tsx`).

**Rewind cut and replacement:** an active Revert & edit is represented by one
quiet cut marker at the end of the retained prefix. It does not count or narrate
the hidden branch; when the rollback restored or left files it carries one
disk-state suffix instead (`· files restored: 4`, `· files restored: 4 of 5`,
`· files unchanged`, the reason in its accessible name and tooltip). Restore
puts those files back too; if some were edited since, the marker's inline
confirm asks first ("Files changed after the rollback: N. They'll stay as they
are. Restore the rest?") — after an edited draft's question, one question at a
time. There is no toast. The branch appears only through an explicit peek, and a still
running old turn is represented by the existing activity dock rather than a
second transcript row. Submitting the replacement removes the cut marker and
mounts the optimistic prompt in the same commit, so the established composer →
prompt send motion is the only prompt flight. Reverting is model-driven: the
click fades and moves nothing; the confirmed marker (WS or request, whichever
lands first) keeps the cut rows in their slots — same DOM, no remount — for one
220 ms exit; one commit then removes them while the survivors glide to the
composer edge (280 ms, downward allowed); only then do the cut marker and the
restored draft appear. With motion off the confirming commit is the whole
change. Restore and regenerate use the same bounded reflow — canonical scroll
first, then surviving rows retain their pixels and new rows fade in — and
there is no cloned bubble, pulsing pending prompt, decorative composer ring, or
staggered sequence. Same-harness runtime-leg bookkeeping stays invisible; an
actual cross-harness continuation gets one compact `from → to` timeline divider.
Native harness compaction is also a durable package timeline event: it renders
as a localized, full-width `Context compacted` message with the shared short
time formatter. The whole header is a disclosure button; its body mounts only
while open and shows what carried over — the harness's own summary under a
`Summary` label when the event has one (headings kept at card scale, never
styled as assistant prose), otherwise a one-line note, then up to six clipped
visible messages from before the marker. `Start new chat from here` opens a
new chat in the same project whose editable draft names the source session
and repeats that summary, the active pins and those messages; nothing is sent
until the user sends it. Package timeline events inside a rewound range remain
hidden with that branch.

**Action grouping and Thinking separators:** Chat settings exposes a *Group steps
into one block* switch under Agent steps and a segmented selector under Thinking.
Grouped mode projects
tool/task work into activity cards. A card's header is named by the actions
inside it (`activityTitle.ts`): up to three of the most significant kinds
(changes, tests, commands, delegation, then reads, searches, web, tools,
tasks), told in the order they first happened, with file kinds counting
distinct paths — "Read 4 files, edited 2 files, ran tests". A card with only
reasoning reads "Reasoning"; the generic "Activity" remains only for an empty
one. The toggle's accessible name carries the same title. At ≤620px the
meta drops its step/file counts (`.activity-summary-counts`) and keeps the
duration, so the title gets the row. Ungrouped mode returns each action to its
own timeline row and therefore removes the activity-only Thinking mode, falling
back to collapsed if it was selected. Standalone tool rows share the same
glide and reader anchoring as grouped actions and messages. Changing the
Thinking preference preserves unchanged message/action identities and open
action details; only the Thinking disclosure resets. In grouped mode,
collapsed/expanded reasoning remains a standalone quiet row between activity
cards. Its compact preview uses one line for short thoughts and up to two for longer ones.
Opening replaces the clamped preview with the whole thought from its first
word: the first line lands exactly where the preview's stood, beside the
chevron, which shrinks into the same corner; the row grows from the folded
header's height without fading or sliding the text already on screen, so the
clamp seems to lift and nothing the clamp hid is skipped or repeated.
Thoughts with two lines or fewer are static:
no ellipsis, chevron, or expand control. A long single-line thought still gets a
disclosure. A reader-opened thought stays open when its row remounts (render
window, live tail folding); changing the Thinking preference folds them all.
Activity mode keeps the thought inside the surrounding technical
card and hides it when no technical work exists. The Expanded preference shows
the entire thought in the timeline's normal scroll flow, without a height cap
or nested vertical scrolling, in both grouped and ungrouped modes and on narrow
screens. A manually opened collapsed disclosure retains its bounded scrolling
well, whose lower edge fades while more text waits below (scroll-driven, where
supported). Both use the same prose type and dim color as the header; the
disclosure uses the shared motion/reduced-motion contract.

**Activity block look:** an activity group is a column of text, not a card:
no plate, border, shadow or glass in any appearance or resource mode. Its
summary and steps start on the prose edge, and hover bands bleed
`--activity-bleed` into the gutter. One 1px thread (`--borderless-edge`, so it
survives Borderless appearance) drops from the summary's state mark and
carries the steps of an open block, warming toward the accent while the turn
runs. Steps are separated by rhythm alone (34 px rows,
`--hit-min` on touch). A finished step shows its duration but no tick, since
the block's own mark says done; failures and running steps keep their glyph.
The summary title (weight 500) gives way last: its counts shrink first,
and only a title longer than the row ellipsizes — at the row's end,
never under the chevron.
A step's name never truncates either: on phones the name and its target share
one text line, and only the line's end truncates, so the target gives way
before the name instead of the two columns splitting the shortage
(`--text-scale` included). `chatFrameGeometry.test.ts` measures that at phone
widths.
Every look keeps this geometry: the mark starts and the chevron ends on the prose
edges, the thread hangs from the mark's centre (`--activity-thread-x`), and steps
start on the title column. `chatFrameGeometry.test.ts` measures this in every look.

**One line, one truncation point.** Every one-line row in the transcript —
the block summary (title and counts), a step (name and target), the live line,
a task row (text and kind), and the detail rows an opened call shows (a changed
file's path, an MCP result's title and meta, a delegated agent's name and
state, its trail, a search hit, a thinking line) — truncates the same way:
the row's primary words give way last (whatever pairs with them shrinks a
thousand times harder), and the ellipsis lands at the end of the line, never
a clip mid-row with the rest of the row still empty and never past the row's
edge. Percentage caps and rigid siblings that would take the line away from
the primary are the defect class here: a cap inside a shrink-to-fit box
(`max-inline-size: 60%` on the ticker's name) resolved against the words it
capped; a summary title with `flex: none; overflow: visible` ran past the row
and clipped mid-glyph; a grid track that sizes to a nowrap row's min-content
(`.execution-file-change` before `minmax(0, 1fr)`) let the whole row spill.
`chatFrameGeometry.test.ts` sweeps the phone-width rows against their real
containers.
An open summary pins to the top while its steps scroll. It does so only where
`container-type: scroll-state` exists, and it takes the readable glass only
while `scroll-state(stuck: top)` holds. Elsewhere it stays in flow rather than
sitting bare on the steps. The inline command Stop is a red outline with no
fill. Beside a live line it stands before the chevron, which keeps the column
every block's chevron uses, so nothing on the line moves when Stop arrives; where
the summary is a pill that hugs its words (chip) the chevron stays in the pill
and Stop follows it.

**The live line:** a block is one row, live or not. While it is the tail of a
working turn (nothing follows it yet), its summary line names the step in
progress — the step's glyph, its name and quiet preview, exactly as the folded
step reads (`ActivityTicker.tsx`, `activityTicker.ts`). On a narrow line only
the preview gives way: the name stays whole while the line has room for it,
and truncates (at its end, with the ellipsis) only once the preview is spent
or the name alone is longer than the line. No percentage cap may stand on that
name — inside the shrink-to-fit ticker it resolves against the words it caps,
so `max-inline-size: 60%` cut a lone name to 60% of itself beside an empty
row (Chromium; WebKitGTK read the same rule against the line).
`chatFrameGeometry.test.ts` measures a live line with and without a preview at
phone widths. Each new step takes
the line's place in it: the old words rise away as the new ones rise in, in one
grid cell, transform and opacity only, so the block never adds, removes or
resizes a row while it works (the leaving words are out of flow, so a look whose
pill hugs its line resizes once per step). Every line stays at least one dwell
(900 ms) before the next may replace it — with motion off too — and a burst
skips straight to its newest step instead of queueing a backlog; once anything
follows the block or the turn ends, the line settles on the summary the same
way. Task lifecycle never takes the line (the title and overview own it).
Nothing after the block waits for it: the next thought, answer or block renders
the moment it arrives. Everything that describes the line follows the words on
screen, not the newest event: the block's accessible name always contains the
visible line, and a command the line names gets its Stop beside the line
(outside its button; drawn per style as in [styles](styles.md#theme-layers),
the pill's twin beside a Chip pill) only once it has run for 700 ms, so short steps never
flash it; an open block shows the step's own Stop instead, a delegated agent is
stopped from its session, and a Stop that leaves while focused hands focus to
the line. Lines are never a touch target. Reduced motion, the low-resource
profile and a hidden tab change the words in place (a hidden tab without the
dwell). A task row inside the block reads like a step: its mark in the icon
column, the task text in the step-name voice, then its kind (`Task
completed`, …) in the quiet preview voice, which gives way first on a narrow
line. The contract is pinned in `apps/web/test/executionUi.test.ts`.

**Activity block looks:** Chat settings → *Agent steps*
(`UiSettings.activityBlockStyle`, published as `body[data-activity-style]`)
picks how the steps are held together. Everything above is the default
`thread`. The others keep the same rows, rhythm and plate-free column and drop
the thread and its fold flash:

- `ledger` — the summary line runs on into a hairline, and steps sit under the
  state mark, ruled from one another by hairlines;
- `chip` — the summary is an outlined pill that hugs its words (accent while
  the turn runs), and the steps sit under it without lines;
- `margin` — where the conversation frame leaves a gutter (wider than 960 px
  and not a short touch screen, so the frame pads by at least `--gutter`),
  the icons hang in it and every word starts on the prose edge. In a narrower
  frame the icons come back into the line: the thread look without the
  thread.

Every outline is a `--borderless-edge` shadow or background, never a border,
so Borderless keeps it. The look is pure body-level CSS, so switching it
restyles every block already in the transcript without a re-render.

**The pending stack above the composer:** everything that waits on the composer
is lines of text, not cards, with the composer card as the one surface. Top to
bottom: the questions and approvals waiting for later (see "Answer later"), what
the chat waits for, the edited files, the agent's status with any subagents
hanging from it, the queued prompts and the suggested next prompt. No line paints
a plate, border, shadow or glass in any platform style or look (the answer-later
pill's accent wash is the one exception). Everything sits on one grid measured
from the card's outer edge, in the composer's own column (the floating launcher's
lane and the compact shell's uncapped frame included): marks are `--icon-sm`,
centred on the model logo's column (`--composer-stack-mark`) and quiet ones
`--muted`, labels start at the model name (`--composer-stack-text`), trailing
glyphs are `--muted`, end where the marks start (`--composer-stack-end`) and so
centre as far from that edge as the marks do from the other. A subagent row hangs
one step in: its mark on the labels' column. Every line shares one type
(`--font-composer-stack` at the chat's font size, line height 1.35,
weight 400, `--text-dim`; stronger weight only for a line's action or waited-on
object), trailing words take `--font-meta` in `--faint`. Lines abut, with no
margin of their own; the stack's one gap, `--space-1`, lies between
the last line and the card, replacing the composer's density top padding (it
widens into the fold tab's lane while the card carries one, see "Folding the
pending stack"). The
phone's resting row, which shows no model line,
stands on the same grid: Add centres on the marks' column and the Stop/Send disc
ends with the trailing column.

**Folding the pending stack.** Two controls fold, and each stands on what it
folds. The whole stack folds from the composer card's own tab
(`PendingStackTab`); a line that folds on its own (the subagent list, the edited
files) keeps its own chevron. No line ever carries the fold-all control, and no
line's chevron steps aside for it.

*The tab* shows once the stack takes two rows or more. It is a small solid
coin (24px) of the composer card's surface: the card's own `background`
inherited onto a solid base of its material (`--material-glass-strong`), so a
glass card's translucency never lets the card's edge or the workspace show
through it, ringed in the card's edge (`border-color: inherit`, kept through
Borderless, where the ring is the contour) and wearing the material's rim
(`--material-glass-highlight`). Laid over the card's edge, it covers whatever
draws that edge (border, Liquid Glass's rim shadow, a look's rule) where it
stands, so the edge runs into its ring in every theme, look and Transparency
setting; nothing on the card is cut for it. A child of a backdrop-filtered
card cannot blur its way through: Chromium paints its backdrop under the
card's own edge, which then shows through, so the coin stays solid. A flat
look gives the chat's colour as its base (`--pending-stack-tab-base`) and no
rim; Paper rings it in its rule (`--look-line`, the focus edge while focused),
Monolith in `--look-edge`; every look keeps its press band round. It stands
centred on the card's top edge: half in a lane the card
leaves above itself (`--composer-stack-gap`, the tab's half height plus
`--space-1`, replacing the stack's usual gap), half over the card's own top
padding. It stands in the same place folded and open, with one chevron that points
where the lines go: open it points down (`ChevronDownIcon`) and folds every
line into one spine line right above the card (`PendingStackSpine`); folded
the same glyph points up and opens them again, named after every hidden line
(`aria-expanded` either way). Between the two the chevron folds flat and
opens the other way (CSS `scale: 1 -1` on `aria-expanded="false"`, on the
motion clock), as the lines do; it never turns on its side, where a chevron
at this size reads as a different glyph. Two chevrons facing each other read
as a close × at this size; the round coin, not a double glyph, is what sets
it apart from a line's own chevron.
On touch its target is a full `--tap` tall without growing: the reach ends at
the tab's own bottom edge, so the editor below keeps its whole target, and goes
up through the lane into the line above (the spine there opens the stack too);
while the stack is open the lane widens to the tab's half height plus
`--space-4`, so the reach takes only the room below the last line's words
(the tab keeps its full `--tap`). The lane moves with the stack: while it folds or
opens, the store sets `--pending-stack-open` (1 open … 0 folded, on the
motion's clock) on the fold containers it moves, and the lane follows it; at
rest the tab's state sets it.

*The spine* is a line of the stack: no plate, the first mark on the marks'
column, no chevron of its own (the tab right below it is its fold glyph), and
the whole line is one button (`aria-expanded`, named after every hidden line)
that opens the stack, except a token with its own action
(`PendingStackToken.use`): a press on the suggested prompt's token takes the
prompt as an editable draft, as Tab does, and the stack stays folded (Enter on
the focused spine still opens it); under the pointer it takes the subagent rows' quiet
`--surface-overlay-hover` band, never the shell's button slab. Each hidden line
is its own mark plus its shortest value (`3h 26m`, `2`), in stack order; the
most important line speaks in words instead (the agent's status, else the
suggested prompt with its `Tab`, else the wait), and in a container ≤480px with
four lines or more it shows its value too. Questions and approvals waiting for
later, and a subagent's ask, keep an accent dot on their mark; nothing else is
tinted.

*A line's own fold* follows one direction rule: the stack grows up from the
card, so ⌄ always hides a line's body down into its row and ⌃ opens it up
(`RunSummary` takes `opens="up"` for that). The files line folds from its row
(folded, the whole row is the button; open, a click on free space or its
chevron) and the subagent list from the fold at the end of the agent's line.
Each wires its control through `usePendingStackLineFold(open, setOpen)`
(`@polyth/web-sdk/pending-stack`): a click folds or opens that line; an
Alt+click folds or opens every line that folds on its own, all to the state the
clicked one is headed for (its tip says so: *… · Alt+click: all blocks*). Each
line remembers its fold on the device (`polyth.composerStack.subagentsCompact.v1`,
`polyth.git.editedFilesOpen.v1`), and opening the stack from the spine brings
every line back as it was.

*Before a press, what it folds lights up.* While the tab, or an open line's own
chevron, is under a mouse or holds the keyboard's focus (never on a tap: it
would flash just before the fold), the store marks each line it would fold on
its box on the grid (its outermost shown anchor, else the line) with
`data-stack-preview` = `start` / `mid` / `end` / `both`, and one neutral
`--surface-overlay-strong` run (a step above a row's hover band, never the
accent, which would read as a selection), rounded at its two ends, eases in
over them on the card's column: every
foldable line for the tab, the one line for its chevron. Lines that do not fold
stay as they are, and each line keeps its light as it folds into the spine. A
folded stack's tab and a folded line's chevron light nothing: they open.

Folding the stack closes the run details the status line opens; a press never
takes the composer's focus or a phone's keyboard, the keyboard's focus stays on
the tab across both states, and a keyboard that opens the stack from the spine
moves on to the tab. `Tab` still takes the suggestion while folded, and a new
line arriving while folded joins the spine instead of opening the stack. A line
folds into the spine only if it says what it holds: a line registers a token
through `usePendingStackToken` (with a ref on the line's own box on the grid),
and lines that register none (package rows, the cleared-draft and mention
lines, a queued prompt being edited) stay in sight.

The stack folds and opens in 300ms on one soft-start curve
(`cubic-bezier(0.4, 0, 0.2, 1)`: no jump at the press), and not at all under
reduced motion. The store drives every moving box from one clock in its own
frame loop and writes the press's first frame before anything paints, so no
engine's animation start-up can show a box at its rest size (WebKit did: the
spine stood whole under the open lines for a frame). The lines move as one
sheet: their room shrinks from the bottom (the line nearest the card goes
first, the first line last) through each line's bottom margin while its own
layout stays as it was, and each is cut where its room ends behind a 16px
soft edge (`clip-path` plus a feathered mask that grows in with the cut), so
every word slides with the stack's top edge and none shifts or squashes inside
its line; a line also fades as it goes. The spine's box (`moveSpine`) opens
under them with its words pinned to its bottom edge, and its words ink in over
the second half of a fold and go over the first half of an opening, never
beside a line cut halfway. A moving box drops its own CSS transitions for the
motion (a transition outranks even `!important`, so a notice row's opacity
fade trailed every frame); the tab stands on the card, so nothing it sits on
moves. A fold reversed midway turns back from where the stack stands. A line
back from `display: none` ends the CSS entrances inside it at once (a subagent
row's rise), so nothing plays a second motion after the stack's. The
transcript follows the dock in the same frame: `Timeline` lifts (glides) only
content that grew, never the scrollport shrinking under a growing dock, or the
rows would hang under an opening stack and catch up after it. The phone card
clips while it morphs between its resting row and its engaged form, so the tab
steps out of sight until it settles. The stack's fold is a per-device
preference (`polyth.composerStack.folded.v1`): a phone starts folded, a desktop
open. `apps/web/test/pendingStackFold.test.ts` measures all of it in the real
Composer.

**Previous prompts and the cleared-draft line.** `Ctrl+Up` / `Cmd+Up` in the
composer (free: plain Up/Down still step through history and ignore Ctrl/Cmd;
no host shortcut uses it) opens `PromptHistoryPalette`: a `ResponsiveOverlay`
(dialog on desktop, sheet with its own search on a phone) listing this project's
prompts newest first, filtered by every typed word. A chat mention token shows
and is searched as `@Title` (`promptDisplayText`, `composer/history.ts`; the
prompt-jump names use it too); recall still inserts the stored token. Enter or a click recalls the
prompt through `usePromptHistory().recall` (text plus `attachmentsForRecall`,
the same browse state as Up-arrow, so Esc in the composer returns to the draft)
and never sends; Esc clears the query, then closes and the composer takes focus
back. A phone has no such key: the Add menu's "Previous prompts" row opens it.
The list is the signed-in person's own prompts only (`/api/prompt-history`
filters by the session's person, never a client value; prompts recorded before
authorship stay visible). When unsent text of at least 20 characters empties by
the person's own edit (`onTextChange(..., "user")`: delete, cut, select-all),
the pending stack shows one `composer-suggestion composer-restore` line, "Draft
cleared. Restore it?", for 10 s, and announces the same words with the
shortcut through the shared polite live region; the line or `Cmd/Ctrl+Z` on the
empty field restores it. Sending, 20 new characters, another chat or the 10 s end dismiss
it; a programmatic clear (a send, a recalled prompt) never offers it
(`composer/clearedDraft.ts`).

**The composer's icon grid** continues those columns inside the card, on every
width, pointer, look and state (composerAdaptive.css "Composer icon grid"):
the model logo and Add centre on `--composer-stack-mark`, the Stop/Send disc ends
on `--composer-stack-end`, the model line centres `--composer-row-mid` (half the
resting row) below the card's top edge and the rail the same distance above its
bottom edge. Every quiet rail control centres one 20px glyph in one square box,
so neighbouring glyphs are evenly spaced, and the disc stands off by the same
visible space. The card names that space `--composer-glyph-gap` (24px on a
phone, 28px on another touch screen, 12px with a mouse) and the model line keeps
it too: from the model's caret to the context pie and from glyph to glyph after
it. Every glyph-only item on that line, a package's included, is its glyph plus
`--composer-line-inset` on each side (peak pricing's dot follows it); chips with
words keep their own padding. On a phone the engaged card keeps the resting row's geometry, so
Add, the quick launcher and Send hold still while the card opens and closes.
`apps/web/test/composerIconGrid.test.ts` measures these rules in the real
Composer across looks, phone, tablet and desktop. A line reads
`--composer-stack-row` tall (a queued prompt always; a subagent row has two lines
of text). On touch, a line that opens something keeps its full target: the
stack's first line reaches up into the timeline's bottom space
(`--composer-stack-reach`, applied as `--composer-stack-pull`), and a line under
another stands the whole target tall instead, so it never takes that line's taps.
`apps/web/test/composerPendingStack.test.ts` measures the rows, gaps, columns,
type and inks in both directions. Their inks follow the wallpaper wash
([styles](styles.md), "Wallpaper wash"), so they keep 4.5:1 on any preset theme and
wallpaper. The transcript reaches under the dock by `--composer-height` (so a tail
card's shadow is not cut) and a scroll-driven mask hides that overlap whenever the
reader is away from the tail, so history never shows through these plateless lines.
The mask is geometry, not motion: it holds under the system's Reduce motion and
Desktop's Reduce animations and low-resource mode, whose blanket `animation: none`
must not drop it (`apps/web/test/composerPendingStack.test.ts`).

The status (`AgentStatusDock`, also used for the spawn status and on the Agents
page) reads mark · action, then the files tally and the elapsed time. The mark (the
harness logo) says which agent works; the model or harness name is never written
out, only the mark's tooltip, so the short line keeps its room for the action.
Light moving through the action's words and an accent dot on the mark say "live";
reduced motion and low-resource mode keep the words still. The action outranks the
rest: at 600 px or less the files tally steps aside.

The edited files (`PendingChangesBar`) share the status line's chat frame, so nothing
jumps when a turn ends. Folded, they are one summary line whose title carries the
count, its chevron pointing up (the list opens up the stack). Open, the files hang
from the same thread as activity steps, and Undo / Review are text actions (Review in
the text-safe `--chat-ink-accent`). In a bar 420 px or narrower the head keeps one line
with its chevron and the actions close the list, on the line with "N more". Open or
folded is remembered on the device (`polyth.git.editedFilesOpen.v1`); see "Folding
the pending stack" for its chevron, its light and Alt+click.

**Queued prompts:** a row is the prompt's text on the text column with `↳` on the mark
column; past two rows the rest fold behind "N more". Where the pointer hovers, a row's
handle replaces `↳` and its actions (send now, remove, edit) stand over its end, so
the text keeps the whole width at rest; focus brings them too. Dragging shows an
insertion line on the side the row will land. Alt+↑/↓ moves a row from anywhere on it,
plain arrows from its focused handle. In the phone shell, or without a hover, the rows
are plain text and the whole block is one target of at least 44 px that opens the queue
sheet (`ResponsiveOverlay`): a tap on the text edits, the handle drags on pointer
events, and send now and remove are full-size. A row taken into the composer keeps its
place as "Editing in the message box below · Cancel"; Esc does the same on a keyboard.
A paused or stalled queue leads with a service row of words whose Resume is always
visible.

The suggested next prompt is one line above the card: the whole line takes it as an
editable draft, × dismisses it, Tab is the keyboard shortcut.

Pinned in `apps/web/test/composerPendingStack.test.ts` (geometry and paint in a real
browser, every look), `apps/web/test/composerChatStyle.test.ts`,
`apps/web/test/shellLooks.test.ts`, `apps/web/test/queuedMessageList.test.ts` and
`packages/git/test/sourceControlVisualGrammar.test.ts`.

**A watched pull request above the composer:** while the chat watches a pull
request (see the `github` row in [architecture](architecture.md)), the GitHub
package's `session.composer.before` contribution (`ChangeRequestWatchLine`,
shared from `@polyth/code-hosting/widgets`) is one more line in the same
grammar, on the same chat frame as the agent status line: the pull request
mark (an accent dot while checks run), `PR #n`, a 36 px hairline bar of the
head commit's checks (passed `--green`, failed `--red`, running accent, not
started a hairline), the state words, and a text **Stop** (44 px on touch).
The words are runs that keep their own ink: the failure count in `--red`, the
failing checks' names in `--text-dim`, what still runs neutral; else *All
checks passed* (`--green`), *Wakes after this turn* or *Retrying the check*
(`--amber`). The line is an `inline-size` container: at 560 px or less the
count of comments held back from outside accounts steps aside, at 480 px or
less the abbreviation (`#n` stays), the names and the running count (the bar
still shows it) do too, so a phone reads `#128 ▬ 1 failed · Stop`. Pressing
the reference and state opens the pull request in Polyth's own GitHub view
(`requestChangeRequestOpen` + `openWorkspacePane`; the browser only without
that surface). The line enters and leaves through the host's
`ComposerNoticeRow`, so starting or stopping a watch folds instead of popping
the composer. The watch's moments are timeline facts (`ChangeRequestWatchEvent`):
a centred line between hairlines for started and ended (a merged pull request's
mark in `--purple`), and a wake with a chevron that opens into its evidence:
failed checks with their log links, comments as `@author path:line` with the
first line of what they said (two-line clamp; only trusted comments ever reach
the event), the commit and wake count, and *Open PR #n* (in Polyth). On a
narrow column the words wrap under the title instead of being cut. Only
`https:` links render. The PR view's action row adds a *Watch in this chat*
switch when the provider declares `watch` and a chat is open; its name never
changes, `aria-pressed` and the accent wash with a dot say it is on.

**A chat's planned runs above the composer:** Planner tasks that post into a
chat (an `existing-session` task for it, including every `polyth_planner` task
the agent made there, or a "Keep one chat" task whose runs go there) show in
that chat through two Planner package contributions
(`packages/planner/widgets/ChatSchedule.tsx`). `planner.chat-schedule` in
`session.composer.before` (order 890, just above a watched pull request's line)
is one more line of the same grammar while at least one of them is upcoming:
the calendar-clock mark (an accent dot while a run is in flight), when the
next run comes (*Due now*, *in 12 minutes* within the hour, else *Tomorrow,
09:00* / *Mon, 09:00* / a date), its title, its short cadence and `+N` for the
others, then a chevron. Pressing it opens the chat's planned tasks **upward**,
so the line stays under the pointer: a row per task (day and time in a
tabular column, title, cadence, a failed-last-run warning), *Run now* for an
upcoming task and a menu with Run now, Pause/Resume, *Open in Planner* (the
pane opens on that task's page
through `plannerOpen.ts`) and Delete (confirmed), then a closing note that each
run arrives as the person's own message. Paused tasks list after the upcoming
ones; a finished one-time task has left. While open, the line stays even when
its last upcoming task is paused; folded, it leaves once nothing is upcoming.
Escape folds the list and returns focus to the line. The line folds with the pending stack: it registers a `schedule` token (the calendar-clock mark and when the next run comes, ranked after the wait), and folding the stack also folds its open list. Line and list enter and
leave through `ComposerNoticeRow`. Folded, the line is plateless text. Open,
list and line are one faint tray that fades with the fold: the line closes it
under an inset-shadow hairline (so `hideBorders` keeps the seam)
as the list's own handle, and the rows and closing note start on the line's
mark column (`--planner-chat-inset`). Inks come from
the chat frame (wallpaper wash). As an `inline-size` container the line drops
the cadence at 520 px, and at 360 px the list stacks time over title and
keeps only the menu. `planner.run-fact` in `session.timeline.event` renders
each `planner/run-started` event as a centred line between background
hairlines just before the prompt it sent: *Planned run*, *Started by hand* or
*Late run* (from the run record's `manual`/`late`, carried on the event), the
task's title (a link to it while it exists) and the time; on a narrow column
what ran takes its own line. Both read one browser snapshot of the Space's
tasks (`widgets/plannerTasks.ts`) that the Planner pane shares: it reloads
after a change made in either, when a planned run starts or an agent's
`polyth_planner` call settles in an open chat (a result is matched to its call
by `callId`, because some harnesses report every result as tool `tool`), when
the page becomes visible, on opening a chat whose snapshot is older than
15 s, and every 60 s while something shows it. Pinned in
`packages/planner/test/chatSchedule.test.ts` and
`packages/planner/test/chatScheduleLine.test.ts`.

**Subagents above the composer:** while any delegated child of the open chat
works, waits for a person or is paused, its subagents hang from the agent's own status
line: one island (`.subagent-island`, `SubagentActivityDock.tsx`) holds the
line and, on a 1px thread dropped from the line's mark like the activity
block's, the branch. `SubagentBranchScope` wraps the composer's status zone
(the `session.footer` slot, the startup dock and the host's live dock in
`builtinSurfaces.tsx`), and whichever status line shows there hangs the
branch: the git package's live dock, the host's live dock or the startup dock
(`SubagentBranchIsland`). A status line placed anywhere else stays one line.
Once the agent ends its turn the island keeps an idle line of its own
(`AgentStatusDock` `idle`: no live dot, no light through the words) that reads
*Waiting for subagents* (*Subagents paused* when only paused ones are left),
so a parent that handed work off never looks idle.

The branch is the list itself, shown at once: no head row and no *Stop all*.
Before the fold the agent's line keeps a quiet tally (`.subagent-island-tally`,
`subagentTally.ts`): *n done* and *n failed* count the subagents that settled
since the person's latest message, on the line's own baseline; *n failed* opens
the first failed one.
The agent's own line ends in the branch's fold (`.subagent-island-fold`): the
branch mark and count, the spine's token for it, then a `--muted` chevron, its
glyph ending on the trailing column. It folds the list up into the line and
back (`aria-expanded`, *Hide subagents* / *Show subagents: n*), the chevron
turning up as it goes; under a mouse or the keyboard's focus it lights the list
before it folds, and an Alt+click folds or opens every line of the stack that
folds on its own (`usePendingStackLineFold`, "Folding the pending stack");
folded, the rows are `inert` and a subagent's ask keeps
an accent dot on the mark. The rows roll up into the line in `--motion-surface`
(grid rows 1fr ⇄ 0fr, fading with it; the container clips, never the track,
because Chrome sizes a track a second fraction smaller mid-transition). Folded,
the branch counts no rows of its own in the pending stack. The choice is a
per-device preference (`polyth.composerStack.subagentsCompact.v1`), open by
default, pinned in `apps/web/test/subagentBranch.test.ts`. Each active or
paused subagent is a row on the thread, waiting
ones first, then the rest in delegation order (a pause keeps its place, so the
row the person acted on never jumps), with its state mark (running ring, reply
question, approval shield, or `PausedMark`: the ring at rest with a pause
sign), title, then its ask or action (*Paused*), run time, model (the parent's
when inherited) and *Nested: n* for active subagents of its own. The thread
leaves the line's mark and runs into the first row. A row opens its chat; its
media controls sit in one column set: Pause (only on a row whose own turn
runs) or **Continue** (▶, accent wash), Stop (■, red under the pointer), then
the chevron — solid glyphs like the composer's Stop, shown on the hovered or
focused row and always on touch screens and paused rows; on touch, adjacent
glyph buttons keep their 44px targets apart. Pause interrupts the turn but
keeps the work open (`SessionService.pause`, `projection.paused`); Continue
runs a hidden continuation turn on the same history; Stop on a paused row ends
the work. Both show their outcome at the click (*Pausing…* / *Continuing…*,
the other control disabled) until the child's projection confirms it or the
request fails. The paused chat itself ends in one quiet status line — the
paused mark, *Paused*, **▶ Continue** and ■ — that rises in as the pause lands
(`PausedNotice` in `Timeline.tsx`); writing to the chat also continues it.
A row waiting for a person shows its ask in amber with **Allow** /
**Deny**, the zone's only primary: they answer the child's request mirrored
into the parent's log (`sourceSessionId`; the server forwards the answer), the
same reply the permission card sends; the ask leaves at the click and a failed
reply brings it back. A high-risk request, a guarded account or a nested
subagent's wait offer **Review** instead, which opens that child chat: nothing
risky is allowed from one line. A child's question is mirrored the same way
(`question/asked` with `sourceSessionId`; `replyQuestion` forwards the answer
to the child, and the mirror counts as a blocking request on the parent because
only a person can answer it, unlike a delegated permission mirror). Its row
shows the question's first line and **Answer**: for a single question it scrolls
to and focuses the mirrored card in this chat's timeline (the existing question
UI), for several it opens the child. Past four rows the list ends in *+n
more*, which shows the rest. The action and run time never push the model
out: the action gives way first.

A quiet tally ends the agent's own line (the same line, no head row and no bulk
control): *n done* and *n failed* for the children of this chat (never forks)
that settled since the person's latest message began, not lifetime totals.
*n failed* opens the first failed subagent. It shows with the island, so a chat
that never delegated shows nothing (`subagentTally.ts`).

Motion, only after the list's first paint and none under reduced motion: a
state change swaps the mark (it grows in) and the control set (fades in) in
place while the mark's colour eases; a subagent that arrives rises in
(opacity + 4px, composited); one that ends is held as an inert ghost with its
last words and folds from its measured height to zero while it fades
(`useLeavingRows`, `--motion-surface`), so the rows below slide up instead of
jumping.

A working child's action comes from an OpenCode task snapshot or, for the
listed rows, from a passive read of the newest 40 events of its own log
(`prefetch=1`, so no runtime is woken) every 4 s while the tab is visible,
named by the same `liveAction.ts` as the agent's own line. In a container of
520 px or less (a phone) a waiting row takes its decision onto a line of its
own, rows drop the chevron (the row itself opens the chat) and a running row
leaves the model out so its action and time stay readable. The agent's own
logo wears its harness profile's color, as the composer's model chip does.
The island is text on the canvas in every look, on the pending stack's grid. State
comes from the canonical child projections (`parentId`, minus `forkOf` forks,
which are chats of their own) rolled up through
grandchildren (`apps/web/src/subagentActivity.ts`), the same source as the
navigator's disclosure pill. Pinned in `apps/web/test/subagentBranch.test.ts`.

**MCP tool rows:** every harness's MCP naming (`mcp__server__tool`,
OpenCode `server_tool`, Antigravity `call_mcp_tool`/`mcp_server_tool`, Codex's
bare tool plus `server` input) is folded into one call by
`apps/web/src/toolCallView.ts` before classification, so a wrapped
`agent.spawn` is still a Subagent and a wrapped `polyth_browser` still a
Browser action. Polyth's own tools read as what they did ("Plan", "Message
session", "Web search", "Saved to memory") with a human preview; another
server's row is titled by its brand ("GitHub", "MemPalace") with action and
target in the preview. Expanded, `ToolCallDetail.tsx` shows the carried text
(a message sent, a memory saved), then result blocks — a todo checklist with
progress, result lists, a session card that opens the session, plain fields
or clamped text — then remaining request fields in words. Transport fields
(`ServerName`, raw ids, bookkeeping such as digests and revisions) never
render; the raw call stays behind "View raw result". A result that reports
more rows than it carries (`total`) heads its list with "shown of total"; where
a page sits in its list (`older`, `newer`) is bookkeeping and does not render.
The row of a list call (`session.list`, `agent.list`, `project.list`) counts the
rows the agent was given, not that total. Native todo tools and
`polyth_todo` share the `@polyth/todos` normalizer and the same checklist.

**Code Mode rows:** OpenCode's Code Mode runs one JavaScript script
(`execute` with `code`) that calls tools as `tools.<namespace>["tool"](…)`.
`classifyTool` reads it as a Code row, not a shell: the preview lists the
tools the script calls (`codeModeToolCalls`) or its first line, and the
expanded row shows the script as highlighted code under "Script". ACP's
`execute` kind carries `command` and stays a shell row
(`apps/web/src/execution.ts`, pinned in `apps/web/test/executionUi.test.ts`).

**Session activity details:** the Chat settings row `chat.activityDetails`
controls the reusable details surface (`SessionActivityDetails.tsx`). `tabs`
(the default) exposes Usage and Plan as keyboard-accessible tabs with
horizontal swipe switching only on tab content, and opens again on the tab
that was open last; the Plan tab carries the plan's `done/total`. `all` renders
every block in one view and lets the containing surface own vertical scrolling.

**Agent activity panel** (`SessionActivityPanel.tsx`): the status line above the
composer (`AgentStatusDock`, `aria-expanded`) opens the details on every shell.
The conversation owns the panel (its host sits in the chat's composer dock), so
it opens whether or not the header carries the session title, and it stays open
when the line itself leaves as the turn ends (standing where the line was, on
the composer). It stands on the status line
(the line's own top, not its touch reach) with `--space-2` between them, never
over the composer, is as wide as the composer card and tops out under the
conversation's chrome (the phone's floating islands, the desktop header). Its
material is the canonical glass dock (`.ui-glass-dock`), so glass-off,
low-resource and every interface look apply, but its corner is the sheet's
(`--radius-sheet`): the dock radius is for small floating layers and in the
classic style runs half again rounder than the composer under the panel, while
the sheet radius matches the composer and stays concentric with the card tiles
over the `--space-3` gutter, at every Rounding value. It grows out of the line and folds
back into it: Web Animations clip the panel to a strip lying exactly on the line
and unfold it upwards (`--motion-window` / `--motion-window-ease`), and the close
folds it back (`--motion-window-exit` / `--motion-window-exit-ease`); the
content fades in after the shape and out before it. A change of mind mid-flight
plays the running motion back from where it is. Reduced motion opens and closes
it in place. It is non-modal: focus moves into it and returns to the line, a
press outside closes it (the composer still takes its press; a press above the
line goes no further, and on phone and tablet that area steps back under a
light scrim that thins out towards the line), and Escape or Android Back close
it through the shared Escape stack. The header title opens the session overview
instead (`sessionOverviewMode`: a popover opened from the line closes it).

The panel's head is the title (up to two lines at the largest size that fits
between the title and label type roles, refitting on width, title, font and
text-preference changes), Close (Done while the blocks are arranged) and the
sharing line. There is no edit button. Recent sessions and other chats'
requests belong to the overview the title opens, not to this run's details.

Blocks are the person's to arrange (`sessionActivityLayout.ts`, per browser,
`polyth.sessionActivityLayout.v1`; never session history), the iOS Home Screen
way, like the phone Workspace ("Phone Workspace editor"): holding any block
still for `ARRANGE_ACTIVATE_MS` (420 ms, any pointer; a move past the slop is
a scroll) sinks it slightly while the hold builds (`data-arrange-pressing`,
`scale`), then turns editing on and lifts it under the finger, so the same
press drags it (`workspaceArrange.ts` `activate`); holding an empty spot between
the blocks turns editing on without lifting anything. Keyboard users reach a
visually hidden *Arrange blocks* button after the blocks (focus lands on the
first block), and arrow keys and Home/End move a focused block. While editing
every block jiggles with a stable per-block phase (`rotate` only, a row less
than a tile; `transform` stays free for the engine's glides and the lifted
copy), takes no taps and is drawn as a card (the request and the plan get one
behind their text); figures this agent does not report show as "—" so the
order is complete; a still touch lifts a block, a vertical swipe scrolls. The
held block's slot travels as a faint hole, and the copy rises (scale and a
deep shadow; a row rises less) and flies home when set down. A dock floats
over the bottom edge (sticky, nearly opaque rather than blurred) with the hint
and *Reset to default* (disabled while the order is the default); the head's
Close pops into Done. The surface keeps its size meanwhile: the scroller's
height is pinned when the mode starts and released when it ends, and the
tile columns are counted from what shows outside editing, so neither the
panel's edge nor any block resizes; what no longer fits scrolls. Done, Escape
(before it can close the panel), a tap beside the blocks or closing the panel
ends the mode, with a tap of haptic feedback; the figures only editing shows
fade where they stood while the rest glide together. The order is one list for
both tabs: arranging one tab keeps the other tab's blocks in their places. A
block the stored record predates joins right after its default predecessor.
Standing alone (the desktop session overview), the details put Done in their
dock.

Figures keep their tiles: the context card (a row: label, used/limit, a pill
with the percent, the level-tinted meter, the model) and two tiles to a line.
Outside the edit mode a figure the agent does not report is not a tile of "—":
one line after the figures names them (`Not reported: Tokens · Cost …`). The
latest request and the task plan read as text, aligned with the tiles' copy; the
plan's steps hang from the same `--borderless-edge` thread as chat activity, the
step in progress lights its stretch in accent, and a failure is told by its
mark, not by red words. With no plan the Plan tab says so. Blocks reflow by
container width, never the viewport: from 540px figures go four across (fewer
when fewer show, so a line never ends empty) and from 900px a full set goes
eight across; rows always fill their line.

On wide desktop the title's overview popover is as wide as the chat column of
the window it opens from. `DesktopSessionStatus` measures the timeline's
content box into `--session-status-column`; 360px is the floor and the width
with no chat on screen; from 560px the sharing line joins the title row.

The surface reads the live render model for context, token usage, separate cache
reads/writes, cost, session duration, and task-plan
progress. The content panel labels the cached last user message as a latest
request excerpt, never as an agent-authored summary. Missing usage samples
display unavailable values rather than invented zeroes; reported zero remains
zero. The shared duration helper caches message bounds by array and model
version together with message counts, so live one-second ticks do not rescan
the session. Native/derived context fractions remain visible even without a
reported token limit. An estimated token sample keeps its `~` marker and uses
the shared localized short-number formatter when the window limit is unknown;
the same localized context copy is used by the activity card and compact
context indicators. There is no second session data path.

**Live activity handoff:** a step changes its block's line in place (see *The
live line*), so a step never folds out of the transcript. While the reader follows the tail,
anything else that shrinks at the tail does not move the rows: that much blank is held under them
(`--timeline-extent-floor`, at most half the reading area) until new rows grow over it, the
reader scrolls away from it, or their next prompt goes to the top. Only transcript is held: content
below the last row (an approval or secret card in `session.timeline.after`) gives its place back
when it leaves, so the rows it pushed up glide down instead of leaving the viewport blank until the
next row arrives. A card that can change size while idle animates its own box: the git isolation card
(`packages/git/widgets/isolationCardMotion.ts`) grows in, morphs between its
states and collapses out (gap included) in small per-frame steps the tail follow
carries on, never measuring itself at a smaller size, which would clamp
`scrollTop` for a frame. After a merge it shows the merged state for a beat,
then collapses while the transcript notice takes over; the mounted contract is
`packages/git/test/isolationCardPresence.test.ts`. The card does not wait for
`GET /api/isolation/:id` when the client already knows the answer: a
merge-ready, resting projection is the server's own verdict from the end of
the turn, so "Changes ready" shows in the commit that delivers it (the server
re-checks everything when Merge is pressed), and a session's last answer for
the same isolation state and working/resting phase is kept in a bounded
in-memory cache keyed by connection, account, Space, project and session, so
returning to a session shows its card at once while a fresh read confirms it.
An answer never shows for another session, a 4xx answer is never overridden by
the projection, and a parent that hosts delegated isolations waits for the
server (only it knows whether they block Merge). Pressing Integrate shows the
integrating steps at once: the server persists its first phase (`publishing`)
only after snapshotting the workspace and building the merge, seconds on a busy
host, so the card's own merge request stands for that phase until the server's
answer or a refusal returns it to the ready card. A new prompt starts the
card's collapse in the commit that stages its echo: the echo, and then the
admitted prompt until `turn/started` (the projection still reads idle in
between), count as the agent working, and an answer read while the session
rested never offers Integrate during a turn. The card waits neither for the
status nor for a fresh read, its content fades on an even curve while the box
closes, and it returns when the turn ends. While the agent works the
status is read once, not on every projection update of the turn. A read that
fails in transit (a phone's
Link connection still returning after resume outlasts the shared ~4 s read
retry, or a busy repository answers 5xx) keeps the status
already held for that session and retries with the package loader's backoff
(1 s, 3 s, 10 s, 30 s, then every 60 s) and at once on foreground, `pageshow`
and `online`; a 4xx is final. On the server the read uses the indexed newest
`turn/stopped` fact instead of loading the session's whole log, and runs its
independent Git reads together; the latency contract is
`packages/git/test/isolationCardLatency.test.ts`. An idle read keeps only the
held tail position described above. A completed, stopped or
failed turn has one response footer (model identity and quick actions) and it is
the turn's last line: under its last answer, or a row of its own
(`TurnFooterRow`) when activity or other rows of the turn follow that answer, so
it never parts prose from the work under it. Only an open question stays below
it. The working turn has none; earlier turns keep theirs while a new turn works.
An answer a stop cut short gets the footer without Pin, which needs the
answer's final row.
A bare file name in an answer resolves against the files its turn's edit tools
changed (`ToolMsg.changedFiles`, deduplicated and normalised against the
session's workspace roots); the changed files themselves are listed only above
the composer and in Source control.

**Artifacts** (`ChatArtifacts.tsx`) are what the agent made for the person, as
opposed to the code it changed. A turn's final answer names its own on the
footer's identity line ("2 artifacts"), so the late count adds no row and moves
nothing; the newest answer that made any also carries the chat's total ("all 7
in chat"). Either opens the shelf, closed by default: a popover at the line, a
sheet on phones, with the answer's files, the whole chat's (newest first, each
file once) and the person's own attachments. The server decides what counts
(`packages/files/src/sessionArtifacts.ts`, `GET /api/files/session-artifacts`):

- anything the agent put in `_inbox`, whatever its type and even unmentioned;
- pictures, audio, video, documents, diagrams and archives an answer shows or
  names;
- `.md`, `.html`, `.csv`, `.tsv` and `.txt` files an answer names, only where
  Git ignores them or the project has no Git; code and config never.

Names come only from that chat's own history. `_inbox` also holds attachments
of other people's private chats, so it is never listed and a tool's output is
no source of names; a file a script named by itself therefore stays unlisted.
A file that is gone from disk is left out. An artifact Git ignores is dropped
from the changed files (`selectPendingChanges`), so it is not counted twice.
A rewound turn takes its artifacts off the list until it is restored.
Merging or discarding an isolated chat carries its ignored artifacts, and all
of its `_inbox` ones, into the project (`preserveSessionMedia`); until then the
chat reads its `_inbox` files from its own checkout first. Where another chat's
file already has the name, the carried one is kept as
`_inbox/<session id>-<name>` and the chat reads that (`findInboxFile`).
Discarding still drops files Git would have committed. The history keeps naming
files by the checkout the chat has left, so the list also knows every folder
its session events recorded.

Next to prose an activity block's gap counts the
empty band around a 36px row's title (`--activity-row-band`, `--space-2`), so
the title stands the group gap from the text's ink on both sides (measured
20px with a mouse, 16px on a phone). On phones prose, thoughts and blocks share one
gap (`--conversation-group-gap` = `--timeline-gap`, 12px); touch block rows
keep a 44px hit box but lay out as 36px (`--activity-row-trim` pulls the
block into the gaps around it), and consecutive blocks' hit boxes meet
(`--space-1` apart with a mouse). The trim only reaches into a row's empty
padding, so a look that draws the summary's box (the Chip outline) sets it (and `--activity-row-band`, on the
timeline) to 0 and keeps the full gap. A thought row keeps prose's ink gap (group
gap less its header pad). A progress update (an
interim answer followed by a block) only quiets its ink; new type metrics would
reflow the lines right above the block that just arrived. The overflowing think
→ act cadence (thoughts between blocks, a burst, interim prose, a straggler) is
the `never bounces` case of `timelineMotion.live.ts`: no visible row moves down
while the turn is live, and the first case pins that none moves as it ends. Composer/status dock mutations share the timeline's geometry
refresh before paint, so a dock height change cannot expose a native scroll
clamp for one frame before the resize observer restores the live extent. The
same refresh retains manual reader and active-touch ownership. Because every
dock mutation costs a synchronous transcript refresh, the per-keystroke path
mutates nothing unless the editor's height really changes: auto-grow measures
on an inert twin of the editor (`apps/web/src/composerAutoGrow.ts`) and writes
`style.height` only on a new value, `AdaptiveTextInput` keeps its mount-time
`defaultValue` (a live one made React rewrite the textarea's text child on
each key), and the hidden file input is memoized so React does not re-apply its
attributes. The lengths the transcript writes on `.timeline`
(`--timeline-turn-sheet-space`, `--timeline-extent-floor`,
`--timeline-touch-hold`) end at its rows, so a write during streaming restyles
the spacers and the rows' own boxes, never what is in them; see
[lengths handed to a spacer](styles.md#lengths-handed-to-a-spacer).

**When to add a new slot (host work):** only when no existing `UiSlot`
expresses the injection point, and the point is genuinely reusable (more than
one contributor plausible). Adding one end-to-end:

1. Add the name to `UI_SLOTS` in `packages/contracts/src/index.ts` (types +
   runtime value; find every `UiSlot` consumer — grep `@polyth/contracts`).
2. Mount `SlotHost slot="your.slot"` at the injection point in the owning
   host component (`apps/web/src/components/…`).
3. Contribute through `host.slots.register` from the feature package — never
   import the feature component into the host.

New slots are a public-contract change: update consumers and tests
(`apps/web/test/slots.test.ts` style) and document the slot's context in this
repo's docs.

### 4.2 Rail surfaces (`host.surfaces.register`)

Package windows render through the declarative surface registry
(`apps/web/src/surfaces.ts`, hosted by `ContextRail.tsx`). A surface is a
component + navigation metadata; the host handles keep-alive mounting,
content-driven visibility, badges, and persisted widths.

```tsx
host.surfaces.register({
  id: "myfeature",
  title: "My Feature",
  description: "One-line purpose shown under the title.",
  shortLabel: "My",
  icon: () => <MyIcon />,
  capabilityId: "myfeature",   // navigation-metadata association only
  order: 42,
  component: MyPanel,          // a component; owns its hooks/state
  badge: (ctx) => count,       // optional strip badge
  visible: (ctx) => hasContent, // optional content-driven visibility
});
```

- **System presentation is required for packages:** every package home adds a
  `presentation: { kind: "workspace", defaultRatio,
  minWidth, preferredMaxWidth, keepAlive, escape }` block, which makes them
  dockable beside Chat with the pane host. Contextual surfaces
  (Context/Knowledge/Usage/Events) leave `presentation` undefined.
  `defaultRatio` only seeds the width: a ratio (or remembered width) below
  `minWidth` is raised to `minWidth`, and a pinned side pane goes full-screen
  only when `minWidth` plus Chat's 320px floor cannot fit (`decideDock`).
  - Optional `dock: "side" | "bottom"` picks the edge a **pinned** pane
    attaches to. Omitted (or `"side"`) keeps the classic dock beside Chat with
    a vertical resize. `"bottom"` pins the pane as a full-width strip under the
    workspace, lifting Chat's composer above it, with a horizontal resize on
    the strip's top edge (`minHeight` bounds it). On a shell shorter than
    Chat's floor plus the strip's own minimum, Chat yields and scrolls so the
    strip stays inside the shell instead of overflowing off-screen. Dynamic
    and fullscreen modes ignore `dock`. Terminal and Schedule ship
    `dock: "bottom"`.
  - Optional `dockOptions: readonly ("side" | "bottom")[]` lets a pinned
    package window offer both edges. Every pinnable window keeps the same
    pin toggle; a window with two edges adds one header action before it that
    moves (and pins) the window to the other edge (`Dock beside Chat` /
    `Dock below Chat`). The selected edge persists per project/surface. When a chosen edge cannot hold Chat's
    320px floor, the pane promotes to the full-screen layer — a side dock
    never silently becomes a bottom strip just because the window is narrow.
    On wide shells, the promoted pane fills the workspace between the persistent
    navigator and launcher strip; it never paints beneath the navigator or keeps
    the pinned in-flow geometry (which would lay it out inside the ~44px
    launcher strip and collapse it). Terminal is the reference package
    (`dock: "bottom", dockOptions: ["bottom", "side"]`).
  - Side-dock admission (`decideDock`) is judged from the **docked** width
    (Chat + in-flow pane, launcher strip excluded). On the layer, Chat's box
    also spans the strip lane, so that wider box must never re-admit the
    dock: `workspace/dockGeometry.ts` keeps the last docked measurement while
    the shell box (shell and sidebar width) is unchanged, and a real resize or
    sidebar change judges afresh. Without it a pane just below the threshold
    flips dock ⇄ layer several times a second (pinned Tasks/IDE companions at
    ~1100px). `ContextRail.tsx`'s geometry measurement feeds every reading
    through `dockAdmissionWidth`. A live window drag makes a fresh shell box
    every pixel, so the first dock → layer flip inside one box also *learns*
    the layer's overstatement (strip + seam + gap, 58px on desktop;
    `learnLayerInset`) and later fresh layer readings subtract it. Pinned by
    `apps/web/test/dockGeometry.test.ts` (negative control included).
  - **Focused split** (a focused profile with `presentation.companionWidth`,
    see §4.7; IDE): the work surface (Files) is the flexible
    primary column and Chat a companion of fixed width. `decideFocusedSplit`
    (`surfaces.ts`) docks only when work-min (`FOCUSED_WORK_MIN` 600, or the
    surface's `minWidth` if larger) + Chat-min (`FOCUSED_CHAT_MIN` 360) fit the
    mode-independent width above; a split that left re-enters only 24px above
    that threshold (`dockWithHysteresis`, `DOCK_HYSTERESIS`). Chat's default
    follows the window: the hint's `target` from 1600px, the midpoint of `min`
    and `target` from 1280px, `min` below. Past the work cap (the surface's
    `preferredMaxWidth`, never below `FOCUSED_WORK_MAX` 1100 here) Chat fills
    up to its `max`, then the work surface grows. Measured on desktop with the
    automatic project rail below 1600px: 1024 → layer; 1100 → Chat 360 / work
    625; 1280 → 400 / 765; 1440 → 400 / 925; 1600 → 440 / 762; 1920 → 440 /
    1082. The existing separator resizes the seam (8px hit area inside the
    pane's seam, grip on hover/focus; Arrow 16px, Shift+Arrow 64px, Home/End
    limits; double-click resets). Only a drag or keyboard resize persists, as
    Chat's width per profile per project (`splitChatWidths[profileId]` in
    `polyth.workspacePane.v2.<projectId>`); within ±12px of the band default it
    snaps and forgets the saved width. A saved width is clamped on read to
    [Chat-min, workspace − work-min], so it moves the seam but never pushes the
    split onto the layer; the pane width is always derived. Entry is a
    cross-fade (never a width animation), and a dock ⇄ layer change caused by
    geometry (same surface and mode) carries `data-geometry-flip` and does not
    animate. Below the dock threshold the work surface takes the ordinary
    full-screen layer; there is no floating companion Chat yet. Pinned by
    `apps/web/test/focusedSplit.test.ts`.
- **Compact package windows fill the viewport:** workspace panes and contextual
  panels share a host with no backdrop filter, inset to every screen edge. This
  also applies to short coarse-pointer landscape viewports wider than 960px;
  desktop launcher geometry must not contain or shrink their windows. The
  window is its own screen: it covers the shell header and the phone session
  menu (header/floats at `z-shell + 2`, the phone Workspace at
  `--z-stack-workspace`, a package window at `--z-stack-package`), and its own
  `ModuleView` Back/Close row is the navigation. Only the top safe area is
  reserved inside its frame. Closed keep-alive panes do not retain the
  viewport host.
- **Phone layer stack (Chat → Workspace → package window):** on phone these
  are three layers of one stack (`mobileLayerStack.ts` decides,
  `MobileWorkspaceLayer` hosts, `stackNavigation.css` moves them). A package
  opened from the Workspace is **pushed above** it: the Workspace stays mounted
  beneath, inert and retreated, so **Back** is a pop to a layer that is already
  rendered (scroll position and Edit state intact) and never exposes Chat.
  **Close**, Escape and a session switch dismiss the whole stack to Chat.
  Close and Escape also forget the package (`forgetMobileWorkspacePackage`),
  so the next Tools tap opens the Workspace home; a session switch, which only
  takes the window away, keeps it as the Tools resume target. A closing window
  returns focus to its invoker or launcher; on a touch device
  (`pointer: coarse`) it never hands focus to a text entry — not even the
  composer that is the desktop fallback — and falls back to the Tools control
  (`[data-workspace-trigger]`), because a focused field raises the software
  keyboard (it flashed up and down on the iOS app). A phone Back restores only
  the invoker (the Workspace tile) and no fallback: the revealed Workspace
  claims focus itself, and a fallback that raced it left the composer focused
  — with the keyboard open — under the Workspace. Every Back surface performs the
  same pop — the `ModuleView` Back button, native Android Back
  (`handleNativeBack`'s `phoneLayer`) and the interactive edge swipe — and each
  names the Workspace as the destination before the package leaves. A package
  opened straight from Chat (Tools resume, palette, file reference) gets its
  idle Workspace underlay only after it has finished arriving. A closed
  keep-alive pane must never present itself: `ModuleView` takes `presented`,
  and only a presented phone frame becomes the resume target or takes focus
  (the hidden frame falls back to the placeholder id `panel`, and registering
  it once closed the Workspace that Back had just opened).
  - *Motion is one grammar for every layer:* the arriving layer travels in from
    the inline-end edge (`stack-in`), the leaving layer travels back out
    (`stack-out`), and the layer beneath retreats by `--stack-parallax` and
    dims (`stack-cover`/`stack-uncover`) with the same duration and curve
    (`--motion-stack`, `--motion-stack-ease`), mirrored by `--stack-dir` in
    RTL, so the pair always covers the screen together. Presence is
    presentation-only and paced by the same token
    (`scheduleSurfaceExit(done, "--motion-stack")`); reduced-motion and
    low-resource modes skip the hold and the global rules remove the animation.
  - *Input during motion:* the covered Workspace stays inert and its backdrop
    swallows taps; while it settles back, its veil also swallows them, so a
    second tap on Back cannot reach Edit. A stack layer never dismisses on a
    scrim tap, and a covered layer releases the page scroll lock.
  - *Interactive Back:* dragging toward the inline end (`edgeSwipeBack.ts`,
    attached by `ModuleView` and the Workspace) makes the layer follow the
    finger while the Workspace peeks in behind it; a release past the commit
    point, or a flick, springs both layers on to the end of the Back from the
    finger's own speed (see *Release* and *Back under a spring* below), and
    anything else springs home. It stands down only while
    an Edit item is lifted. Where it may start follows the swipe setting
    below (default: anywhere on the layer). A settle-back that a layer can be
    dragged from next (`stack-uncover` on the Workspace, the Settings list)
    fills `backwards`, never forwards: a finished animation that holds its
    end state outranks the inline transform, and the layer would ignore the
    finger until it remounts. `underMotion` names the element that plays the
    layer beneath's settle-back, so a flick's shortened duration reaches it
    and is released when that animation hands over.
- **Phone shell swipes** (`swipeSurface.ts` controller, `mobileGestures.ts`
  decisions, `shellSwipe.ts` gates and peek, `PhoneShellSwipes.tsx` for Chat):
  - *Map (LTR; RTL mirrors):* on Chat, a finger travelling right pulls the
    **Navigator** in from the left and one travelling left pulls the
    **Workspace** (tools and widgets) in from the right. The open Navigator
    closes with a leftward swipe from anywhere on it, session rows included
    (a row's only swipe is Pin, toward the inline end; Archive is in the row
    menu), the Workspace and every package window go Back with a rightward
    one. Chat swipes start only while Chat is the top
    layer (no Navigator, Workspace, package, overlay, modal, sheet or menu),
    and only in the phone shell. A Workspace pulled in by a swipe always opens
    its home, not the remembered package the Tools button resumes.
  - *Setting:* General → Swipe navigation (`ui.swipeNavigation`, item `general.swipeNavigation`):
    **Anywhere** (default) starts a swipe anywhere on the surface or at its
    edge; **From edges** only in the 32px edge zone the finger moves away
    from; **Off** disables every phone and tablet swipe: shell, Back, Settings,
    the tablet drawer. Sheet drags, the media viewer and the toast follow the
    finger regardless (they are the surface's own handling, like a scroll).
  - *Host:* the whole navigation layer — shell, Back, the tablet drawer and
    phone Settings — runs only in the installed app. Opened in a phone browser
    (Safari, Chrome, any coarse-pointer web host) the browser owns a drag from
    the screen edge for its own back navigation, which the page can neither
    pre-empt nor observe, so `swipeHost.ts` stands Polyth's swipes down
    entirely (`swipeZoneInHost` returns `null`): the browser's gesture wins
    cleanly instead of two layers fighting for the same touch. A fine-pointer
    desktop browser keeps the tablet drawer's swipe (no competing system
    gesture), and the installed Capacitor app keeps every swipe. The installed
    app is recognised by its own signals, never by device sniffing: a live
    Capacitor bridge (`isNativeMobile()`) or the `PolythMobile` token the app
    appends to its WebView user agent (`installedPhoneApp`). The token is
    needed on Android, where Capacitor exposes its bridge only to the bundled
    `https://localhost` origin, so the shell loaded from the Polyth Link
    loopback (`http://127.0.0.1:<port>`) reports the web platform. Without
    the token every swipe was off in the Android app. The token is an unaudited
    client claim, used only to keep swipes on. Together with
    `(any-pointer: coarse)` this decides the host, independent of the setting
    above.
  - *Session-row quick actions (phone Navigator):* a row reveals an icon tray
    per side — leading (swipe toward the inline end) and trailing (toward the
    inline start) — configured in General (`ui.rowSwipeLeading` default
    `["pin","archive"]`, `ui.rowSwipeTrailing` default `[]`, `ui.rowSwipeFull`
    default on; items `general.rowSwipeLeading|Trailing|Full`). Choices: pin,
    archive (manage access), mute (conversations only), delete (manage access);
    order is kept and the first one is the full-swipe action. The row tracks
    the finger 1:1, rubber-bands past the tray and settles with the release
    velocity (a fast flick opens or closes below the distance threshold).
    Dragging past 60% of the row (again from an open tray) commits the first
    action with a haptic tick at the threshold and on commit; pin/mute snap
    back. Archive leaves as one motion, whether swiped, tapped in the tray or
    picked from the menu: the row carries on off its side (at the release
    speed, at most 200 ms) with the Archive tile taking the tray, its slot
    folds shut (height and fill, `--motion-surface`) from 40% into the slide,
    and the optimistic archive drops the row only once the slot is closed, via
    `archiveSessionWithPolicy`'s `beforeArchive` hook after any confirmation.
    That confirmation is Delete's anchored card (`origin`), grown out of the
    menu row, the tapped tile or the swiped slot; a tap or menu pick asks before
    anything moves, and declining a tray tap leaves the tray open. A declined
    or failed archive unfolds the slot and brings the row home. Delete never
    commits from a swipe: only
    its tray button, behind the usual confirmation. Pure maths and setting
    normalisation: `components/mobile/sessionRowSwipe.ts`. Reduced motion and
    low-resource mode keep the 1:1 tracking and drop every transition.
  - *Who keeps a touch:* away from the edge a swipe must clear 12px and be
    clearly horizontal (1.6:1) or it gives up; it never starts in editable
    content (`input`, `textarea`, `select`, `contenteditable`, sliders), while
    text is selected, in a subtree marked `data-owns-swipe` (empty = both
    directions, or `toward-end`/`toward-start` for one; a session row owns
    the directions that have quick actions at rest (`toward-end` by default,
    both once trailing actions are configured, nothing when none are) and both
    while a tray is showing; the Navigator still closes from every non-row
    area, and from a row's side that has no tray; an edge start still
    navigates over any owner), or in one marked `data-no-edge-swipe` (owns
    even the edge). At the moment of decision it
    also yields to an ancestor with `touch-action: none` (drag handles,
    drawing/terminal surfaces) or a `grab`/`grabbing`/`move` cursor (grips,
    rows in an arrange mode, a zoomed image) and to a horizontal scroller
    that can still move that way; a scroller already at its end hands the
    swipe on. A drag the page has evidently started keeps its finger even
    from the edge: a finger that rested 300ms (`SWIPE_HOLD_MS`) within 6px of
    where it landed before moving (every long-press lift), a touch whose
    `touchstart` or any `touchmove` the page cancelled (the claiming move is
    decided in a non-passive window bubble listener added at touchstart, after
    the page's own listeners), and a pointer captured by an ancestor of the
    touch's target (`setPointerCapture`; the target itself is skipped, it
    holds the implicit touch capture). Packages with horizontal gestures that
    show none of these should mark them.
  - *Peek:* a Chat swipe mounts the surface the moment it claims the touch
    (`flushSync`), as an inert, non-modal peek resting off-screen and moved by
    an inline transform. A release past the commit point (35% or a flick,
    judged by where the finger is) opens it for real; anything else springs
    it home and unmounts it without an exit (a peek never takes focus, so
    nothing is handed back).
  - *Animation vs. inline drag:* a dragged surface is moved by an inline
    transform, and an animation (even a finished `both`/`forwards` one)
    outranks inline styles. The open Navigator's entrance fills forwards, so
    `MobileNavigator.css` drops its animation while `data-swiping` is set, and
    a drag that springs home leaves `data-swipe-handoff="rest"` so the entrance
    does not replay. Any new draggable surface needs the same.
  - *Release (the rule for every new swipe surface):* the rest of the travel
    is a critically damped spring that starts at the finger's own speed
    (`springSettle`: no leap from a slow release, no brake on a flick, no
    overshoot; about as long as the surface's duration token). A session
    that implements `settle()` plays it with `animateSettle` — the spring's
    samples as a linear Web Animation, so it runs on the compositor — and the
    controller starts it **in the same task as the release**, before anything
    else. Only when the animations report that they have started
    (`Animation.ready`, about a frame; 120ms at most) does it call
    `commit()`, where the session changes state. Not sooner: a commit that
    restyles the layer makes the browser re-send its animations to the
    compositor, and one whose start time the page has not heard yet is
    re-sent from its beginning, so the layer arrived and then travelled a
    second time. That order is the point: opening a surface for real is a
    React commit that makes it modal, moves focus and marks Chat inert, which
    can cost several frames on a long chat, and done first it showed as the
    layer freezing between the finger and its settle. The animation holds the
    layer at its destination (`fill: forwards`) until the commit has landed
    and it has finished; then the controller cancels it, so where the
    committed state rests must be where the settle ends. The Navigator
    (open and close) and the Workspace pulled in from Chat work this way:
    `commit()` first marks the element (`data-swipe-handoff="rest"`, or
    `"close"` for a drawer swiped away, which the closing state then parks
    off-screen) so its own entrance or exit does not play underneath. No
    inherited custom property is written on these surfaces at a release: one
    restyles the whole subtree. Where the Web Animations API is missing, and
    with motion off, there is no settle and the layer lands at once.
  - *No CSS animation may start under a spring (the rule that makes the
    above hold):* a CSS animation that begins on an element, for a property
    the compositor is already animating there, makes the browser re-send the
    spring, and for one frame the layer shows where the page last computed
    it, which after a long commit is far behind. So the committed state must
    not start an entrance, exit or settle-back on a sprung element until the
    spring is over; whatever starts then must already be at its end.
  - *Back under a spring (`edgeSwipeBack.ts`: package windows, the
    Workspace, the Workspace's Add page, a Settings page, `swipeBack`
    sheets):* `settle()` springs the layer, the moving parts of the layer
    beneath (`underMotion`, one element or several) and its veil (`underDim`,
    default the first part's `::after`) together. The peek rules position the
    layer beneath **without `!important`** so those animations outrank them,
    and are not tied to the covered phase. `commit()` then marks the layer
    `data-swipe-handoff="out"` (`animation: none !important`, one rule in
    `stackNavigation.css`) and parks it by its inline transform where the
    spring ends, keeps the layer beneath peeking at rest (its veil swallows
    taps meanwhile), and calls `onBack()`, which `useEdgeSwipeBack` runs in
    `flushSync`: outside an event React would otherwise render a frame
    later. Both marks go after the spring's duration; the exit and
    settle-back that start then are parked at their end (`--stack-from: 100%`,
    `--stack-uncover-from` at rest, a 1ms settle-back) and are never seen. A
    layer whose owner unmounts it at once leaves an exit ghost
    (`exitGhost.ts`): the spring is started again on the ghost with the same
    `startTime` (not `currentTime`, which is a frame old and, after the
    unmount, many frames behind). Dismissing phone Settings by swipe does the
    same with its own ghost. A layer its owner keeps (the ContextRail package
    window is one keep-alive element for every open) is never hidden under
    the spring: the switched-off CSS animation is not reduced motion, so the
    owner holds the layer rendered and inert for `sprungBackHoldMs(layer)`
    (the spring, then the parked exit of the same length). Hidden at once,
    it vanished mid-swipe and stayed hidden still carrying the spring, its
    park and its marks. When such a layer is shown again, `ModuleView` puts
    it at rest before paint (`restEdgeSwipeLayer`: cancels any settle still
    held on it, found by the animation id `polyth-swipe-settle`, and drops
    the park and the marks), so a reopened window never keeps the place a
    Back swipe sent it to, off-screen with the inert Chat showing instead.
    The spring's own late clean-up then leaves that layer, and a new drag of
    it, alone; it still releases the layer beneath from its peek.
  - *CSS hand-off (the tablet drawer; every Back where the Web Animations
    API is missing):* a session without `settle()` commits in the release's
    task and hands its position to a CSS animation of its own: where the
    finger left the layer
    (`--stack-from`), a duration for the rest of the travel
    (`--stack-out-settle`, `--stack-uncover-settle`; `settleDurationMs` — the
    share of the distance left, never slower than the finger, at least 120ms,
    at most the token) and a curve bent to the finger's speed
    (`--stack-swipe-ease`; `settleEasing` — the stack curve's shape with its
    initial slope set to speed × duration ÷ distance, so a slow release eases
    in instead of leaping). The stack grammar's shorthands stay unchanged;
    the swipe duration and curve are separate longhand overrides.
    `holdHandoff` takes start positions back when their animation ends, but
    keeps pacing values until a different animation starts on that element
    (or it is cancelled or replaced): a CSS animation re-reads its timing
    even when finished, so restoring a longer duration would wake it
    mid-travel.
  - *Motion and performance settings:* following the finger is direct
    manipulation and always tracks; every autonomous part (settle, spring
    home) is 0ms under `prefers-reduced-motion`, Reduce motion
    (`data-reduce-animations`) and low-resource mode (`motionIsReduced`), and
    a leaving layer is parked off-screen until it unmounts so it cannot flash
    back. Input cost: the always-on `touchstart` listener is passive; the
    non-passive `touchmove`/`touchend` listeners exist only for a touch that
    may become a swipe, so a vertical scroll is released to the browser's
    asynchronous path after its first move (Chromium-verified).
  - *Shared mechanics:* the controller cancels the page's pending press (a
    long-press cannot open mid-drag), swallows the drag's own `pointerup` and
    synthesized click, lets one swipe claim a touch at a time, turns a second
    finger into a cancel, gives a selection haptic as the drag crosses the
    commit point, and marks `html[data-stack-swiping]` (no text selection)
    while dragging. The full-screen Workspace sheet, the Navigator and phone
    Settings drop their own container focus ring (it lies outside the
    viewport at rest and would ride the moving edge); the leading edge casts
    `--shadow-stack-edge` / `--shadow-drawer-edge`.
  - *No jump at the claim:* a swipe is recognised only past its slop, and
    claiming it can cost frames of its own (the peek is mounted right then).
    The layer therefore keeps a gap to the finger that closes over time
    (`claimGapAt`, 110–200ms by its size, smoothstep): it leaves rest at the
    finger's speed, with no kick, and is exactly under the finger a moment
    later, also when the finger stops meanwhile (a frame loop closes it). A
    stalled frame right after the claim — a move arriving more than 34ms
    after the previous one, at most two of them and within 320ms — is
    absorbed into the gap, so the layer carries on from where it was last
    painted instead of jumping the distance the finger covered unseen. Later
    late frames track the finger as they come. Release speed is the finger's
    own.
  - *Catching:* a finger that lands on a layer springing home stops it where
    it is and drags it on from there (same session); one that only catches it
    and lifts lets it carry on home (a tap never completes the other way).
    A spring home is the same
    spring as a release, started at the finger's speed: on the compositor for
    a session with `settle()` (a catch reads where the animation is, pins the
    layer there and takes the animation back), painted frame by frame
    otherwise. A touch whose end never arrives — the page hidden mid-drag
    (`visibilitychange`/`pagehide`), or a new touch while the old one is gone
    — springs the layer home instead of stranding the claim.
  - *Owners and extent:* `data-owns-swipe` keeps a swipe from every surface
    around the owner, never from the owner's own swipe (the toast). With
    `data-owns-edge` beside it the owner keeps a swipe from the screen edge as
    well, in its own direction. `extent` measures a layer narrower than the
    screen (the tablet drawer) against its own width for travel, commit and
    settle.
  - *Two pages side by side* (`components/ui/useSidePage.ts`): a page and the
    one beside it, toward the inline end, move together under the finger like a
    pager; an agent's conversation and its planner do. The pair owns its
    direction, edge included, so the shell's swipe comes one step later:
    conversation, planner, Workspace, and back the same way to the Navigator.
    What shows the open page can go with them: `marker` names an element and a
    registered number property, which runs from 0 to 1 with the finger.
  - *Tablet drawer* (compact shell, `Sidebar.tsx`): the same grammar as the
    Navigator — pulled in from the inline-start edge, put away toward it,
    released into the drawer's own transition for the rest of the travel. The
    drawer is mirrored in RTL (`inset-inline-start`, `--stack-dir`).
- **Surface motion** (`exitGhost.ts`, `sheetDrag.ts`, `settingsPresentation.ts`,
  `surfaceMotion.css`): every surface arrives from somewhere, leaves back the
  same way, and a drag that dismisses it follows the finger and hands its
  position and pace to that exit.
  - *Exit ghosts:* menus, popovers, sheets, dialogs, Settings, tours and the
    toast are unmounted by their owners the moment they close. Their root
    leaves an exit ghost (`useExitGhost` on the root's ref; React detaches a
    ref while the element is still attached): an inert, `aria-hidden` copy of
    the last frame — scroll offsets, field values and canvas pixels copied, ids
    and `aria-modal` removed, media replaced — inserted in place and marked
    `[data-exit-ghost="<kind>"]`, which plays the kind's exit from
    `surfaceMotion.css` and removes itself. Nothing inside a ghost animates or
    takes input; code that looks for open surfaces skips `[inert]`. No ghost is
    made under reduced motion or where nothing animates it (a DOM without the
    stylesheet). A surface that plays its own exit through presence (`closing`,
    stack layers) or never opened (a peek) leaves none.
  - *Sheets:* on phones a bottom sheet rises from the bottom edge and goes back
    down it; a top sheet drops and lifts; centered sheets on wider screens rise
    and sink in place. A sheet that shows its grabber can be dragged toward its
    edge — by the grabber or the title row at once, by its content only while
    every scroller under the finger is at its start (a list at the top pulls
    the sheet instead of bouncing), never from editable content, an owner or a
    `touch-action: none` handle. The drag tracks 1:1 with no CSS transition; a
    release past 88px (or a third of a short sheet) or a flick dismisses,
    publishing `--sheet-from`, `--sheet-settle` and `data-drag-dismissed` for
    the exit (or the ghost's), anything else springs back. Full-screen Back
    sheets and stack layers navigate instead.
  - *Dialogs* rise into place on wide screens and sink out; at phone widths
    (where they are bottom sheets) they rise from the bottom edge and go back
    down.
  - *Anchored confirmations:* a `confirmAlert` given an `origin` (the viewport
    rect of the control it was asked from) is, at phone widths, a card over
    that control instead of a bottom sheet: `placeAnchoredAlert` (`alerts.ts`)
    centres it on the control inside the visible band, and it grows out of
    the control (its `transform-origin`) and shrinks back. Menus pass the chosen
    row's rect to `onSelect({ origin })`, so a menu's Archive and Delete
    forward it — every phone session menu does (the Navigator row menu, the
    open chat's island ⋯ and the island quick-access rows;
    `mobileSessionMenu.test.ts` guards the island ⋯). A phone menu that drops
    it falls back to the bottom sheet, which lands at the screen's bottom edge
    and stutters under the full-screen blur. The card's scrim tints in on its
    colour without a backdrop blur: a fading ancestor cuts the card's glass
    off from the page until the fade ends, then it snaps.
  - *Phone Settings* is a full-screen layer of the stack grammar on every
    page: page-scoped CSS (`.settings-page-<id>`) never re-sizes the scrim or
    the shell (`mobileViewportLayers.test.ts` renders General and Usage). Opened from
    the Navigator (`presentSettingsFrom("start")`) it takes the Navigator's
    side: it arrives over it from the inline-start edge while the Navigator
    holds still, retreats by the parallax, dims and stops painting
    (`data-drawer-exit="covered"`), and a swipe toward that edge — from the
    list or a page — dismisses it, following the finger. Opened anywhere else
    it is pushed from the inline end and a swipe toward the end dismisses it
    from its list. Its two stages are layers of one grid cell: a page is pushed
    over the list (`data-stage-motion="push"`: `stack-in`, the list
    `stack-cover` and dimmed) and popped back off it (`pop`), and Back —
    button, Escape, native Back (`stepSettingsBack`, unless something is open
    over Settings) or a swipe toward the inline end with the list peeking in —
    is that pop. A page that shows a view of its own (`useSettingsSubpage`: a
    voice engine, one MCP server) goes back to itself first: the header's Back
    and the swipe call the view's `onBack`. The page is drawn where that view
    was, so the swipe moves the page's content alone with nothing beneath it, and
    the page settles in from the start side on release (`arriveInPlace`).
    A released dismissal hands `--settings-from` /
    `--settings-settle` to the ghost's `settings-out-start|end`; the entrance
    is dropped for good once a finger has moved the layer (`data-dragged`), so
    it can never replay.
  - *Media viewer* (`AttachmentPreview.tsx`): sideways drags move the item and
    a release past the commit point carries it off the edge (a `page` ghost)
    while the next one rides in from the other edge in the same time; a pull
    down moves the item and lifts the dim (`--preview-drag` on its own layer)
    and the chrome, and dismisses from there or springs back. An image zooms
    in the viewer itself (`mediaZoom.ts`; the page never zooms): two fingers
    pinch around their midpoint, a touch double tap and a mouse click zoom into
    the tapped point, another click returns to rest, a zoomed image drags
    within its bounds with a finger or the mouse (clipped to the stage via
    `data-zoomed`), and the wheel —
    a mouse wheel or a trackpad pinch (ctrl + wheel) — zooms around the
    pointer. A single click always does something where the `zoom-in` cursor
    promises it; the second click of a double click does not undo the first.
    The viewer refuses the browser's own image drag (`draggable={false}`,
    `-webkit-user-drag: none` and a cancelled `dragstart`): a native image drag
    cancels the pointer sequence after the first move, so a mouse pan stopped
    dead and left a ghost of the picture under the cursor.
    Images also carry a zoom island in the viewer bar (out, level, in, reset).
    While zoomed, or with two fingers down, paging and the pull stand aside.
    The stage is `touch-action: none`: allowing native `pan-y` let the browser
    scroll or bounce the page behind the fixed viewer before a sideways swipe
    was claimed, which jerked the viewer and showed the chat behind it.
  - *Notification:* a notification card (`notify/NotificationStack.tsx`)
    follows a finger toward the inline end on the independent `translate`
    property (the stack owns `transform`), fading as it goes, and leaves off
    that edge (a `notification-swipe` ghost) when released past the commit
    point; closed or expired it sinks back toward its stack edge (a
    `notification` ghost).
- **Compact Files names the open file once.** Below the `feature-panel`
  820px container width the `PaneHost` tab strip is hidden; the stage switch
  (`Files | <file>`) carries the active title and a tab-count button opens the
  open-files switcher sheet (`PaneHostHandle.showSwitcher()`). The file
  toolbar holds the Edit/Preview segmented control and, on touch shells, the
  visible file-actions menu (which also closes the file); wide shells keep the
  context menu. Do not add a second file-name bar or a duplicate close button.
- Every registered surface renders through the host's single `ModuleView`
  structure: header, title/description, actions, close, body, and content
  wrapper. The host chooses `page`, `panel`, or `workspace` content behavior;
  package components return feature content only. Packages must not add
  `.view-page`, `.module-view*`, their own outer close/fullscreen controls, or
  a second page title. Package toolbars and detail headings remain content.
- `order` then `id` determine strip order; replacement is by id; disposal is
  identity-based.
- **Close semantics:** an open package window is dismissed only by an explicit
  user action — its close control, the launcher toggle, Escape, an outside
  click for a dynamic window, or a real session/project transition for a
  non-pinned window. Internal events (a shared layout hydration on boot or
  WebSocket reconnect, project or package catalog
  re-sync, streaming updates) must never close it. `ProjectPanePresentation`
  restore is owned by `activateProject()` alone; the
  `PROJECT_PRESENTATION_HYDRATED_EVENT` listener in `store.ts` skips an already
  open window.
- **Launcher toggle:** every launcher — top rail, right rail strip and placed
  `capability:*` launcher widgets — routes through `toggleCapability()` and
  marks itself `data-pane-launcher=<capability id>`. Pressing a launcher whose
  own click decides what happens to the open window is not an outside click
  for a dynamic window (`pathBelongsToPackageWindow`): the launcher of the
  active capability (`isCapabilityActive`, so a package home counts while one
  of its pages is open) toggles the window closed, and a launcher that opens
  another window (`capabilityOpensWindow`) swaps the content in one step, so
  the frame stays where it is and resizes to the next package (Window morph,
  below). Dismissing on pointerdown made the window leave and the next one
  arrive a moment later. A launcher that opens no window (a command) is still
  an outside click. A new launcher surface must carry the attribute.
- **A floating window resizes from one edge only:** its inline start (the
  side facing Chat), by pointer and keyboard (`ContextRail`,
  `.package-window-resize--w`). The inline-end edge carries the scrollbar: a
  hit area there intercepted wheel and touch scrolling and grew an empty strip
  beside the window. The height is not adjustable: the window spans the
  launcher column and only one is open at a time, so a shorter window only
  left dead space under it. Revisit if several side windows may stack.
- **Keep the pinned window** (Settings → Behavior → *Package windows*,
  `UiSettings.sharedPinnedWindow`, on by default; a record saved before
  `sharedPinnedWindowVersion` 2 was written while it was opt-in, so its
  `false` switches on once): the pinned window behaves as one fixed panel
  whose screen changes with the package. While a workspace window is pinned
  (or fullscreen over pinned), a launcher for another workspace window swaps
  the content without closing first, so the mode is kept
  (`toggleCapability`). `ContextRail` then reads and writes one shared layout
  entry, `SHARED_PINNED_PANE_KEY` (`::pinned`) in the project's pane prefs
  (width, dock edge, `::dock` strip height). The pin mode itself is one
  store value (`paneMode`), so unpinning any window releases the frame for
  all: the next launcher closes it and opens a floating window. The shared
  edge applies even while unpinned, so the header offers the edge the pin
  will use. The edge is seeded when the first window pins; the width is not (the geometry is still settling then):
  the frame's last settled width is carried to the next window and stored
  at that switch, or stored when the person resizes the frame. A shared
  width is not capped by a package's `preferredMaxWidth` — only by Chat's
  floor, and raised to a package's `minWidth`. A shared edge the next window
  does not offer (`dockOptions`), or a missing shared entry, falls back to
  that window's own memory, so a package that should share a side frame and
  prefers the bottom strip lists both edges (Planner does). Off: every window
  keeps its own size and edge, and a launcher closes the open window before
  opening the next one.
- **Extension overlays:** a pointerdown on a custom element injected straight
  under `<body>`/`<html>` (Grammarly, LanguageTool, password-manager cards) is
  not an outside click either: accepting a suggestion edits the window's own
  field. Polyth defines no custom elements, so `pathBelongsToPackageWindow`
  treats a hyphenated top-level tag as foreign. Packages with free-text forms
  should still keep unsent drafts across unmount (Tasks does), since any other
  outside click still closes a dynamic window.
- **Window motion:** `ContextRail` owns one direction-aware motion contract for
  every package mode. Arrival runs on `--motion-window` (a long ease-out that
  settles without a visible landing), departure on the quicker, accelerating
  `--motion-window-exit`; the frame, its content, the launcher seam and the
  tablet host share that clock, so no part lags. Dynamic windows glide
  `--motion-window-travel` out of their launcher rail while fading up — frame,
  glass and content as one piece — with the strip, stacked above, covering the
  part still inside the rail; closing runs the same path back. They move on
  transform and opacity only, so the compositor holds frame rate while the
  package mounts. Docked windows grow in flow inside the rail host's frame,
  which carries the rounded corners outward; the window fill stays opaque and
  only its content fades, so no hollow bordered box appears, and the content
  keeps its final width throughout (laid out once, not per frame). The seam
  divider fades with the window. The desktop fullscreen layer fades over a
  quarter of the travel, without scaling its text. A focused split's work
  surface slides in from its rail's side, which flips when the surfaces are
  exchanged. In the 961–1400px band the floating launcher cluster
  morphs into the docked column and back (inset, height from
  `--rail-cluster-block-size` published by `ContextRail`, corners and
  inline-end edge), ending exactly on the idle cluster's geometry; bottom,
  narrow and fullscreen docks keep their own motion. Viewport-facing and
  launcher-facing corners remain square through every mode switch, and so do
  the corners at the window's bottom edge: the sidebar, the rail host, a
  docked or pinned window and the sessions peek run into it, so only their top
  corners round (a floating package window clears the edge and keeps both
  start corners). Bottom and
  compact/full-screen layers use their matching axes. Closing first
  makes the frame inert, keeps only a presentation snapshot through the exit,
  then removes it (compact full-screen layers use the phone layer stack's
  `stack-in`/`stack-out`, above). The kept-alive panes stay mounted and hidden
  beside the leaving one, in their usual order, so an exit never remounts them.
  `data-rail-motion="exiting"` is transient paint state, never
  open-state authority; reduced-motion/low-resource modes skip the hold. A
  hidden keep-alive pane must not retain pane borders, geometry-host materials,
  or launcher-seam styles after the exit.
- **Nothing steps at a seam.** The first frame of any window motion is the
  frame before the click, and its last frame is the settled layout. Three
  rules keep that true and new CSS must follow them:
  - The launcher column never changes when a window opens, pins, fills the
    workspace or leaves: no launcher moves, in any interface style, window
    layout or platform (`railLauncherStability.test.ts` measures them in
    Chromium). The rail host keeps its idle frame (box, border widths, far
    corners) under a floating window, and the window's top and bottom edges
    are the host's own, so one line runs from the rail across the window.
    The host must not filter while it holds a window (a filtered host would
    bound the window's own backdrop). In the base shell its glass moves to
    the strip, which paints the same launcher chrome the idle host paints
    (`--sidebar-glass-surface`, falling back to `--material-glass`) with the
    host's inherited corners, while the window keeps `--material-glass`. An
    interface style goes further and keeps fill, edge and shadow on the host
    in every state, with only the blur on the strip (styles.md, "The
    launcher column is the same thing"). The seam beside a side window is a
    1px line on the strip (`::before`), never a border, which would narrow
    the strip and nudge every launcher. Beside a full-window layer the strip
    stays on the column's line even where the layer steps down for the bar
    or the desktop caption band (`--rail-column-top`, `--rail-layer-top`).
    A rule that rounds the whole column caps its radius at half the column's
    width (`--rail-host-radius-cap`): past that the browser scales all four
    radii down together, so squaring the two corners a window attaches to
    let the far two spring out to twice their size.
  - In the 961–1400px band the launchers do move, as the cluster grows into
    the column, but never in a step: the first frame of the arrival and the
    last of the departure are the idle cluster. The morph's keyframes state
    the cluster's own strip width and gutters (`--rail-cluster-gutter`), and
    the full-height layouts drop an island look's margins from the idle
    cluster as they do from the full-height strip.
  - An idle rule on `.railbar` is written
    `:not(.railbar-open):not([data-rail-motion="exiting"])` and an open rule
    `:is(.railbar-open, [data-rail-motion="exiting"])`: a leaving window keeps
    the open box until it is gone. The leaving surface also keeps rendering as
    the active one (`active` stays true for its component), so its content
    does not blank in the first exit frame.
  - A side-docked window that leaves gives Chat back the strip's lane too
    (idle, the strip floats over Chat): `playRailRelease` grows Chat over that
    lane on the exit clock, so the hand-over to the idle layout moves nothing.
- **Window morph (`railMorph.ts`).** An open window that changes presentation
  (pin, unpin, full screen and back) or package did not arrive, so no entry
  animation replays (`data-rail-entry="morph"` switches them off). Its frame
  really resizes from the box it had to the box it gets, on the window clock:
  `ContextRail` reads the old frame in render, before React commits the new
  presentation, and starts the morph once the new geometry is measured. A
  floating frame animates its width; a docked one animates width against a
  matching negative inline-start margin, so its footprint in the row stays at
  the final width and Chat's room is animated once, by its own margin on the
  launcher's side (physical: a mirrored shell flips the shell's direction, not
  Chat's); a layer is held at the old width by its inline-start
  margin. The content's inline-start edge stays put whichever element draws
  the frame's edge, the seam gutter closes with the motion, and a veil of the
  previous material fades under the content when window glass turns into the
  opaque layer or back. Content reflows live, as under a drag: nothing is
  scaled or cross-faded. While a morph runs, the dock measurement and the
  layout guard wait (transitional widths are nobody's choice) and run once on
  the settled layout; a new presentation cancels a running morph and measures
  at once. Size is never a CSS transition on `.rail`. Bottom and narrow docks
  re-grid the shell and keep their own entry. Reduced motion and low-resource
  mode skip the morph.
- **Fullscreen frame (wide shells):** the fullscreen layer keeps the pinned
  window's frame — a hairline border and a rounded top corner on the side
  facing the navigator (`--radius-surface`, so the user's corner scale
  applies), square where it meets the launcher strip and the window's bottom
  edge. It stays opaque over the inert
  Chat beneath; with a wallpaper it repaints the root wallpaper fixed to the
  viewport under the same 92% `--panel` tint a pinned window shows, so the
  wallpaper reads through and Chat does not.
- Workspace panes render their content edge to edge (`contentMode:
  "workspace"`): the package owns its gutter and should align it with the
  window title (`--space-3`).
- The `workspace.right.tabs` **slot** is bridged into rail surfaces
  (`slotSurfaces` in `surfaces.ts`): a slot contribution with
  `meta: { title, description, order, icon, capabilityId }` becomes a rail panel. This is
  the right mechanism when you already have a slot-shaped contribution
  (e.g. `packages/knowledge`'s Tracks panel). Its `capabilityId` must name a
  registered capability: a panel without one is still drawn in the right rail,
  but the rail editor never lists it, so it cannot be removed or moved (the
  host Notifications panel uses the built-in `notification-centre` capability).
  Each registration gets one stable panel component, and the rail context reaches
  the renderer through the `railContext` prop. That way a host re-render (every
  streamed event moves the counts) never remounts the panel. Only a
  re-registration, such as an updated package, starts it again. That matters
  for a sandboxed package, whose iframe and in-memory state a remount discards.
- In-repo marks: rail launchers and widget pickers resolve by id: a
  capability's own `icon` first, then `RAIL_ICONS` (`railIcons.ts`, the host's
  own ids and framework packages only), then the package's semantic
  `polyth.descriptor.icon` (also for its sub-ids, its capabilities without an
  icon and its widgets), else the neutral package glyph. Settings/package tiles
  resolve the same key; the key → glyph vocabulary is `packageIconKeys.ts`. A
  new package declares its key and never edits a host table
  (`railIconsOnly.test.ts`, `packageIcons.test.ts` and the placement guard in
  `packageRemovability.test.ts`).
- Managed trusted plugins cannot pass components through manifest JSON, so
  their UI entry may export `icon` (a `currentColor` package mark taking
  `size`/`strokeWidth`) and `surfaces` (`{ [moduleKey]: { title,
  description?, shortLabel?, keywords?, presentation? } }`). A
  `workspace.right.tabs` contribution whose id is the plugin id (or
  `<pluginId>.*`) and whose module has `surfaces` metadata is registered by
  `pluginBridge.ts` as a real surface plus a `more`-tier capability (rail
  customize menu, search, launchers); `presentation` is clamped by
  `pluginPanePresentation`. The mark is registered with `registerPackageIcon`,
  so `railIconFor`/`widgetIconFor` resolve it for the package id and every
  `<pluginId>.*` id. These carry no `ownerPackageId`, like other managed
  contributions. Without metadata the contribution stays a plain bridged slot.

### 4.3 Built-in workspace surface and package pages

`WorkspaceHost` is shell infrastructure for the built-in Chat surface. Packages
cannot register workspace surfaces into it. A package home (a tool) always uses
`host.surfaces.register` and opens with `host.navigation.openWorkspacePane(id)`;
this guarantees the shared header, actions, resize frame, focus handling, and
dynamic/pinned/fullscreen state machine. A directory or catalog a person
browses (the Integrations catalog, for one) is a tool, so it is a surface, not
a page. A package that offers a way into another package's surface (Settings →
MCP "Add from catalog") feature-detects `host.surfaces.has?.(id)` (registered
and relevant to the current project) and renders nothing while it is absent
or unanswerable.

- **Resource.** `openWorkspacePane(id, resource)` hands `resource` to the
  window's content as a prop, with `resourceSeq`, which grows per request, so
  asking for the same item again after the person moved away inside still
  lands. The request is presentation state (store `paneResource`), cleared on
  a project switch; reopening from the rail passes none, so a directory starts
  at its home. Files (`file:<path>`) and Git (`changes:<path>`) keep their
  dedicated channels. Pinned by `apps/web/test/packageWindowSeams.test.ts`.
- **One Back.** On a phone `ModuleView` draws the window's Back. Content with
  an inner level (a list and one item) calls
  `host.ui.useWindowBack?.(inItem ? backToList : null)`: while it returns
  true the window's Back steps back to the list and the content hides its own
  back control; it returns false on a wide window or outside one, and the
  content keeps its control. The edge swipe stays the window's pop and rests
  while the content holds the Back (`components/ui/windowBack.ts`). Levels nest:
  a page under a page lends the Back too, and the one lent last is left first.

A package **page** is different: it is an object of the navigator that opens
*in place of Chat*, the way a chat does — an agent's own screen. Register it
with `host.pages.register({ id, title, component })` and open it with
`host.navigation.openPage(id, resource?, { projectId? })`; `closePage()`
returns the canvas to Chat. `host.pages.has(id)` answers whether a page is
registered right now: a package that only offers a way in (a capability that
links to an agent's screen) asks first and
renders no control while the page is absent, instead of a button that does
nothing. A host without `has` is an older host, and `undefined` there means
unknown, not absent. The store holds `activePage { pageId, resource }`
(presentation-only navigation, never history); `activeSessionId` keeps the
chat the canvas returns to. `WorkspaceHost` renders the page component with
`{ resource, projectId }` inside `.page-canvas` behind its own
`ViewErrorBoundary`; there is no `ModuleView` frame, so the page owns its
header (on a phone, where no shell header shows, it also carries the button
that opens the navigator). Rules, pinned by `apps/web/test/packagePages.test.ts`:

- Choosing a view tab (Chat, Canvas or a workbench profile) closes the page,
  because the page renders over every workspace mode. With no chat to return
  to, the lane's first listed chat opens (pinned first, then most recent; no
  children or archived chats) instead of an empty new chat.

- Opening a chat (any person-driven `openSession`, which clears the page
  before its load so the loading row shows where the chat will be), starting
  a new chat (`showSessionChat`), `closeAllModules`, switching project, and
  `conversation.insert` all return the canvas to Chat. Re-activating the
  same project keeps the page; `projectId` first moves the workspace to the
  page's project. A session open that resolves after the person opened a page
  never steals the canvas back.
- Like a chat switch, opening a page closes a floating package window and
  keeps a pinned one.
- While a page is open the shell header shows no chat title or session
  status, the phone header renders no chat floats, and the navigators mark no
  chat row current. A page that shows one chat in another way names it with
  `PageDefinition.chat(resource)`: that chat's row stays current
  (`useCurrentSessionId`). On a phone such a page stands under the chat's own
  islands, its menu included, with the page's signs among them
  (`components/mobile/ChatPageHeader.tsx`).
- A chat the page opens passes
  `host.conversation.openSession(id, { back: true })`, and its header leads Back
  to the page with the resource it showed. `PageDefinition.back`
  (`PageBackProps`: `resource`, `presentation` `bar`|`island`, `onBack`) draws
  that control for a page that shows one of many things and can name it, with
  the host's `SessionBackButton` (`AgentPageBack`: the agent's mark and name);
  without it, or when it fails, the host draws Back to the page's `title`. An
  older host ignores both.
- `host.store.getSnapshot().activePage` reports the open page; disposing a
  package's registration closes its open page.
- A project made from a template (`host.projectTemplates`, see §3.4) opens on
  the page named by the template's `homePageId` (a page of the same package) in
  place of the new-chat screen, once its stored unsent draft is known to be
  empty; `activePage` semantics are unchanged. The shell keeps its own chrome
  over a home page (it is the project's chat home, not an opened page): the
  page receives `projectHome: true`, the canvas carries
  `data-project-home="true"`, and the page draws no navigator button of its
  own. On a phone the floating menu button and chat actions sit over the top
  row only, so the host publishes `--page-head-lane-inline-start` /
  `--page-head-lane-inline-end` for the page's header (equal to the page lane
  below everywhere else) and the content under the header keeps its width.
- On a wide shell (≥961px) the idle launcher strip floats over the canvas.
  Chat keeps a lane clear of it; a page gets the same lane as
  `--page-lane-inline-start` / `--page-lane-inline-end` on `.page-canvas`
  (a length, 0px while a docked window puts the strip in flow or no strip
  shows; the start side in a mirrored shell) and keeps its content out of it.
  The Agents page adds it to its frame inset (`--agents-frame-*`,
  `packages/agents/widgets/styles.css`), so the column stays centred like a
  chat's until the lane would cut it.

#### The page of a big work

`packages/work-progress` (removable) shows what a chat hands out as one page:
who is at it, what came of it, what it cost. The branch sign in the corner of the
main chat opens it once the chat has a helper; a dot on the sign says that
something in the chat waits for the person. A helper's own chat has no sign: its
header leads to its parent. The page keeps the chat's column and both signs in
the chat's place, so going between the two moves only what is read. Back, the
browser's too, leads from the spending to the thread, then to the chat.

Nothing on it is asked of a model; the server reads the chats
(`GET /api/sessions/:id/work`, `src/work.ts`, pure). From the top:

1. **Waiting for you**: questions and approvals of the main chat and of its
   helpers, and the limit's own question. A press opens the chat that asks.
2. **How it goes**: how many are at work out of all, for how long, and the sum,
   which opens the spending. Once nobody is at it: how many did what they were
   asked for, and how long it took.
3. **The thread**, from now back to the words the work began with. Who is at work
   first, then what ended but is not merged yet, then the rest under its day. A
   row says what the helper does now or what came of it, by the `Result:` line of
   its last report ([orchestration](../agents/orchestration.md)). The person's own
   messages and answers stand among them in the chat's bubble. 60 entries come at
   first, and whoever still needs something is always among them.
4. **Spending and limit**: the sum, every chat's share, chats whose price is not
   known (counted apart, never as free), and one limit in whole dollars for the
   main chat and everyone it opened. There is none until the person sets one.

**A spent limit** lets those at work finish and starts nobody new
(`SERVER_DELEGATION_GATE`: a new chat by an agent, a workflow's next unit and an
agent's message to any chat at rest are refused with the reason in words; a report
to a chat it works for and words to one at work go through). Once the
last one has ended and something was refused, Polyth asks: a card above the
composer and a line on the page, *Wrap up* or *Add N $*. Either answer goes to the
chat as the person's own message. The question counts as attention, so the chat is
found by it, and holds neither the turn nor the composer. What those at work still
spend is over the limit. The limit works on a local-trusted server only.

The page reads again 0.7 s after a chat of the work changes, and every 15 s while
somebody is at work. It remembers its place when a helper's chat leads back to it.

#### Behind an agent's three dots

One page holds everything that can be done with an agent
(`packages/agents/widgets/AgentEditor.tsx`): on a phone in place of the
conversation, on a wide screen beside it. From the top:

1. **What can be done now** (`AgentControl.tsx`): run or stop, pause or resume, a
   new conversation where the person may begin one, and a run with a note, which
   is written there.
2. **What most people change**: what it does, when it works, its model, what it
   may do, notifications, its name and look. Each is a row that says its value
   and opens in place (`AgentFold.tsx`); one is open at a time, and the pressed
   row stays under the finger.
3. **Its other pages**: memory, files, and on a phone history with its search.
4. **Fine-tuning**, folded; whether it is open is remembered in the browser. Its
   rows say only what differs from a new agent, else that they are standard. One
   of them is [the weekly review](#the-weekly-review-of-an-agent).
5. Duplicate and delete.

Settings save themselves (`agentSettingsStore.ts`):

- A choice is sent at once, a typed field when it is left; Escape gives the field
  its words back. Only the changed part goes (`SETTING_PARTS` in `agentModel.ts`),
  and "Saved" stands with Undo for seven seconds.
- Instructions are sent only by Done. Until then they wait, also in a closed row,
  and the three dots carry a dot.
- Full access is given only after a second press under its explanation.
- A part that is not complete waits and says why; the others are saved without it.
  What the server refused stays on the page with the reason, Retry and Discard.

A new agent has the same rows and is saved as a whole by its own buttons.

#### The planner beside an agent's conversation

The head of an agent's page has two signs: the conversation and the planner
(`packages/agents/widgets/AgentTasks.tsx`). The three dots open one page in place
of a menu (`more` in `StandingViews`, see the next section); Memory is a page
under it.
The planner is the view `beside` the conversation: it lies over it, so the
reader's place and a begun message stay, and on a phone a swipe leads there and
back.

It is one list of what the agent does and one field for all of it. From the top:

1. **What waits for the person**, one stack with the most urgent of it in sight
   and the others under it. It is the page's only surface, and it is not there
   when nothing waits. A press opens the cards (see the next section).
2. **The hour and how often** (`wakeWords` in `widgets/agentTasks.ts`), with the
   sign that runs the agent now, stops it or resumes it. Under it is what is done
   then: its role, which leads to the settings, and the tasks set aside for that
   wake (`nextWake`). An agent that will not wake by itself says why there. While
   a run works, the list holds what that run has in hand, and the tasks for the
   next wake stand under a heading of their own.
3. **Always**: what the agent looks after at every wake (`ScheduleTask.duties`,
   rules in `packages/agents/src/agentDuties.ts`), things with no date and no
   end, kept out of the charter.
4. **Handed over** (`widgets/agentOpened.ts`): the chats the agent opened, in
   whichever project they stand. An agent's own conversation has no helpers, so
   each of these is a chat of the project's own; `SessionProjection.openedBy`
   is what ties it to the agent. First what needs the person (it asks, it
   failed, or its changes still wait in its own copy of the project), then what
   goes on, then what is over, with the day and the branch it was merged into.
   The three newest finished ones stay in sight, the rest are one press away. A
   press on a row opens the chat. Chats opened before the field existed are not
   listed, and an archived chat leaves the list.
5. **Add a task**, at the page's lower edge. Only the open field asks when: at
   the next wake, always, or now.

A row is one sign and its words. A press opens the task on a card
(`AgentTaskCard.tsx`): its words are changed in place, it is moved between the
next wake and always, done now, or taken off. What was changed is saved as the
card goes and given up with Escape; what the server refused brings the card back
with the words in it. A one-time task done now leaves the list once its run has
begun; a run that could not begin says why and leaves it there. The next wake is the scheduled one (`taskWake`): a light
check before it leaves the tasks to the schedule.

The whole list of duties goes with every wake of the agent's own (schedule,
heartbeat, event, Run now), which decides what is due; a conversation with the
person only names it, and a list that was emptied is said to be empty once. The
agent changes the list itself with `Look after:` and `Let go:` lines, only in a
run that carries the person's words, and `polyth_agents` sets it as `duties`.
The list wakes nobody.

The agent hears of the chats it opened as well (`src/agentOpened.ts`): a new
conversation is told of all that are not settled, a going one only of those that
moved since its last run, eight lines at most. A light check is not told.

The schedule is a page under the hour (`AgentPlan.tsx`), and each Back leads from
it to the tasks. It holds the schedule's own fields, the next seven days, and one
day at a time: what the agent's wakes brought, where the day stands now, and what
is still to come. "All agents" tells the same for every agent of the Space, with
the soonest wake in the card, and lists what each of them always looks after.
What wakes an agent on a day is decided in `widgets/agentPlan.ts` (DOM-free,
`packages/agents/test/agentPlan.test.ts`): more than four wakes in a day are one
line, light checks are told by their active hours, and an answer to the person's
words is conversation, not a planned task. Cron runs come from
`POST /api/schedule/preview` with `until`, counted by the same path that fires
them.

#### What waits for the person on an agent's page

An agent's page is a messenger: words on two sides, and what the agent asks
stands where it was said, as its message, with the answers on the person's side
(`packages/agents/widgets/AgentNeeds.tsx`, `AgentRequests.tsx`,
`AgentLetter.tsx`; what stopped it comes from `agentAttention` in
`widgets/agentFailure.ts`, DOM-free and tested in
`packages/agents/test/agentAttention.test.ts`). There is no list of open things
above the conversation: while one is out of view the pill over the field leads
to it, and the header names it ("Waiting for you: Create a new access token",
with the number when there are several; only "Waiting for you" on a phone). A
press on the header's words, like one on the pill, leads to the request itself
and lights it up, not to the report it closes, also in an earlier day. While
the agent works the header speaks of the work and leads nowhere.

The planner has the same requests as cards, one at a time (`AgentAsks.tsx` in the
frame of `AgentCards.tsx`; their order and places in `widgets/agentTasks.ts`,
DOM-free, `packages/agents/test/agentTasks.test.ts`): what a run stands still for,
then what stopped the newest one, then what the reports asked, then what
[the weekly review](#the-weekly-review-of-an-agent) proposes. That last one
stands only here, it is nothing the agent said. A swipe, the arrow
keys or the signs lead to the next card, whose edge shows that there is one. An
answer goes out the way it does in the conversation, the card says it was given,
and the next one that waits comes by itself; one that did not go out stays on its
card. A card that was answered keeps its place until the cards are put away. What
a press cannot answer (a form, a key, a letter, a version nobody has reviewed)
leads to the conversation. The cards go back down by their sign, a pull, a press
beside them, Escape or the device's Back.

The page is as wide as every chat: Settings → Chat → Width, also behind the
three dots, under Fine-tuning, where the window has room for it. The agent's message takes
all of that width, a short one too; the person's own takes at most 85% of it.

- **Why it no longer wakes.** A failure streak or the daily limit stopped
  the agent: a message in the place of that run says so, names how it ended, and
  carries Resume (the limit lifts by itself and has no action). The header's
  status stays the one word "Stopped".
- **What stopped its newest run that only the person can clear.** A refused
  model route (the provider's own message, with Harness settings for the
  route that served the run) or an approval that waited past its timeout.
  Only the newest finished run speaks; a later run that finished, or one in
  progress, clears it. A run that was merely cut is not listed: it continues
  itself.
- **What its reports asked for** (`openNeeds`: the newest wording of each). The
  line a report wrote says how (`AgentNeed.kind`): `Needs you:` is something the
  person does themselves, and its buttons are the ways to do it (`needWays.ts`):
  the web page it links to (Open PR), what packages can do with the linked
  chat's work (`session.work.actions`: Review changes, Integrate into its
  branch), or Open chat. The accent is on the one that finishes it. Done is a
  quiet word beside them that settles the request; it is an ordinary button when
  the request links to nothing, and takes the accent only once the chat's work
  has been merged since it was asked, which the request then says. `Needs your
  OK:` is a yes or no the agent then acts on (`kind: "decision"`). `Asks you:`
  is a question (`kind: "question"`) with up to five short answers to press,
  several at once with `Asks you (several):`, or none, and typed words answer it.
  A request may name the chat it is about by that chat's link: the words keep its
  title and the chip under them opens it (`AgentNeed.url`, a web address or
  `polyth://session/<id>`); a chat named by its id is the chip in the words. A
  request kept
  before they were told apart counts as the person's own. An answer to the last
  two is the person's message: it settles the request with the answer kept on it
  (`done.answer`) and wakes the agent. One that is refused opens the request
  again and says why. Done settles the request without waking the agent; for the
  rest of that day "no" and "done" can be taken back.

  The person may also answer in words of their own, on the page or in the
  agent's full chat. The words go to the agent as they are and the page guesses
  nothing from them. From then on the question or decision is the agent's move
  (`waitingNeeds`): its buttons, the status line and the badges let go of it at
  once, and only the words of the question stay. Then the agent's report says
  which it was. Settled (`Resolved:`), one pale line under the question tells
  what came of it ("Settled: monthly, from the 5th"), for that day with Undo
  beside it. About something else (`Not resolved:`), or the run failed, and the
  buttons are back. A `Needs you:` request never goes away this way: words do not
  do the work. Words make no change of Polyth either (`AgentNeed.change`, drawn as
  its card): on a yes the agent asks for it again, and Allow there answers the
  request on the page too. Made by nobody, it waits on, whatever the words were.
- **What a run in progress waits for.** A permission in the words of what it
  would do, a question with its answers, or the host's own card where a line
  cannot say it whole. What comes of it without an answer is said beside the
  time.
- **A letter or an invitation it wants to send**: see
  [Letters](#letters-of-an-agent).

One answer on the page carries the accent, the newest one.

A run that did not finish never reads "The run failed" with its first
passing line presented as a report. Its headline says what happened
(`failureTitle`: cut off, the model refused, could not start, stopped on an
unanswered request, stopped by you; a record kept before causes existed says
only "Stopped before it finished"), the line under it why (`failureDetail`;
a provider's JSON error is reduced to its message and source by
`plainError`), then "Where it was" with the agent's last words and its step
count, and, on the newest run of an agent that will wake again, when it
starts from what this run left. Only the row's mark is red; the words stay
in the page's ink. A report reached after a continuation or after the
person redirected the run says so beside its time.

#### The weekly review of an agent

Once a week Polyth counts what an agent's week came to
(`packages/agents/src/agentReview.ts`, pure). That asks no model, and an ordinary
week ends there. Only a reason starts a review:

| Reason | The week it stands for |
| --- | --- |
| `idle` | 14 or more wakes of its own, at least 70% of them found nothing, and those took a million tokens or more and at least half of the week's |
| `failures` | 3 or more runs failed; one the person stopped does not count |
| `spend` | 2 million tokens or more, and at least twice the week before, which had 5 runs or more |
| `disliked` | the person marked a report as bad |

A reason a review already spoke of rests for four weeks unless it got worse by
half; a bad mark always counts.

A review (`agentReviews.ts`) is one turn on the agent's own model in a chat of
its own (`purpose: "agents.review"`, kept out of the lists; its header leads back
to the agent). It is told the week in figures, the headlines of its runs, the
charter and what the person declined before; words of a run are data there.
While it runs it may only read: whatever it asks for is refused at once. Later the
person may talk on in that chat, and is asked as in any other.

Its answer holds at most three changes in an `agent-changes` block. Each is one of
a fixed set: the schedule, the heartbeat, a part of the charter or a line more, a
duty, notifications, runs a day, a pause. Permissions, approvals, the model,
webhooks and the project are not in it, and what does not fit the agent as it is
now is dropped.

- **The card.** The title is the question, under it what there is now and why to
  change it. Words of the charter are shown whole, the old and the new. Accept
  saves the change as the settings would. Decline is kept and told to every later
  review. It can be taken back only on the card, so a declined last card stays
  until it is put away. A change that the agent has outgrown leaves by itself, an
  unanswered one after 30 days: a schedule proposed against another one, also one
  in another time zone, is never saved over what the person set since. The hours
  of a proposed schedule are always in the agent's own time zone, because the card
  names none.
- **The chat.** The block is drawn as rows that lead to those cards
  (`AgentChangesBlock.tsx`), and as one line when none of them waits: answered,
  out of date, or dropped as not fitting. In any other chat it stays a plain block.
- **The setting** is the row "Work review" under Fine-tuning: the weekly switch,
  on by default (`ScheduleTask.review`, `"off"` or absent), the last review with
  what came of it, and Review now, which needs no reason. `polyth_agents` has no
  field for it: an agent does not switch off its own review.
- **When.** The first look comes within a week, at a moment that follows from the
  agent's id, so they do not come together; reviews begin between 9:00 and 20:00
  of the agent's time zone, one a minute, not while it is paused, and a day later
  when its daily limit is spent. One that failed is tried again the next day, and
  after a second failure the next week; one that never got its question or was cut
  before it had answered counts as failed. One longer than 30 minutes is stopped.
  One that a provider's limit holds is still under way: it goes on by itself
  within a day, or is given up. Deleting the agent stops a review at work.
- **The notice.** One for a review that proposes something, none for the rest; it
  opens the planner. An agent whose notifications are off sends none.

A message scheduled into a chosen chat and an agent kept in a repository file are
not reviewed.

#### The composer on an agent's page

It is the chat's composer (`ThreadComposer.tsx`, chosen in
`packages/standing-chat/widgets/Composer.tsx`): the same card, places, sizes and
themes, on a phone the same resting row that opens into the card. Its few own
rules are in `composerAdaptive.css`; a style that only packages reach is not
loaded, so it has no sheet of its own. A new rule for the chat's composer is
written for `.composer`, not for `.composer-chat`, when the agent's should have it.

- **The model line** (`packages/agents/widgets/AgentComposerRoute.tsx`) shows and
  changes the agent's saved route, the same one as in its settings, so the choice
  holds for its next wakes too. The effort is there when the chosen model offers
  one. An agent kept in a repository has no line: its file says the route.
- **The plus** has the files of the chat's Add menu and the agent's own ways to
  pass the words on ("With the next check", "As a matter of its own"). The
  chosen way stands over the words as a chip; Backspace or Escape in an empty
  field leaves it.
- **Send is Stop** while the agent works and nothing is written. With words it is
  Send, and they wait for the run to end; the line that says what the agent is
  doing keeps a Stop of its own for that time.
- **A matter's page** has the same composer without the line: a matter goes on
  with the route it began with.

"Simplified message box" in the agent's settings, under Model (`simpleComposer`,
absent means the chat's composer), leaves one plain field without that choice:
`LeanComposer.tsx`, which Personal Coach and packages have too. Its words stand
between the plus and Send while they fit on one line; more of them take the whole
width and the buttons go under.

#### Letters of an agent

A letter or an invitation an agent wants to send through Google is one message
with every word of it: whom, about what, the text, the files. It stays one
message from the first asking to the sending (`AgentLetter.tsx`; the rules are
in `letterModel.ts`, pure).

- **Send** lets out exactly what is on the screen. Ten seconds are counted under
  it, with a pencil and a cross to take it back; either opens it again, and it
  goes only by a new press.
- **Change** aims the composer at this letter: a chip says so, files are off, and
  the words go to the letter, not into the conversation. The letter dims while the
  agent writes it anew, and the new wording takes its place with what changed
  marked. Words that did not arrive return to the field. The aim falls away when
  the letter was answered elsewhere.
- **The pencil** changes it by hand: a tall sheet on a phone, in place on a wide
  screen. Unsaved changes are kept while the page lives and are marked on the
  pencil. A field whose value was cut or hidden for the screen cannot be changed.
- **Versions.** Each change is one, by the agent or by the person. "version N"
  opens the list, the arrow beside it goes one back.
- **Don't send** refuses it. Words typed in the composer never send a letter; a
  restart, a stop or an approval that timed out sends nothing.
- What a letter says is in the server's memory while it waits and in the page's
  after that. The run keeps only whom, about what, when and what became of it, so
  after a reload a sent letter is one short line. Stopping the agent while it
  rewrites leaves the letter unsent for good: its call is gone.

#### Split sessions view (two chats side by side)

The Chat surface can show a second chat beside the open one. State and rules
live in `apps/web/src/sessionSplit.ts` (pure, tested by
`apps/web/test/sessionSplit.test.ts`); the host component is
`components/workspace/SessionSplitView.tsx`.

- **One active chat.** The *focused* pane is the active chat
  (`activeSessionId`): live socket, composer, status docks and every shell
  surface that follows the active chat. The *companion* pane is a view of a
  background chat, rendered by the same `Timeline` inside a
  `TimelineSessionProvider` (`apps/web/src/timelineSession.ts`). Transcript
  rows read their session and project through `useTimelineSessionId()` /
  `useTimelineProjectId()`, never `activeSessionId`, so a companion never shows
  the active chat's model, pins or files. In companion mode the Timeline
  publishes nothing shell-wide (prompt bookmark, failed-turn toast, person
  selection).
- **Click focuses.** Any click inside the companion makes it the active chat
  in place (`openSession`) and is swallowed, so its rows never act while
  another chat is active. Scrolling and text selection stay free. Places never
  move on a focus change; the composer lifts into the newly focused pane.
- **Freshness.** The socket follows only the active chat. The companion pins
  its history in the event LRU (`pinSessionCache`) and reads the suffix through
  `refreshBackgroundSession` when its projection moves, and every 1.2 s while
  its agent works. A 404 ends the split.
- **Following.** The split follows the active chat wherever it changes:
  choosing the companion moves focus; choosing another chat shows it in the
  focused place; a fresh chat keeps the companion beside it. Chats are not
  pruned from the session list (a list page holds only recent chats).
  Opening a chat of another project (a click in the pane, a deep link, the
  boot URL restore) switches project and session in one publish
  (`activateProjectSession` in `store.ts`, used by `openSession`), so the
  pair survives the transition instead of closing on a transient
  `activeSessionId` null; a plain project switch still follows null as a
  fresh chat. The switch lands before the composer draft hydrates (the
  cached path does not wait for that read), and a newer navigation made
  during the read wins over the open.
- **Entry points.** Navigator row menu *Open in split view* (hint
  *Alt+click*), Alt-click a row, drag a row onto the workspace (end half, or
  onto the companion to replace it; `SESSION_MIME` in `dnd.ts`; dropped on the
  composer instead, the row is mentioned there), `Mod+\`
  (*split with the previous chat*, toggles), palette commands (toggle, focus
  the other chat, swap sides, close).
- **One title per pane.** While the pair is on screen the host publishes
  `setSessionSplitPresented(true)` and the shell header drops its chat title
  (`DesktopSessionStatus` renders only its overview); the focused pane's
  title is the button that opens that overview, and that pane's header leads
  with Back when its chat has one. In the `bare` layout a
  resting title leaves the line over the chat nothing to show, so it reserves
  no room (`bareBarShown` in `shellLayout.ts`; a remote computer still keeps
  it) and the overview stays mounted without it; the
  pane headers then take the line's place, `--shell-bar-top` below the
  window edge and at least `--shell-bar-h` tall, where a single chat's
  title sits. The navigator marks the
  companion's row with a two-column glyph (`.session-place-mark`).
- **Layout.** Presentation only, tab-scoped (`sessionStorage`); the divider
  position is a remembered preference (`localStorage`). Never on the phone
  shell. When the pair does not fit beside the full wide sidebar but would fit
  with it on its rail, the split asks the sidebar to rest
  (`splitWantsSidebarRail` → `sidebarLayout.ts` automatic source `"split"`,
  in memory, never written to the sidebar preference) and holds that until
  the split closes; expanding the sidebar by hand wins until the next split.
  Below two 360 px panes otherwise the split rests (the focused chat fills
  the workspace, the pair is kept). The live chat surface never remounts: the
  host always wraps it, and places are CSS `order`.
- **Into a window.** Each pane header has *Open in new window*: that chat
  moves to a chat window (below) and the split closes around it.
- **Motion.** Transform/opacity only, on the window clock
  (`--motion-window*`): opening FLIPs the focused chat to its place while the
  companion arrives from the end; closing leaves an exit ghost of the
  companion; swapping sides FLIPs both. Reduced motion turns it all off.

#### Second windows (a chat, or a workspace window, on another screen)

A chat or one workspace window can move to a browser/desktop window of its
own, so code sits on one screen and the chats on another. Roles, addresses
and presence live in `apps/web/src/secondWindow.ts` (pure parts tested by
`apps/web/test/secondWindow.test.ts`); the window header and coordination are
`components/window/SecondWindow.tsx`.

- **Roles.** The same client with `?window=chat` (the chat the URL names, full
  width; no navigator, launcher strip or status bar; a file link still opens
  beside it) or `?window=pane&surface=<id>` (that workspace window as the
  whole window, through `presentPaneAsWindow`: no pin, fullscreen, dock or
  Escape transitions; closing it closes the window). The host never names a
  package: a pane window shows whichever surface it was opened from. The URL
  sync keeps the role (`withWindowRole`), and a reload keeps it.
- **A window for one thing.** `?window=pane&surface=<id>&resource=<id>` is the
  window of that one resource of a surface (a saved app): the surface gets
  the resource as its `resource` prop, there is one window per surface and
  resource (target name `polyth-pane-<surface>-<resource>`, so asking again
  brings it forward and the code window stays), it follows no chat, and its
  header and title bar carry the name the content reports instead of
  "project · branch". A resource is an id (`[a-z0-9._:-]`, up to 128
  characters), never free text. Packages reach it through
  `host.navigation.openPaneWindow(surfaceId, resource)`,
  `setPaneWindowTitle(title)` (ignored in every other window) and
  `paneWindowResource()` (null in every other window). Showing another
  surface in that window makes it an ordinary pane window again.
- **Entry points.** Navigator row menu *Open in new window* (hint
  *Shift+click*), Shift-click a row, a split pane's header, and every docked
  workspace window's *Open in new window* system action (`ModuleView`
  `onOpenWindow`), which closes the docked pane so the chat keeps the width.
  Not on the phone shell. A blocked pop-up says so (`window.blocked`).
- **Header.** A chat window names the chat, then "project · branch" quietly.
  A pane window names "project · branch", then "pinned to ‹chat›": it opens
  pinned (`startsPinned`), so switching chats or projects in the main window
  leaves it on the chat and project it was opened from. Clicking that text
  makes it follow the chat of the main window focused last (`leadMainWindow`)
  until it is clicked again. *Move back to main window* hands the content back
  (the main window opens the chat, or reopens the pane) and closes the window;
  it is offered only while a main window answers. The header is the window's
  title bar, in flow: the chat or package starts right under its line, with
  no gap. The full-height layouts' room for the main window's overlaid bar
  (`--shell-bar-block`, and in Desktop `--desktop-caption-band`) shrinks to
  the floating inset there (`SecondWindow.css`), so no empty band opens above
  the content. In Desktop the window has no system title bar: the header is
  one `--desktop-titlebar-h` band carrying the caption controls and keeping
  their corner clear (`installDesktopWindowChrome` in `desktop.tsx`, over the
  window's own bridge; [desktop.md](desktop.md)). A pane window's frame shows
  no close button (`ModuleView` `closable={false}`): the window's own controls
  close it.
- **Presence.** Windows of one origin announce what they show over a
  `BroadcastChannel` (heartbeat 15 s, expiry 40 s). The main window marks a row
  whose chat is open in a chat window (`.session-place-mark`). Presentation
  only: no SessionEvent, no runtime.
- **The main window's preferences stay its own.** A second window starts
  with a copy of its opener's `sessionStorage`: it ignores a copied split and
  the copied ways back, and
  `isSecondaryWindow()` stops it writing navigation hints, restored
  navigation, the active view, pane and workbench layout.
- **Desktop.** The shell answers a same-origin `window.open` with a `window=`
  role (`apps/desktop/src/secondWindows.ts`) with a native window of its own:
  no preload (desktop IPC answers only the main window), the same session and
  navigation rule, and the main window's local-server request guard. One
  window per chat, one pane window and one window per pane resource; asking
  again brings it forward.

### 4.4 Capabilities (`host.capabilities.register`)

One capability model feeds header, rails, command search, and Settings so
they can never disagree. Registration is metadata + open/available only — a
capability confers no authority (no filesystem/process/credential access).

Each navigation rail renders at most one launcher per owning package. When
present in that rail, the capability whose id matches its owner package id is
the package home; otherwise the first ordered entry is retained. Host navigation
entries remain independent. Initial project setup also demotes duplicate entries
to Technical for every composition, including General and explicit package
inclusion; existing placement preferences are preserved.

Capabilities that arrive later (a package installed, enabled or made relevant
after the project already exists) are placed once per project by
`capabilityArrivals.ts`: the per-project layout records which capability ids
the project has `seen`; a new one keeps its standard place only when
`autoPlacesContribution` allows it (matching direction, explicit project
inclusion, host navigation, or a universal package in an untyped project) and
otherwise goes to Technical, one click away in the rail editor. Rail and
dashboard budgets apply to *chrome* only: a universal package's session
controls (session header actions and composer buttons such as Goal,
Auto-approve, Dictation) are revealed in every project, typed or not; only a
direction-scoped package's controls wait for a matching direction (see
`widgets.md` §10). The
first record after this tracking exists is only a baseline and moves nothing.
Decisions wait until the project's shared layout has synced from the server,
its composition and the package catalog are known and initial package
activation has finished.

Placement, widget layout and the other shared project presentation records
sync between clients through `projectPresentationSync.ts`. Each device keeps
the last server snapshot it synced from (`polyth.projectPresentationBase.v1.*`)
and merges three ways (`presentationMerge.ts`): only what changed locally
since that snapshot is replayed onto a newer server record, so a stale device
cache, or an automatic repair layered on it, never restores an icon another
client hid. Another tab's write is mirrored into this tab's in-memory stores
through the `storage` event.

**Shared or per-project interface.** `projectInterfaceScope.ts` holds a
personal account preference (`core.project-interface`, synced by
`settingsSync.ts`): `per-project` (default) or `shared`. It decides which
local record the stores read and write — `presentationScopeId(projectId)` is
the project id, or `@all-projects` while shared. The storage-key helpers of
the five synced records (`capabilityLayout`, `widgetLayout`, `workspacePanel`,
`canvasEnabled`, `workbenchProfiles`) and the phone composer buttons
(`mobileRailKey`) resolve through it; new presentation records must too. While
shared, `markProjectPresentationChanged` feeds the account preference
`core.shared-project-interface` instead of the project's server record, so a
project record and other Space members' view are never rewritten, and
switching back restores every project's own arrangement. Relevance then reads
every project as General (`projectRelevance.ts`), and `isProjectPresentationSynced`
waits for the account settings snapshot. The first switch to shared copies the
active project's records, whoever makes it: this device, another one or an
agent; "Use … layout for all" replaces the shared record later. A mode change re-publishes
`PROJECT_PRESENTATION_HYDRATED_EVENT` with every key so stores re-read.

A package may place or unplace the capabilities it registered itself through
`host.capabilities` (optional on older hosts): `placement(id)` returns
`{ tier, onRail }` for the active project (`null` if unknown or not owned),
`place(id, "more" | "primary")` puts the launcher on the right/top rail
(leaving any shell zone it lived in), `place(id, "technical")` takes it off
every rail while it stays searchable, and `subscribePlacement(listener)` fires
when placements may have changed. They act on the active project's synced
layout exactly like the rail editor (`railPlacement.ts`). A package whose items
should be opt-in registers them with `standardTier: "technical"` and offers
an explicit "Add to rail" action. A `kind: "command"` capability is never
auto-placed, even for an explicitly included package.

`legacyStandardTier` is the migration contract for a changed default: a
capability that used to default to tier X and now defaults to Y registers
`standardTier: Y, legacyStandardTier: X`. When `recordCapabilityArrivals` sees
an id this project already `seen`, with no explicit placement and
`legacyStandardTier !== standardTier`, it pins `{ tier: legacyStandardTier,
rank: standardRank }` (seen without an override means it was showing on its old
default), so nothing already in place moves; a never-seen id, or a project
still to be seeded, simply starts on `standardTier`. Custom actions use this
(`technical` now, `more` before). It runs under the same synced-layout gate as
every other arrival decision.

Users rearrange launchers by dragging them (`apps/web/src/railDrag.ts`): a 5px
mouse/pen move or a 320ms touch long-press lifts an icon; dropping it reorders
its rail, or moves it between the top rail (`primary` tier) and the right rail
(`more` tier) through `setCapabilityTierOrder`. Escape or a release beside (but
not on) a rail puts it back, a release farther than 50px from every rail removes
it (§3.2); Alt+Arrow nudges a focused launcher. Each rail registers
a zone with `useRailDragZone` and renders its `order` (a `null` entry is the
landing slot); the engine owns the ghost, FLIP neighbour motion and reduced-
motion fallback, the zone owns what it accepts and how it persists. An empty
rail mounts while it is `receiving` a drag, so it can take its first icon; the
engine measures a rail that mounts mid-drag, follows one that relocates across
its axis (a pane switching between docked and layered), and re-aims at release.
On desktop the header's window-drag region is lifted for the drag. Terminal
reorders inside the right rail but never leaves it.

Use `rail: false` for searchable internal destinations that must never become
rail icons, even through an older placement override. Their surfaces, search
commands and package-internal navigation remain available. A package may flip
`rail` at runtime by registering the same id again (Start's compass leaves the
rail after two weeks). While `rail` is false the capability is left out of the
project's seeded and recorded placements and is not marked seen
(`capabilityArrivals.ts`), so switching it back on places it by the project's
own defaults like a newly arrived launcher. A package home stays
active while any of its owned pages is open, and its launcher uses the registered
capability's `open` command so the package can restore its last page.

Markets exposes the single `markets` launcher. Its ten sections remain in the
package's section switcher and search. The package remembers the last open
section on the device under the canonical, Space-owned project id; closing,
reloading or disabling/re-enabling preserves it. A fresh project or invalid saved
section opens Overview. This is device navigation state, outside canonical
session history and account preference sync.

```tsx
host.capabilities.register({
  id: "myfeature",
  label: "My feature",
  technicalLabel: "MyFeature",
  plainDescription: "Searchable plain-language description.",
  keywords: ["my", "feature", "alias"],
  standardTier: "more",          // "primary" | "more" | "technical"
  standardRank: 20,              // ordering within the tier
  open: () => host.navigation.openSettingsPage("myfeature"),
  available: () => true,
  unavailableReason: () => null, // optional honest reason when unavailable
});
```

### 4.5 Settings pages (`host.settings.registerPage`, `host.settings.registerItems`)

The host Settings search field shows no keyboard shortcut hint in phone mode
(viewport at most 700px); desktop keeps its shortcut hint in the placeholder.
On a phone the list stage has no title bar: the search field and Close share
one row at the top of a single scroller (`.settings-nav-scroll`) and leave with
the first rows, so nothing stays pinned over the pages. The scroller starts
below the status bar, so rows never run under the clock. The title remains for
assistive technology (`sr-only`, the stage's focus target). A query's results
fit the screen and scroll on their own, so the field stays in reach. A page
keeps its fixed Back, title and Close bar. Desktop keeps its two-pane window.

- `registerPage` contributes a page into the Settings modal
  (`settings.pages` slot under the hood). `group` is one of
  `"Workspace" | "Agents" | "Code" | "Integrations" | "Customize" | "System"`
  (`Engineering` is the older name of Code); `order` sorts within the group;
  `component` is a plain React component. The page lists in the **Packages**
  tab; `primary: true` (a row in Main) and `partOf` (a sub-row of the host's
  Tools or Access row) are only for a page the product cannot be set up without
  (see "Shell" below). A compatibility
  route may set `nav: false` and `redirect: { pageId, target? }` so an older
  page id lands on the canonical page without composing a second surface.
  `words: (locale) => table` gives the page's own texts when a package keeps
  them outside the shared catalogs: the card of a change an agent asks for
  names each setting in them.
- A page an agent can read and, once the person allows it, change is declared
  beside its routes: [settings tree](settings-tree.md). The card of such a
  change is one part, `SettingsChange`, in the chat and on an agent's page.
- `registerItems([{ id, pageId, label, description, keywords, focusTarget }])`
  adds item-level search rows that deep-link to the page and focus the row
  (the row's element carries `data-settings-item={focusTarget}`).
- Pages are enabled/disabled with their package; the settings page you add is
  the surface for the feature's browser/server preferences — preferences
  still persist per the rules in `README.md` §2.

#### Settings page contract

Every settings page — built-in or package — composes the shared primitives in
`apps/web/src/components/settings/parts.tsx` (packages import it by relative
path; it is an allowed generic shell import). Do not hand-roll row, heading,
empty or error markup.

- **One title.** The shell header renders the page title from the nav label.
  A page never renders its own H1/H2 page title or a row that repeats it.
  `PageHead({ blurb })` renders the one-sentence orientation blurb as the
  subtitle directly under that title.
- **Sections.** Group rows with `Section({ title, hint?, action?, tone? })`.
  Sections are the only headings inside a page (also inside detail tab panels).
  `action` holds small header controls such as `ResetLink` (disabled when the
  values already equal defaults). Destructive page actions go last in a
  `Section tone="danger"`. A page with more than ~6 rows has sections. A
  heading never repeats the page's name or its only row's label: that row
  stands directly under `PageHead`.
- **Rows.** `Row({ label, hint?, layout?, top?, disabled? })` for one setting
  (control right, one shared control column). `layout="stacked"` puts a
  full-width control under the label (textareas, long lists, templates). In a
  narrow pane (a phone, a split or small window) a field, a picker or a `Seg`
  goes under its text and fills the row; one small control alone (a switch, a
  number, a fact, a tag, a button) stays beside its label while it fits there.
  The page adds no wrapper around the control and no width of its own. Only
  a `DisclosureRow` opening onto its one setting omits the label: its head
  already names it.
  `ReadonlyRow({ label, value, mono?, action? })` for facts. Add/edit forms use
  `FormField({ label, hint?, error?, optional? })` — visible labels, never
  placeholder-only fields. A model choice is a field like Select: a
  `ModelPicker` placed directly in a `Row` gets that look from the host; one
  wrapped in the package's own markup (a `FormField`, a fieldset, a grid of
  controls) passes `triggerStyle="field"`.
- **Item lists.** Like items that each have an identity and their own controls
  (packages, servers, accounts) are an `ItemList` of `ItemRow({ title, icon?,
  meta?, description?, highlight?, trailing?, onOpen?, openLabel?, selection?,
  inactive?, error? })`: one grouped surface, the mark on a 36px tile (items
  that have no mark leave `icon` out), the row's main control (a `Switch`) last
  in `trailing`, and a reserved chevron column so controls line up across rows
  and sections. In a long list only the rows that need attention carry a status
  `Badge`; "all is well" on every row is noise. A row that opens
  something (its detail, its own settings page) is one stretched, labelled
  button marked by the chevron; in selection mode a checkbox leads the row and
  a click anywhere on it toggles. On a narrow list the description runs under
  the controls. `HighlightedText` marks search words (shared with
  `textMatch.ts`). `title` instead of `label` prints the list's name above it,
  for several lists in one section. Quiet buttons inside a row take the raised
  step so they stay visible on the list surface.
- **Editing a listed entry.** Edit opens the form in the row's own place (Credential
  Vault, MCP servers), or as a dialog or sub-page. Never only fill a form
  elsewhere on the page: below the fold, above all on a phone, the button looks
  dead. Bring the form into view and move focus to its first field, or to its
  title on touch, where a focused field raises the keyboard; closing gives view
  and focus back to the row. A refused save returns the focus to the field at
  fault. The first Escape closes the form, asking first when typed text would be
  lost, and the next closes Settings: claim it in `onKeyDownCapture`, because the
  Settings window's own listener sits below React's root. Pinned for the Vault in
  `packages/secure-safe/test/web-credentialVaultEdit.test.ts` and
  `web-credentialVaultPage.test.ts`.
- **Rows that open in place.** A long page reads as a summary with
  `DisclosureRow({ label, value, open, animate?, onToggle, onOpened?, rowId?, children })`
  inside an `ItemList`: one line with the name and the current value, the
  settings under it when open, and their hints only there. The page keeps one
  row open at a time. A closed row renders no settings, so nothing in it carries
  `data-settings-item` on the head: a search hit or deep link arrives as the
  page's `settingsTarget`, the page opens the owning row with `animate={false}`,
  and the routed-target effect then lands on the setting at its final position.
  `control` instead of `children` keeps a setting that fits on the line in the
  same geometry (then `itemId` sits on the row); in a phone's list it takes its
  own line under the name. The panel grows on its grid
  track and clips only during the motion, so focus rings survive at rest.
  `onOpened` fires when it has finished growing: measure then, since a fixed
  delay races a slow first render of the settings inside.
- **Folds and advanced settings.** There is one fold,
  `Fold({ title, labels?, items?, defaultOpen?, section? })`
  (`components/settings/fold.tsx`, exported by `settings/parts`): a quiet line
  inside a section (technical details, "Set each size"), or with `section` a
  group of the page with its own heading, one step quieter than a section.
  Closed, it names what it holds (`labels`, in the words of its rows) and
  renders none of it. It opens itself for a search hit or deep link on one of
  its `items`: Settings provides the target through `SettingsTargetContext`, so
  no page passes it down. A page never writes its own `<details>`, chevron
  button or "Show more".
  What most people never need on a page (technical, rarely changed, or a detail
  of a choice made above) goes into **one** `AdvancedSettings({ labels, items })`
  at the end of the page, before *Settings for other devices* and a danger
  section. It is closed for everyone until *Show advanced* at the foot of the
  settings menu (account preference `advancedSettings`) keeps it open on every
  page. `inline` is the same group for one item of a list (an opened account,
  one source): a quiet line under that item's own rows. Moving a setting there
  removes nothing: search, deep links and tours still reach its row. Nothing
  else splits a page by skill: no "expert" tab, no switch on one page. Pinned in
  `apps/web/test/settingsFold.test.ts`.
  Appearance has no such group: a person changes the look by trying it, so its
  sections stay open in one order (Theme, Color, App icon, Window, Background
  and surfaces, Text, Density and rails, This device) and only the per-size
  rows and *Your own scheme* fold. Pinned in `apps/web/test/shellLooks.test.ts`.
- **Settings for other devices.** A setting that takes effect on one kind of
  screen only is declared as a `DeviceBlock({ devices, labels, items, ownSection?, render })`
  (`components/settings/OtherDevicesSection.tsx`). The device is the shell this
  screen draws (`useSettingsDevice()`: wide → `desktop`, compact → `tablet`,
  phone → `phone`); name in `devices` every shell whose code actually reads
  the setting. Blocks for this device render open in their own place
  (`blocksOnDevice`), above everything for other devices. The rest wait at the
  end of the page in `OtherDevicesSection`: one closed group per other device,
  largest screen first (desktop, tablet, phone), titled for it ("For desktop")
  with its blocks' `labels` as the summary line while closed (it wraps between
  labels only). Each group is a `Fold` with `section`. A block for several
  hidden devices sits in each of
  their groups, so every group is that device's whole list. Its rows and
  `labels` don't repeat the device the heading names ("Session title", not
  "Mobile session title"); the registry keeps the qualified label, since a
  search result shows no group. Opening a group
  hides the summary and shows its loose rows straight under the group's
  heading (so a section title
  still shown on the page is never repeated), then blocks with `ownSection` as
  whole sections one heading level down (`SectionHeadingLevel`). Each group is
  closed on every visit and opens for a target among its `items`
  (the first group when two hold it), so search and deep links still land.
  Nothing is stored about it. General (gestures), Appearance (window layout,
  rails, status bar, tablet toolbar), Chat (send keys, prompt rail and
  bookmarks, phone chat title — Chat keeps this screen's ones inside its
  summary rows, and a preview part whose setting waits opens its group) and
  Behavior (shared pinned window) use it; pinned in
  `apps/web/test/settingsOtherDevices.test.ts`. A setting goes into a block
  only when the code that reads it is limited to some shells; pointer-only
  behavior (hover reveals) and native-app-only rows are other axes.
- **Control vocabulary.** Boolean → `Toggle` (never a lone checkbox).
  ≤4 mutually exclusive options → `Seg`. More options → `Select` (from
  `components/ui`). Several independent choices of one kind → `CheckGroup`.
  A `Seg` is as wide as its options and a `CheckGroup` starts at the start of
  its field, in a row, a form or a dialog: a page adds no rule to size or align
  them. Option names stay short enough for one line.
  A choice easier seen than described (the interface style, Chat's level of
  detail and step style) → tiles drawn in the option's own look on
  `.shell-look-option`, with an inset-shadow schematic in theme tokens.
  Mutually exclusive options whose consequences each need a sentence (the
  approval levels in Settings → Permissions, Judgment routes) → `ChoiceList`, a
  radio list on the item-list surface: one row per option with its title and one-line
  consequence, the choice marked by a wash and trailing check. Where choosing
  saves at once and an option raises risk, arrows only move focus (Enter,
  Space or a click chooses) and the risky option confirms first.
  A number → `NumberField({ unit, min, max })` (commits on blur/Enter, clamps,
  Escape reverts); a visual size/scale → `SizeStepper`; an ordered set of
  named stops (Settings → Chat "Collapse long messages": 4, 6, 8, 12, 20
  lines, then Full) → `SizeStepper` over the stop index with `format` naming
  each stop in the readout and `aria-valuetext`.
- **Sub-pages and states.** A page with sub-views (harness detail, Source
  control) uses `SettingsTabs({ tabs, value, onChange, label })` (wraps
  `ui/Tabs` + `TabPanel` with the settings spacing) — never a `Seg` or custom
  CSS as a tab strip — and every panel starts with `Section`s, except where its
  only heading would repeat the tab label: then rows or a one-line lede open the
  panel. A tabbed page reads its `settingsTarget` and opens the tab that owns
  the targeted row (see Source control below).
  A value the user cannot change here is a `ReadonlyRow` or status note, never
  a row that looks editable. Status pills use the shared badge tones with
  sentence-case text; icon-only actions (refresh, reorder) carry a label or
  tooltip.
- **Copy.** Sentence case for nav labels, section titles, row labels and
  buttons. Hints are one plain sentence ending with a period, describing the
  effect, not the implementation; no raw ids, env names or vendor jargon as
  copy. All strings go through `tr()`.
- **Buttons.** One primary button per section, right-aligned at the end of
  that section. Secondary actions are `quiet`; low-emphasis inline actions are
  `ghost`; destructive actions are `danger` (and confirm). Disabled is shown
  only for an unavailable action and reads as disabled — the neutral gray
  chip of every variant, with no hover or press — distinct from `quiet` (see
  "Buttons" in [the design system](design-system.md#buttons)).
- **Save semantics: everything autosaves.** No settings page has a Save,
  Apply or Discard button; a change is sent as it is made and the Settings
  window confirms it. Actions (create a new item, delete, revoke, restart,
  connect) stay buttons, destructive ones with a confirmation; once an item
  exists its edits autosave; a value that takes effect only after a restart saves at
  once and says so beside it. The rules, owned by
  `apps/web/src/settings/autosave.ts` and `settingsSync.ts`:
  - **Saved means confirmed.** "Saved" appears only when the server answered
    with the record it stored (and the server writes disk before memory or
    broadcast). Until then the change is "saving".
  - **One serial queue per record.** At most one request on the wire; edits
    made meanwhile go out in the next one, so an older request never lands
    after a newer one. Discrete controls (toggle, choice, colour, a committed
    `NumberField`) go out at once, rapid changes coalesce; free text goes out
    after a typing pause and on blur, Enter, page change and window close.
    Fields where a half-typed value would act (URL, path, cron, port, key)
    commit only on blur/Enter, and only when valid. Text an agent consumes
    (instructions, system prompts, commit rules, judge prompts) uses
    `textCommit: "blur"`: sent when the person leaves the field, the page or
    the window — never mid-sentence, and never one harness re-provisioning
    per typing pause. Secrets (`secretKeys`) are never written to the local
    outbox.
  - **Absolute values plus the base revision.** The page sends the whole value
    with `expectedRevision`, never "toggle". A retry is always safe: if the
    lost request had been applied, the retry meets a conflict, re-reads and
    finds its own value.
  - **Conflicts merge by field.** Three-way (last confirmed / mine / server):
    untouched fields take the server's value, mine stay. The same short value
    changed on two devices keeps the newest edit (mine); the same long text
    (`longText` keys) — and any value both sides changed when an old change is
    replayed after a reload — is never resolved silently:
    `SettingsConflictNote` asks which one to keep.
  - **Nothing is lost.** An unconfirmed change lives in a local outbox keyed
    by Space + account and record id; a reload, closed window or crash replays
    it through the same merge. It is only ever sent in the Space/account it was
    made in. Closing Settings with a change still unconfirmed leaves a notice
    until it is.
  - **Failures.** Transient (no answer, 5xx, 429, timeout, signed out): kept and
    retried with backoff (1 s → 30 s) and at once when the network or socket
    returns — shown as waiting, not as an error. Permanent (403, 400, 404, 413,
    422): the rejected fields go back to the confirmed value and the reason shows
    beside the row. A draft `validate` rejects never leaves the device; the page
    says what to fix.
  - **What the person sees (Variant C).** The page header carries one quiet
    status line (`AutosaveStatus`: Saving… / ✓ Saved · Undo / No connection ·
    will save… / Not saved) — silent until the first change of a visit — and
    `Row` shows a mark left of the control that was just changed (✓ fades after
    1.6 s; a refusal stays with its reason). The mark is a `data-save-mark`
    attribute the row's CSS draws, never a child element: phone rules key on
    a lone `.switch:only-child`. Undo restores exactly the fields of
    the last save for a few seconds; it replaces Discard. A settings page shown
    outside the Settings window (the project settings dialog's package pages,
    a package's own page) puts the same `AutosaveStatus` in a place that keeps
    its height while silent (a footer, or a reserved line), so the first save
    never moves controls, and calls `useSettingsSurface(selector, active)`
    from `settings/parts`: the visit starts quiet, closing keeps an unconfirmed
    change in view, and the row touched inside `selector` gets its mark.
  - **How a page binds.** Settings in the synced account blob (UiSettings,
    product settings, `host.preferences`) need nothing: settingsSync reports
    into the same status. A store-backed record uses
    `useSettingsDocument(spec)` from `settings/parts` (`defineSettingsDocument`
    at module level so a reload replays its outbox at boot): `load()` and
    `save(value, expectedRevision)` against a route that returns a revision and
    answers a stale one with a `conflict` code / 409; optional `validate`,
    `longText`, `labels`, `typingDelayMs`, `textCommit`, `secretKeys`,
    `rereadOnOpen`. Bind text with `doc.text(key)` (or
    `hold`/`release` for custom inputs) so a remote change never moves text
    under the cursor. `SaveBar` and `SaveStatus` no longer exist;
    do not build page-local drafts, busy flags or optimistic reverts.
  - **One record per item.** A list whose items each own a record (a phone's
    access, a judge, a Google account, an MCP server's switch, a limit-window
    plan) builds its spec in a function keyed by the item id
    (`<package>.<record>.<id>`). Open it only where its controls render, or
    seed it with `applyRemote` from the list already loaded: never one GET
    per row. Such an outbox replays when its page opens, not at boot.
  - **Records that must not show stale.** `rereadOnOpen: true` reads the record
    again each time an editor opens it (a newer revision merges like a remote
    change). Use it for who may act or see: approval defaults, the sharing
    policy, Browser auto-approve, a phone's access, "agents may use the
    service" policies. A page that learns of a change by event calls
    `doc.refresh()`.
  - **Authority is agreed at send time.** A change that hands out more
    authority and has a confirmation (making Full access a default, a judge
    that acts as the person) asks inside `save()`, once per page load: the
    click may ask first and pass the agreement on, but a change replayed after
    a reload finds none and asks again. Declined, `save` throws a 400 with the
    reason, so it never leaves the device.
  - **A write with an effect beyond its record is idempotent.** When the
    server stores the record and then applies it elsewhere (Polyth Link pushes
    a phone's grants to the Link host), the same value sent again is not a
    conflict: nothing is written and the effect is applied again. Otherwise
    the autosave retry after a partial failure meets a conflict, re-reads its
    own value and reads as saved while the effect never happened.
- **Empty / error / loading.** `EmptyState({ title, body?, icon?, action?,
  compact? })` — `compact` inside a Section, the panel only when the page has
  nothing else; put the primary "Add …" action in it. `busy` for loading.
  `ErrorState({ error, onRetry? })` for failed loads: it extracts a human
  sentence from Polyth error JSON (`settingsErrorText`), offers "Try again",
  and keeps raw text behind a `Fold`. Never print serialized
  error objects.
- **Search.** Every row that a user may look for carries
  `data-settings-item` and a registered item (`registerItems`) with
  `keywords` for synonyms (e.g. secret/password/token).

**Shell (host-owned, `SettingsView.tsx`).** The host owns the groups
Workspace / Agents / Code / Integrations / Customize / System and places only
its own pages (`HOST_PAGE_PLACEMENT`, `HOST_PAGE_ICONS`). A package's page says
where it goes on `host.settings.registerPage`: `group` (`Engineering` is the
older name of Code; an unknown group lands in Customize), `order` within the
group (the host's own pages hold multiples of 10; a page without one comes
after the ordered pages, by label) and `icon`. The host never names a package
there, so removing one leaves nothing behind.

The nav has two lists behind one tab strip (`Tabs`, under the search field;
`settings/navTabs.ts`):

- **Main** holds the host's pages and the package pages registered with
  `primary: true`. It is the product's own settings and must stay short: the
  number of `primary` pages is budgeted in
  `apps/web/test/settingsNavTabs.test.ts`, and an installed (managed) package
  cannot claim it. The tab names its first group, so that group has no caption.
- **Packages** holds every other package page under its declared group, led by
  the host's package library (the `packages` page, shown there as "All
  packages"). A new package's settings always arrive here.

The shown tab is derived from the open page (`settingsNavTabFor`): a page
opened from search or a deep link brings its tab forward, and switching tabs
opens the page last seen in that list, so the pane never shows a page its list
lacks. Search covers both lists and hides the strip while a query is typed.
With nothing to show in one of the lists (a joined Space, for example) there
is no strip and the nav is one plain list.

Two host rows are **combined rows**: Tools (what agents can call) and Access
(ways into this server), `HOST_CONTAINERS` in `SettingsView.tsx`. A page joins
one with `partOf: "tools" | "access"` on `registerPage`; the host's own
Command line page is part of Access. A combined row is one nav row in Main that
opens into a sub-row per page (`.settings-nav-parent`, `.settings-nav-child`).
On a desktop it opens the page last seen under it and stays open while one of
its pages is on screen; on a phone a tap opens and closes it in the list. The
pages are never a tab strip: a page may have `SettingsTabs` of its own, and two
strips stacked read as tabs inside tabs (rejected 2026-12-17). Each page keeps
its id and its own title: deep links, search items and the last-open page work
as before. A combined row exists while at least two of its pages are listed
(`resolveSettingsContainers`); a page left alone lists as an ordinary page.
`partOf` puts a package's page in Main, so it shares the `primary` budget and
an installed package cannot claim it. Search finds the pages of a combined row
by its name as well.

The nav ends with one switch, *Show advanced*: it keeps the `AdvancedSettings`
group of every page open (see the page contract above). On a desktop it is
pinned under the list as one line, named *Advanced* like the groups it opens;
a list taller than the window scrolls, fades out above it and keeps the row of
the open page in view. On a phone it is the last card of the list.

A package page carries a pin button in the pane head. A pinned page also lists
in Main under "Pinned", in pin order. Pins are stored per account in this
browser (`polyth.settings.pinnedPages`), like the last open page, and are not
synced.

Until the first package
boot settles (`whenPackagesSettled`) the nav shows a skeleton instead of a
partial list. Search matches page titles, `SETTINGS_PAGE_KEYWORDS` page
synonyms (`settings/registry.ts`) and registered items, and groups results
under their page (capped). An item hit focuses and flashes its row; when the
row is not rendered (it sits behind one of the page's own tabs or a closed
`DisclosureRow`), the hit is handed to the page as its `settingsTarget` so the
page can reveal it (a `Fold` opens itself), and the routed-target effect then
scrolls to it. Mod+K or `/` focuses the settings search while
Settings is open; Escape clears a non-empty search, then goes back to the nav
on phone, then closes. The header keeps a fixed slot for the package tour
`?`, so the close button never moves. The `?` appears exactly when the
page's package registers an onboarding tour (`settingsPageToPackageId` +
`getPackageOnboarding`); a page without a tour shows no help button. A
workspace package registers its own tour from its web entry with
`host.onboarding.registerTour` (disposed with the package); only framework
pages and external managed packages keep host-registered tours in
`apps/web/src/packages/onboarding/builtinTours.ts`. Pages
do not render their own help buttons. A built-in tour step may carry a
web-local `link: { settingsPage, label }` (`apps/web/src/packages/onboarding/types.ts`);
the overlay renders it as a button that completes the tour and calls
`openSettingsPage`. The Providers & Models tour opens on such a step, pointing
new accounts at Harnesses (installing more harnesses is optional).

**Package guides over the shell** (`apps/web/src/guideSpotlight.ts`,
`GuideSpotlight.tsx`, `GuideBadges.tsx`, all mounted by `App.tsx`). Three
optional `host.onboarding` primitives a package feature-detects:
`openTour(packageId, { onClose })` opens a registered tour as an
announcement (mode `news`: kicker *What's new*, no skip-all row, no
package-seen flag; `onClose(reason, step)` lets the package keep its own
record — `dismiss` means show it again later). It refuses while another tour,
spotlight or any overlay other than Settings is open; outside Settings the
overlay is mounted by `App.tsx`, inside by `SettingsView`. A tour step with
`spotlight` steps (`PackageOnboardingSpotlightStep`) gets a **Show me** button
that closes the tour (`show`) and runs `spotlight(steps)`: the interface tour's
spotlight, hand-drawn arrow and caption card (shared `ShellIntroTour.css`
classes), owning the store overlay `"onboarding"` like the tour does. A
package may also call `spotlight(steps, { onClose })` itself (`onClose(reason,
step)`: `done` after the last step, `skip` for Skip, Esc or another overlay
taking over); a step with no visible anchor is a centred card, which serves as
an opener like the interface tour's first card. `guideLink(id, open)` makes
`[label](polyth://guide/<id>)` in any rendered Markdown (an agent's message, a
report) a pill button that calls `open` (`GuideLinkChip` in
`markdown/render.tsx`, ids `name` or `scope/name`, `[a-z0-9._-]`); an id no
enabled package registered stays plain text, never a raw link.
`badge({ id, anchors, title, onSeen })` pins a "New" mark to the first visible
anchor: a dot on a narrow control, a *New* tag on a wide one (≥ 96 px); it is
decorative (`aria-hidden`, What's new carries the same news) and a click inside
the anchor counts as meeting it. Anchors should be `[data-guide="…"]` hooks:
the shell's launchers carry `data-guide="capability:<id>"` on the top rail,
the right strip and navigator rows; keep them when restyling. Start
(`packages/start`) is the first user: it announces package news from
`PACKAGE_GUIDES`.

Two more primitives let a guide lead to a control that is not on screen.
`guidePlace(id, open)` registers a place (`agents/plan`); a spotlight step with
`place` opens it before its anchor is looked for, and the guide keeps the
overlay when the place itself replaced the page (`openPage` clears overlays). A
place nobody registered is skipped: the step then falls back to a centred card.
The shell's own places are `apps/web/src/guidePlaces.ts` (`chat/composer`,
`composer/compact`, `composer/full`). `device()` says `phone` or `desktop`, so a
package can leave out news about a control this screen does not have.

An announcement card may carry `icon` (a name from
`apps/web/src/components/tourIcons.ts`, the glyph the control itself wears) and
`where` (one line saying where the feature lives, beside that glyph). Its
drawing is `media: { kind: "pattern", pattern }` with a name from
`TOUR_ART_NAMES`; `tourArt.tsx` loads with the first card that needs one, and a
package that opens What's new by itself calls `loadDrawings()` first and waits
for it (right after a launch that file queues behind everything else). Every
drawing is a 460 × 168 view crossed by one thread that enters and leaves at
y = 84, so consecutive cards read as one line; the accent marks only what is
new, and drawings carry no words. An unknown drawing or glyph is left out.

The bottom of a guide card on a phone (`guideCardLayout.test.ts`). A tour is a
bottom sheet there, so its footer ends above `--safe-bottom`; the floating cards
(interface tour, **Show me**) carry no such gap inside, `placeIntroCard` keeps
the whole card in the safe area instead. Footer rows share the text's side
padding. Under a finger the buttons take the normal size: `size="sm"` would grow
to a tap's height and stay narrow. On a short screen the picture gives up its
height first, and the text scrolls only once the picture is gone. Quiet marks
(waiting steps, plain lines of a drawing) draw from `--tour-mark`; a hairline
token is transparent without borders.

**Chat settings** (`settings/ChatSettingsPage.tsx`, model in
`chatSettingsModel.ts`) read as a summary beside a live preview. *Level of
detail* (Minimal / Balanced / Detailed) writes the look preferences together:
step grouping and style, thinking, how each role's buttons reveal, and whether
the prompt rail shows. It is derived from those preferences and never stored, so
one hand-edited row reads as *Custom* with a Reset back to Balanced, which is the
install defaults. A level leaves typing and sending alone, and never changes
which buttons exist, where they sit or their order. Below it, three groups of
`DisclosureRow`s (Conversation, Typing and sending, Buttons and bars) and the
page's *Advanced* group; `CHAT_ROW_ITEMS` and `CHAT_ADVANCED_ITEMS` say which row owns
each `chat.*` item, and a test holds that to the search registry. A registered
label is the name the page shows, so search finds what the person reads.
The *Width* row picks the shared conversation measure: Normal (768px), Wide
(1180px) or Ultra wide (1600px, a centred column on a 2560 or 3440 px screen
and a full-width column when the window is narrower). The conversation frame
reserves the floating launcher strip's lane on the inline end, so the timeline,
composer, above-composer status and header keep the same right edge in every
width mode.

The preview (`ChatSettingsPreview.tsx`) is a sample conversation drawn from the
same preferences, with the looks copied from "Activity block looks" and the
composer status styles. It is not the real Timeline, so a new look needs its
sample here too. While a row is open everything but the part it changes dims; a
click on a part opens its row, as a pointer shortcut (`aria-hidden`, no focus
stop), since every setting is reachable from its row. A setting with no look of
its own shows its value as a note in the sample composer. While *While the agent
is working* is open the sample is in that state: a written message, the running
Send and its menu, in the chosen order. The device choice
follows the setting being changed: a phone-only title shows the phone. The layout
follows the pane through a container query, not the viewport: from 760px the
preview sits beside the rows and sticks; narrower it leads the page, and while a
row is open it sticks above the page showing only the part in play, beside any
context it needs. Opening a row holds its head in place while the rows around it
change height, then, once it has grown, brings the whole row into view.

The button editor (`MessageActionsEditor.tsx`) places a role's buttons in three
lanes (bar, the More menu, hidden), which are views of one ordered list
(`placeMessageAction`), so a hidden button keeps its slot. A mouse drags a chip
from anywhere on it; a finger drags only by its grip, so a swipe on the chip still
scrolls; arrows reorder and change lane from the keyboard; a click or Enter opens
the chip's menu, which says what the button does and moves it without a drag. A
bar-only package button has no menu lane.

**Users and account settings.** There is no separate Access page. Settings →
Users opens on the signed-in person's account card, then *People* (one grouped
list; the server owner opens anyone else's `UserDetail`), Sharing and, for the
owner, *Sign-in providers* (GitHub/Bitbucket setup, HTTPS only). The account
card opens `AccountDetail`: profile (name, login, account ID), sign-in
(password change and passkeys in dialogs), linked GitHub/Bitbucket accounts,
the browsers signed in to the account, and sign-out. Elevated actions run
through `useOwnerReauth`, which asks for the password only when the server
answers `reauth-required`. The account menu and `?settings=users/account`
open that view directly (`OWN_ACCOUNT_TARGET`). Polyth Link's *This computer*
card shows the host status, the address this browser uses and whether
sign-in is required, above the paired phones.

A signed-in row is labelled from the sign-in request's user agent
(`clientUserAgent.ts` reads it; the server stores it, up to 200 characters):
a browser name and system, or the shell token an app appends to the same
agent — `PolythDesktop/<version>`, `PolythDesktop-Workstation/<version>`
(desktop app, `userAgent.ts`) or `PolythMobile` (phone app, Capacitor
`appendUserAgent`). That token is the only such signal: a phone app and phone
Safari ship the same WebKit agent, and an Electron window otherwise reports a
plain Chrome agent, which is why the app would read as "Chrome on macOS". The
longer label bound exists for the same reason — a phone's agent alone already
passes 120 characters, so a tighter cut would drop the token. Both tokens are
client claims: render them, never authorize on them. A row that arrived before
this logged-in shell keeps its browser-or-system label, and a browser stays
version-less because the agent is its own.

Harness-specific sections contribute to `settings.harness.detail` with
`harnessId`, `sectionId`, and `label` metadata. Their `order` controls navigation;
`handlesPendingChanges: true` identifies the section that reviews and applies
pending configuration, and `replaces: [sectionId…]` on a harness's own section
hides those shared (`harnessId: "*"`) sections for that harness — OpenCode's
native Providers & Models replaces the shared Models section. Harnesses renders
these contributions (each receives `{ harnessId, sectionId, snapshot,
projectId, update, updateRun, onUpdate, canManage }`) and derives its capability
matrix from cheap `HarnessSnapshot` metadata. Native discovery runs for the
selected harness detail and, on the list, only as the readiness check for
enabled harnesses whose probe answered `unknown`
([readiness in Settings](../architecture/multi-harness.md#harness-readiness-in-settings)).

Harnesses list layout: the summary card names who new conversations use (the
person's usable *My default* first, then Auto), *My default* sits between it and
the list, and the list is one card of rows that share subgrid columns (drag ·
identity · hover reorder · action · switch · chevron), so switches and actions
align whatever a row offers. The list (`listedHarnesses`) leaves out an extra
account (`<family>-<account>`) that is switched off, Relay-only included: it is
turned back on with **In picker** under its family's Accounts, and the summary
counts only listed rows. A list save still sends each left-out row unchanged
(`listPreferences`), because the server resets a harness the save omits. The
family's default harness, its Relay and ordinary harnesses stay listed when
off, and so does an off account whose family's default harness the caller
cannot see (there is no Accounts page to open). Logo tiles take a Space's harness color
(`harnessTint` → `--pkg-harness-color`, `data-tinted`) and resolve the logo
from `identity.defaultName` when the Space retitled the harness; the detail's
Overview holds the Appearance section. A row's meta line is status · route ·
version (`0.85.1 → 1.2.0` when a release is newer); its action is the setup
step, else an owner's Update. On touch, and in any container under 560px where
no column is free for hover arrows, reordering is an explicit **Reorder** mode
that swaps the arrows in for the switch. Under 560px a row also becomes two
lines (status alone on the first meta line, the update target moves into the
button), and the detail hero puts its next step full-width under the title with
the small tools (re-sign-in as a key, Check again) in the top corner. The
section tab strip scrolls sideways and fades only the edge that hides more
tabs. The Accounts tab groups *Your*, *Shared* and *Other people's* accounts;
each row keeps sign-in and Access visible and moves Rename/Remove into a ⋯ menu.

The shared **Models** section (models package, `HarnessModels.tsx`) lists the
harness's catalog by provider with a switch per provider and per model. A
provider switch is a bulk change, not a lock: off turns all of the provider's
models off (also ones it adds later), on turns them all on, and either way its
single-model choices start over. Model switches stay live under a provider that
is off, so a person can switch a large provider off, search, and turn back on
only the models they use; the provider's count shows how many are on. It edits
this account's `ModelPrefs.hiddenProviders` (`harness::provider`, the providers
that are off), `hiddenModels` (`harness::provider/model`, turned off inside a
provider that is on) and `shownModels` (turned on inside a provider that is
off), synced like favorites. The parser drops a single-model choice that agrees
with its provider's switch, and when every model of a provider ends up against
the switch, the choices fold into the switch (`setModelsHidden` with the
harness catalog). The model picker leaves hidden entries out of its list and
search (cross-harness search too) except the route's current selection, and
says so when everything, or every search match, is hidden. It is presentation
only: routes, presets and running conversations keep working with a hidden
model.

OpenCode's native **Providers & Models** page (`ModelsPage.tsx`) is the other
half of the same filter, and it is account-owned in exactly the same way. Its
provider and per-model switches edit this account's `modelVisibility` section
(`disabledProviders`, `disabledModels` as `providerID/modelID`, and the
`addedProviders` rows the person added), which travels in the same
server-persisted client-settings blob as `ModelPrefs` — so the list follows the
account onto every client and a second person on the same server keeps their
own. The server filters `/api/models`, `/api/providers`,
`/api/opencode/providers` and the picker-facing runtime catalog and harness
snapshot catalogs (OpenCode rows only — another harness may reuse an id such as
`cursor`) by the **requesting** account, and a change is echoed
to that account's other clients over `client-settings/changed`; the page
re-derives its switches from the inbound snapshot, so an open page converges
without a reload. The section is server-owned: a client's blob write never
changes it (`patchSection` is the only writer). `data/model-visibility.json` is
NOT the account list — it is the host-global physical mirror written into
`opencode.json` (`disabled_providers` + `provider.<id>.blacklist`), which
OpenCode reads as one config per host. Only a provider or model **every** known
account disabled is written there, so one person's hide can never physically
remove another person's provider. The same file is the migration seed for
accounts that predate the section, so existing host-global curation carries over
into each account's list on first read.

For OpenCode this page is the **only** visibility switch: it replaces the shared
Models section, and the picker ignores any old account-local `ModelPrefs` hides
for harness `opencode` (`hiddenModelMatcher`), so Settings and the picker always
agree. The free auto-picks (`polyth-free`: Balanced, Fastest, Smartest) are a
row on this page too and switch like any provider; that switch stays in
`modelVisibility` and is never written into `opencode.json`
(`applyProviderVisibility` drops `polyth-free`). The page's catalog comes from
the host-global OpenCode authority; a cold engine's first second of empty
answers is a readiness wait, not an empty catalog
([multi-harness](../architecture/multi-harness.md#opencode-free-auto-picks)).

### Credential Vault page (`secure-safe` settings page)

`packages/secure-safe/widgets`: `CredentialVaultPage` (the lists and moving) and
`CredentialForm` (the one form for adding and editing). Stores, routes and who
may do what: [personal credentials](../architecture/spaces-and-tenancy.md#144-stage-3--personal-connected-accounts-implemented).

- **Two lists, by who can use the key**: the person's own, then the Space's,
  each with its count. A row shows the name, the short name agents call and the
  purpose; the approval level only when it is not the default (`full`). A Space
  key says so when the person's own one of the same short name is used instead.
  Search appears from 8 entries.
- **The row is the edit control.** Its form leads with "Who can use it": a
  changed choice moves the key on Save, together with the other edits, and the
  line under it says what that costs. The form keeps its Save, because a secret
  value and a wider access are not autosaved. Delete is in the form. Someone who
  does not manage the Space's keys reads that list and opens none of it.
- **Moving several.** The section's action (`aria-pressed`) turns its rows into
  checkboxes; a bar at the bottom edge holds select all, Cancel and the action
  with its count, and one confirmation says what changes. What cannot move stays
  picked with the reason on its row. Moving is offered only on `canMove`.
- **A value too short to hide reliably** is saved like any other; only a blank
  one is refused. Its row advises a longer one (`valueTooShort`, listed only to
  those who can replace it), and so does its field until something is typed
  there. The advice blocks nothing and shows neither the value nor its length.

### Skills page (`skills` settings page)

`packages/commands/widgets`. Two tabs that stay mounted behind an open skill, so
its Back returns to the same search, filter and scroll position (`SkillsPage`).
Search targets are `skills.catalog` (Library) and `skills.browse` (Catalog). The
catalog is requested only when its tab opens, because it reads repositories.

**Library** answers "what do I have, and where does it work". A row of harness
chips with faceted counts filters it, so every added harness is visible without
opening anything. Groups are *In every harness* (Polyth's copies, with an
invitation to the catalog when empty), *Only in some harnesses*, and *Built into
your harnesses*, collapsed because it is the least likely reason to come here.
"Use in all harnesses" appears for the hovered or focused row, always on touch, and
leaves narrow lists to the skill's own page.

**Catalog** leads with search, focused on opening where there is a real pointer
(↑↓ walk the rows; Esc clears; `/` stays with Settings' own search). Source
tiles show their count and stars, and while searching, how many matches each holds.
Choosing one filters in place and opens its masthead rather than a second page. A
source's shelves are chips up to seven, and a `Select` past that. *Start here* shows
only on the calm, unfiltered list. A row installs in one click to the open project;
anything a person must weigh first (invisible characters, a taken name) opens the
review page instead.

**A skill's page** takes the page over, Esc steps back out of it rather than
closing Settings, and Back returns focus to the row it came from. A catalog skill opens on its instructions,
since it is being read before use; a library skill opens on *Harnesses*, since that
is what only this page can answer. Facts are plain type, not pills. Every harness
row states how the skill reaches it: *Native skill*, *Read when needed*, or the
harness's own copy, and harnesses without it collapse to one line. Switches appear
only where Polyth can truly act; a harness that loads its own skills says *Always
on*.

**In the file editor** a skill's file carries its skill (`SkillFileControl`, slot
`files.file.actions`). The toolbar says where it works (*Install skill*, *In this
project*, *In 3 projects*, *In all projects*), and the list behind it is the
projects themselves: a click installs the skill there or takes it back, and *All
projects* stands for every one, later ones included. *Update* appears while an
installed copy is older than the file. A row that would lose something (another
skill of that name, a copy changed in Polyth) asks first, and unsaved edits are
saved before the file is judged. A skill that cannot be installed yet shows the
reason in place of the list; a person who may not change it, the same. *Skill
settings* opens the skill's page here: `openSettingsPage("skills", { itemId:
"skills.catalog", input: <skill name> })`.

A managed skill's *Harnesses* tab opens with its reach: a `Seg` of *All
harnesses / Only chosen / Nowhere* with one sentence on what that means for
harnesses added later. Below it, accounts of one harness are one group: a family
row (name, account count, its own mode) with each account indented under it.
Every row that Polyth can deliver to has a mode `Select` (*Off / When needed /
Always*; *Always* names its cost as an estimated token count and is absent for a
skill that blocks tools), with the delivery or cost on a second meta line. An
account whose own rule differs from its family says so with a *Reset* text
button. A row that is off for Polyth but still loads the harness's own copy says
so instead of a bare *Off*. *Nowhere* keeps every row visible but disabled, and
a closing line counts where the skill works and says changes apply to new chats
(`ReachPanel`, `.skills-reach`, `.skills-harnesses.is-reach`). The page says what installing does and does not do, and warns only for
invisible characters.

Source pictures come through the server as checked data URLs, never from the
client, and a source without one shows the page glyph, never initials. Tiles and
cards use `--surface-overlay`, because `--elevated` is white on a white canvas. The
page's grids need a `minmax(0, 1fr)` track: a strip that scrolls sideways otherwise
widens the whole page on a phone.

### Package library surface (`packages` settings page)

The host's `packages` settings page is one surface for built-in packages and
the packages a person adds. The plugins package contributes the added-package
library through `settings.packages.content`; disabling that package removes
it while the built-in controls stay. The legacy `plugins` page is hidden from
navigation and redirects to `packages`.

**One find state for the page** (`settings/PackagesPage.tsx`, model in
`settings/packageManagement.ts`). A sticky toolbar — search, a status `Seg`
(All / On / Off; core packages count as on) and a category `Select`
(`searchable={false}`, end-aligned) — filters everything on the page. Search
is multi-word (every word must match id, name, description or category) and
marks matches. Counts are faceted and include contributions. Once rows scroll
under it the toolbar lifts with `--shadow-sm`. There is one "No packages
match" state, shown only when neither the page nor a contribution has a match.

**Contributions** receive `PackagesPageSlotContext` (`@polyth/web-sdk`):
`packagesQuery`, `packagesStatus`, `packagesCategory`,
`reportPackageMatches(owner, { all, enabled, disabled })` and
`setPackageDetailOpen(owner, open)`. A contribution lists its own packages
under that find state (it never adds a second search), reports its matches
for every status choice so the counts and the empty state stay honest, and
may take the page over for a detail view: while one is open the host hides
its blurb, toolbar and lists, scrolls to the top and restores the list
position when the detail closes. Packages without a host category do not
match while a category is chosen.

**Built-in lists** are `ItemList`s. The untouched page lists "Optional
packages" (with "N of M on" and a Select action) by purpose, one titled list per
category (`packagesByPurpose`); the app's own plumbing (System, Other) and "Core
packages" wait in *Advanced*. Any search or filter lists its plain matches, and
a bulk choice shows every list it can reach. A row is the package glyph, name and
description, its tour as a `?` icon button, then the switch — or a lock note
for core packages — and a chevron when the package has its own visible
settings page (the row opens it). The switch applies one change immediately:
the row shows the target state with a spinner, a refusal restores the
confirmed state and keeps the reason in the row, success is announced in a
polite live region, and the list is re-read once changes settle.
**Select** enters selection mode (core rows are not selectable): a centred,
floating bar on the raised step offers select-all-shown and Enable N /
Disable N, which send only the packages whose state differs, one request at a
time.

**Added packages** (`packages/plugins/widgets`) follow the same row grammar:
mark, name, version and at most one state badge (Needs review, Error, Update,
Loading), then the switch — or "Review & enable" while required access waits
for approval — and a chevron; the row opens the package's detail. Rows are
alphabetical. With no packages the section shows one invite that is also a
drop target; a ZIP dropped anywhere on the library opens the installer with
it.

- **Adding a package is a dialog** with two tabs, From a file (drop or pick a
  ZIP) and From a link (an archive URL or a supported forge repository; GitHub
  links show the repository/ref and CLI/SSH access, other forges the resolved
  archive URL; fork and auto-update options). The panel keeps one height so
  switching tabs never resizes the dialog. Install stays disabled until the
  shared source contract accepts the value; submissions are blocked while one
  is in flight and a failure keeps the file or link for a retry. A new
  package opens straight onto its detail — its permissions when it needs a
  review.
- **The detail replaces the page** (Back, not a modal): a hero with the mark,
  name and version, status badge and runtime, the one primary control (the
  switch, an update, or "Review & enable") and an overflow menu (reload, check
  for updates or upload a new version, roll back, uninstall). Tabs: Overview
  (description and summary, the screenshot gallery, a facts list grouped as
  adds / access / runtime plus tags and source, the trust note, and a danger
  section to uninstall), Permissions (a review card with the one primary
  action of the view while access waits for approval, access in plain
  language with its constraints, then what is already approved), Updates
  (source, latest version and checks, automatic updates, fork integration,
  rollback), Contributions (grouped by the shared classifier labels, with the
  titles the manifest declared) and Logs.
- **Feedback is in place**: badges, switches and section text change; outcomes
  are announced politely; errors stay inline (`ErrorState`). The library
  shows no toast of its own.
- **Author imagery is host-served.** Declared screenshots render as a 16:10
  framed stage with a thumbnail rail in the Overview and an uncropped viewer
  (a `Dialog` portaled to the body, scoped by its own class). A package
  without a glyph uses the shared package mark.
- **Taxonomy and labels are derived, not declared.** Classifier labels and
  their order come from `@polyth/package-sdk/classify`; registry contribution
  kinds map onto those classifiers in `pluginTaxonomy.ts` (a test keeps the
  map in step with `managedRegistry.ts`); every capability has a
  plain-language label in every locale.

### 4.6 Web reducers (`host.reducers.register`)

Client-side reducers that run whenever an event of a matching `eventType`
arrives, in addition to the shell's built-in `reduce.ts` derivation. The
reducer must be pure and must not append events (it derives UI state only).
The type must be `domain/past-tense`. Currently no in-tree package uses this
seam — the built-in reducers in `reduce.ts` are the model to follow; keep the
reducer DOM-free so it can be unit-tested with `node:test`.

### 4.7 Workspace layout, package lifecycle, and project context

A Project is a stable container. Packages are independently enabled, activated,
and disposed. Several packages may contribute to one Project at the same time.

**Purpose-specific chats.** A profile may declare `sessionPurpose` to own a
separate conversation lane. Session creation persists the corresponding optional
`purpose`; absent purpose means ordinary chat. Only a purpose some package
actually declares names a lane: a marker purpose (the workflow package's
`workflow`) is session metadata and stays in the nearest ancestor's lane — an
ordinary chat when the session has no package ancestor — instead of disappearing
from every list. The host owns routing, remembered
sessions, list filtering and draft separation. Server packages may register
per-turn instructions through `SESSION_PURPOSES` during `onEnable` and dispose
the registration during `onDisable`. Instructions travel through canonical
user-message context before delivery, rather than synthetic initialization turns.
While a purpose lane is active the phone navigator names it in a Chat/lane
switch above the list, because the header's lane switch is hidden on a phone and
opening a lane's chat moves the phone into that lane; without it every other
project expanded onto nothing.
See [Playground](playground.md) for the artifact and legacy-session behavior.

**A purpose is package-owned for the session's whole life.** Disabling or
uninstalling a package removes its profile, so its lane purpose leaves the set of
available purposes. Such a chat must then belong to *no* listed lane — never fall
back into Conversation, which would surface a package's chats as ordinary chats
the moment its package is turned off. `sessionsInLane` enforces this; opening an
orphaned chat still works through `laneProfileFor`. The host also remembers each
purpose's owner package (`ownerOfSessionPurpose` / `sessionPurposesOfPackage` in
`workbench/profiles.ts`), stamped by the activation scope and cached per device,
so attribution survives the package being off and a page reload.

**Disabling a package that owns chats.** Before turning such a package off, the
Packages settings page counts its lane chats (roots and every delegated
descendant, resolved by the same lane rule) and asks: clean up (permanently
delete them and their history) or hide (archive them, restorable). Cancel leaves
the package enabled. A package with no chats of its own disables with no prompt.
The flow is generic — it never names a package — and lives in
`apps/web/src/packages/packageSessions.ts`, pinned by
`apps/web/test/packageSessionCleanup.test.ts`.

**Identity.** The owner package id (manifest / server descriptor, e.g.
`dictation`) controls lifecycle and ownership. Semantic contribution ids
(settings route `voice`, capability `voice`, widget group `voice`) are
caller-defined routing/grouping names. Aliases such as `dictation → voice`
affect enablement lookup (`isPackageEnabled("voice")`) — they do not rename
user-facing routes. Do not namespace every semantic id as `packageId:id`.

**Package web lifecycle.**

```
manifest discovered (metadata only)
  → server says enabled
  → CSS attached for this activation
  → module loaded
  → activation scope created
  → factory / installer
  → contributions live
  → disable
  → package cleanup + scope disposal + that activation's styles removed
```

Disabled packages do not import modules, run factories/installers, attach CSS,
or register contributions. Dynamic `import()` is treated as activation-like
and is not used for disabled packages. Failed activations are isolated and
retryable on a later enable/reconcile; they leave no partial CSS or
registrations.

**Collision.** Cross-owner replacement throws. Same-owner replacement is
allowed and identity-safe (a stale unregister cannot delete the new
registration). Reducers compose per event type and are not exclusive.

**Widget layout** is project-scoped presentation state. The local record
(`polyth.widgetLayout.<projectId>`) is the synchronous cache and is mirrored
to the server through `/api/projects/:id/settings` plus the project-presentation
WS frame. Open pane/tab state and Files/Git/Terminal selection remain local to
the device. Missing storage seeds
`createDefaultWidgetLayout()` from the live catalog; existing storage is
preserved. A widget that acts on the agent's turn declares `agentOnly`; slot
hosts drop it when their context says `agentless` (people-only composers).
`defaultVisible` (and `DEFAULT_VISIBLE` / `requiredVisible`) applies
when a widget is **first seen** by `ensureWidgets` / parse — including when a
package activates after the workspace already hydrated. Existing known widget
visibility is never reset. Recommendations never hide unrelated widgets.
Explicit **Reset workspace** in Customize is the destructive path.

Disabling a package unregisters live UI. Persisted layout placements remain
until the user edits them. Package-owned server data and local preferences are
not deleted.

**Project context** is a live, composable projection — not a Project Type and
not a persistence bag. Each package owns its functional state and may register
`host.projectContext` snapshots (`null` = not applicable). Core aggregates
them into the existing Context surface and merges `recommendedWidgetIds` into
Widget Library ranking together with `WidgetDefinition.recommended` and core
`RECOMMENDED_WIDGET_IDS`. Setup, when needed, is a non-blocking package-owned
action (settings, surface, or dialog). Opening a folder still goes straight to
a usable workspace and composer. The Git package is the in-tree example: it
projects the cached branch for the active project and recommends `git.recent`
without classifying the Project.

Opening a folder adds or activates the Project and focuses the composer; there
is no classification question.

**Sidebar project presentations.** Tree mode nests sessions under expandable
projects. A fresh install starts in Tree (`SIDEBAR_VIEW_MODE_DEFAULT`,
`sidebarPrefs.ts`), and a shell whose rail would have no icon to show — a
registry with no project, or only the lone Personal project — presents the
tree whatever was saved, so the left edge is never an empty strip; the layout
menu then leaves out the Project rail choice until a project exists. Clicking a
project in the phone navigator, compact drawer (tree or rail), or a
collapsed Project rail only toggles its sessions; it never activates the
project, changes the current session, or closes the navigator. In the wide
expanded Project rail and the wide desktop tree one click on a project (its
icon or its header row) enters it at once, so the main area and the active
mark follow the click: from the New chat page it opens New chat in that
project, and from another project's chat it opens that project's latest
top-level chat (`latestProjectSession`, `Sidebar.tsx`; New chat when it has
none). A project with no chats yet therefore opens on its own New chat page,
with its files and panes, in one click. Inside the project already, the rail
click does nothing and never collapses the sessions column, while the tree
click opens and closes that project's list (entering a project opens its
list). A double-click's second click does not act again. The rail's
browsed project is local presentation state, independent of the active
workspace; only the compact drawer rail and a collapsed rail's peek browse
without entering. Opening a session or using an explicit project action still
navigates normally.
The tree marks the active project the way the rail lights its icon: while no
chat row inside it is lit (its New chat page, or its list closed), the
project's row wears the current chat row's selection, the base plate
(`--surface-overlay-strong`, `styles.css`), Fluent's plate and accent pill, a
look's `--look-select` plate, Paper's start bar.
Once one of its chats is current, that chat row is the only mark, since two
identical plates would leave the current chat ambiguous. The selectors are
scoped to `.project-tree-node`, so the rail's focused-project header (the same
card) stays unlit.
Phone project headers are one vertically centred line: the name truncates and
the status pills keep their own width beside it, expanded or collapsed, so the
name never moves. Pills run most urgent first (running, waiting, failed,
paused, finished); when a narrow phone cannot fit them all, the name keeps a
readable stub and the pills that do not fit drop whole from the end (the
group's label still lists every count). An expanded project with nothing to
list says "No sessions".
A project header opens and closes on the whole line: its open button's plate
(`.mobile-nav-project-main::before`) spans the header from the mark to ⋯ and
the mark lets taps through to it, while New chat and ⋯ keep their own press
circles above it. A press lights that plate at once in the row's corner and
fades it on release; the button opts out of the system tap highlight and the
shared button press (the .98 settle and inset washes), which painted only
the button's own box, a patch between the mark and New chat. The plate's
material, edge, corner and reach are `--nav-press*`; an interface style sets
them from its `--look-row-press*`. The
keyboard ring is the same plate.
The phone Navigator is one grid whose two ends mirror (`MobileNavigator.css`,
pinned by `mobileNavigatorLayout.test.ts` at 320–430px, every density and
RTL). Each end has an edge column whose centre stands `--nav-axis` from its
own screen edge (24px on a standard phone): the leading column holds a
session's state mark, a project's mark and search's Back glyph; the trailing
one holds every ⋯ and the toolbar's ×. The leading column is one 18px mark
wide and starts on `--nav-gutter`, the ⋯ glyph's own box edge (the axis less
half a glyph, 15px); a project mark is a 22px tile (`--nav-project-mark`)
centred on it, overhanging evenly. Names, titles, pagination and the empty
text share one start edge 41px in (`--nav-title-start`: gutter + column +
8px), and a title with no marks ends on the same line measured from the
other edge (`--nav-title-end`), so text keeps the same distance from both
edge columns. The thumb aims at the glyph and a phone's rounded edge and
case lip make the last few points hard to press, so the axis sits clear of
the screen's rounded edge while every target still runs out to the edge.
The toolbar's `--nav-bar-axis` is `--nav-axis` unless an interface style
floats the rows in from the edge.
A chat row's ⋯ draws a 28px press circle centred on the axis
(`--nav-dots-wash`), whatever the axis; a project's New chat and ⋯ use the
toolbar tools' 32px circle. A row's trailing marks (isolation, merge,
sharing, an agent's next wake) stand in fixed columns: the last mark is
centred under a project's New chat (`--nav-mark-axis`) and each earlier one
a mark and 8px before it, so a lock or a branch never moves when another
mark joins the row; a running clock ends on that column's edge. The body
runs `--nav-mark-tuck` into the ⋯ control's 44px target. The row grid has
no column gap: the first present mark brings a 12px lead-in from the title,
the next ones 8px each, and in the Pinned group the hidden pin leaves none
behind. A subagent pill, a real control, stays clear of the ⋯ target. Rows
keep a 6px edge for the current row's rounded wash. Small phones (≤360px)
use an 11px content edge, a 20px axis and a 4px edge.
The toolbar is the title and four tools. The title is the active Space's
name on the content edge, at a project name's size and a firmer weight; in
the native app it opens the native server menu (the separate Switch server
tool is gone), and with nothing to choose it is plain text. Spaces are not
chosen there: the list shows every Space's projects as sections (§3.7). The
page never learns a paired server's name; the desktop app's page does, from
the main process, and shows it in a chip only when the server is elsewhere. The tools are search, select, Settings
and close. Add project is a quiet last row of the list (a dashed tile in the
mark column, the label on the name edge), hidden while searching or
selecting. The search field is not on screen until the search tool is
tapped: the pill starts as a glass circle on that tool's press wash and
stretches to full width on the stack curve (`--motion-stack`, the keyboard's
clock) while the title and tools drift back, fade and turn inert; Back and
the field's icon, input and filter fade in once the pill is mostly open, so
nothing shows half-clipped. Its input takes focus inside the tap so iOS
raises the keyboard. Back, Escape and Android Back fold it into the tool
again on the quicker `--motion-surface` (contents first, then the pill,
then the title row returns), clear the query and return focus to the tool —
quietly after a tap, with the ring after a key. The pill is the field, so it
carries focus: an accent edge and the accent ring in the standard styles, the
Look's focus ring over its own material in a Look. Its input draws no ring of
its own (the caret marks where typing goes; a text field matches
`:focus-visible` on every focus), and the bar tools' keyboard ring is their
round wash, not the slot.
Sort and filter is a circle in the field's round end cap, and a choice
away from the default puts a dot on the search tool as well. The field is
the tools' 44px height and ends on the content edge.
A project's New chat and ⋯ are the row's primary controls and are drawn
like the toolbar's tools: a full 44px box each and the toolbar's 20px glyph
(`--icon-lg`, stroke `--nav-action-stroke`), ⋯ on the axis. The cluster is
spaced by visible ink, not by boxes: the three dots span 16 of the glyph's
24 units, so their ink starts about 16.6px from the screen on a 24px axis.
New chat's bubble and the status pills (or the name) then stand one
`--nav-cluster-gap` apart: that edge air, or what two 44px targets need
when it is more (about 19px on a standard phone, 21px on the narrowest).
The toolbar's tools are the bar's primary controls and each keeps a full
44px box (close's runs out to the screen edge). Close's × is centred on the
edge column, over every ⋯ below it; the Settings gear, Select's box and
Search's lens then stand one `--nav-tool-gap` of ink apart, the cluster's
edge air unless the 44px targets need more. The glyphs' ink spans are
recorded on Lucide's 24-unit grid in `MobileNavigator.css`; Select's box
and the lens are not symmetric, so their end-side insets swap in RTL. The
closed search pill and the filter dot follow the lens. Every phone row menu
is the stroked horizontal ellipsis (`MoreIcon`), the session island's menu
trigger included; the desktop sidebar keeps `MoreVerticalIcon`, and the
Agents group draws whichever its host does. Their press wash is a circle
round the glyph and their targets are the full row height. The toolbar's
tools and a project's New chat and ⋯ press as that circle alone: their
square 44px boxes clear the shared button press shadow, whose glyph-blind
frame drew off-centre round New chat (`mobileNavigatorLayout.test.ts`
forces `:active` to hold this). Search's Back
and a row's ⋯ keep a 44px target that runs out to the edge through a
transparent `::after`; press rules set `background-color` only.
Hierarchy is size and weight together: a project name uses the user's
subheading size at 650, its chats the activity-title role at 500, so a chat
title never outranks its project; a subagent count is metadata caliber.
What repeats on every row steps back without leaving: session, project and
agent ⋯ use the quiet ink (`--nav-quiet-ink`, at least 3:1 on every theme)
and identity marks (isolation, merge, sharing) the matching
`--nav-quiet-mark` opacity, while the pin keeps its accent and the current
row's ⋯ is one step firmer. Pinned chats are grouped by their caption
alone: no row tint (it read as a second current row) and no pin glyph inside
the group. Captions (dates, Pinned, the Agents header) share one faint voice;
only the Pinned glyph keeps the accent. A failed row keeps a faint red wash,
quieter than the current row, and subagent titles step down one ink level
from their chat. A picture project mark fills its tile like an app icon;
glyph marks keep the quiet tile. Titles and names carry
`dir="auto"`, so one written in the other script direction truncates at its
own end and keeps its first words. Navigator controls inherit the row's font
only through a zero-specificity reset, so a control's own type role wins.
Slot content inside a project joins the same grid: the Agents group
(`agents` package, pinned by its `hostPhoneAgentNavLayout.test.ts`) puts
its chevron and agent marks in the leading column, its label and agent names
on the title edge, ⋯ in the trailing column (the same circle and target) and
its trailing measure, a long name included, where session marks end, at a
session row's height. Its header is a caption in the
navigator's date-divider style; folded it is one more line of the list, open
it ends one rhythm step (8px) before the project's chats.
Phone session rows mirror the desktop geometry: the open button
(`.mobile-nav-session-main`) is an empty full-row tap surface, and
`.mobile-nav-session-body` paints above it with `pointer-events: none` in three
fixed columns — a leading state mark reserved on every row (running ring,
needs reply/approval, failed, unread dot; empty when idle), the title followed
directly by the subagent disclosure pill (chevron + count, a real button),
then meta: running time and the identity group (`session.list.badges`, then
pin) at the trailing edge beside the menu button. Running outranks unread for
the mark; unread still bolds the title. Active phone sessions use the row
background and title emphasis without a leading accent stripe.
Child rows use a compact tree indent capped at three visual levels so deeper
trees retain readable titles; the thread guide drops from the parent's mark.
The open button's accessible name includes the derived session status. Explicit
Rename focuses the inline field, retains a visible focus ring, and keeps a 16px
minimum input size above the navigator's inherited control font.
The tree's collapse control temporarily shows the collapsed Project rail
while keeping Tree selected; expanding restores the project tree. Choosing Tree
from the sidebar actions also restores it. Collapsing an explicitly selected
Project rail hides only the sessions column while keeping the project icons
visible, then expands back to Project rail. An older collapsed rail without a
saved return mode restores Tree once when expanded. Only the rail's collapse
toggle hides the sessions column; clicking the focused project's icon does not.
A project icon carries corner marks from `projectRailStatus`
(`sessionStatus.ts`, drawn by `sidebar/ProjectRailStatus.tsx`), counting chats
of the project and its nested projects: questions top-start (blue), permission
requests top-end (amber), unread results of finished top-level chats or forks
bottom-end (green; a solid, breathing accent dot there while chats only work). One chat
shows a glyph or dot, several a count capped at `9+`; bottom-start stays free.
The tooltip and accessible name carry the breakdown. Subagent requests count,
their results do not; archived and muted chats never count. Styling:
`docs/dev/styles.md`. The marks of projects that are not open depend on the WS snapshot,
which reads `SessionSummaryQuery.railStatus` (internal, never HTTP): every
working/waiting/open-request chat plus each project's ten newest chats unread by
the reader's own cursor (a chat without a cursor is read, as in
`attention.unread`). Do not feed the rail from the Space-wide `attentionOnly`
page: it counts cursor-less chats as unread and ranks open requests past its
100-row cap.
Add project and Settings are not fixed footer buttons: they are the
`shell.add-project` widget (shown in `sidebar.rail` by default, hidden for an
account that may not add projects) and the one `shell.settings` widget (in the
header rail by default; adding it to the Project rail moves it there). Both
reorder, move and hide like any rail item, so the rail never shows a fixed copy
beside a placed one. The footer holds only the rail's customization trigger;
it overlays the footer without reserving an empty
row and edits the rail's own icon area (`sidebar.rail`, above the footer),
not the sessions toolbar; while that editor is open the whole rail stays live
(`CustomizeZoneButton` `liveRegion`, Popover `keepInteractiveRef`), so its
icons still drag and sort. The sessions column's header row carries the
`sidebar.toolbar` pencil. The sidebar does not show a server connection status control.
In the wide shell's Project rail the focused project's row is the sessions
column's first header row: name and path, then Search, the list options and ⋮.
Widgets placed in `sidebar.toolbar` sit before Search. There is no separate
toolbar row. Search opens the field in that row's place at the same height, so
the list does not move. Escape or × clears and closes the field and
returns focus to Search. An empty field also closes when focus moves outside
its row. The toolbar row stays while a query is typed, or while a filter hides
the focused project, so the list options stay reachable. Selection lives in
the project's ⋮ menu there. The list-options button lights only for a filter
(Needs attention or a date filter). The layout, sort and grouping choices in the same panel do not
light it.
The compact drawer's sort button lights only for a non-default sort. Covered
by `apps/web/test/sidebarFolderMode.test.ts`.

**List options panel.** On a wide navigator the list-options button (Filter
glyph, *More sidebar actions*) opens one panel, not a menu
(`components/sidebar/NavigatorListOptions.tsx`, a `Popover` with role dialog).
Choosing in it never closes it; Escape, an outside press or Select sessions
does, and focus returns to the button. Each one-of choice is a segmented radio
group (native radios, so arrows move the choice) showing every choice and the
current one, its label in one column so every group starts at the same edge:
*Sidebar* Tree | Rail (only while the rail is offered), under *Projects* a
*Sort by* row Recent | Frequent | Name | Custom (its accessible name joins the
heading: "Projects Sort by"), then under *Sessions* *Group by*, *Sort by* and
*Date* All | Day | Range. A segment that would not fit shows a short label and
keeps the full name as its accessible name and title; past four choices
(packages add groupings) a group wraps into rows of three. A day or range shows
its date fields under the Date row. On/off settings are whole-row switches:
Needs attention and Pinned chats above projects, then *Show in list* (package
sections, Disabled accounts). Under a separator the actions are stacked menu
rows: Select sessions, Quick actions (its checklist replaces the panel, at the
same width, with a Back row) and, only while a list option differs from its
default (project sort Recent, no grouping, session sort Recent, pinned chats
under their projects, every section shown, no filter), Reset, which restores
those defaults. Reset leaves the Tree/Rail choice alone: that is the shell's
presentation, not a list option. The panel draws only with shared pieces —
`.seg` (its radio form filling the row, `.seg--fill`, see `styles.css`),
`.ui-input` date fields, `.ui-menu-item` rows with a switch or chevron,
`.ui-menu-heading`, `Separator` — so each theme paints it like Settings and its
menus; labels, headings and the segments' end follow `--menu-item-inset`. It is
as wide as its content (at least 300px, the grid capped at 372px) and never
scrolls sideways: a longer locale widens it rather than cutting segments. The
compact drawer and the phone navigator keep their menus; the date filter at
the end of each (`SessionDateFilterControls.tsx`) draws with the same pieces —
a separator, a *Date* heading naming a `.seg--fill` radio group All dates | On
date | Date range, the panel's `.ui-input` day or from/to fields, and a Clear
dates menu row — and the from/to pair takes the menu's width rather than
widening it.

**Navigator header rows.** On a wide navigator the header is two rows, not
one: `[collapse 28] [search] [filter 32]`, then a full-width New chat row, then
the chosen package actions, each a full-width row with its icon and label
(`Quick actions`; capability rows from `useResolvedCapabilities()`, default
Agents `schedule` then `planner`, capped at four plus a `More…` row, stored
device-locally under `polyth.sidebar.navigatorActions`). The New chat row and
the actions are one customization zone (`.sidebar-nav-block.customize-zone`):
Shift over it or the Edit mode washes it and shows its pencil on the New chat
row's trailing edge in place of the key hint; the pencil opens the shared zone
editor (`RailEditor`) — drag or Alt+Arrow to reorder, minus to remove, a tile
to add, *Reset to default* in the footer. The list options' Quick actions row
opens a checklist of the same choices in place of the panel. A row whose capability owns a package
section (`meta.navigatorSection`, e.g. Agents) unfolds that section under
itself, so the project's list does not repeat it. The Project rail starts from its project
row instead and drops the collapse toggle, which lives in the rail. The
compact drawer keeps its own single toolbar.

Every row — header and list — shares one grid: the pill runs from 8px to
width−8, its glyph starts at 16px and every label (New chat, actions,
projects, chats) sits on the 40px axis. Labels that ellipsize keep an 18px
line at 13px, because `line-height: 1` clips `g`/`y` descenders under
`overflow: hidden`. The search field follows Settings → corner rounding
(`--radius-card`), never the glass capsule. It is a well, not a boxed input:
focus edges the well (accent edge plus the accent ring) and the bare input
inside keeps no ring of its own — Fluent's 1px ink stroke read as a thick dark
border just inside the field.

While rows are scrolled out above the list, a soft shadow (`--shadow-md`)
lies under its upper edge, so the pinned rows do not read as the start of the
list. `Sidebar.tsx` sets `data-scrolled` on `.side-scroll` from its scroll
handler (no state, no re-render) together with `--side-scroll-pad`, the list's
measured top padding, and `.side-scroll::before` casts the shadow from the
list's very edge; at the top of the list there is none.

Each project tile carries live status marks in its corners (`ProjectRailMarks`,
`components/sidebar/ProjectRailStatus.tsx`; counts come from
`projectRailStatus`, the same resolver as the rows): a question at the top
start, a permission request at the top end, and at the bottom end the unread
results — one chat as a dot, several as a count — or, without results, a
solid accent dot that breathes while one of the project's sessions works. The bottom start corner
stays free. The socket keeps active rows from every project current as summary
projections, so a mark appears and clears without opening that project; after a
reconnect it also re-reads the rows the client still shows as active, so a turn
that ended while the link was down clears its mark too. Mark boxes are scaled
by `--rail-scale-left`, which is a percentage (0.9 gives a 7.2px dot); the box
and the ring snap to whole pixels, because a fractional box rasterizes as 7 or
8px by the tile's subpixel position and two projects in one state would wear
differently sized marks.

**Primary workbench profiles.** A package profile opts into the same top-level
switcher as Chat with `presentation: { navigation: "primary" }`. Profiles without
that marker remain internal layout recommendations and are not exposed as
primary destinations. The switcher shows Canvas only for projects that turned
it on (see [Canvas is off by default](widgets.md#the-canvas-is-a-workspace-surface-not-a-separate-app)),
so a disabled-by-default package profile never appears there uninvited. Each
primary profile has a project-scoped
  remembered session lane; Chat and Canvas share the `conversation` lane. The
  host captures the current lane before switching, restores its remembered
  canonical session (or a fresh unsaved chat), and mirrors the profile's active
  non-session surface through the current companion-window host. The Playground
  profile additionally enters a focused split mode: its chat is armed on entry,
  the project rail is the sidebar's resting presentation, and the selected
  project's worktree/session pane is initially visible beside the rail so branch
  navigation is not hidden. The two surfaces can be resized or exchanged
  through the host-owned workbench controls. A focused profile declares this
  through presentation hints (`focused`, `sidebar: "projects"`, and a
  two-surface `splitSurfaces` list); the host does not branch on a package id.
  Any profile may also declare `mirrored: true` (`WorkbenchShellHints`; the
  legacy `sidebarSide: "end"` means the same): see **Mirrored shell** below.
  The `ide-mode` package uses it for IDE mode: the ordinary focused split
  (chat primary, the Files surface at the end) laid out mirrored, so Files
  (tree + editor) comes first, chat beside it and the session sidebar with its
  project rail at the end edge; ordinary chats (no `sessionPurpose`). Files
  follows each chat's edits in every profile (`WorkbenchFilesHints.openSessionEdits`
  is on unless a profile sets it to `false`; [workspace.md](workspace.md#files-panes-and-editor)
  describes the change colours, attribution and review bar). The Tasks profile is not a split: it is an optional
  home-surface tab (the board over the whole workspace, like Canvas; below). A
  project record the person never arranged follows a package template whose
  split order was exchanged, a customized one is kept (`workbench/store.ts`).
  Two typed size hints (`WorkbenchFocusedSplitHints` in `@polyth/web-sdk`)
  are read only for focused profiles and validated as untrusted data:
  `companionWidth: { min, target, max }` turns the split into the focused
  split of §4.2 (work surface flexible, Chat a fixed companion; IDE
  declares `{ 360, 440, 560 }`), and `sidebarRailBelow: <px>` rests the wide
  sidebar on its project rail below that viewport width while the profile is
  active (IDE declares 1600). The automatic rail is in-memory presentation
  (`sidebarLayout.ts` `setAutomaticSidebarRail`, published by `App.tsx`): it
  never writes `polyth.sidebar.layout` or the account setting, and expanding
  it by hand releases it until the condition next becomes true. Deleting the
  property removes the behavior. Opened from Chat (outside the profile) the
  Tasks board stays a companion at `defaultRatio: 0.45`. Packages
still provide content and layout metadata; the host owns buttons, window
geometry, focus, responsive behavior, and restoration failure handling.

**Mirrored shell** (`apps/web/src/shellDirection.ts`). While a profile with
`mirrored: true` is active in the wide shell (≥961px; never on compact or
phone), the host lays the shell out from the other edge without a second
layout: `App.tsx` sets `data-shell-mirror="true"` on `.app` and the flipped
`dir` on `.app-shell`, and gives the document direction back to each content
root (`.workspace`, the sessions column's `.sidebar-main-content`, which is
`display: contents`, and the rail window's `ModuleView`). Every frame
inherits the flipped direction, so flex and grid order, logical borders,
radii, insets, `:dir()` rules and the `--stack-dir` motion sign all mirror
together: the sidebar and its project rail sit at the end edge with their
rounded corners and resize handle toward the content, the launcher strip and
docked windows at the start edge, windows glide in from the strip's side,
panel glyphs turn with their frame (`.sidebar:dir(rtl)`, `.rail:dir(rtl)`),
toasts take the strip's corner and the header title stays centred over Chat
(the header itself never mirrors, so the view tabs never jump). The mirror is
profile-level: closing the work surface keeps the sidebar where it is. The
account preference Appearance → Window → **Mirror layout**
(`ui.mirrorLayout`, default off) mirrors every profile the same way; IDE mode
is mirrored either way.
Rules for frame CSS: write it logically (`inset-inline-*`, `border-inline-*`,
`border-start-*-radius`, `padding-inline-*`), multiply horizontal transforms
and shadow offsets by `var(--stack-dir)`, and key direction-specific
exceptions on the frame's own `:dir(rtl)`, never on `html[dir]` (an RTL
locale is the same mirror). Chromium resolves logical insets with the
element's own direction, so frame chrome rendered inside a content root
(the sidebar resize handle) sits outside it. JS that needs the side reads
`useShellDirection()` (`towardEnd`/`towardStart` for flyouts) or the frame's
computed `direction`, never `document.documentElement.dir`. The focused
split's grid row is the shell's height (`grid-template-rows: minmax(0, 1fr)`):
an implicit row grew to the tallest region's content, so a long session list
pushed Chat's composer below the window.

**Window layout** (`apps/web/src/shellLayout.ts`, Settings → Appearance →
Window: the Columns and Top bar rows). In the wide shell the account can run the side columns the
full window height: `columns` keeps the top bar between them (spread or as an
island capsule), `bare` removes it. `resolveShellLayout()` gives every
top-bar group exactly one home — the bar, the navigator column (`start`) or
the launcher strip (`end`) — and tablet/phone always resolve to `classic`.
`columns` and `bare` keep the Polyth mark out of the navigator column, so
that column starts with its own controls; `bare`
also docks the tools and the header actions where the account chose
(`shellToolsDock`/`shellActionsDock`, `hidden` leaves them to the command
palette). The account menu travels with the header actions to the foot of
the same column; when the actions are hidden it stays at the navigator's foot
so its menu remains reachable. A fresh install starts `bare` with
**Floating columns**, the tools in the launcher strip (`end`) and the header
actions plus the account at the foot of the navigator (`start`), where the
docked Settings stands in for the rail's own gear — one Settings button. It
also starts with the bare chat title hidden (`shellTitle: "hidden"`): no top
bar and no title line over the conversation, the active chat being named by
its navigator row; Settings → Appearance puts the title back. A chat with a way
Back (§4.1) still gets that line, holding Back alone (`data-shell-bar="back"`);
only `shellLayout.css` can tell that a package drew none, and then the line is
gone. A
saved record without these fields keeps the window it was built with
(`classic`, actions `end`, the title over the chat). Docked groups are the
bar's own components (`CapabilityNav`, `HeaderActionsRail`, `UserMenu`)
rendered once through `ShellDock` in `Sidebar` and
`ContextRail`, so order, customisation and drag targets stay the same; a
vertical group reorders on the `y` axis and carries
`data-orientation="vertical"`. "Start"/"end" are logical: a mirrored shell or
an RTL locale swaps which screen edge they name, and the settings labels
follow. A docked group with nothing on it is not a bar: an empty Tools row
leaves no blank strip above the navigator, and an emptied actions rail no
seam in the launcher strip. The group stays mounted, because a rail drag
finds it by zone (`railDrag.ts`, and a rail with no box is measured again
once it has one). The tools rail renders itself as soon as a drag offers it
an icon, which un-empties its dock and brings the row back; the actions rail
knows nothing of a drag, so its dock and its navigator row come back for any
drag in the air (`body[data-rail-dragging]`) as the landing strip. Edit mode
keeps the rows and the actions dock for their pencil. Styling contract:
[styles.md → Window layout](styles.md#window-layout).

**Optional and home-surface profiles** (`workbench/profileNavigation.ts`,
`workbench/profileOffers.ts`). Two more presentation hints, again without the
host branching on a package id:

- `optional: true` makes the tab opt-in per project, exactly like Canvas. The
  switcher lists the profile only once the project offers it (or while this
  device still sits in it), and `host.workbench.activateProfile` refuses an
  unoffered one. The choice is the project presentation key
  `workbenchProfiles` (`{ [profileId]: boolean }`, localStorage
  `polyth.workbenchProfiles.v1.<projectId>`), shared through presentation sync
  like `canvasEnabled`. It is toggled from the header's view-tabs editor
  (beside Canvas, see [view tabs](#view-tabs)) and from
  `Settings → Projects → <label> tab`; choosing an unoffered tab offers it,
  withdrawing the tab this device shows returns it to Chat.
- `homeSurface: "<surface id>"` makes the profile that surface over the whole
  workspace, the way Canvas replaces Chat: entering it always presents the
  surface fullscreen (reload and session-boundary rules that return fullscreen
  to its docked home do not apply), its window offers no pin/fullscreen
  toggles and ignores Escape, and closing it for any reason (close control,
  launcher toggle, a session opening) returns the device to Chat with the
  session that is active then. The profile shows no chat, so it keeps the
  active session instead of switching to a remembered or fresh one.
- `homeSurface` together with `sessionPurpose` makes the surface the **home
  of its chat lane**: the lane's chats are the surface's documents, and the
  surface covers them. Session navigation that stays in the lane keeps the
  window up (`setSessionPaneKeeper` in `store.ts`, registered by
  `profileNavigation.ts`: `activateSession`/`showSessionChat` consult it before
  closing a non-pinned window), and any other chat boundary inside the lane — a
  new chat, the chat a first send creates, another lane chat picked while the
  window was closed — presents it again. An explicit close (its close control,
  or the surface's own "open conversation" action) only reveals the lane chat
  beneath it; the tab stays, and entering it again (`activateProfile`, the
  header tab) brings the surface back. A chat of another lane still closes the
  window and lane capture routes its profile. Pinned by
  `apps/web/test/laneHomeSurface.test.ts`.

The Tasks package (`task-trackers`) is the reference: its `tasks` profile is
`optional` with `homeSurface: "task-trackers"`, and its rail launcher only
opens the board as an ordinary window. No shipped package uses the lane home
any more: Creative Studio moved to a session kind (§4.1, session kinds,
`host.sessions.registerKind`) because a lane hid every ordinary chat while it
was shown.

### 4.8 Store, navigation, ui, errors (`host.store`, `host.navigation`, `host.ui`, `host.errors`)

- `host.store` exposes the shell's render state: `getSnapshot()`,
  `subscribe(listener)`, `select(selector)`. Prefer `select` for reactive
  reads; the snapshot shape is `WebStoreSnapshot` in the web-sdk.
- `host.diagnostics` (optional; feature-detect) is this client's own
  diagnostics. The host always keeps a local ring of the last 500
  `ClientDiagnosticEvent`s: sync connect, close, reconnect and freshness;
  route and active-chat changes; Send presses; page lifecycle; viewport and
  keyboard; `console.warn`/`error`; uncaught errors and rejections; failed
  `fetch`es. `subscribe(listener)` first delivers the ring, then each new
  event, and the package activation disposes it. `snapshot()` assembles a
  `ClientDiagnosticSnapshot` (build, platform, route, active chat, sync, pending
  sends, viewport, appearance, memory, recent errors). Events are redacted
  when recorded (`apps/web/src/clientDiagnostics/redact.ts`). That removes
  query strings, home-directory names and token-like strings, caps sizes
  and hides long quoted text in console and error messages. Message and
  draft text, request bodies and headers are never collected. The host keeps
  everything in page memory and sends nothing. A package that forwards it
  owns the person's explicit, visible consent for that. Sources live in
  `apps/web/src/clientDiagnostics/` (`sources.ts`); `sync.ts` and
  `composer/sendPress.ts` record their own events.
- `host.locale.get()` returns the resolved interface locale (also on
  `<html lang>`). Settings → General → Language defaults to **System**: with
  no stored `polyth.locale`, `apps/web/src/i18n/index.ts` matches
  `navigator.languages` in order against `LOCALES` (base language, `pt-BR`
  vs `pt`, Simplified Chinese only — Traditional falls through) and falls back
  to English. Only an explicit pick is stored; choosing System clears it. The
  system language is read at load, not followed live. First-run setup and the
  interface tour carry the same choice up front (`LanguagePicker.tsx`: the
  language glyph plus the current language's own name); there it switches in
  place, keeping the setup step, typed fields and tour step. The iOS app declares
  `CFBundleLocalizations` so WKWebView reports the device language instead of
  `en-US`.
- `host.navigation` — `setActiveView(view)` for built-in shell navigation,
  `openSettingsPage(pageId, target?)` (where a page-local target may carry
  `itemId` and `sectionId`),
  `openWorkspacePane(surfaceId, resource?)`, `closeWorkspacePane()`,
  `openPage(pageId, resource?, { projectId? })` and `closePage()` for package
  pages in place of Chat (§4.3), `openRailSurface(surfaceId)`,
  `setOverlay(overlay | null)`.
- `host.workbench.activateProfile(profileId)` activates `conversation` or an
  available primary-navigation profile. `getProfileSession(profileId)` reads
  that profile's remembered session (`undefined` before first entry, `null`
  for a fresh unsaved chat). Internal layout-only profiles are not activated
  through this public compatibility command.
- `host.conversation.openSession(sessionId, { back? })` shows a chat. `back:
  true` is for a link in a message or on a page: the chat's header then leads
  Back to the page or chat on screen now. Leave it out where the chat is chosen
  from a list.
- `host.conversation.send(sessionId, text, { delivery? })` targets an explicit
  canonical session without changing the visible profile. Use it only for an
  explicit user action such as a cross-profile handoff, or voice mode talking
  to its pinned conversation; `normal`, `queue`, `interrupt` and `steer` are
  the supported delivery modes (all but `normal` only change anything while a
  turn runs: `queue` waits behind it, `interrupt` stops it and sends, `steer`
  adds the text to the running turn, and a harness that cannot steer stops the
  turn instead). It never dismisses a pending permission/question request.
- `host.conversation.View?` (`ConversationViewProps`: `sessionId`, `placeholder?`,
  `send?`, `className?`) embeds a real conversation for one session inside a
  package surface: the host's own Timeline plus a lean composer (text, send;
  no model picker, slash commands or attachments), filling its container —
  the package owns height and any sheet. It renders a background session like
  the split view's companion pane (`TimelineSessionProvider`,
  `useBackgroundSessionFeed`), so it never changes the active chat and may sit
  beside the same chat. A session that is absent or not the reader's shows one
  neutral empty state (no composer); a view-only reader gets the transcript
  without a composer. Quote on words selected in it goes into its own field,
  never the chat's. With `send`, submit calls `send({ text, clientId })` and
  the package owns delivery (hidden context, its own server call); otherwise
  the host's `sendToConversation`. Optional for older hosts: feature-detect it.
  See the [ADR](../architecture/adr-conversation-view.md).
- `host.conversation.dictate?(update)` streams a spoken transcript into the
  mounted composer as a run-scoped span (`{ runId, text, final, discard? }`,
  `text` always cumulative). It edits only the draft — never a canonical turn —
  and returns false when no composer took it. An empty `text` changes nothing;
  only `discard: true` takes the run's words back out (a spoken command), and a
  discarded run is never queued for a later composer.
- `host.conversation.revealComposer?()` brings the chat composer into view and
  focuses it: it closes a package window that covers the chat (the phone layer,
  or a pane promoted to full screen, `.rail-fullscreen`) and a page, and leaves
  a side window open. It is the "Go to message" after `insert`, which itself
  never closes a side or phone window (Source control's line comments use it).
- `host.conversation.submitDraft?({ delivery? })` sends the mounted composer's
  draft exactly as its Send control would (same target, new-session creation,
  model, attachments, follow-up delivery). `delivery` (`queue`, `steer`,
  `interrupt`) overrides the user's follow-up setting while a turn runs. Only
  the first mounted composer acts, an IME composition refuses, and nothing is
  queued for a later composer; a refusal surfaces in that composer. Voice mode
  is the consumer: an automatic send is reserved for an explicit hands-free
  mode the user started.
- `host.conversation.attachFile?(target, file, { name? })` stores a file in
  the project's `_inbox/` and adds it to a message draft as an ordinary
  attachment, through the composer's own store (`attachUpload`): it shows in
  the tray, the person can remove it, the per-message limit applies, and it
  leaves with their next Send. It never sends. `target` is `{ projectId,
  sessionId }`, with `sessionId: null` for the unsent new chat.
  `detachAttachment?(target, id)` takes one out again (the stored copy
  stays), and `draftAttachments?(target)` with
  `subscribeDraftAttachments?(target, listener)` is a `useSyncExternalStore`
  pair over `{ id, name, mime, size, path?, url? }`: an attachment that is
  gone was sent or removed (`apps/web/src/packages/draftAttachments.ts`).
  A package that prepares files for the agent uses this and then
  `submitDraft` or `revealComposer`, never a send of its own.
- `host.media?.registerViewerMode(mode)` adds a way to work on the image a
  host viewer shows (`apps/web/src/mediaViewerModes.ts`). See
  `docs/dev/package-ui-kit.md`, "Viewer modes".
- Slot `browser.page.actions`: actions on the page a browser surface shows,
  drawn in its toolbar. The context is a `WebPageActionsContext`
  (`{ projectId, sessionId, page, compact }`); `page.snapshot()` freezes the
  tab into a `WebPageSnapshot` (one picture and the elements on it). A
  contribution works on that frozen picture, never on the live page: nothing
  drifts when the page moves on, and everything in the element list is text
  read from the page, to be shown as text only. Owner and limits:
  `docs/dev/browser.md`, "Page snapshots and page actions". The Visual review
  package's page action is the reference: it opens the snapshot in the host
  media viewer with its comment mode on.
- Slot `files.file.actions`: actions on the file open in the editor, drawn in
  its toolbar. The context is a `FileActionsContext` (`{ projectId, sessionId,
  repositoryId?, path, dirty, revision, save }`). `revision` grows each time the
  file on disk moves on, so an answer kept from before can be asked for again;
  `save()` writes the unsaved edits and answers whether they are on disk. A
  contribution that has nothing to say about a file renders nothing: a file
  without controls of its own then keeps no toolbar at all. The skill control of
  the Commands package is the reference (below, "Skills page").
- `host.execution?.describe(tool, input)` reads a tool call the way the
  timeline cards do (`describeToolActivity`, `apps/web/src/execution.ts`):
  `{ kind, target? }`, where `kind` is the card's classification (`plan` for a
  native todo tool) and `target` a short speakable subject — a file name,
  program, plain search words, site host or MCP service, never a full path,
  command line, regex or content. Voice mode uses it for its status line and
  spoken narration; packages feature-detect it.
- `host.conversation.startNewSession(projectId, seed?)` opens an unsent draft.
  The optional seed carries `title`, `draft`, `worktreePath`, `repositoryIds`
  and `isolate`. `isolate: true` preselects a managed isolated workspace;
  neither a session nor a checkout is created until the user sends. The
  checkout choice survives scoped draft recovery and can be changed in the
  composer. An unavailable isolation origin must never fall back to creating
  an ordinary session. With isolation on, the branch picker still lists every
  local and remote-only branch: isolation merges back into a live checkout,
  so a branch without one is checked out in a linked worktree on send and
  isolated from there. Isolation is opt-in per project: until Settings >
  Projects > Session isolation sets `ProjectDefaults.isolation` to
  `workspace` (a managed Git worktree), no isolation control or menu entry
  exists and an `isolate` seed is ignored. A virtualized-environment level is
  planned and shown as "Later"; it is not a valid stored value yet. Without a
  seed choice, the project's `isolateByDefault` preselects isolation; the
  chat's own choice always wins, and the default never applies to (nor shows
  the control in) a project without a Git checkout. The legacy
  `worktreeBehavior: "fresh-worktree"` implies the `workspace` level unless
  `isolation` is explicitly `off`. Existing-checkout paths and repository IDs
  are still validated by the canonical creation boundary.
- `host.conversation.revealEvent(sessionId, eventSeq, { focus?, signal? })`
  opens the canonical conversation and reveals a visible message. Older
  history loads through the existing paged path and the render window grows
  to include the target. It resolves `false` when the message cannot be
  displayed or the bounded request expires. A newer target, cancellation,
  navigation or identity change supersedes the request. Callers can use
  `focus: false` to retain input focus; ordinary navigation focuses the
  message. This optional host seam appends no history or runtime input.
- The browser-safe `@polyth/session/conversation` export provides displayed
  user/assistant text and literal Unicode search offsets from a caller-scoped
  canonical log. It follows effective rewind history, hides internal prompts
  and leading recovery wrappers, and replaces streaming chunks with the final
  message. Callers can derive search/export content beyond the loaded UI
  window; provider/model history keeps its own derivation.
- `host.ui.icons` — the canonical icon map (`apps/web/src/icons.tsx`);
  `host.ui.Dialog` — the shared accessible dialog (use it instead of a new
  modal primitive).
- `host.errors.friendly(action, cause)` — user-presentable error strings;
  use it for action failures instead of inventing a second phrasing. It strips
  JSON envelopes and proxy/gateway HTML bodies (`errorBodyText`) so raw markup
  never reaches an error surface.
- `host.errors.recent?()` — the tab's last ten error notices (kind `error`
  only), oldest first, as `{ time, text }`: the notice's copyable report
  (`UiErrorAction.report`, set by `copyErrorAction`) or else its words. Only
  for a report the person reviews before sending (the feedback sheet);
  never send it anywhere silently.
- `host.errors.show(message, action?, { kind? })` — the host's one transient
  error (`setUiError(message, action, dedupeKey?, kind?)`). It is drawn as a
  notification of the stack below (`kind` `error` by default; `warning`/`info`
  for a calm word that is no failure, e.g. "Nothing to compact yet") and keeps
  its own rules: a newer error replaces the current one, the same text raised
  again is a new occurrence (`uiErrorSeq`: re-shown, lifetime restarted), a
  keyed error (`dedupeKey`) is never replayed in the same tab, and a
  connection-loss error raised while the system is healing (`syncCatchUp.ts`)
  is held out of sight and dropped once the screen is confirmed current. While
  `ConnectionFeedback` is mounted the notification's pausable countdown is the
  error's only lifetime (`claimUiErrorLifetime`); without a presenter the
  store's 7 s fallback timer still clears it.
- **Copy error.** A notice stays short and written for people; the facts go
  behind its action. `errorReportText(error, { action, shown })` and
  `copyErrorAction(report)` (`apps/web/src/errorReport.ts`) build a plain-text
  report (time, action, shown text, web build, the error's name and message,
  HTTP status, typed diagnostics, request id, `details`, cause) and an action
  that copies it and says "Error details copied". It carries no device, path or
  account fields of its own. The new-chat failures in `Composer.tsx` use it.
  The server fills `details` for an `outcome-unknown` error with the harness's
  redacted reason (`outcomeError` in `packages/server/src/sessions.ts`); for
  Claude Code that reason includes the last stderr lines of a process that
  failed to start (`claudeStartFailureReason`, `packages/backend-claude`).

<a id="notifications"></a>**Notifications — the single transient standard
(`host.notifications`).** Every passing message — an error, a finished run,
a new version or its download, a hint, news — is one notification of the
host stack (`apps/web/src/notify/`: `store.ts` owns identity and lifetime,
`NotificationStack.tsx` is mounted once by `App.tsx`, `notify.css` is the one
visual standard). Do not portal a bespoke toast, banner or floating card; a
contextual status line that belongs to its control (a form error, "Saved"
beside a toolbar) stays in place.

- `show({ id?, kind, title, body?, excerpt?, icon?, actions?, progress?,
  duration?, dismissible?, dismissLabel?, data?, onDismiss? })` returns
  `{ id, update(patch), dismiss() }`; `update(id, patch)` and `dismiss(id)`
  address it by id. Showing an existing `id` again replaces it in place and
  moves it to the front; `update` changes it without moving it and restarts
  its countdown only when the patch names a `duration`. Ticks (progress, a
  running clock, a busy flag) go through `update`, a new stage through `show`.
- A package's `host.notifications` is scoped by its activation
  (`apps/web/src/packages/activation.ts`): its ids are stored as `<package>:<id>` (the
  handle reports the package's own id), it can update or dismiss only what it
  showed, everything it left on screen is dismissed when it is disposed, and
  `show` after disposal is refused.
- `kind` (`error`, `warning`, `success`, `info`, `progress`, `update`,
  `news`, `hint`) picks the glyph and tone (shared with the notification
  centre through `notify/NotificationGlyph.tsx`) and the default lifetime
  (error/warning 7 s, success/info 5 s, hint 8 s, news 10 s, progress/update
  sticky). Tones: error red, warning amber, success green, news purple; the
  accent marks what the app itself is doing (`progress`, `update`); `info` is
  neutral (muted glyph on an 8% text wash); `hint` is teal, mixed from the
  theme's green and blue so it never reads as the accent. `icon` replaces the
  glyph (a package mark); `excerpt` is a short monospace block (output tail)
  that runs full width under the title; `progress` 0..1 draws a bar, `null`
  on `progress` shows a spinner.
- The shell (never a package) also shows the people kinds `mention` and
  `message` (10 s / 8 s). With a `conversation` record field the card draws
  `notify/ConversationCard.tsx` instead of glyph, title and body: the
  message card described in "People in a chat" (§3). Its `title`/`body`
  remain what a screen reader hears.
- Announcements: cards are labelled groups, never live regions. The stack
  keeps one polite and one assertive visually-hidden region mounted and says
  "title — body" (body as plain text) once per new notification, fresh `show`
  or kind/title change — `error` assertively, everything else politely. Body,
  excerpt and progress patches are not re-read.
- `actions[]`: `{ label, run, primary?, icon?, iconOnly?, busy?, disabled?,
  keepOpen? }` — an action closes its notification unless `keepOpen`; at
  most one is `primary`; `iconOnly` actions sit at the trailing end with
  `label` as their accessible name.
- `onDismiss(reason)` reports `user` (close button, Escape on a focused card,
  swipe toward the inline end — on phone also a flick up toward the header —,
  an action, or "Clear all"), `timeout`, `programmatic` or `overflow` (more
  than 24 records); a replacement by id is not a dismissal.
- Only the newest three are on screen; the rest wait, not counting down,
  behind a "+N more" button inside the stack that opens the deck (with
  "Clear all" past three waiting). More than one fold into a deck that opens
  while the person is on it (hover, focus, touch). Only readable cards count
  down: all visible ones while the deck is open, only the front one while it
  is folded (folded cards keep what they had left; the hairline resumes from
  `notificationRemaining`, it never restarts). Every countdown pauses while the
  person is on the stack and while the page is hidden. Phone: a `--space-2`
  gap under the top islands, never over them, with the islands' side insets
  (`--phone-chrome-inline-start`/`-end`, set beside `.mobile-session-floats`),
  newest on top, body one step under the title; desktop:
  bottom-trailing corner above the status bar, newest at the bottom. On touch
  the close and icon-only actions keep a 24 px look with a `--tap` hit area.
  Motion is transform/opacity only (spring enter, sibling reflow by
  transition, exit ghost) and stops under reduced motion, the in-app setting
  and low-resource desktop. `data` adds `data-*` attributes for package
  styling hooks and tests; keys must match `/^[a-z0-9-]+$/` (others dropped).
- Producers: `setUiError`/`host.errors.show` (`host.ui-error`), the desktop
  updater (`host.desktop-update`; a new stage is a fresh notification, progress
  an in-place update), a newer web build found on resume while the page is
  healthy (`host.web-update`, Reload / Later — `buildFreshness.ts`
  `offerReload`; a chunk-load failure still reloads silently), sandboxed
  packages' `ui.toast` (`sandbox.<package>.<n>`: plain text,
  `info`/`success`/`error`, at most three per runtime, under the render rate
  limit, dismissed with the runtime), custom-action runs and new actions,
  task-tracker board outcomes. There is no news
  feed today: a package or host feature announcing something new shows a
  `news` notification with a stable id from its own source of truth (for
  example a release note it fetched) — never placeholder content. Durable
  records the person must be able to find later belong to the notification
  centre (server `NotificationRecord`s), not here.

### 4.9 API transport (`createApiTransport`)

`createApiTransport({ baseUrl?, fetch?, onUnauthorized? })` gives package UI
a typed fetch wrapper over the REST surface (`get/post/put/patch/delete`,
`ApiError` with `status`/`code`). Use it for package-owned endpoints instead
of raw `fetch`.

### 4.10 Status bar (opt-in shell chrome)

The bar under the workspace is **off by default**. Settings → Appearance →
Window → Status bar (`UiSettings.statusBar`, account-synced; the palette command
"Status bar" flips Off ↔ Always) chooses `off`, `workflows` (a slim strip only
while a contributed `statusbarStrip` widget has something to show — today the
workflow package's run segment — in any view) or `always` (the full bar). The
phone shell never mounts it. Off renders nothing and starts no Git scan.

- `components/StatusBar.tsx` is the host: it reads the mode, derives one
  `StatusbarModel` (`statusbar/useStatusbarData.ts` — one serial Git scan of the
  repositories in scope) and publishes it through
  `StatusbarModelContext`. Its two ends are widget areas,
  `app.statusbar.leading` and `app.statusbar.trailing`, each a `SlotHost` plus a
  drop target, with the shared Customize pencil (Shift over the bar, or Edit
  layout). Arrangement is per project like every other area.
- The built-in segments (`widgets/statusbarWidgets.tsx`: project + connection
  dot, Git branch, open file, changed files, model, agent, current view) are
  ordinary mini-widgets registered with `defaultVisible: true`, so they are
  added, hidden, reordered and moved between the ends the same way as any other
  widget. They only read the published model; one placed where no status bar
  provides it renders nothing. The workflow segment belongs to the workflow
  package (`packages/workflow/widgets/WorkflowStatusbarSegment.tsx`, its own
  poll and styles); it is `requiredVisible` — a run waiting on the user can
  move but not be hidden — and flagged `statusbarStrip`, which is how the
  `workflows` mode finds it without the host naming the package.
- Search, Settings, the notification bell and the workspace-tool launchers list
  both areas in their `supportedSlots`. The Customize menu also carries "Hide
  status bar". A package contributes its own segment by registering a
  mini-widget whose `supportedSlots` include the areas; it fetches its own data
  (`useStatusbarModel` is host-internal). Package segments today, all
  `defaultVisible` (at the trailing end unless noted), hideable and movable, and rendering
  nothing when they have nothing to say: `peak-pricing.statusbar` (peak /
  off-peak of the session's or new chat's route, with the pricing card on
  click) and Usage's `usage.statusbar.context` (tokens, level-coloured share,
  session spend), `usage.statusbar.cache` (prompt cache time left / idle /
  expired) and `usage.statusbar.limits` (the current route's limit that runs
  out first) and `usage.statusbar.turn` (live turn timer, then the last turn's
  time and tok/s); the Usage ones open the matching Usage view. The Todos
  package adds `todos.statusbar.progress` (done/total and the current step,
  at the leading end)
  and `todos.statusbar.background` (running sub-agents and queued messages),
  each with a detail popover. Their rules live in each package README. The
  desktop shell adds the host-owned `desktop.keep-awake` cup
  (`apps/web/src/desktopKeepAwake.tsx`; [desktop](desktop.md#background-integration)).
- Space is handled by `statusbar/fitSegments.ts`, not by truncating everything:
  an end that is too narrow drops whole segments, **last first**, and they leave
  the tab order. A segment (or any widget element) carrying `data-fit-keep` is
  dropped only after everything else, which is how a waiting workflow stays
  visible. Long names are capped with an ellipsis and a tooltip, never squeezed.
- Styling is `components/StatusBar.css` and follows the preferences: density
  (`--density-scale`), corner rounding, font size, glass (the `.statusbar` entry
  in the shared glass lists), touch hit size (`--hit-min`) and the bottom safe
  area. No border is drawn, because `hideBorders` is on by default;
  the workflow package's spinner is a masked arc for the same reason.

### 4.11 Markdown fence renderers (`host.markdown.registerFence`)

A package may render fenced Markdown blocks of named info-string languages
instead of the host's code frame. `@polyth/chat-blocks` uses it for the
agent-written ```` ```ui ```` fence and the ```` ```page ```` fence (a
self-contained HTML page in a script-only sandboxed iframe under a no-network
policy; format and security model: `packages/chat-blocks/README.md`).
The fence context carries `conversation: true` only for an agent's answer in
the timeline (`renderMarkdown(…, { conversation: true })`); a renderer that runs
code waits for a click everywhere else (files, issue/PR bodies, prompts).

- The registry is `apps/web/src/markdown/fenceRenderers.ts`. `CodeBlock` in
  `markdown/render.tsx` asks it first, so every Markdown surface (chat,
  multirun/fusion output, file preview) gets the renderer. The host keeps
  `mermaid` and `json`; a language owned by another package is refused; names
  are lowercase `[a-z][a-z0-9_-]{0,31}`. The scoped activation host stamps the
  owner and disposes the registration when the package is disabled, which
  restores the plain code frame.
- The renderer receives `text`, `info`, `closed` (false while the fence is still
  streaming — the host does not hold back lines inside a fence, so the
  renderer treats the trailing line as unfinished), `context` (`blockKey`
  stable per message + block position, `projectId`, `sessionId`,
  `conversation`, `reply` — below) and `source`,
  the host's own code frame for the same fence. Use `source` for a "show as
  text" toggle and for input the renderer cannot understand. A fence opener
  may carry extra info-string tokens after the language (for example a model
  writes `ui steps Plan` right after the opening ticks):
  `parseMarkdown` keeps the first token as `lang` and the rest as `info`, and
  `CodeBlock` passes the same tokens twice — as the `info` prop and folded into
  `text` as its first line, so a renderer written before `info` existed still
  sees them. `info` is the raw info string after the language, `""` when the
  opener carries nothing but the language, and `undefined` on an older host:
  prefer `info` and strip exactly one folded line from `text` rather than
  guessing from its content (a plain-text body's first line is not a title).
  When `info` is non-empty, `text` starts with exactly `info` + `"\n"` unless
  the body is empty, in which case `text` is exactly `info`. A
  language without a renderer keeps the plain code frame and drops `info` (as
  CommonMark does). A line whose text after the ticks contains a backtick stays
  a paragraph, so inline triple ticks in prose are not a fence.
- In an agent's answer, `context.reply` is the text of the first user message
  after that answer (its `raw` text when the message has one; a rewound prompt
  is no reply), absent until there is one. The timeline owns one
  `ConversationRepliesContext` store (`markdown/conversationReplies.ts`) and
  replaces its map from canonical history; `CodeBlock` subscribes to its own
  answer's entry only (keyed by the `MarkdownDoc` `keyBase`, which is the
  message id), so a new message re-renders just the fences whose reply
  changed. A renderer whose buttons send messages uses it to show itself
  answered after a reload; chat blocks match it exactly against the messages
  the block can send.
- A renderer that throws is caught by `FenceErrorBoundary` and replaced by
  `source`; the canonical message text is never lost.
- The fence text is already canonical assistant history. Renderer state
  (sort, filter, selection) is presentation-only and is never appended as an
  event. Anything model-visible goes through the normal conversation path
  (`host.conversation.send`/`insert`), triggered only by an explicit user
  action.
- Reuse the Markdown URL policy (`workspaceImageSrc`, `sanitizeLinkHref` from
  `apps/web/src/markdown.tsx`); never render agent-supplied HTML, CSS or
  script. `workspaceImageSrc` is `sanitizeImageSrc` plus the workspace's
  checkouts: an image written with the absolute path of a file inside the
  session's checkout is served as its relative path, and an absolute path
  anywhere else stays refused.
- **Actions on blocks.** `host.markdown.registerFenceAction({ id, languages,
  label, icon, order, run })` lets one package add a button to the blocks
  another package renders, without either naming the other (the Apps package
  puts *Save as app* on a `page`). The host only keeps the list
  (`markdown/fenceRenderers.ts`: unique ids, validated languages, ordered,
  one stable array per language until the list changes, so
  `fenceActions(lang)` with `subscribeFenceActions` is a
  `useSyncExternalStore` pair). The renderer of the language decides where
  the buttons go and calls `run` only from the person's click, with what the
  block shows (`title`, `content`, `from`, `context`), not the raw fence
  text. A renderer may show no actions, so an action is never the only way
  to a feature.
- **Layers on blocks.** An action may carry a `Layer` component instead of
  (or beside) `run`; one with neither is refused. It is then a mode: the
  renderer keeps its button pressed and mounts the layer over the block's
  content, and keeps it mounted while the mode is off so what it drew stays
  visible. The layer gets `{ input, active, exit, inspector }`. `inspector`
  is how a layer looks into content it cannot touch: on a `page` (a
  sandboxed frame with an opaque origin) the block asks its own bridge, so
  `elementAt(x, y)` and `locate(paths)` answer `{ path, tag, role?, text?,
  rect }` in CSS pixels from the layer's corner and `subscribe` reports
  scroll, resize and reload. Everything in an answer comes from content an
  agent wrote: the block validates and clamps it, reduces `role` and `text`
  to one line each and refuses a `path` with control characters, and a layer
  renders it as text only. The Visual review package's element comments are the reference.

### 4.12 Markdown rendering (`MarkdownDoc`)

`apps/web/src/markdown/render.tsx` renders canonical assistant text (chat,
multirun/fusion output, file preview) through one path: `parseMarkdown` → URL
sanitizing → leaves. `MarkdownDoc` takes `frontmatter`, `conversation` and
`resourceContext` flags; `CodeBlock` hands every fenced block to
`host.markdown.registerFence` first (§4.11). The fence `info` prop is the raw
opening-line info string (see §4.11) and the `conversation` flag is true only
for an agent's answer in the timeline, so a renderer that runs code waits for a
click everywhere else.

- **Grammar.** GFM-shaped, forgiving where chat output is sloppy. A list item
  owns every following line indented past its marker: continuation text, a
  nested list, a step's indented code fence (a fence it opens runs to its close
  whatever the indentation) and blank-line-separated paragraphs, so numbering
  never restarts after a code block. An ordered list keeps its first number
  (`<ol start>`); any item line, also right under a paragraph line, starts a
  list. A mixed task list keeps the plain items' bullets and hangs each task box
  in the marker gutter. A fence may be indented (stripped from its lines) and
  closes only on a run at least as long as its opener. Tables keep GFM column
  alignment (as logical `start`/`center`/`end`), `\|` inside a cell and the
  header's column count. Inline: backslash escapes, `_em_`/`__strong__` (never
  inside a word, so `snake_case` stays text), `<br>`, `<url>` autolinks and bare web
  addresses (`example.com/x`, `www.…`; an owned short top-level-domain list in
  `parse.ts`, https only, never file names, versions, e-mail, identifiers, code
  or a link's own text), `\(…\)` and `\[ … \]` math; a bare URL or file path leaves the sentence's closing
  punctuation (and an unbalanced `)`) outside the link. Chat bubbles keep a
  writer's single newlines (`white-space: pre-line`); file preview keeps
  CommonMark soft breaks. A quote renders `blockquote.md-quote` and a rule
  `hr.md-hr` on every surface (styles in `styles.css`, not per package).
- **Code frame.** A fenced block with a language shows its header band
  (`md-code-block-header`) with the language and the copy control. A fence
  without a language has nothing to label, so it draws no header — the copy
  control floats in the frame's top-right corner (`.md-code-block-float`) and
  the code starts at the body's own padding, instead of under an empty 29px
  band. Packages add header actions through `session.code.actions`
  (`CodeBlockActionSlotContext` / `CodeBlockActionSlotMeta` in
  `@polyth/web-sdk`: `sessionId?`, `lang`, `text`, `streaming`;
  `meta.codeAction.languages` limits the fence languages). The host mounts them
  (`markdown/codeBlockActions.ts`) before Copy only for a completed block with
  a language, never while it streams; contributions render a `Button`
  `size="sm" variant="ghost"`. Terminal contributes *Run in Terminal* for every
  shell block (`sh`, `bash`, `zsh`, `fish`, `shell`, `console`/`shell-session`
  with its `$`/`>` prompts stripped, PowerShell) up to 200 lines: it opens the
  chat's terminal and types the block without Enter, so the person confirms. A
  starting shell gets 4 s to switch bracketed paste on before anything is
  typed: until its line editor reads, the tty echoes the bytes and the editor
  draws them again after its prompt. A multi-line block goes in as one
  bracketed paste (the line editor holds it until Enter). A shell not in
  that mode gets the commands as one `&&` line (PowerShell `;`) when that is the
  same script; a loop, heredoc, open quote or inline comment is refused with a
  notice rather than run line by line (`packages/terminal/widgets/typeIntoTerminal.ts`). The floating control reserves the first line's end (`pre`
  `padding-inline-end`), so a long line scrolls rather than passing beneath it.
  While a message streams, a still-open fence is not re-tokenized per delta: it
  renders the last highlighted snapshot plus the escaped new tail in the same
  `<pre><code>` (snapshot refreshed at most every 300 ms, trailing), so the box
  never shifts; closed fences and finished or historical messages highlight at once.
- **Provider bodies.** Change-request and issue descriptions and comments
  (GitHub, GitLab) render through `HostingBody`
  (`packages/code-hosting/widgets/HostingBody.tsx`), which splits the text and
  hands each part to `MarkdownDoc`. Providers send Markdown plus literal HTML —
  Dependabot's release notes are `<details>`/`<p>`/`<blockquote>`/`<ul>` blocks
  — so `bodyHtml.ts` converts the subset the providers themselves render into
  Markdown (links and images keep the Markdown URL policy, unknown tags are
  dropped, code spans and fenced blocks stay verbatim, an unterminated
  `<details>` stays text) and keeps every `<details>` a real disclosure
  (`.pr-details`). It only produces text, so no HTML string reaches the DOM;
  bare Markdown without tags keeps its exact bytes.
- **Videos.** `isVideoSource` (`markdown/sanitize.ts`) recognises video files.
  An image-syntax destination that is a video renders as a `<video controls>`
  player instead of a thumbnail, under the same image URL policy (an unsafe
  source still shows the blocked-source text). A paragraph that is exactly one
  bare http(s) autolink to a video file renders the same player plus a small
  caption link. Videos are not gallery entries: `collectImages` skips them, so
  they never appear in the lightbox.
- **Frontmatter (`MarkdownDoc frontmatter`).** In file preview only (off by
  default), `splitFrontmatter` (`markdown/parse.ts`) turns leading `---` … `---`
  frontmatter into a properties table instead of an `<hr>` and raw keys.
  Detection is strict: the very first line must be exactly `---` and a `---`/`...`
  closing fence must appear within 200 lines; every top-level line inside must be
  a simple `key: value` (or a skipped `#` comment, an indented continuation, or a
  `- item` list entry) — a block with prose between the rules is not frontmatter
  and returns `null`, so no text is ever dropped. Caps: 500 characters per value
  (a value cut short ends in `…`) and 50 properties; `splitFrontmatter` also
  returns `dropped`, the number of properties the cap left out, and `MarkdownDoc`
  renders a last muted `+N more` row (`markdown.render.moreProperties`).

## 5. Public vs internal API

**Public, package-facing (stable seams):**

- `@polyth/web-sdk` — everything in `packages/web-sdk/src/index.ts`.
- `@polyth/contracts` — types, `UiSlot`/`UI_SLOTS`, event shapes, widget
  descriptor types.
- `@polyth/plugins` — the server-side package host.

**Host implementation details (do not import from packages):**

- `apps/web/src/slots.ts`, `widgets/catalog.ts`, `surfaces.ts`,
  `workspace/surfaceRegistry.ts`, `capabilities.ts`, `settings/registry.ts`,
  `packages/*` registry internals — the web-sdk host wraps these; feature
  code goes through the host.
- `window.__polythSlots` / `__polythWidgets` / `__polythSurfaces` /
  `__polythCapabilities` — legacy out-of-tree
  browser-script seams, still exported at boot for compatibility. In-tree
  packages must not use them; use `@polyth/web-sdk`.

## 6. Generic shell imports (the documented exception)

Package web code may import a **bounded set** of generic shell modules
(shared stores, i18n, UI primitives, pure helpers, the widget catalog/layout
types). The authoritative allowlist is the `GENERIC_SHELL_IMPORTS` set in
`apps/web/test/packageContainment.test.ts` — read it before importing
anything from `apps/web/src` in a package, and never extend it to smuggle a
feature implementation into the shell. Everything else (feature views,
feature state, feature API clients, feature helpers) belongs in the package.
Reviewed generic shell services also include project presentation sync, canonical
resource navigation, session activity presentation and the shared project glyph,
and the chat's presentation primitives a package conversation reuses so it reads
like Chat: the attachment pill row (`AttachmentPills`, with `uploadInboxFile`
in `attachments.ts` for a composer that keeps its own pills), the live line swap
(`ActivityTicker`) and the step presentation and glyph (`execution.ts`,
`ExecutionIcon`). The drag that puts a sheet away (`sheetDrag.ts`) is shared with
a surface that is a sheet and cannot be the host's `Sheet`: an agent's cards. The
clipboard helpers are shared too: `copyText` (`utils.ts`) and Copy image
(`imageClipboard.ts`).
Workflow history may observe only `listSurfaces` and `useSurfaceVersion` to wait
for its lazy surface; package code does not gain registry mutation access.
The reverse rule is enforced too: `apps/web` imports feature packages only
from the documented shell integration points. `GENERIC_PACKAGE_IMPORTS` checks
specific importer/export pairs for existing host responsibilities: account
settings sync consumes model preferences, bootstrap and package lifecycle
consume the model runtime catalog, extension command admission and dispatch
consume the commands catalog, and the response footer seeds a multirun prompt
through its public browser helper. These approvals cover only the named
exports at those call sites; other subpaths in the same files remain rejected.
They do not permit feature views or backend package roots to enter the shell.

The host's cumulative transcript editor (`composer/transcriptSpan.ts`) and
Markdown image lightbox (`markdown/ImageLightbox.tsx`) are generic primitives,
independent of the Dictation and Gallery package implementations. The lightbox
is an adapter over the shared full-screen viewer
(`components/AttachmentPreview.tsx`), which attachments, tool images and chat
block pictures also use: close button, pinch / click / wheel / button zoom for
images, and for several items a counter, arrows, swipe, arrow keys and a
thumbnail strip. A picture with a visible title in the chat (a ```ui media tile,
a card image) passes it as `MarkdownImage.caption`; the viewer repeats it in
full on a glass island under the stage (AttachmentPreview `caption`), so text
the tile truncated is readable once the picture is open.

**Pictures an answer names without showing.** An agent's finished answer in
the conversation (`MarkdownDoc` with `conversation`, not `streaming`) is read
for image files it only names: a path in prose, in a code span or as a local
link (`shots/after.png`, `` `.scratch/x/a.jpg` ``, `[shot](out/a.png)`), png,
jpg, gif, webp, avif or svg (`markdown/mentionedImages.ts`). Web addresses,
`~/…`, globs, anything in a fenced code block, and files the answer already
shows as a Markdown image or lists in a ```` ```ui ```` block are not
candidates; at most 24 are taken per answer. Each candidate is resolved under
the image policy (`workspaceImageSrc`, so only the session's checkouts) and
asked for its size once (`markdown/imageProbe.ts`): a file that has one becomes
a tile in a strip under the answer (`.md-mentioned`), a file that is not there
is simply absent and is asked for again no sooner than two minutes later. A tile
keeps the picture's own proportions (0.42–2.4; past that it is cut from its
top), known from the probe, so a phone screenshot is whole and the row does
not move when the pixels arrive; a remounted row draws known tiles in its first frame. One picture
stands taller than a row of several, eight tiles show and the last counts the
rest (`+3`), and every tile opens the document's viewer, which holds the
answer's inline images and all mentioned ones, with the written path as the
caption. The strip is a safety net for agents that ignore the instruction to
show their pictures (`packages/chat-blocks/src/rule.ts`); that instruction
never mentions it.

**A picture in an answer takes its place before it loads.** Until 2026-12-27 a
Markdown image had no height until it loaded, and inside the transcript's
scroller `loading="lazy"` starts only once the picture is on screen: a reader
going up the history saw the text under each one jump by up to 280 px. Now an
answer in the conversation reads the size from the first bytes of the file as
its row mounts (`useImageSize` in `markdown/imageProbe.ts`: a 2 KB `Range`
request to `/api/files/raw`, 128 KB when a photo's camera data comes first;
PNG, JPEG with its orientation flag, WebP and GIF in
`markdown/imageHeaderSize.ts`, anything else by loading it). Three reads run at
once, so they never hold all of the six sockets a phone's relay gives one
origin: first what stands above the lower edge of the window, the nearest to
the reader before the rest, since only what grows there moves the text in view.
A chat that was left has no more of them read. The size becomes the
picture's box (`.md-img[data-sized]`), exactly the one it has once loaded, and
is remembered for the row's next mount. The picture itself still waits until it
is in view. One from the web tells its size only by loading, so it starts
three screens before the reader gets to it (`useNearView`). A ```` ```page ````
block starts one screen before, and one that ran on this device before stands
at the height it had then. A web picture that is still on its way when it is in
view, or a page a hard flick reaches for the first time, pushes down what is
under it, like on any page.

The viewer's bar also carries Copy image (`imageClipboard.ts`: the picture
itself, always as PNG because clipboards take nothing else, a moving picture as
its first frame; hidden where the page has no clipboard to write, such as a
plain-http address), Save (an `<a download>` on the same URL; the
mobile bridge turns it into a native share) and, only when
`navigator.canShare({ files })` is true, Share (`mediaViewerShare.ts`). Keys:
`+`/`=`/`-` zoom, `0` resets to fit, arrows pan while zoomed and page
otherwise; none fire from a text field. Transparent pictures sit on a
token-based checkerboard. Every shown name goes through `mediaViewerName.ts`
(bidi/control characters stripped, 120-character cap, localized "Image N"
fallback; the download name also loses path separators), and one polite
`role="status"` region announces "picture n of m", a copy's result and load/share
failures. An image file's link in a chat has its own right-click menu (Open
file, Copy image, Copy path), as do image files in the Files tree and the file
pane's actions; those report through the shared notice. A picture itself keeps
the browser's menu, and the desktop app adds its own Copy Image to it
([desktop](desktop.md#native-menus)). Nothing may lie over an idle picture, or
that menu no longer finds it.

## 7. Disposal, lifecycle, and failure isolation

- Every `host.*.register*` returns an `Unregister`. The activation scope also
  tracks host registrations and disposes them on package disable, even if a
  package author forgets one callback. Still return cleanup for timers and
  other non-host resources.
- Cross-owner collisions throw. Same-owner replacement is identity-safe; a
  superseded unregister is a no-op.
- Slot contributions and widget instances render inside their own error
  boundaries — a broken contribution disappears alone. A broken project-context
  snapshot is isolated the same way.
- Package catalog metadata loads for every installed web package; modules and
  CSS load only for enabled packages. A failed bundle logs and retries on a
  later enable without taking other packages down.

## 8. Tests expected for UI work

- Registry logic (pure, DOM-free): `apps/web/test/slots.test.ts`,
  `surfaces.test.ts`, `workspaceSurfaces.test.ts`, `widgetCatalog.test.ts`,
  `widgetLayout.test.ts`, `settingsRegistry.test.ts`, `capabilities.test.ts`.
- Entry loading: `apps/web/test/webEntries.test.ts`,
  `packageActivation.test.ts`, `packageLifecycle.test.ts`,
  `webPackageDiscovery.test.ts`, `packageRegistry.test.ts`,
  `packageContainment.test.ts` (boundaries), `packageWorkspace.test.ts`
  (filter/layout unit tests), `projectContext.test.ts`.
- Mounted-slot rendering: `slotHostMounted.test.ts`,
  `workspaceHostMounted.test.ts`, `widgetWorkspaceUx.test.ts`.
- Phone layer stack: `mobileLayerStack.test.ts` (decisions),
  `mobileLayerStackMounted.test.ts` (Workspace layer lifecycle, the
  keep-alive resume-target regression, Close forgetting the package),
  `paneCloseFocus.test.ts` (no text entry takes focus on a touch close),
  `stackNavigation.test.ts` (real
  Chromium geometry: layer order, RTL, no exposed Chat, tap swallowing),
  `edgeSwipeBack.test.ts` and `mobileGestures.test.ts` (interactive Back),
  `packageWindowExitMounted.test.ts` (a window a Back swipe springs out stays
  rendered through the spring),
  `swipeSurface.test.ts` (claiming, yielding, release, hand-off lifetimes),
  `shellSwipe.test.ts` (gates, setting), `phoneShellSwipes.test.ts` (mounted
  Navigator/Workspace peek, open, cancel, close, setting and top-layer gates),
  `stackNavigation.test.ts` "a released swipe…" (Chromium hand-off geometry)
  and "a Workspace that settled back…" (no forwards fill under the next
  swipe), `nativeMobile.test.ts` (native Back pops one layer).
- Desktop package window motion: `packageWindowMotion.test.ts` (Chromium:
  the floating glide's geometry and compositor-only properties, the docked
  content's fixed width, one clock per window, RTL, a moved window, the
  focused split's rail side, reduced motion), `packageWindowExitMounted.test.ts`
  (kept-alive panes stay mounted through an exit), `packageWindow.test.ts`
  (the CSS and `ContextRail` contract), `railLauncherStability.test.ts`
  (Chromium, every interface style × window layout × floating columns, plus
  borders, a mirrored shell and the desktop caption band: no launcher moves
  when a window opens, pins, fills the workspace or leaves; a floating
  window's top and bottom edges are the column's own; the host keeps its
  frame; the tablet cluster's morph starts and ends on the idle cluster; the
  column's corners survive the largest Corner rounding).
- Surface motion: `surfaceMotion.test.ts` (Chromium: exit ghosts, phone
  Settings arrival edge, stages and dismissal, the covered Navigator, sheet and
  dialog edges, the anchored confirmation (`anchoredAlert.test.ts` places it),
  the toast, the RTL-mirrored tablet drawer; plus the exit
  wiring), `sheetDrag.test.ts` (drag-to-dismiss), `swipeSurface.test.ts`
  (catch-up, catching a spring-home, lost touches, owners, extent),
  `settingsNavigation.test.ts` "phone Settings knows the edge…" (origin, stage
  stack, native Back) and "a swipe on a page's own sub-view…",
  `workspaceEditor.test.ts` "the Workspace leads with
  Back…", `attachmentPreviewGestures.test.ts` (media viewer paging,
  pull-down, mouse click/wheel zoom, and a zoomed image that never pages),
  `mediaZoom.test.ts` (pinch, double tap, pan bounds, mouse click/wheel zoom,
  a mouse pan with the browser's image drag refused, no close click after a
  drag).
- Rail drag: `railDrag.test.ts` (preview and persist model, the removal
  distance and its hysteresis), `railDragRemove.test.ts` (mounted pointer drag:
  the verdict, put-back near a rail, off screen and on a rail that cannot lose
  the icon, the poof's lifecycle, reduced motion), `railExternalDrag.test.ts`
  (icons dragged in from a window), `headerRail.test.ts` (`removeRailItem`).
- Feature UI logic that is DOM-free lives in the package's own
  `packages/<feature>/test/` (plain `node:assert`, `node --test`).

## 9. Review checklist (web UI work)

- [ ] Correct owner: feature UI in `packages/<feature>/widgets/`, not `apps/web`
- [ ] Registration through `@polyth/web-sdk`, not host internals or `window.*`
- [ ] Existing `UiSlot` used; no host edits for a feature
- [ ] Existing primitive checked before creating another (see `components.md`)
- [ ] Canonical tokens used; CSS scoped to the package root (`styles.md`)
- [ ] Container/mobile behavior considered
- [ ] Focus/keyboard/error/loading/empty states considered where applicable
- [ ] Disposal implemented for every registration/subscription
- [ ] Model-visible content appended before display; UI state not logged
- [ ] Relevant tests added/updated; package containment respected
- [ ] All consumers checked after any shared contract change
