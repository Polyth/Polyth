# Mobile interaction frame and wallpaper

`apps/web/src/mobileViewport.ts` measures the visual viewport. The final
`mobileViewport.css` import owns the compact web frame; the base rules in
`styles.css` remain desktop/pre-measurement fallbacks, not mobile geometry
truth. Electron retains its original frame and transparent-window handling.

## Separate geometry from paint

- `--visual-frame-top` and `--visual-frame-height` are the interaction frame.
  With the keyboard closed, the frame is the **layout viewport**, measured from
  `document.documentElement.clientHeight` (the `100vh` box), not from
  `window.innerHeight`. iOS WebKit reports `innerHeight` as the visual band:
  floating browser toolbars and the installed-PWA home-indicator band shrink it
  without shrinking the surface the shell must paint, so a frame sized from
  `innerHeight` ended above the screen and left a permanent strip below `.app`.
  `clientHeight` stays stable while the toolbars move and keeps the document
  exactly as tall as its containing block, so no scroll range can appear while
  the keyboard is closed. A closed-state chrome delta at or above
  `KEYBOARD_MIN_INSET` (96px) is still classified as a keyboard and would keep
  the frame at the visual band; that threshold is the boundary to revisit if a
  device reports taller floating chrome. Keyboard detection additionally
  compares the visual band against a detached, off-flow `100vh` probe, so an
  engine that shrinks `innerHeight` and `clientHeight` together (iOS standalone)
  still flips `body[data-keyboard="open"]` and drops the installed-app `100vh`
  fill. The probe never becomes the frame itself, so `100vh` cannot outgrow a
  WebView that excludes browser chrome (Android Chrome). When the keyboard
  covers the layout, the frame uses `visualViewport.offsetTop` as its separate
  top coordinate and `visualViewport.height` as its height, because that is the
  only measurement that tracks the keyboard. The mobile chain consumes
  **`--visual-frame-bottom`** (top + height), not the height alone: when Safari
  pans the visual viewport to reveal the composer above the keyboard, an app
  bounded only by the visible height stays at the document origin and the rest
  of the panned band paints the canvas — reported as a strip covering most of
  the screen while typing. That pan offset is `visualViewport.offsetTop`, which
  Safari bounds inside the layout viewport. `--visual-bottom` is the
  compatibility alias of the same lower edge; `--visual-vh` still publishes the
  visual band for sheets and pickers.
- `visualViewport.pageTop` and `window.scrollY` are document pan coordinates,
  not frame dimensions. They must never be added to CSS height: Safari can
  auto-pan a focused editor while retaining the full layout viewport, and a
  document-level pan would grow the box past the layout viewport and restore a
  scroll range. The mobile `#root` is an in-flow, vertically bounded frame that
  may follow `visualViewport.offsetTop` but never the document scroll; internal
  timelines and sheets own their scrolling. Neither root nor app may enforce a
  `100dvh` minimum over the measured frame. The composer stays in normal
  flex/sticky flow.
- **Do not size the mobile `html`/`body`/`#root` chain from the viewport while
  the keyboard can be open.**
  Safari resolves `height: 100%`, `100vh`, `100dvh` — and the containing block
  of a `position: fixed` box — against the *large* viewport, which the
  on-screen keyboard does not shrink. Measured on iOS 26 (Safari): with the
  keyboard open `innerHeight` fell to 428px while
  `html { height: 100% }` still computed to 775px. That leaves 347px of scroll
  range, which Safari immediately pans to the end, carrying the whole shell off
  the top — `sY 347`, `root -347..81`, composer pinned under the status bar.
  Two separate attempts failed here: `position: fixed` on `html`/`body`, then
  on `#root` alone. The fix is that every box from the document root to `.app`
  takes the measured `--visual-frame-bottom`, which is the only value that
  tracks the keyboard. `.app` may use `height: 100%` because its parent already
  carries measured pixels.
  `apps/web/test/mobileFoundation.test.ts` rejects `100%`/`vh`/`dvh` and any
  `position: fixed` in the measured chain block; `mobileViewportFrame.test.ts`
  asserts a `static` chain and `scrollHeight <= innerHeight`.
- **Until `mobileViewport.ts` measures, the chain resolves the `tokens.css`
  defaults (`100dvh`).** The Connection Hub never runs `mobileViewport.ts`,
  so it lives on those defaults. An engine without dynamic viewport units
  (Android System WebView before Chromium 108, still possible on our
  minSdk 24) drops `100dvh` at computed-value time. The chain then became
  `auto` and grew to its content under `overflow: clip`, so nothing scrolled
  and the pairing check's Confirm button stayed below a small screen.
  `tokens.css` therefore re-declares the frame defaults as `100vh` under
  `@supports not (height: 100dvh)`. That is the WebView's own height in the
  native app. In an old browser it is the large viewport, which is still
  bounded where `auto` was not. Measured pixels override both as soon as
  `mobileViewport.ts` runs. Guarded by `mobileFoundation.test.ts`.
- The installed iOS web app fills the large viewport while the keyboard is
  closed. `@supports (-webkit-touch-callout: none)` +
  `@media (display-mode: standalone)` gives unused `body`/`#root`
  `min-height: 100vh`, and the rule is disabled under
  `body[data-keyboard="open"]`. iOS standalone has a long-standing WebKit
  geometry bug where `100dvh` and `window.innerHeight` can both stop above the
  Home-indicator canvas of the physical screen; no DOM measurement can reach
  that band, while `100vh` (the layout viewport) has historically painted it
  correctly. Android Chrome is deliberately excluded: there `100vh` can exceed
  the WebView, and a clipped (`overflow: clip`) shell could not reach its
  composer. The short viewport belongs to installs whose page runs under the
  status bar (the old `black-translucent` tag). Since 2026-12-03 `index.html`
  ships the opaque bar (see *No blur in the installed web app* below): its page
  starts below the clock with no top inset, and `100vh` is reported to include
  the bar (WebKit bug 316008), so the fill is
  `min(100vh, env(safe-area-inset-top) × 10000)`: `100vh` under the bar, 0
  below it. `mobileViewportFrame.test.ts` runs both installs through the
  standalone-cascade fixture; not device-verified.
- Safari 26 and Chrome honour `interactive-widget=resizes-content`, so the
  layout viewport is already the visible band there and the measured frame
  collapses to a no-op. The frame exists for engines and standalone modes that
  keep the layout viewport tall.
- WebKit keeps its own text-input accessory (the floating form assistant above
  the keyboard) **inside** the keyboard frame iOS reports, but the page only
  ever sees that frame as its own visual-viewport inset. On iOS the measured
  band therefore ends above the space the OS still leaves visible, and the
  phone composer floated that difference above the keyboard — reported as a
  large gap between the composer and the keyboard. While the keyboard is open
  in a compact frame on WebKit (`CSS.supports("-webkit-touch-callout",
  "none")`), `mobileViewport.ts` extends the published lower edge,
  `--layer-frame-bottom`, by `--keyboard-accessory-band` (48px: the measured
  height of the iOS 26 floating assistant; the token is read once) — the edge
  the app chain and every full-height layer end on. An engine that resizes
  the layout viewport with the keyboard already ends the frame at the
  keyboard, so extending it would push the composer under the keyboard — the
  edge is never extended outside WebKit. The canvas keeps painting whatever
  band remains, so this cannot leave an unpainted strip. The native iOS app is
  WebKit too, but the Capacitor keyboard plugin hides the form accessory
  (`hideFormAccessoryBar` defaults on) and, with `KeyboardResize.Native`, sets
  the WebView frame to window height minus the keyboard height, so the frame
  already ends at the keyboard. The band pushed the composer's lower rail 48px
  under the iOS keyboard there (device report 2026-10-10), so it is never added
  while the native plugin's inset drives the frame (also published as
  `body[data-keyboard-source="native"]`, `"viewport"` otherwise). The decision
  used to live in CSS (`@supports` rules on `html`/`body` keyed on
  `body[data-keyboard]`, an `html:has(body[data-keyboard-source="native"])`
  override); every keyboard state change then restyled the whole app (see
  *Restyle cost* below). `mobileViewportFrame.test.ts` and
  `mobileViewportLayers.test.ts` model the published edge with and without the
  band, `mobileViewportResume.test.ts` runs the decision itself (Chromium
  cascade + source-inspected plugin, not device-verified). Re-measure the token
  on a new iOS keyboard or accessory design: on the reported device the
  reserved band above the assistant measured 60–69px with the composer's own
  4px optical gap on top, so the composer now sits 12–25px above the assistant
  instead of that whole band.
- **Following the native keyboard (iOS app).** The plugin resizes the WebView
  only after the keyboard's slide plus 0.2 s, so a frame that waits for it
  leaves the docked composer behind the rising keyboard until it pops up (and
  in front of the falling one on close). `apps/mobile/src/nativeBridge.ts`
  passes `followKeyboard: true` with the plugin's `keyboardWillShow` height and
  its `keyboardWillHide` (iOS only — Android's WebView is resized by the window
  insets and keeps measuring), and the page follows the keyboard itself:
  - **The WebView no longer resizes (since 2026-12-16).** At install the
    bridge switches the plugin to `KeyboardResize.None` and holds the
    WebView's own scroll view at the origin (`Keyboard.setScroll`), then
    tells the page (`setKeyboardOverlay` → `setNativeKeyboardOverlay`). The
    keyboard slides over a full-size WebView; the page alone moves its frame
    and ignores `visualViewport` (WebKit still cuts it at the keyboard the
    moment it sets off). Every resize-based path below stays as the fallback
    for a shell that still resizes (the mode switch failed, an older build).
    Why: with a resized WebView every keyboard move waited for the page to
    commit at the new size. The 2026-12-15 growth (`growWebView`, below)
    moved that wait in front of the keyboard instead, and the device still
    showed the composer dropping late while the chat was laid out again
    under the keyboard (report 2026-12-16). Opening: the ride is unchanged,
    and the frame commits at slide + 80 ms, with no resize to wait for.
    Closing: the frame grows to the full WebView at once and the docks and
    the transcript at its tail glide down from where they were. Never ride a closing keyboard first over the
    keyboard's frame and commit it later (tried 2026-12-16): the rides ran on
    the compositor, the commit waited for the main thread, and on the device
    the transcript slid out of the old frame. The top of the chat went blank
    and the rest was cut at the keyboard's old edge (report 2026-12-17).
  - **A docked composer's keyboard never reaches `<html>` (2026-12-17).**
    Over the overlaid keyboard the frame of a keyboard that opened for a dock
    (`servingDock`, decided when it opens) is committed on `#root` alone:
    `--keyboard-layout`, a registered non-inherited length written inline on
    `#root`, which `mobileViewport.css` subtracts from its height. The root
    variables keep the closed frame (`100dvh`, `data-keyboard-frame="native"`).
    Measured on an 11,700-element transcript in Chromium: the root write cost
    ~330 ms of style recalc at each commit — the landing stalled for ~430 ms,
    and on the way down the composer stood still for ~490 ms before it set off
    — and the transcript's collapsed code blocks (sized by `--visual-vh`)
    changed height under the eye. On `#root` a commit costs ~3–20 ms and the
    closing glide sets off with the keyboard (it is on a dynamic frame, so no
    `afterCommit`). Nothing the dock's keyboard leaves on screen reads the
    frame variables: popovers place themselves from the metrics, the
    composer's editor cap follows `--composer-band`, and sheets, dialogs and
    full-height layers take the keyboard down before they open. A keyboard
    for any other field still publishes the band on `<html>`, and its body
    state is `data-keyboard-source="overlay"`, so a full-height layer takes
    that band as in a browser (the `"native"` rule assumes a WebView that
    ends at the keyboard). The caret is hidden (inline `caret-color` on the
    field) from the opening ride until 250 ms after the landing: WKWebView
    draws it as a native layer that ignores transforms, so it stayed behind
    and flew after the riding composer. A constant-height transcript (a
    scroller extended under the composer) was weighed and left out: after
    this the commit's layout costs 1–2 ms, and Timeline already compensates
    its scrollport resize before paint.
    `nativeKeyboardMotion.test.ts` ("over a WebView the shell never
    resizes…") samples every frame of a show and a hide on the keyboard's
    spring; the hide must have the full frame and a transcript top that
    never moves down from its first frame, neither move may write to
    `<html>`, and the caret is hidden while the show rides. Not device-verified. Open
    questions for a device: whether WebKit pans anything with the scroll
    view held, and how the keyboard's translucent corners look over the
    page's own canvas (not the WebView background any more).
  - **The keyboard state and the frame are published apart.** The state —
    `body[data-keyboard]`, `[data-keyboard-source]`, `[data-band]` and the
    metrics React reads — follows the keyboard at once. It is cheap: only
    descendant rules react to it. The frame — the root variables above,
    `html[data-keyboard-frame]` and the chain heights — restyles the whole app
    (*Restyle cost*), so `setNativeKeyboardInset` keeps two insets, where the
    keyboard is going and what the published frame reflects.
  - **The native app's frame is its WebView's own dynamic viewport.** The
    plugin (iOS) and the window insets (Android) end the WebView at the
    keyboard, so the frame the measurements describe is normally the WebView
    itself. `bootstrap.tsx` starts the viewport with
    `nativeFrame: isNativeMobile()`, and while the published frame would be
    exactly the WebView — top 0, no accessory band (never added in the native
    app), its height and `--visual-vh` within 1px of a detached `100dvh`
    probe — the variables are written once as `100dvh` (`--visual-frame-top`,
    `--visual-offset`, `--keyboard-inset` as `0px`) with
    `html[data-keyboard-frame="native"]`, and are not rewritten while that
    holds. A WebView resize then moves the frame by itself and restyles only
    the boxes that use the variables. Measured in Chromium on a 9,919-element
    transcript with the real `main.css` (`UpdateLayoutTree` element counts,
    emulated native keyboard): closing the keyboard restyled 12,626 elements
    (~200 ms) on the pixel frame and at most 11 (~6 ms in all) on the
    dynamic one. The check is a measurement, so an engine whose dvh does not
    follow its WebView keeps pixels; a browser never takes this path
    (Safari's dvh ignores the keyboard). Pixels return only while the frame
    must differ from the WebView: a field's keyboard projected before the
    deferred resize (below), which goes back to `100dvh` once the resize has
    landed — a second whole-app restyle, paid while the keyboard stands
    still. Per open/close cycle that moves the field's restyles from
    *set-off + close* to *set-off + landing*, and removes both of a ridden
    composer's (*commit + close*). Not device-verified: WebKit's dvh in a
    resized WKWebView is checked by the probe at runtime, not measured here.
  - **A keyboard that covers more is ridden first, then committed.** When the
    text entry the keyboard serves sits in a composer dock (the conversation
    dock or the new-chat hero dock, `focusRidesKeyboard()`), the frame keeps
    its keyboard-closed layout and `keyboardRide.ts` moves the dock and the
    transcript with WAAPI `transform` animations: keyframes sampled from the
    keyboard's curve, run by the compositor (Core Animation on iOS), so no
    main-thread stall can make the composer fall behind the keyboard. The
    transcript column (`.timeline-wrap`) always rides with its dock, so its
    lower edge never reaches under the composer; its children ride the
    difference to where the transcript itself goes. The transcript says so
    itself (`timelineForecast.ts`: where its own follow rests once the layout
    has changed): a followed tail goes with the composer (the difference is
    then ~0); a prompt at the top, a short answer over blank and a reader up
    in the history go nowhere (they ride back and the rows keep their place).
    A scroller with no forecast moves by the height its rows really take
    (`contentExtent`), not by `scrollHeight`, which is never less than the
    scroller's own height: read from `scrollHeight`, a transcript shorter
    than its view (a new chat with a person) rode up by the whole
    keyboard and every row left the top of the screen until the frame
    landed. A dock that slid over a still
    transcript left the two layers' paint order to the engine, and iOS WebKit
    painted the transcript over the composer (device report 2026-11-02, an
    older chat scrolled up from its end; pixel-sampled: the text kept full
    brightness on the glass card). The column now ends at the composer on
    every frame of the ride, the landing and the closing glide, so that
    order is never on screen. On the new-chat screen the hero body
    (`.hero > .hero-body`) rides with its dock: the keyboard state moves its
    content column from the middle of the screen to the top (the empty state
    yields, `styles.css`), which used to land on the keyboard's first frame
    (~260px). The body rides rather than the column because it scrolls and
    clipped a column carried past its edge. Its end is the dock's
    not-yet-reflected move times the share of a frame move its alignment
    passes to the column (`justify-content: center` ½, top 0), so a dynamic
    frame's growth back after a close is taken out of it like a dock's
    (`holdRidesAcrossFrame`) and leaves no residual. The body is never primed
    as a layer: `will-change: transform` would hold while the editor has
    focus and make it the containing block of the fixed panels inside it
    (the phone's Add widget sheet). A finished ride still holds its end (`fill`),
    and the landing's commit reads it as such: read as unmoved, the
    children holding a reader's rows made the commit jump them up by the
    keyboard's height and glide them back over 180 ms (Chromium, every
    landing frame sampled). Each ride starts from where the rider
    is (a FLIP of the state switch: the dock's anchor is the composer card's
    bottom, since rows and clearances change with the state) and is placed on
    the keyboard's clock with a start time, not a `currentTime` measured
    against the last frame. The frame commits once the keyboard has landed:
    on the plugin's WebView resize (the layout height reaching the closed
    layout minus the keyboard) or, at the latest, `max(slide + 80 ms, 700 ms)`
    later. The commit measures where the riders really are and glides any
    residual away (180 ms); a correct prediction leaves none. The commit's
    whole-app restyle then costs nothing visible: the keyboard is still. On
    the dynamic frame there is nothing to write: the WebView resize has
    already moved the layout under the docks before any script runs, so
    `holdRidesAcrossFrame` (`keyboardRide.ts`) first shifts each ride by that
    move on its own clock, and the commit's snapshot reads where the riders
    are on screen. A dock and its column's lower edge hang from the frame's
    lower edge and take the move out of their rides; the column's top does
    not move, so its children ride the shift back, less whatever the resize
    clamped out of the transcript's scroll offset. Without that shift the
    composer jumped 336px on the landing frame. The commit is the keyboard's
    final geometry, so it bypasses the Safari [settle window](#keyboard-open-settle-window): after the WebView resize
    the frame shrinks with the editor focused, and a commit held there for two
    frames let the residual start from the old layout — the composer dipped,
    then the frame landed under the glide and flung it ~290px up before it
    settled.
  - **A keyboard that covers less commits at once.** On a pixel frame,
    closing (or a shorter keyboard) publishes the frame immediately — the
    closed layout is projected from the largest keyboard-closed layout seen
    at this width while the plugin still has the WebView at the keyboard's
    size (up to 1 s, released by its resize) — and the riders glide from
    where they were. The restyle is paid inside that event (the ride reads
    the new layout synchronously), so the glide starts on the next frame and
    is never advanced into the stall: it trails the keyboard by the stall
    rather than jumping. The dynamic frame is never projected: it grows with
    the WebView (10 ms after `keyboardWillHide`), and nothing is written.
    A ridden dock's ride is aimed at where the grown WebView will put it
    (the keyboard-closed layout minus the remaining keyboard, minus the
    WebView now) but waits at its start (`held`): until the page commits a
    frame at the grown size the WebView shows only the frame it had, and a
    dock that set off with the keyboard at once glided out of it (device
    report 2026-12-07: the composer vanished while the keyboard closed).
    When the WebView has grown, `landGrowth` takes the growth out of the
    rides with `holdRidesAcrossFrame` and sets them off from where they
    waited (`releaseHeldRide`), all on one start time, on the keyboard's
    curve run in the time the keyboard has left (never under 180 ms): the
    composer sets off late by the wait but lands with the keyboard. Set off
    on the whole curve it trailed the keyboard to the end and landed late
    by the wait. The wait itself (the plugin's 10 ms plus the page's commit
    at the grown size, about 100 ms on a device) cannot be ridden from the
    page, so the page avoids it where it starts the close itself (below);
    this held ride is what is left for a keyboard that leaves on its own
    and for an app build without `growWebView`. A residual glide cleans up
    after
    `max(slide + 80 ms, 1 s)` in case the WebView never grew back.
    **The WebView grows back before the keyboard sets off.** Nearly every
    close starts in the page: a tap elsewhere (the mousedown that takes
    focus from the editor) or `releaseKeyboard()` (`dismissKeyboard`,
    `afterKeyboardClosed`). For a docked editor on the dynamic frame whose
    keyboard has landed, `growBeforeRelease` holds that blur back (the
    mousedown is cancelled; the click still follows), captures the riders
    and asks the shell to set the WebView back to its keyboard-closed size
    behind the keyboard: `PolythKeyboardMotion.growWebView`
    (`SceneDelegate.swift`), handed over as `setWebViewGrowth`
    (`nativeBridge.ts`, offered only when the shell lists the method). On
    the resize that follows, `landPreGrowth` takes the keyboard out of the
    layout's account (`frameNativeInset = 0`), holds every rider where it
    was with a `hold` ride (`keyboardRide.ts`), and blurs the editor. The
    keyboard's hide then finds the page committed at the grown size, the
    closing ride is an ordinary one aligned with the keyboard, and the
    composer sits on the keyboard from its first frame (Chromium replay:
    4–8 px every frame, against a gap of up to 165 px that closed over
    200 ms). The cost is the growth's round trip between the tap and the
    keyboard setting off, never more than `PRE_GROWTH_WAIT_MS` (160 ms):
    the editor is blurred then whatever the shell did, and a growth that
    lands later is the held ride above. While the WebView is grown under a
    keyboard that is still up (`preGrown`) the frame is the layout
    viewport whatever the visual viewport reports. A keyboard that stays
    after all (focus went to another field) gets its WebView back from the
    shell after 0.3 s, unless the keyboard moved meanwhile, and the frame
    lands as after an opening (`settleOnResize`). Not device-verified: the
    Swift compiles only in CI, and what WKWebView reports while it reaches
    under a visible keyboard has not been observed.
    The column grows with the WebView at its tail, which clamps the scroll
    offset of a transcript at (or near) its tail: those rows ride down with
    the composer by that much from the start, as the projected pixel frame
    glides them. Held only on the docks, the column was left the
    keyboard's height under the composer until that cleanup.
  - **The strip a closing keyboard uncovers shows the page's colour.** The
    plugin grows the WebView back 10 ms after `keyboardWillHide`, and the
    strip the keyboard slides off stays unpainted until the page commits a
    frame at the new size: after the frame commit's whole-app restyle and
    whatever the closing gesture rendered. WKWebView shows its scroll view's
    background there, which Capacitor sets to the launch colour
    (`backgroundColor` in `capacitor.config.ts`). Device report 2026-11-02
    (navigator search closed, Midnight): a flat `#07091b` band exactly the
    keyboard's height (345 pt on a Pro Max) for about a second.
    `PolythRootBridgeViewController` (`SceneDelegate.swift`) keeps the
    WebView's and its scroll view's background on the canvas colour WebKit
    reports for the page (`underPageBackgroundColor`, observed without an
    initial value, so the launch keeps the brand night until a page has
    painted), so whatever wait remains reads as the page. On the dynamic
    frame (above) the close writes nothing to `<html>`, so that frame costs
    only the boxes that use the frame variables; on a pixel frame the
    closed projection's whole-app restyle is still in front of it.
    Source-checked in `apps/mobile/test/nativeBridgeLifecycle.test.ts`; the
    Swift is compiled only in CI and is not device-verified. That canvas
    colour is the root's `background-color`, which with a wallpaper used to
    be the system-bar colour: device report 2026-12-07 (Signal Bloom dark,
    chat with the keyboard closing) showed a flat `#173a3b` teal strip under
    the dark wallpaper. The native app's root therefore keeps the
    wallpaper's bottom-edge tone (see "the band below the document" below);
    guarded in `apps/web/test/mobileViewportFrame.test.ts`.
  - **No system edge band.** On iOS 26+ a scroll view draws a scroll edge
    effect (a blurred, tinted band) over its content under the status bar and
    home indicator. Device report 2026-11-10 (build #231): a grey band the
    status bar's height over the page, the launch veil included. The same
    controller hides all four edge effects of the WebView's scroll view; the
    page paints its own chrome behind the bars. Source-checked in the same
    test; device-verified 2026-11-10 (1.2.327).
  - **No blur in the installed web app.** Device report 2026-12-03, with a
    screenshot showing no Safari bars: the Home Screen web app blurred the
    top half of the floating islands, as in the 2026-11-15 report below,
    which the Safari-tab strip never fixed. With
    `apple-mobile-web-app-status-bar-style: black-translucent` the page runs
    under the clock, and newer iOS lays a system blur over roughly the top
    110px of such an app (measured by others on iOS 27.0; iOS 26.6 still
    showed a clear bar). No page content removes it, neither a solid fixed
    strip nor an opaque header; `default` has no blur. Polyth's tag had been
    `black-translucent` since 2026-09 and the island geometry was unchanged
    since 2026-10-01, so the blur came with iOS. `index.html` now ships
    `default`: the status bar is opaque, above the page, in the
    `theme-color` that the inline script seeds and `backgrounds.ts` keeps on
    the wallpaper's system-bar colour, and the page's top inset is 0, as in a
    Safari tab. `theme.ts` no longer rewrites the tag, because iOS reads it
    only when the app is added to the Home Screen: an older install keeps the
    blur until it is removed and added again. Guarded by
    `backgrounds.test.ts`; not device-verified.
  - **Safari has no switch for that band.** iOS Safari draws the same soft
    band under the status bar, and it reaches into the page: report
    2026-11-15, the floating islands' icons blurred in their top half in the
    browser only (most likely the Home Screen app, above). WebKit's top-edge
    hit test (middle of the edge, 4px down, `pointer-events` ignored) looks
    for a fixed or sticky box at least 90% of the viewport wide
    (`LocalFrameView::fixedContainerEdges`). In a Safari tab, WebKit hides the
    band when it shows a top colour extension, which needs that fixed edge and
    an obscured top inset (`_shouldHideTopScrollPocket`,
    `_updateFixedColorExtensionViews` in WebKit main, read 2026-12-03). The
    2026-11-16 reasoning that a backdrop filter fails because its "multiple
    colours" edge has no colour does not match that source: such an edge
    still gets an extension in the under-page colour. Both strips were
    probably judged in the Home Screen app, where neither can act. Device
    report 2026-11-16: an identity-filter strip left the band in place. So in
    the iOS browser only
    (`@supports (-webkit-touch-callout: none)`, not standalone, no
    `body[data-native-platform]`) the phone header's `.phone-top-edge` is a
    solid strip from the top down to the islands, filled with the canvas
    colour (`--bg`, or `--app-system-bar-color` over a wallpaper), under the
    islands, no taps (`styles.css`). Replayed in Chromium by
    `apps/web/test/phoneTopEdge.test.ts`; not device-verified.
  - **Safe area after a load.** WebKit can give a freshly loaded document a
    zero `env(safe-area-inset-*)` until the WebView's next visible-rect
    update. Device report 2026-11-10: the phone bar sat under the status bar
    on launch until a keyboard or navigation moved the WebView. The same
    controller nudges the WebView's frame (and puts it back) after every
    finished load and on appear, so WebKit sends the current insets. Never
    from `viewSafeAreaInsetsDidChange`: the WebView is the root view, so the
    nudge changes its safe area and re-enters that hook (1.2.329 crashed at
    launch that way). Device-verified 2026-11-10 (1.2.330).
  - **Only composer docks ride.** A Settings, navigator or module field takes
    the frame at once, as before: those layers anchor to the frame variables.
    Reduced motion (OS or in-app) never rides.
  - **Layers are primed.** A layer created when its animation starts is
    painted first and shows the ride late, so a touch or focus on a docked
    composer marks the dock, its transcript column and the column's children
    `data-keyboard-rider` (`will-change: transform`) until no keyboard ride
    can follow (1.5 s idle, not while the composer holds focus). The column
    and its children are primed together: one promoted a frame after the
    other would let the rows jump by the keyboard's first step.

  A long draft's editor is capped at 18% of the band while the native keyboard
  drives the frame: the Composer publishes the band the keyboard leaves on its
  own root as `--composer-band` (restyling only the composer, at the start of
  the slide), and the cap eases there on the keyboard's curve. As `18dvh` the
  cap only shrank when the deferred WebView resize landed (~11px on a Pro Max,
  ~50px on an SE); as a root variable it would wait for the commit. Where the
  WebView resizes with the keyboard (Android) the band is the dvh it replaces.
  A dock that mounts behind an open keyboard settles with
  `animation-duration: 0s`; its entrance is never switched off by name, because
  restoring the name on close replayed it (the composer faded in from nothing
  on every keyboard close). The composer's resting row ⇄ engaged card switch
  eases on the keyboard's curve (`composerMorph.ts`, `data-composer-morph`,
  content held at the card's bottom edge, so the ride moving the dock never
  conflicts with it) and must end where the card settles. Build 17 on the
  device ended ~10px taller and snapped back: the morph measured its end while
  the editor still had the resting row's 46px height (the auto-grow was a
  passive effect), and the model line (`.composer-config`, `flex: 1 1 auto`)
  absorbed the difference. Now the auto-grow is a layout effect declared
  before the morph, the rows are frozen while the edge rises, and a row that
  changes mid-way (the band turning short at `keyboardWillShow`, a late
  render) re-aims the morph (`hostComposerMorphKeyboard.test.ts` in Chromium,
  `composerMorphEditorHeight.test.ts` on the mounted Composer). The one row
  that is not frozen is the editor (`.composer-input`, `overflow: clip`): it
  opens between the model line, which holds the rising top edge, and the rail
  at the bottom one. Held at the bottom edge with everything else, the model
  line slid ~25px down against the top edge after it had come into view. The
  morph counts the editor at its content's size and watches its content, not
  its box; the model line stays transparent while the card is too short to
  hold it at the top and fades in in place, on an opacity animation with the
  morph's id and timing so a reported keyboard curve re-times both alike.
  A row the resting row shows as well (a people chat's To line) is on screen
  in both states and never fades, and it keeps one box in both: it stands out
  of the resting row's insets (`--composer-row-inset-start/end`) and takes a
  whole line by `inline-size: 100%`, never by `flex-basis: 100%`. In the
  engaged card, a column, a 100% basis was the card's height: the To line
  took all of it, the morph's settled height grew by the other rows, the line
  grew with the card, and on every frame the card grew past the top of the
  screen with the editor under the keyboard (device report 2026-12-03, a new
  chat with a person; `composerPeopleDraftKeyboard.test.ts`).
  Resting runs the same morph backwards on the engaged rows (the row is
  presented only in the morph's `finish` frame; see `docs/dev/ui.md`), so the
  rest morph's opacity, control and editor glides carry the same id and
  follow a reported keyboard-hide curve too. The editor glide moves the
  editor's box, so the settled-height measurement subtracts its translation
  (it overshot the card by ~10px and snapped back), and the editor row is
  still recognised as the opening row while it stops clipping.

  The tokens (`--motion-keyboard`, 250 ms on one bezier) are only the
  fallback: UIKit moves the keyboard on a private spring (curve 7) whose real
  length differs from its nominal 0.25 s. The iOS app's `PolythKeyboardMotion`
  plugin (`SceneDelegate.swift`) replays that curve on an invisible probe view
  with every `keyboardWillChangeFrame`, reads back the Core Animation (spring
  mass/stiffness/damping or bezier, real duration) and sends it with a
  wall-clock `sentAt`. `apps/mobile/src/keyboardMotion.ts` keeps only plain
  numbers; `setNativeKeyboardMotion` → `apps/web/src/keyboardMotion.ts` keeps
  the timing in memory (spring sampled into a CSS `linear()`; skipped where
  `linear()` is unsupported) for `keyboardMotion()` (`motionPresence.ts`).
  The spring is sampled as Core Animation runs it: a damping ratio of 1 or
  more is the critically damped motion on the natural frequency
  (`1 − (1 + ωt)e^(−ωt)`), as in WebKit's `SpringSolver` and Flutter's port
  of the keyboard curve. The keyboard's own spring is one (mass 3, stiffness
  1000, damping 500: ratio 4.6, 0.5 s). Solved as the physical overdamped
  spring it reached 18 % where the keyboard is at 54 % and 63 % at its end:
  the composer crawled behind the keyboard, under it while it opened, and
  jumped the last third in one frame when it closed. Not device-verified:
  the values the plugin reports on a given iOS have not been logged. It
  used to write the two tokens inline on `<html>` — a whole-app restyle at the
  moment the keyboard set off. Running rides are re-sampled to the reported
  curve (`retimeKeyboardRide`), and `syncKeyboardRiders` re-times the composer
  morph (id `keyboard-ride`) and the editor cap's `max-height` transition —
  again on the next frame, for riders React starts after the event — and both
  catch up with the keyboard's travel since `sentAt` (≤ 1 s), whether the
  report lands before or after the inset. Chromium-scrubbed in
  `nativeKeyboardMotion.test.ts` (the ride glued to a fake keyboard, the
  transcript's tail glued to the composer, no frame movement before the
  commit, no jump at the commit, the closing glide, a transcript away from
  its tail that keeps its place while its column ends at the composer on
  every frame both ways and of the landing, a 500 ms spring reported 40 ms
  late, a non-dock field; then the dock, a transcript at and away from its
  tail, and the field again on the dynamic frame, every landing and growth
  frame sampled and every write to `<html>` recorded — none),
  `hostComposerMorphKeyboard.test.ts` and
  `mobileViewportResume.test.ts` (also the dynamic frame's publish, its
  measurement check, a field's pixels and their hand-back, a close without a
  write). `composerKeyboardMorphRide.test.ts` drives the real Composer, on
  both frames, through the whole path — the resting row, a tap that
  engages the card while it rides the keyboard, every frame of the WebView
  resize, and a tap on the transcript that rests it as a row again where it
  started: the card keeping its rows while it shrinks, the model line gone
  before the row is presented, Add, Send and the placeholder travelling
  between their row and card places both ways so neither presentation moves
  them, and a re-tap half-way through a rest resuming from where everything
  is. Its scrub pauses only running animations
  (re-scrubbing a finished dock entrance replays it) and finishes the
  scrubbed set itself: a paused animation scrubbed to its end drops out of
  `document.getAnimations()`, so its `finish` — which presents the row — would
  never fire. Measured on the real app in Chromium (a
  60-turn chat, 1× CPU, emulated native keyboard): before, the keyboard-open
  handler held the main thread ~270 ms (two whole-app restyles) and the
  composer stayed behind the rising keyboard until it popped up; after, no
  task during the slide is longer than the focus re-render (~35 ms), and the
  ride's clock matches the keyboard's to 0.3 ms on every frame. Not
  device-verified.
- New-chat and conversation docks reserve the home-indicator safe area once.
  When the keyboard is open, retain only their existing optical spacing. A
  hidden short-band hero body must not remove the new-chat dock's bottom anchor.
- The existing HTML canvas remains the wallpaper/system-bar fallback owner when
  the measured app frame is shorter than the document viewport. Do not move it
  into a negative-z-index pseudo-element or make the HTML canvas transparent
  (the band layer below only paints over it; the canvas stays opaque):
  Safari/WebKit may then expose an unpainted black/white native canvas. Mobile
  body/app surfaces remain transparent so the selected root wallpaper shows
  through without duplicate independently scaled images.
  A root background **image** paints inside the root box only; whatever the
  canvas covers outside it falls back to the flat `background-color`
  (`--app-system-bar-color`). With the keyboard open the measured frame ends
  above the page area the OS still leaves to the page (WebKit's accessory band
  sits below the reported visual viewport), so that band used to paint a flat
  tint instead of the wallpaper — reported as a strip under the composer while
  typing. `background-attachment: fixed` is not a fix: iOS WebKit ignores it,
  so the strip survived an earlier Chromium-only fix. The compact frame instead
  adds one decorative `html::before` layer (compact shells, in `styles.css`
  next to the root wallpaper rules) that
  repaints the root's own wallpaper (`background: inherit`) over a static
  large-viewport box (`top: 0`, `100lvh`, fixed, `z-index: -1`, no pointer
  events). The keyboard never resizes that box, so the band shows the
  wallpaper and the image does not rescale when the keyboard opens. This is
  an extra painter, not a move: the HTML canvas keeps both its colour and its
  image underneath, so the earlier failure (transparent canvas exposing an
  unpainted native canvas) cannot recur. `mobileViewportFrame.test.ts` pins
  the painted band and the flat fallback without the layer with real pixels in
  Chromium. Whether WebKit paints a fixed layer in that band is
  **source-reasoned, not device-verified**.
- Device evidence (iOS 26 Safari, 2026-10-08, with that layer shipped): the
  strip persisted, as a full-width band of exactly the flat system-bar colour
  from the end of the extended frame down to the keyboard (≈94 CSS px under
  Safari's floating address bar and form assistant; Signal Bloom light,
  `#dcebe7` against a lilac wallpaper). The band lies past the end of the
  document, where Safari fills with the root's flat `background-color` and no
  page layer paints. Only a colour can go there, so while the published frame
  is a keyboard frame (`html[data-keyboard-frame="open"]`; a rule on `<html>`
  keyed on the body's keyboard state restyled every element) the compact root
  colour becomes the wallpaper's own bottom-edge tone, tinted like the image
  above it:
  `color-mix(in srgb, var(--bg) 76%, var(--app-background-edge-color))`.
  `backgrounds.ts` publishes that variable from each preset's measured `edge`
  (the image's average over the bottom 120px of a 430×932 frame — re-measure
  when an image changes; a theme-following preset has one per appearance's
  art) and samples a custom image's bottom rows at runtime;
  until a sample exists the band falls back to `--bg`. The closed state keeps
  the system-bar colour, which the status-bar strip uses; the native app
  (`html[data-native-webview]`, set once by `startMobileViewport` before the
  first paint) has no such strip and keeps the edge tone closed too, because
  its root colour is what the WebView shows in the strip a closing keyboard
  uncovers (below "Following the native keyboard"). That the band
  follows the root colour is inferred from the device capture, not from a
  WebKit trace; confirm on the next device check.
- Do not use screen-height guesses or hardcoded status-bar sizes to substitute a
  flat strip for the selected image. `--app-system-bar-color` and the
  theme-color meta remain the fallback for browser/OS-owned chrome.

## Restyle cost

`<html>` and `<body>` hold the theme's ~260 custom properties, so a style
change on them that touches anything inherited restyles every element of the
app — measured on a 60-turn chat in Chromium (9,000 elements, 1× CPU) at
~260 ms per change: writing a custom property on `<html>`, an
`html:has(body[…])` rule changing one, a root background colour, an inherited
property (`user-select`, `cursor`) set on them. Attribute flips that only
descendant rules react to cost ~1–3 ms. That is why a publish has two halves
(*Following the native keyboard*): the body attributes are the cheap keyboard
state, the root variables, `html[data-keyboard-frame]` and the chain heights
are the expensive frame, written in one batch and only when the frame moved.
"Moved" compares every value the batch writes (top, height, layer edge,
`--visual-vh`, `--keyboard-inset`): a value left out of the comparison is never
rewritten while the others hold still. In the native app the batch is usually
the dynamic viewport instead (*The native app's frame is its WebView's own
dynamic viewport*): written once, it is rewritten only when the frame switches
between pixels and `100dvh`, and a WebView resize restyles only the boxes that
use the variables. Over the iOS app's overlaid keyboard a docked composer's
frame skips the batch altogether and lands on `#root` as a non-inherited
property (*A docked composer's keyboard never reaches `<html>`*): a keyboard
property that must change per move goes on the one box that reads it, never
on the root. `--visual-offset`, the `top` of every
sheet and dialog, is therefore the frame's own top (an alias of
`--visual-frame-top`), not the raw `visualViewport.offsetTop`. iOS can report a
closing keyboard's full height while its pan is still at the old offset and
only then scroll back to 0. The raw offset written with the first event
outlived the keyboard, and every sheet opened a keyboard height down the
screen until the next keyboard.
Nothing in `mobileViewport.css` or `styles.css` may key an `html`/`body`
subject on the body's keyboard attributes (`nativeKeyboardMotion.test.ts`).
The general rules are in `docs/dev/styles.md`, *Motion and restyle cost*.

## Short viewports

A height media query whose result flips makes the engine rebuild its rule sets
(fonts, keyframes, registered properties) and lay out every box again: on the
same chat, a viewport resize from 844 to 508 px took 358 ms of layout with the
short-height queries in place and 6 ms without. A portrait phone's keyboard
crosses 560 px every time, so the short-viewport rules are not media queries:
`SHORT_VIEWPORT_QUERIES` in `mobileViewport.ts` evaluates the same conditions
with `matchMedia` (same answers, same moment) and publishes them as
`body[data-viewport-short]` tokens — `"560"` for `(max-height: 560px)`,
`"560-compact"` for `(max-height: 560px) and (max-width: 480px),
(max-height: 480px) and (pointer: coarse)` — which `styles.css` and packages
use through `:where(body[data-viewport-short~="…"])`, keeping each rule's
specificity. Pointer-fine refinements stay media queries (no keyboard resizes
a mouse viewport). The Connection Hub's short-screen rule ships in the same
stylesheet and is published by `ConnectionScreen.tsx` as
`body[data-connect-short]`. The transcript's top/bottom runways
(`--timeline-pad-top`, `--timeline-visible-top-inset`, `--timeline-pad-bottom`)
are registered and end at the rows, so a token flip does not restyle what is
in them ([lengths handed to a spacer](styles.md#lengths-handed-to-a-spacer)).
`keyboardMediaQueries.test.ts` evaluates every media query list in the CSS on
four portrait phones before and after a keyboard takes its height and fails
on any flip. An iPad in landscape still flips the compact-shell queries
(`(max-height: 480px) and (pointer: coarse)`) when its keyboard opens — the
shell turns into the phone layout while typing; a separate decision.

## Keyboard-open settle window

Safari can dispatch the keyboard resize (`visualViewport.height` shrinks) and
the pan that reveals a focused composer above it (`visualViewport.offsetTop`
moves) as two separate events, not one. Publishing the resize alone —
`offsetTop` still at its pre-pan value — undershoots `--visual-frame-bottom`
and briefly exposes the canvas below the composer, reported as the composer
"jumping" too high right as the keyboard opens.

Growing the frame is always safe (more coverage cannot expose the canvas), so
only a **shrink** publishes immediately. A shrink while `covering` is true and
a text entry is focused — the one precondition Safari's pan-to-reveal needs —
is held in `publish()` (`mobileViewport.ts`) for up to two frames, the same
"let geometry settle" idiom `dismissKeyboard()` already uses, so a same-window
offset update lands in the same publish instead of painting one frame too
high first. A ridden native keyboard's landing commit (`settleRide`) is
never held: it is the keyboard's final geometry, not half of a resize/pan
pair. The forced retry after those two frames always applies, so an
engine that never pans (no focused input, or a resize-only engine) still
shrinks immediately — `mobileViewportResume.test.ts` pins both the hold and
the eventual apply with fake `resize`/`scroll` events and a real timer wait.
This is reasoned from the code and the documented two-event Safari behavior
above, not yet confirmed against a fresh installed-iOS keyboard-open capture;
treat it the same as the rest of this file's device-acceptance items below.

**A browser keyboard glides.** A browser never announces its keyboard: the
resize is the first the page hears of it, so there is nothing to ride ahead
of. Published bare, the frame moved the composer and the transcript's tail a
keyboard's height in one frame. When the published covering state flips on a
pixel frame outside a native shell, `publish()` captures the riders first
(`captureRide`) and glides them to the new layout after the write
(`rideKeyboard`, `mode: "residual"`, `afterCommit`), the same landing glide a
native keyboard ends with. It applies only where the engine purely resizes
(no pan offset before or after: a Safari pan has already placed the band),
with motion allowed, and on opening only when the focused field sits in a
dock. `nativeKeyboardMotion.test.ts` pins both directions in Chromium with a
stubbed `visualViewport.height`; it is not checked on a device browser, and
the delay before the resize itself is the engine's and stays.

Anchored phone pickers (`Picker`, the model picker, the composer Add menu,
the approval level switch in `packages/permissions`) never measure their
anchor under a keyboard that is about to close: they `dismissKeyboard()` and
open after it resolves. `approvalLevelPhone.test.ts` pins the deferred open.
(The iPhone report of the approval switch "near the top of the screen" that
first motivated this turned out to be the pan-offset anchor bug described
under *Anchor coordinates under a pan* below.)

The phone's full-height glass layers (the Navigator, the Workspace and the
package it remembers) need more than two frames: drawn over a keyboard that
is still leaving, the layer was laid out in the keyboard-short frame and Chat
re-laid itself out under its glass while it arrived (iPhone report,
2026-12-05). Their buttons (Chat's island, a view's header, an agent's page)
open them through `openPhoneLayer()` / `openPhoneNavigator()`
(`components/mobile/openPhoneLayer.ts`), which use `afterKeyboardClosed()`:
blur the field, then open once the keyboard state reads closed **and** the
keyboard's own slide (`keyboardMotion()`) has run out since it set off (a
native shell reports a closing keyboard as it starts), plus two frames; at
most `KEYBOARD_CLOSE_MAX_MS` (1 s). With no keyboard up the layer opens
synchronously; a newer request while the keyboard is leaving replaces a
pending one. A chat swipe cannot wait for the finger, so `PhoneShellSwipes`
calls `releaseKeyboardForLayer()` as either swipe claims the touch, while the
peek is still at the edge; an abandoned pull therefore leaves the keyboard
down. `phoneLayerKeyboard.test.ts` and `phoneShellSwipes.test.ts` pin this; it
has not been checked on a device keyboard yet.

**Chat dips under a keyboard that leaves for a layer** (`keyboardDip.ts`,
called by both paths above; the keyboard may be up or already sliding away,
since a tap takes focus from the editor before its click everywhere but on
iOS). Chat does not ride
the keyboard down in front of the person and then send the layer in: three
motions in a row, the first of them the expensive one. Only the keyboard and
the layer travel:

1. What the keyboard would move fades out in `KEYBOARD_DIP_OUT_MS` (100 ms,
   opacity only, on the compositor) while it still rides the first part of
   the slide. The movers come from `keyboardRideMovers()`: every dock on
   show, a new-chat hero's body, and the transcript column **only** when it
   is already riding or will move (its own forecast, `timelineForecast.ts`).
   A prompt at the top, a short answer and a reader further up keep their
   place when the keyboard goes, so they stay on show; so does the
   header. The page must never read as emptied.
2. Once out of sight, `landKeyboardRide()` finishes every ride and the
   composer morph, and for the rest of the slide (plus 150 ms) riders placed
   later are finished as they start (`keyboardRidersLanded()` in
   `keyboardMotion.ts`; `syncKeyboardRiders` and `retimeKeyboardRide` leave
   landed riders alone, the morph takes the switch at once). Rides keep their
   bookkeeping, so a WebView that grows back under them is still handled. A
   landed morph presents its resting row from its `finish` event, a frame or
   two later, and until then the card it no longer holds stands at full
   height: the dip waits for the morph marker (`data-composer-morph`) to go,
   at most 150 ms, before it lets the page back.
3. Once the frame has let go of the keyboard for two frames (34 ms, for the
   transcript's follow; the viewport metrics read closed, which a native
   shell reports as the keyboard sets off: usually before the fade-out has
   ended, so the dip turns at once), the movers fade back in at rest in
   `KEYBOARD_DIP_IN_MS` (160 ms). The keyboard uncovers a settled page and the
   layer arrives over it. Where the frame follows the keyboard only once it
   has gone (a browser's visual viewport), the page comes back as the layer
   arrives; a frame that never reports closing brings it back after the slide
   plus 400 ms.

Focus returning to a text field ends the dip at once and lets riders travel
again (the keyboard is coming back up). Nothing dips without a keyboard, with
no composer dock on show, or with motion reduced (the layout then
jumps, as before). `keyboardDip.test.ts` pins the sequence in happy-dom; it
has not been checked on a device keyboard yet.

**Keep-keyboard surfaces.** A surface marked `data-keep-keyboard` (the
composer; the terminal's touch chrome and hidden input, see
[terminal.md](terminal.md)) keeps the keyboard open instead. A touch/pen tap
on it, or on a popover it opened, cancels the compatibility `mousedown` that
would move focus (text fields excepted). While that tap holds the editor,
`dismissKeyboard()` is a no-op and overlay focus moves
(`focusUnlessKeyboardHeld()`: Menu first item, Popover `initialFocus`,
return-to-trigger) are skipped. The keyboard
then never changes under the measured surface, and the picker anchors above
the composer in the keyboard-open band. `composerKeepKeyboard.test.ts` pins
this in happy-dom; it has not yet been checked on a real iOS/Android
keyboard. A modal that opens from the composer's flow normally claims focus
and inerts the page behind it, which blurs the editor and closes the
keyboard. `confirmAlert(..., { keepKeyboard: true })` propagates through
`Dialog`/`useModalSurface`, which then skips both the initial focus and the
inert pass on the backdrop's siblings for the subtree holding the held
editor; the Full access confirmation is the only alert that opts in
(`alertKeepKeyboard.test.ts`).

**Anchor coordinates under a pan.** Anchored surfaces are `position: fixed`
(layout-viewport coordinates) but measure their anchor with
`getBoundingClientRect()`. An iPhone screenshot with the keyboard held open
showed the composer's approval switch ≈250px above its button — one Safari
pan offset — so iOS WebKit evidently reports client rects against the panned
band there, not the layout viewport. Dismissing the keyboard first had only
hidden this (no pan, no offset). `useAnchoredPosition` now keeps an invisible
fixed probe at `0,0` beside the surface and subtracts its client position from
the anchor rect, so the result is right whichever space the engine reports;
in Chromium the probe sits at `0,0` and nothing changes. Pinned in
`modelPickerStabilize.test.ts` with a stubbed −250px origin; the WebKit
coordinate behavior is inferred from the screenshot, not device-measured.

**The band ends at the keyboard, whoever reports it.** `useAnchoredPosition`
takes the visible band from `visibleViewportRect()` (`mobileViewport.ts`):
`visualViewport`, ended at `keyboardTopEdge()` when that is higher. The iOS app's
overlaid keyboard is the case that needs it: the WebView keeps its full
height, the page deliberately does not read `visualViewport` there, and the
keyboard is known only from the shell's report. Measured against the whole
screen, the menu beside the running Send (the chevron with *Send now* and
*Stop*) had room below its trigger and opened under the keyboard: the tap
looked like it did nothing, and the next tap closed a menu nobody saw.
Every anchored surface listens to the viewport metrics for this, not only
compact ones, because the shell's report arrives with no `visualViewport`
event beside it. Pinned in `modelPickerStabilize.test.ts`; measured on the
real Composer in headless Chromium (menu at 504–614px under a keyboard that
starts at 508px, 338–448px after), not on a device.

That was not enough on the device (report 2026-12-21: the agent composer's
route menu still opened under the keyboard, its heading peeking out above
it). Over the overlaid keyboard `visibleViewportRect()` does not read
`visualViewport` at all, as `measure()` does not: WebKit cuts and offsets it
as the keyboard sets off while the WebView neither resizes nor pans, so a band
starting at its `offsetTop` began at the keyboard's edge, and the compact 52%
cap was taken of the cut height. The vertical clamp also applies the band's
bottom last, so a band too short for a surface leaves it off the top rather
than under the keyboard. Pinned in `modelPickerStabilize.test.ts` with a
stubbed WebKit viewport; the WebKit values are inferred from the screenshot,
not device-measured.

## Full-height layers

Settings, the phone navigator, the module/rail/panel layers and the narrow
drawer are `position: fixed`, so they are laid out against the **layout**
viewport, but with the keyboard open the user sees only the visual band. Safari
keeps the layout tall and pans the band inside it to reveal a focused field, so
a layer pinned to `top: 0` — or sized by `--visual-vh` from there, which is what
Settings and the navigator did — slides away with its header, and the chat shows
through below it ("settings is somewhere at the top, part of the chat above the
keyboard"). A native-resize WebView (the Capacitor app,
`KeyboardResize.Native`) instead shrinks the layout itself *and* publishes
`--keyboard-inset`, so a layer that also pads by that inset subtracts the
keyboard twice: the module layers measured a 9% scroll area there.
`--keyboard-inset` means "layout left below the band" in one engine and "native
keyboard height" in the other; it is not a keyboard height a layer may subtract.

The frame variables are correct in both models, so the contract is:

- **Keyboard open** (`body[data-keyboard="open"]`): each layer takes the band
  outright — `top: var(--visual-frame-top)`, bottom at `--layer-frame-bottom`.
  That is `--visual-frame-bottom`, plus `--keyboard-accessory-band` on WebKit,
  i.e. the edge the app chain above already ends on. Sharing it is the point: a
  layer that stopped short would show the bottom of the composer in the
  accessory band. `tokens.css` holds the default; `mobileViewport.ts`
  publishes it, band included, with the rest of the frame.
- **Keyboard open in the native app** (`body[data-keyboard-source="native"]`):
  the WebView itself ends at the keyboard, so its own edges are the band and
  every layer above keeps `top: 0; bottom: 0` with no frame arithmetic. On an
  iPhone (2026-11-10) a package window placed by the frame shrank to its
  status-bar padding while its own field held the keyboard, and the chat showed
  in its place, although the chat chain on the same frame stood right. Since the
  composer was right, the bottom edge was right, so the top was the suspect
  value (never reproduced in Chromium). For the ~0.45 s before the deferred iOS
  resize lands, the layer's foot sits behind the keyboard. Pinned in
  `mobileViewportLayers.test.ts` ("in the native app … keeps the WebView's
  edges"). A temporary three-finger-tap overlay (`viewportProbe.ts`,
  native app only) collects the device values: the geometry, every full-screen
  layer with its visibility, `pointer-events`, z-index and `INERT` ancestry,
  a `state` line (view, package layer, Workspace stack phase, Navigator,
  composer `engaged`/`+focus`, inert roots), `hit` (the elements under the last
  touch, top first), `tap` (the last touches and whether a click followed) and
  `was` (the previous `state` values, recorded from boot). Since 2026-12-06
  it also prints `scr`, the transcript's scroll journal (`scrollJournal.ts`),
  for "the chat jumped while I scrolled up" reports: tap with three fingers
  right after the jump. `JUMP` is a painted frame in which the text being read
  moved by layout above it (`lay`; since 2026-12-27 also by what grew further
  up in the same answer) and the scroll did not follow (`st`, then
  `@` position, `h` extent change, `n` child count, the time since the last
  measure); `held` is the same shift followed by the scroll; `LEAP` is a
  scroll that travelled most of a screen in one step; `finger` / `lift+ms` /
  `rest` say who owned the scroll. The other lines are the Timeline naming
  its own decisions: `history +N rows above, held`, `reveal … held` or
  `reveal … st a>b`, `hold lay…`, `rest: hold folded`, `rest early: still
  gliding`, `anchor write`, `restore …`, `hold lost`. Remove it once the
  causes are confirmed.
- **Composition never hides a layer it cannot be focused under.** The rule that
  hides the drawer, package windows, panel sheets and Settings while the chat
  composer is in use is keyed on `.composer-input-active:focus-within`, not on
  the class alone. The class means "engaged": it outlives the keyboard and only
  a click outside the composer drops it. A swipe to the Workspace and a tap
  inside its sheet are not such clicks, so a package window opened that way was
  mounted but hidden, and its transparent full-screen host swallowed every tap
  over a chat that looked idle (iOS app report, 2026-12-06; the probe read
  `vis=hidden op=0`, an 8px offset, `kb=closed`, `active=body`). Pinned in
  `mobileViewportLayers.test.ts` ("an engaged composer without focus …").
- **Keyboard closed**: untouched. `inset: 0` is the one box that reaches the
  physical screen edge no measurement can, which is the same reason the
  installed-app `100vh` fill exists.
- Module, rail and panel layers keep their `--keyboard-inset` bottom clearance
  for the closed state only; with the keyboard open the layer already ends at the
  band, so the clearance is `0`. Their top clearance for the shell header becomes
  whatever part of that header is still inside the band — a panned band has
  scrolled it away, but the status bar and notch stay at the physical top, so
  `--safe-top` is the floor.
- A bottom sheet that holds a search field (the widget catalog) takes the band's
  *bottom* edge instead of its top: `bottom: calc(100% - var(--layer-frame-bottom))`.
  A percentage `bottom` resolves against the containing block's height, so that
  is the hidden remainder below the band in a Safari pan and `0` in a WebView
  whose layout already ended at the keyboard, without knowing which engine this
  is. Its height is capped to the band. Transient bottom-pinned chrome without a
  field (the error banner, the quick-background trigger) is not moved and can
  still sit behind the keyboard in a pan; that is a separate decision.
- `mobileFieldReveal.ts` finishes the job. Safari's pan reveals a focused field
  *before* the layer shrinks, so the shrink can leave it below its scroll
  container with nothing left to bring it back. After a covering frame change
  with a text entry focused, `mobileViewport.ts` scrolls the field into view one
  frame later, coalesced and only on a real geometry change so the user's own
  scrolling is never pulled back. Only `overflow-y: auto | scroll` boxes move;
  `hidden`/`clip` boxes are layout clips, and shifting one is how a shell ends
  up permanently offset.
- **The iOS caret has one owner: `iosCaret.ts`.** iOS WebKit does not paint the
  caret with the page. It is a native view inside the composited layer that
  holds the focused field (the composer's glass card), so it travels with that
  layer, and WebKit places it again only when a new editor state looks
  different from the last: the caret's rectangle on the page, or its colour
  (`WKSelectionDrawingInfo::compare`). A docked card that gains a row grows
  upward around a text that stays put. The rectangle is unchanged, the layer
  is not, and the caret rides off by the row's height and stays off
  ([WebKit bug 328498](https://bugs.webkit.org/show_bug.cgi?id=328498), fixed
  upstream 2026-11-18, in no release branch up to `safari-7626`). Asking
  WebKit to send the state again (an empty animation, a selection or value
  step) therefore cannot fix it by itself, which is why the earlier fixes did
  not hold on a phone. While the layout around the focused field changes, the
  module makes the caret's ink transparent; once the field has stood still for
  three frames the ink returns. Both states are sent and both differ, so
  WebKit places the caret from the settled layout, and a caret is never seen
  adrift while its card moves.
  - Triggers: every publish with a text entry focused; any size change of the
    focused field or a box around it (`watchFocusedCaret`, a `ResizeObserver`);
    and the native keyboard's ride (`holdCaretForKeyboard`), whose hold
    outlasts a layout change inside it. The field's own position is never the
    test: in the reported case it does not move.
  - Only on an engine with `-webkit-touch-callout`. A `contenteditable` editor
    (CodeMirror watches its own attributes) has its state resent, no ink.
  - Do not add another caret poke beside a component that moves the composer:
    the observer already covers it.
  - `iosCaret.test.ts` runs the real phone Composer against a model of those
    WebKit rules and compares where the caret is drawn with where the text is.
    Counting refresh requests proves nothing. Chromium cannot show the iOS
    caret, so only a device confirms it.
- A new full-viewport `position: fixed` layer must pick a side.
  `mobileViewportLayers.test.ts` lists every shell rule that pins a box to the
  whole viewport height; add the layer to the band block and to `BAND_ANCHORED`,
  or to `EXEMPT` with the reason it holds no input. Package and native-shell
  sheets are outside that scan: packages open dialogs and sheets through the
  shared primitives, which already anchor to the band.

`.app-shell` is `container: app-shell / inline-size`. Chromium does not make a
query container the containing block of its fixed descendants; WebKit applies
layout containment to one, so there the layers may resolve against `.app-shell`
instead of the viewport. `.app-shell` starts at the document origin and ends at
the app frame, so `top: var(--visual-frame-top)` with an explicit height is the
same box either way, and the layer test runs both (`contain: layout` stands in
for WebKit's behavior).

## Resume lifecycle

`startMobileViewport()` also remeasures on `pageshow` and on a transition to
`document.visibilityState === "visible"`. A restored or suspended PWA must
not retain an old keyboard-sized frame or Safari pan offset while waiting
for a resize event that may not arrive. Hidden visibility transitions do not
publish transient geometry. Resume itself is detected from real events only —
there is no polling timer, second viewport cache, screen-size guess, or
forced page reload; the bounded two-frame settle a shrinking publish can take
(above) is a one-shot retry of the same event-driven measurement, not a
resume-detection mechanism.

The isolated `mobileViewportResume.test.ts` tests execute that measurement
module with fake window/document/visualViewport event targets. They cover
resume without resize, hidden-to-visible transitions, stale pan offsets,
missing visualViewport, repeated startup/events, a reduced iOS `innerHeight`
against the full layout viewport, a keyboard hidden behind the dvh band
(``100vh`` probe), existing native keyboard updates, and the keyboard-open
settle window (a held shrink that a same-window offset update corrects before
it ever paints, and a held shrink that still applies once no offset update
arrives). They do not render React or emulate an installed iOS WebView. The
floating-toolbar and installed-PWA strip this closed-state measurement fixes
is device-dependent: `clientHeight` arithmetic is covered by the fake
targets, but only a fresh installed-device launch can confirm the strip
itself.

## Verification

```sh
POLYTH_CHROMIUM_PATH=/usr/bin/chromium POLYTH_REQUIRE_CHROMIUM=1 \
  node --experimental-strip-types --test apps/web/test/mobileViewportFrame.test.ts
POLYTH_CHROMIUM_PATH=/usr/bin/chromium POLYTH_REQUIRE_CHROMIUM=1 \
  node --experimental-strip-types --test apps/web/test/mobileViewportLayers.test.ts
node --experimental-strip-types --test apps/web/test/mobileViewportResume.test.ts
# Following the native keyboard: the ride, the commit, the composer morph.
POLYTH_CHROMIUM_PATH=/usr/bin/chromium POLYTH_REQUIRE_CHROMIUM=1 \
  node --experimental-strip-types --test apps/web/test/nativeKeyboardMotion.test.ts \
  packages/browser/test/hostComposerMorphKeyboard.test.ts \
  apps/web/test/keyboardMediaQueries.test.ts apps/web/test/composerKeyboardMorphRide.test.ts
node --experimental-strip-types --test apps/web/test/composerMorph.test.ts \
  apps/web/test/composerMorphEditorHeight.test.ts apps/web/test/keyboardRide.test.ts \
  apps/web/test/keyboardMotion.test.ts
```

`mobileViewportLayers.test.ts` renders seven full-height layer families (both
Settings stages, the phone navigator, main module view, fullscreen rail pane,
panel sheet, narrow drawer), plus the bottom-anchored widget catalog sheet and
Settings as a centred tablet modal, with the real cascade and the variables
`publish()` writes for a Safari pan (partway, to the layout bottom, none), a
native-resize WebView (in pixels and as the dynamic frame) and a closed
keyboard. It crosses that with the WebKit
accessory guard and the contained `.app-shell`. For each family it asserts that the
layer starts at the band top, ends where `#root` ends, answers hit tests at both
ends of the band, keeps its header and a usable scroll area inside the band,
leaves the last field reachable, and that the closed state is still the plain
`inset: 0` box. Separate cases pin the field reveal (including that an
`overflow: hidden` box is never scrolled) and the classification of full-height
fixed rules. All of that is **Chromium** with emulated engine models: it is not
WebKit, and the Safari pan and native-resize geometry come from the published
variables, not from a keyboard.

The frame test loads the real shell, token, composer, and final viewport styles.
It checks both chat states, mismatched CSS/measured heights, panned and
resized keyboard bands, close/restore, landscape, hit-testing, single safe-area
clearance, matching bounded root/app frames, HTML-root wallpaper ownership, and unaffected desktop/Electron. It
samples real pixels for the exposed band below a keyboard-short frame: the band
must paint the selected wallpaper, and the same fixture with the `html::before`
wallpaper layer hidden must not, so the test fails if the layer is dropped. It
checks that the root colour is the system-bar tint with the keyboard closed and
the tinted wallpaper edge tone (or `--bg` without one) with it open. It runs the open-keyboard
frame through both sides of the WebKit accessory guard (measured frame outside
it, measured frame plus the band inside it) and checks that a zero band restores
the plain measured frame. It
also activates the existing standalone/WebKit CSS guards in Chromium to check
cascade precedence. That is **not** WebKit or installed-iPhone testing.

For device acceptance, inspect a fresh installed iOS launch, keyboard
open/close, rotation and background/resume in light/dark themes with preset
and custom backgrounds. Record `innerHeight`, visual-viewport height/offset,
app/composer rectangles and safe insets. For the full-height layers, focus a
field low on a long Settings page, a module field, and the navigator search with
the keyboard up, in the installed web app and in the Capacitor app: the header
stays at the top of what is visible, nothing but the layer shows above the
keyboard, the focused field is visible, and closing the keyboard restores the
full-screen layer without a jump. Also record whether `.app-shell` contains
fixed descendants in WebKit (a layer rect against `.app-shell`'s). An OS-owned strip outside the WebView
cannot be validated or painted by a DOM fixture; do not mark it device-fixed
based solely on browser tests or a CSS-string assertion.
