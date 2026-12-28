# Polyth Desktop

`apps/desktop` wraps the existing server and web client in Electron. The main process
boots `@polyth/server` on a loopback port, serves the packaged SPA, and passes an
absolute bundled OpenCode executable to `@polyth/backend-opencode`. The desktop layer
does not call OpenCode itself.

The port is part of the window's origin, and Chromium keeps localStorage, IndexedDB
and site permissions per origin. The first launch takes a free port from the system
and saves it in `desktop/server-port.json` under the app's user data; later launches
reuse it, so device-local shell state such as the navigator's sort, custom project
order, open projects and shown-session counts survives a restart. Only when another
process holds the saved port does the app take a new one, and that launch starts with
empty origin storage (`src/serverPort.ts`). The port is still drawn at random per
installation; keeping it adds no predictability across installs, and a local process
or a probing page could find a listening loopback port before as well, so the port
was never a security boundary. Rollback: an older build ignores the file and takes a
random port on every launch; deleting the file makes the next launch take, and keep,
a new one.

Server features are selected from `polyth.serverEntry` manifests by
`apps/desktop/serverPackageInventory.ts`, a thin wrapper over the inventory it shares
with the [packaged server](../operations/running.md#packaged-server)
(`scripts/server-packages-bundle.ts`). The main-process esbuild plugin generates
static imports; installed applications do not scan repository directories. Source
execution/tests load the same discovered inventory. The desktop-specific Chat
Workspace factory is the only platform override. New features do not require a
manual row in `src/serverPackages.ts`; inventory and generated-import tests live
in `test/serverPackages.test.ts`. Bundled packages are registered by
`registerBundledPackages` (`packages/server/src/packageDiscovery.ts`), which
hands each one the same governed host a discovered package gets
(`governedPackageHost`): sessions and projects through the canonical resource
authority, no raw store writes.

Fresh installations initially serve the same SPA through the authority-only setup
server. Its Content Security Policy hashes the inline scripts in the trusted built
`index.html`, including the React import map. Arbitrary inline scripts remain blocked;
do not bypass this with `unsafe-inline` or Electron `webSecurity: false`. Rebuild and
restart after changing the shell. Server startup success alone is not renderer
verification: a first-launch smoke must also confirm that setup UI actually renders.

Polyth Desktop owns its first-run operator step. The trusted Electron main process
requests short-lived setup claims from the in-process setup lifecycle and exposes
them only through the context-isolated desktop bridge; the renderer never asks the
user for npm, a claim token, or a manual server restart. The claim broker
(`src/setupClaim.ts`) reuses a claim while it has more than a minute left, never
hands out an expired one, and rotates on `requestSetupClaim({ fresh: true })`. An
expired cached claim used to strand setup on "invalid claim" until the app
restarted. The setup screen binds the claim through the existing canonical setup
API only when the person continues past the account step, then Electron restarts
the local server on the same loopback port after account creation (also when a
reload lands on the setup server's ready state). Standalone/headless server setup
keeps the explicit `npm run setup:claim` operator flow. The screen contract is in
[UI §3.5](ui.md#35-first-run-setup-and-sign-in-screens).

Desktop boots the server with `desktopOwnerChannel: true`, which adds
in-process lifecycle methods (never HTTP routes). When the person chooses "just me" or "me, from my
phone too", `desktop:setup:local` → `completeLocalSetup({ name })` finishes
setup without a password (`src/osDisplayName.ts` takes the name from the OS:
macOS `id -F`, the Linux GECOS field, otherwise the login name; renamed later in
Settings → Users → your account). Every server start (`startServer`) and
`desktop:session:renew` call `issueDesktopOwnerSession(current)` with the
window's present cookie and write the session it returns with
`session.defaultSession.cookies.set` (httpOnly, SameSite=Strict, no expiry, so
it never rests in the profile's cookie database) for the window's loopback
origin; each call replaces the previous Desktop session. Protecting the
account (Settings → "Set a password…") first calls `desktop:session:confirm`:
the main process reads its own cookie and `confirmLocalOwnerSession(token)`
elevates that session for five minutes. The
token never crosses the bridge, so a browser or another app on the machine
stays at the sign-in screen. Cookies ignore ports, so the main process keeps
each `polyth_auth_*` cookie on the server it belongs to
(`src/sessionCookieGuard.ts`, `webRequest.onBeforeSendHeaders`). The method
returns a session while the owner has no password, and also once they have
one on a loopback-only server (no `POLYTH_PUBLIC_ORIGIN`): whoever is signed
in to the computer that runs Polyth already holds its files and could run
break-glass, so the window opens as the owner instead of locking them out
every time a 30-day session ends. It answers "kept" when the window's cookie
is still a live session (the owner's, or another account someone signed in
to here), and the new session is never elevated: elevated steps still ask
for the password. Behind a public origin the owner signs in like anyone
else. See
[Spaces §3.1](../architecture/spaces-and-tenancy.md#31-access-modes-accounts-or-a-password-less-desktop-owner).

A forgotten owner password is reset on the same computer:
`desktop:owner:reset-password` (trusted IPC, page passes only the new
password) reads the window's own cookie, asks the operating system first
(`systemPreferences.promptTouchID` on a Mac that has it, otherwise a native
`dialog.showMessageBox` no page can answer), then calls
`resetDesktopOwnerPassword(token, password)` →
`credentials.desktopOwnerResetPassword`: the instance owner only, audited as
`auth.desktop-owner-password-reset`, every session revoked (the outbox treats
it like any password change), refused behind a public origin. The main
process then reopens the window's owner session.

Offline recovery needs no Node.js either: the build bundles
`scripts/break-glass-password.ts` as `resources/cli/break-glass.mjs` beside
the CLI, and `polyth --target desktop server break-glass [inspect]` runs it
with the app binary in Node mode on the Desktop data directory
([CLI](cli.md)). It refuses while Polyth runs (the data directory's writer
lease).

## Connecting to another Polyth

The app is a client as well as a server. **With this computer's server running
(the normal case), another Polyth is a joined Space** in that server's navigator,
joined through the `joined-servers` package (Settings → Spaces): the window stays
on this computer's shell, the other server's Spaces appear in the Space switcher
and the window never moves to another origin. **A desktop that runs no server of
its own** (connect-only) keeps the older mode: its window shows one server at a
time and moves between them. A server that cannot be joined (too old: no
`/api/auth/cli/device`, or a Link host without joined support) can still be opened
in the window on purpose.

How a server is reached:

- **Polyth Link.** On the other computer: Polyth Link → Pair device → *Copy pairing
  link*, because a computer cannot scan its own screen. The same invitation as the
  QR code, with the same safety words and approval. Every desktop build ships the
  Link host, Windows included (named-pipe IPC). The connection works across networks
  and keeps its device grants.
- **By address.** An `https://` origin. The join dialog starts a device
  authorization on that server and shows a code to approve there ("approve
  elsewhere"); in window mode the address is the server's own page, signed in like a
  browser.

### Joining from the desktop

Every way to add a server asks this computer's shell to open the join dialog; none
moves the window. They are *Add* in the server list, the app menu's *Join a
Server…* (*Switch Server…* where the computer only connects), the tray's *Servers →
Join a Server…*, the account menu, the command palette and Settings → Desktop.

- `desktop:servers:join` (optionally with an address or pairing link) records a
  **join request** in the main process (`joinServer` in `src/main.ts`) and focuses
  the local shell: if the window is on this computer's page the main process sends
  the `join-server` command, otherwise it opens this computer's server and the shell
  takes the request when it starts. The shell reads it once through
  `desktop:servers:join:take` and calls `openSettingsPage("spaces", { sectionId:
  "join", input })`. `SettingsNavigationTarget.input` carries the prefill.
- The prefill is validated twice: `joinInput` in the main process and `joinPrefill`
  in the join dialog (`packages/joined-servers/widgets/prefill.ts`). Only an `https:`
  address (reduced to its origin, no credentials) or a `polyth://pair?` link goes in;
  plain `http:` and everything else is dropped. The dialog reads it once, when the
  settings target arrives.
- Where this computer runs no server, the same actions fall back to the server list
  and the window mode below.

### Parts

- **Server list** (`apps/web/src/components/DesktopServerList.tsx`). This
  build's shell on its own origin, `polyth-app://hub/`, answered from the shipped
  files with no server behind it (`src/hubProtocol.ts`, CSP by hash). It is the only
  page that may pair, connect or forget, and it reuses the phones' connection state
  machine (`ConnectionController`) over the main process. With a server of its own,
  its add field and a saved server's row *join* (the row opens the join dialog with
  the address) and each saved server's menu has **Open in window**, the explicit
  fallback; connect-only, a row opens the server as before.
- **Link client** (`src/polythLinkClient.ts`). One `polyth-link-client stdio
  <data dir>` process, started on first use, JSON lines over stdin/stdout on all three
  platforms. When the app dies for any reason, stdin closes and the client ends; if
  the client dies, the window goes back through the list and reconnects at the same
  path. Its identity and connections live in `desktop/link-client/` under the app's
  user data, with Unix file modes where the platform has them. Unlike the phones it
  has no OS keychain, so the private key is protected like an SSH key.
- **Saved state** (`src/servers.ts`, `desktop/servers.json`). The server on screen,
  whether to run this computer's server, saved addresses, per-server microphone,
  clipboard and [zone](#server-zones) choices, folded zones,
  `spaceMigrated` (saved servers already dealt with, see
  [Servers saved before joined Spaces](#servers-saved-before-joined-spaces)) and each
  Link server's proxy port. Any number of servers may be saved; the file bounds
  addresses at 64. The port is part of the page's origin, so keeping it keeps that
  server's shell state between launches. It is kept apart from `settings.json`,
  which pages may read and write. Rollback: an older build ignores the file's new
  fields (and drops `spaceMigrated` on its next write, so the notice returns once).
- **Window mode.** The server chip names the server when it is elsewhere and opens
  the native server menu (This computer, saved servers, *Join a Server…* or *Add
  Server…*, *Manage Servers…*). The same menu is in the account menu (*Switch
  server*, connect-only only), the tray (Servers) and the app menu (*Switch
  Server…* connect-only). Screens with no shell (sign-in, setup, "couldn't reach")
  carry *Choose another server*.

### Servers saved before joined Spaces

A computer that already saved servers (Link or address, `desktop/servers.json`)
shows a **one-time dismissible notice** in its own shell
(`components/DesktopServerMigrationNotice.tsx`, a `Notice` pinned to the start
corner) listing them by name. An address offers *Add as Space* (the join dialog
opens prefilled with its origin); a Link server explains it needs a fresh pairing
link from that server and opens the dialog empty (*Pair again*). Each entry can
also stay as **Open in window** or be removed. Every choice is recorded per entry in
`spaceMigrated` (`link:<id>` / `address:<url>`), so the notice does not come back,
and it is gone once every entry is handled; *Later* hides it only until the next
launch. An address opened on purpose in the window counts as handled
(`rememberAddress`). Connect-only computers see no notice.

The page learns about saved servers through two channels only
(`desktop:servers:migration`, `desktop:servers:migration:resolve`): names, kinds and
addresses, never a Link proxy port, a data path or a key. Their surface rule is in
[What another server's page may do](#what-another-servers-page-may-do).

### Server zones

**Zones are for a connect-only desktop. A desktop with a server of its own has none** (`zonesEnabled`): the
navigator lists the joined Spaces' own projects, not other origins. A connect-only
desktop works in any number of servers: the navigator lists every saved server as a
**zone** with its projects, and a click on a project moves the window to that
server at that project (`src/serverZones.ts`, the shell's
`apps/web/src/serverZones.ts` and `components/sidebar/ServerZones.tsx`; UI in
[ui.md](ui.md#server-zones-in-the-navigator)).

- **No connection is kept for a zone.** Only the server on screen has a page, and a
  Link session exists only for that one, as before. Each server's own page lists its
  projects to the main process while it is open (`desktop:servers:zones:report`:
  id, name, icon and colour of the root projects of its current Space, never a path);
  the main process keeps the last list per server in `desktop/server-zones.json`
  (mode 0600) and hands the other servers' lists to the page on screen. A zone is a
  snapshot from that server's last visit: a project a teammate added since appears
  after the next visit. A server never opened here, or one whose shell is older than
  zones, is a heading with one row that opens it.
- **A page speaks only for its own server.** The key a list is filed under comes from
  the sender frame's origin, never from the payload, and the list is validated and
  bounded (200 projects, names of 120 characters, icons of 4 KiB).
- **A click goes only where a zone leads.** `planZoneOpen` accepts a zone the sender
  may see and a project that zone listed, and builds the route itself (`/p/<id>`). A
  failure to reach the server lands on the server list with its error, like the
  native menu.
- **Zones are ordered to stay put**: this computer, paired servers by name, addresses
  by host. Folding a zone is saved in `servers.json` (`foldedZones`), never in a
  server's synced preferences, where it would name the person's other servers.
- Forgetting a server drops its list, its fold, its migration mark and its
  permissions. The workstation edition has no zones and keeps its single-server
  behaviour.

### Launch

`startupPlan` decides. **A computer that runs its own server always opens it**,
even if the window was last on another server (a server opened with *Open in
window* is a visit, not a home). A connect-only computer returns to the server it
was last on, through the list for Link (`?open=<id>`) and directly for an address.
*Keep this computer's server running* in the list applies from the next launch;
turning it off never stops work in progress. If first-run setup never finished and
the person goes to another server, the setup server stops and the app counts as
connect-only, since it held nothing. Choosing This computer starts it again.

The main window's user agent is the Chromium default plus `userAgent.ts`'s token
(`PolythDesktop/<version>`, or `PolythDesktop-Workstation/<version>` in the
workstation edition), set before the first page loads. It is how the account's
signed-in device list shows Polyth Desktop instead of "Chrome on macOS"; the
server keeps the agent only as a display label (docs/dev/ui.md § Users and
account settings), so this changes nothing about authorization.

### What another server's page may do

`windowSurface()` sorts the sender's own frame URL into `local`, `hub`, `remote` or
nothing, and `channelAllowed` decides per channel. A `remote` page runs packages from
that server, so treat it as untrusted code in this window.

- It may ask for this computer's shell to open the join dialog
  (`desktop:servers:join`, with a validated address or link): that only focuses this
  computer's page. It may not read the held request, the saved servers or the
  migration notice's list: `desktop:servers:join:take` and
  `desktop:servers:migration*` answer **this computer's own page only** (they are in
  neither the `remote` nor the `hub` channel set; `channelAllowed` in
  `src/windowSurface.ts`, tested in `test/windowSurface.test.ts`).
- It may move and report on the window, read display settings, go back to the list, quit
  the app and start an update it has already been offered. The last two are a nuisance at
  worst: updates stay signed, and quitting loses nothing durable.
- It may not pair, connect, forget, list saved servers, reach paths, the data folder,
  setup or the owner session. `desktop:info` hides the data and log paths from it.
- It lists its own projects for its [zone](#server-zones), and that is all it does
  with zones until the person allows more. Asked for the other zones, the main
  process answers only `access: "ask"`, with no name and no count beyond "there is
  something to ask for". The navigator then shows one row, *Show my other servers
  here*; choosing it makes the app ask once per server, by name, like the microphone
  (`zoneServers`). After that the page reads the other servers' names and project
  names and may move the window to them. This computer's own page never asks.
- `settingsPatchFor` drops the choices that outlive the window: launch at login and
  automatic updates and their channel. These stay in the tray.
- It cannot call this computer's server. Sites ignore ports, so a Link page on
  `127.0.0.1` is the same site as that server and SameSite would let its session
  through; `blockedFromLocalServer` cancels every non-navigation request from any other
  page to that host, WebSockets too (`webRequest.onBeforeRequest`).
- This computer's session cookie goes only to its server, by name, even when an address
  shares its host (an SSH tunnel to `127.0.0.1:<port>`).
- The microphone asks once per server, by name; agents on another computer do not hold
  this one awake.
- Reading the clipboard (`navigator.clipboard.readText`, a terminal's **Paste** menu
  item) asks once per server, by name, like a browser asks a site. Only the top page
  may read it, never a frame inside it (`clipboardReadAccess`). Cmd/Ctrl+V needs no
  permission: it is the Edit menu's native paste.
- Reveal-in-file-manager stays off (`localDesktopBridge`): those paths name files
  over there.
- It may open the feedback sheet (`desktop:report:*`, see
  [Feedback](#feedback)): the capture is its own window, and the main
  process holds the pseudonym secret, which no page ever reads back.

Known limit: two servers opened by address on one host name (two tunnels on
`127.0.0.1`) share a cookie jar, as they would in any browser, so each receives the
other's session cookie. This computer's session stays out of that, in both directions.

### Not verified

Joined-Space routing, the migration notice and the channel rules have unit tests
(`test/servers.test.ts`, `test/windowSurface.test.ts`,
`apps/web/test/desktopServerList.test.ts`) and a browser screenshot against a stand-in
bridge. No Electron window has run them: the `join-server` command, the hand-over from
a foreign page back to this computer's shell and the saved files are untested on every
platform. Server zones (connect-only) have unit tests for the main-process rules and
the shell's store, and a browser screenshot of the navigator against a stand-in bridge;
the native question and the hand-over to a Link server at a project are likewise
untested.

Live-tested only on Linux arm64 with debug binaries in an unpackaged Electron: pairing,
Link and address sessions, restart, connect-only launch, client crash, revocation and
blocked requests. `polyth-link-client` and `polyth-link-host` are type-checked for
`x86_64-pc-windows-gnu`, not linked or run here; the `link-client-windows` CI job runs
the client's stdio test and the host's named-pipe tests on a Windows runner. No
package, macOS or Windows window has run this, and no phone has paired with a Windows
host yet. The `arm64` Windows
release carries the x64 client under emulation because that job builds on an x64 runner.

## Command-line tool

The packaged app ships the `polyth` CLI as `resources/cli/polyth.cjs` (bundled
from `apps/desktop/src/cliEntry.ts` by `build.ts`). File → *Install Command-Line
Tool…* writes a user-owned launcher (`~/.local/bin/polyth`; Windows
`%LOCALAPPDATA%\Polyth\bin\polyth.cmd`, which the person adds to PATH) that runs
it with the app binary and `ELECTRON_RUN_AS_NODE=1`; an AppImage launcher points
at the stable `$APPIMAGE` file. The CLI reaches the running app through the
control socket in the desktop data folder. `polyth open` relaunches the app with
`--polyth-open=/p/…/s/…`; the single-instance handoff validates the path
(`cliInstall.ts`) and loads it in the existing window. See [CLI](cli.md).

## Node workers inside the app

The server runs in Electron's main process, so `process.execPath` is the app
binary, not Node. A script launched as `process.execPath <file>` without
`ELECTRON_RUN_AS_NODE=1` starts a second app instance that the single-instance
lock closes at once. Harness workers (Antigravity, Pi, Command Code) launched
through `createHarnessProcessAuthority` get the flag automatically
(`nodeModeSpawnOptions` in `packages/harness-runtime/src/processAuthority.ts`),
and their descendants inherit it. Any other `process.execPath` spawn must set it
itself, as `packages/server/src/agentTools.ts` does.

The server code is bundled into `app.asar`, so `new URL("../x", import.meta.url)`
points at a file that is not there and that no outside program could read. A
package's `assets/` folder ships to `resources/packages/<folder>/assets`; resolve
it through `POLYTH_RESOURCES_DIR` when the module-relative file is missing (see
`assetPath` in `packages/backend-deepseek/src/serverEntry.ts`).

On Windows a harness CLI installed by npm is a `.cmd` shim, which only starts
through `cmd.exe`, and Node joins that command line unquoted. Quote the shim path
and every argument (`windowsShimInvocation` in the process authority; probes quote
the path) or a path with a space splits.

## Local builds

Use Node 22.16 or newer (matching `scripts/check-node.mjs` and `.nvmrc`).

```sh
npm install
npm run build:desktop
npm run desktop:download-opencode
npm --workspace @polyth/desktop start
```

Platform packages:

```sh
npm run desktop:dist:linux  # apps/desktop/release/*.AppImage
npm run desktop:dist:mac    # .dmg + updater .zip (run on macOS)
npm run desktop:dist:win    # apps/desktop/release/*.exe (run on Windows)
```

Build resources are generated by `scripts/prepare-icon.mjs` (`npm --workspace
@polyth/desktop run icons`; it needs sharp from the release tools, see
[Release tools](../operations/releases.md#release-tools)). The outputs
(`build/icon*.png` and `build/icons.stamp.json`) are committed and the build does
not regenerate them; `appIcon.test.ts` fails when a source changed without
regenerating. One brand master, `apps/web/icon-512.png`, produces two icons:
the 512px `build/icon.png` for the Linux/macOS slots and the tray, and the
256px `build/icon-win.png` for Windows. The master deliberately draws the mark
338px tall inside its 512px canvas — a ratio the mobile launch screens pin in
`apps/mobile/test/assets.test.ts` — but docks and taskbars paint an app icon
into their whole slot, so that margin made Polyth read smaller than its
neighbours. Both icons re-frame the same mark at the same aspect ratio onto an
88% fill (`APP_ICON_FILL`). Keep that fill in sync with
`apps/desktop/test/appIcon.test.ts` instead of editing the master.

**Alternative app icons.** Settings → Appearance → App icon picks `original`,
`flat` (flat colour) or `mono` (one colour that follows the OS light/dark
theme); it is the `appIcon` desktop setting, a property of the computer, so it
is not part of the synced account appearance. `src/appIcon.ts` maps the choice
to the build resource (`icon-flat.png`, `icon-mono-ink.png` for a light OS theme,
`icon-mono-white.png` for a dark one; `original` keeps `icon.png`/`icon-win.png`).
`applyAppIcon` in `main.ts` puts it on every window (Windows/Linux), the Dock
(macOS) and the tray when the setting changes, at start, and on the OS theme
change for `mono`. The three alternative files are 512px, derived from the
supplied artwork and committed as is (`prepare-icon.mjs` does not generate
them, so they carry no freshness stamp); `appIconVariants.test.ts` pins that every
file is built, listed in `files` and `extraResources`, and RGBA. Limit: the
packaged app's own file/bundle icon (the `.exe`, `.app` and `.desktop` entry) is
fixed at install time by the OS and keeps the original artwork; only what the
running app draws changes.

The exact OpenCode release and SHA-256 digests are locked in
`apps/desktop/opencode.json`. `download-opencode.mjs` refuses a mismatched archive.
Connection failures and registry 5xx responses are retried a few times with a growing
delay (`POLYTH_OPENCODE_DOWNLOAD_ATTEMPTS`, default 4) because a CI runner that loses
the registry for seconds would otherwise discard the whole preceding native build;
a 4xx response fails immediately since it means the pin itself is wrong.
Packaged binaries live under `resources/opencode/<platform>-<arch>/`; the server always
receives that absolute path and never falls back to the system `PATH` for the binary
itself. The desktop marks that source as bundled, so Auto treats this downloaded
runtime as the fallback: it prefers a harness the user installed and authorized on the
host and uses the download only when none of those is runnable. Pinning OpenCode or
saving a harness preference still selects it explicitly. The desktop also publishes the
path as `POLYTH_OPENCODE_BUNDLED_BIN`, which `resolveOpenCodeBinary()` uses when a
caller names no binary: the process-free harness availability probe therefore reports
the bundle as installed on a machine with no OpenCode of its own, and Auto can choose it.
A credential-free OpenCode lists only its zero-cost `opencode/*` models (served with
OpenCode's public key), so a fresh install chats on those free models with no sign-up.
backend-opencode orders its catalog for the default (`src/modelOrder.ts`, both
protocols): models from a provider configured with real credentials first, then the
free tier (providers whose reported `apiKey` is `"public"`, plus zero-cost models of the
`opencode` provider even when signed in), then disconnected providers; ties keep
OpenCode's order. The composer and the global default fall back to the first available
model, so a configured paid provider becomes the default and the free tier is the
default only when nothing paid is configured. An explicit project or user default is
resolved before that fallback and always wins. The *Fastest / Balanced / Smartest
free* picks at the end of the catalog choose among those free models per turn; see
[OpenCode free auto-picks](../architecture/multi-harness.md#opencode-free-auto-picks). Web and server
installs ship no OpenCode: its harness reports "not installed" with an install action
on Settings → Harnesses, and the Providers & Models tour opens on a step that links
there.

The in-app browser's pages are not that Chromium when the server runs inside the app:
`nativeWebViews.ts` hosts each tab as a sandboxed `WebContentsView` (a hidden parking
window while nobody looks, the main window over the browser stage when the local page
places it through `desktop:webviews:place`) and hands the in-process server a DevTools
Protocol session per page through `BootOptions.nativeWebViews`. Only the `local`
surface may place pages; the rules (profile confinement, schemes, user agent, place
rectangles) live in `nativeWebViewPolicy.ts` and its test. See
[browser](browser.md) (*Native Desktop pages*) for the behavior.

Controlled browser packaging uses the same explicit resource boundary. Before creating
a desktop artifact, `npm --workspace @polyth/desktop run stage:chromium` copies the
already-installed Chromium selected by the pinned `playwright-core` into
`resources/chromium/<platform>-<arch>/` and records its version and executable path.
The staging command never downloads a browser; build/release runners provision the
matching Playwright revision before this step. Windows and Linux stage the requested
architecture directly; macOS stages native x64 and arm64 Chromium resources separately
before packaging both app architectures. Packaged startup points
`POLYTH_CHROMIUM_PATH` at that resource and fails closed if either bundled Chromium
or bundled OpenCode is missing, rather than searching the host for a substitute.
Electron's renderer CDP is not reused:
connecting to the app's debugging endpoint would expose the trusted desktop renderer
and its windows to the browser tool, while a dedicated Chromium process preserves the
browser service's isolated context and URL policy.

Local terminal launch is platform-native as well: Windows uses `COMSPEC` (falling back
to `cmd.exe`) and Windows command-line switches, while macOS/Linux use the user's
login shell — an explicit `SHELL` when the launcher provided it, otherwise the shell
recorded in the operating-system account database (`os.userInfo().shell`), with
`/bin/zsh` on macOS and `/bin/sh` elsewhere as the last resort. A packaged desktop
app launched from Finder/Dock does not inherit `SHELL`, so the terminal must not
silently drop to POSIX `sh`. That is the default (`auto`); Settings → Terminal can
pin another installed shell (PowerShell 7/Windows PowerShell start with `-NoLogo`).
The same Finder/Dock launch names no locale (`LANG`/`LC_*` unset), and zsh in the
C locale mismeasures multibyte prompt glyphs (the prompt is redrawn over itself
and split bytes show as `�`), so on macOS a local terminal whose environment
names no locale gets `LANG=en_US.UTF-8` (`terminalLocaleEnv`); a locale that is
already named is kept.
Linux-only runtime containment and remote `flock`/
`/proc` logic remains gated to Linux execution paths and is not a desktop host
dependency on macOS or Windows.

## Release and updates

GitHub Actions separates smoke artifacts from real releases.

`.github/workflows/build-apps.yml` is manual and unpublished:

- `windows-exe`: x64 NSIS installer plus packaged-server startup smoke;
- `linux-appimage`: x64 AppImage with full packaged-app smoke;
- `mac-dmg`: native x64 DMG and arm64 DMG as separate artifacts, plus packaged-server startup smoke on the runner-native architecture. With complete Apple secrets they are Developer ID signed/notarized; without those secrets the manual workflow falls back to explicit ad-hoc signing for smoke/testing only. No updater ZIP is produced by this workflow;
- platform mobile targets and public npm SDK tarballs are available from the same manual chooser;
- `watch_simulator`: unsigned Apple Watch simulator build with a screenshot of every screen ([the Apple Watch app](../mobile/platform-behavior.md#apple-watch-app)).

`.github/workflows/release.yml` is also manual but may run only from `master`. It builds signed Windows x64/arm64 installers, Linux x64/arm64 AppImages, and signed/notarized native macOS x64 + arm64 DMG/ZIP pairs. Before artifact handoff it launches the packaged Windows x64 app and one runner-native macOS app through the startup-smoke path, which must boot the bundled server using only packaged OpenCode/Chromium resources. The final job gathers the generated electron-builder updater metadata, creates or refreshes a draft GitHub Release, and publishes that release only after all required artifacts (and optional external publication) succeed.

The default electron-builder provider is `Polyth/Polyth`; external-builder packages are rebuilt against the builder's own repository. `electron-updater` consumes the published GitHub Release metadata (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`, plus architecture-specific channels). Automatic updates are enabled by default in Desktop settings: the app checks shortly after startup and every six hours, automatically downloads an available release when that setting is enabled, and installs the downloaded update on quit/restart. Manual check/download/install remains available when automatic updates are disabled.

Package-manager channels for this app — the Homebrew cask pending in `homebrew/homebrew-cask`
(autobumped from the release feed once accepted) and the winget manifests `nightly.yml`
generates and attaches — are described in
[Desktop package managers](../operations/releases.md#desktop-package-managers-homebrew-cask-and-winget).

macOS updater releases require Developer ID signing and notarization; the release workflow remains strict and fails if those credentials are missing. `electron-updater` selects the matching x64/arm64 file from the shared `latest-mac.yml` feed. Manual `mac-dmg` builds use the same credentials when available. If they are absent, the manual workflow uses electron-builder ad-hoc signing (`mac.identity=-`) and disables notarization only for that smoke artifact. Ad-hoc DMGs are not trusted distribution artifacts and may require local Gatekeeper approval; they must never be published as a release of the signed `Polyth/Polyth` channel.

**Update channel** (Settings → Desktop; `updateChannel` in `settings.json`) picks Stable or Nightly builds from the release feed. A missing value defaults to the channel in the running build's version (`X.Y.N`, `X.Y.N-nightly`); a stored `test` choice and a `-beta` build from the retired Test channel follow Stable. `src/updaterChannel.ts` maps the choice onto electron-updater (`allowPrerelease` + `channel`), and `allowDowngrade` stays off after every switch. See [Release channels](../operations/releases.md#release-channels).

### macOS 12 build

Electron 44 requires macOS 13, so the regular macOS package refuses to start on macOS 12 Monterey ("requires macOS 13.0 or later"). The external builder's `mac-dmg-legacy` target (`scripts/ci/mac-legacy.mjs`, run by `remote-build.mjs` on an Intel runner) packages the same source for macOS 12 as `Polyth-<version>-mac-legacy-x64.dmg`/`.zip`: Intel only (every Apple silicon Mac runs macOS 13), Electron 43 through `--config.electronVersion` (native modules are rebuilt for it), `LSMinimumSystemVersion` 12.0, and the build define `POLYTH_DESKTOP_FLAVOR=mac-legacy`. The job fails unless the packaged app reports both values. Electron 43 is the last line that runs on Monterey and leaves support on 2027-01-05; after that this package gets no Chromium security fixes and should be retired (drop the target, its matrix entry and `legacy-mac.yml`).

Its updates come from `legacy-mac.yml`, which only this build reads (updater channel `legacy`, prereleases off, so it follows stable releases only, whatever **Update channel** says). The regular `latest-mac.yml` never names it. Settings shows the channel as a fixed **Stable** (`DesktopInfo.macLegacyUpdates`). With prereleases on, electron-updater would read the prerelease's own metadata and fall back to `latest-mac.yml`, the regular build that cannot start on 12. Once the Mac runs macOS 13 or newer (`process.getSystemVersion()`), the same build follows the regular channels, and its next update replaces it with the regular package. Unverified: the Playwright Chromium behind the agent Browser and the bundled OpenCode (a Bun binary) are the macOS builds the regular package ships, and neither has been run on macOS 12. The source typechecks against the Electron 43 typings; the package itself has not been run on a macOS 12 machine.

The external builder feed (see [Release operations](../operations/releases.md#external-builder-feed)) signs and notarizes macOS builds with Developer ID only when its Apple secrets are set; otherwise its macOS builds are ad-hoc signed, so Squirrel.Mac can never accept a later build in place. At startup `src/updaterInstallMode.ts` reads `codesign -dv`; for `Signature=adhoc` the app still checks the feed and reports a new version, but never downloads or installs it. **Download** opens the GitHub release page, and the user replaces the app by hand. Windows (unsigned NSIS, no `publisherName`) and Linux (writable AppImage) builds from that feed update in place.

**Update window and silent install.** A download the user asks for (the notice's **Download**, Settings, the update window's own buttons) opens a small frameless window in the bottom-right corner of the work area (`src/updateWindowView.ts` for its content and placement, `src/update-window.html` + `src/updateWindowPage.ts` for the page, `src/updateWindowPreload.ts` for its bridge; main accepts its `desktop:update-window:*` IPC only from that page). It shows the download (percent, bytes, speed) and closes on **Hide**; the tray item reopens it, and a watched download reopens it when it ends with the restart prompt (**Later** / **Restart now**) or an error (**Try again**). Background (automatic) downloads do not open it. **Restart now** sets the `installing` phase, shows the window while Polyth hides its main window and stops the server, records `desktop/update-pending.json` (`{version, from}`), then calls `quitAndInstall(true, true)`: on Windows NSIS runs with `/S --updated --force-run`, so no installer wizard appears and Polyth starts again by itself (a per-machine install still gets the Windows UAC prompt). NSIS cannot replace a running app, so the install itself happens after Polyth closes; the next start reads the pending file and shows `installed` (auto-closing after 8 s) or an `error` that the update did not install. If the installer cannot start at all, Polyth relaunches the old copy, which then reports that failure. If the page never reports `ready-to-show`, the window is still revealed after 1.5 s rather than staying hidden, so a broken bundle or a missing html file cannot leave the handover without any progress surface. The main-window notice steps aside as soon as the small window exists (`progressWindow` in the update state), not only once it paints: both surfaces share the bottom-right corner, and a notice that outlived window creation could be covered by a window that has not finished loading. The window's strings are English, like the tray menu. Its mark is the 256px app icon inlined by `build.ts` as a `data:` URL (the page's CSP allows only `data:` images): a file path would break once the installer starts removing the old copy while *Installing…* is shown.

The renderer learns about updates only through the preload bridge: `onUpdateState` events plus `getUpdateState()` (IPC `desktop:update:get`) for a state found before the window mounted or reloaded. Main stamps every state with `installMode` (`in-app` | `manual`). Besides the tray menu and **Settings → Desktop → Update status** (a themed bar with a percentage readout, indeterminate until the first progress tick, never the browser's native `<progress>`, and no extra action while the bar is already on screen), `apps/web/src/desktopUpdateNotice.tsx` (a renderless controller in the desktop contribution to `app.window.controls`) shows one persistent notification of the shared stack (`host.desktop-update`, kind `update`, then `progress` while downloading; [ui.md §4.8](ui.md#notifications)): a found release with **Download** (or **Open download page** on manual builds), its download progress, a ready update with **Restart to update**, and a non-dismissible **Installing…** card with an indeterminate spinner while the app hands over. That card remains until the small update window exists; without it, a slow server shutdown after the click looked like a frozen app, and a window that never appeared left no feedback at all. Closing it records `found:<version>` or `ready:<version>` in `localStorage` (`polyth.desktop.updateNotice.dismissed`), so a finished download or a newer version shows again. Builds that predate this card (or the external feed) still need one manual install before they can show it.

## Workstation edition build

The workstation edition is a local-only shell for coding harnesses on a managed work computer (rules and network endpoints: [workstation edition](../security/workstation-edition.md)). It is the same app (`com.polyth.desktop`, product name Polyth) built for every desktop target and published as extra assets on the same GitHub release. `scripts/ci/workstation.mjs` owns the build helpers; `remote-build.mjs` targets `mac-dmg-workstation` (arm64 and x64), `windows-exe-workstation` and `linux-appimage-workstation` run them.

- **Flavor.** `POLYTH_DESKTOP_FLAVOR=workstation` for `build:desktop`: `build.ts` bundles only packages whose manifest lists `"editions": ["workstation"]` and builds no Link binaries. These targets also stage Chromium (`desktop:stage-chromium` and the Playwright download) exactly like the standard build, because the `browser` package ships in the edition.
- **electron-builder configuration.** `workstationBuilderArgs` derives a full config from the `build` field of `apps/desktop/package.json` and passes it as `--config <file>`. electron-builder 26 reads only that file in place of the `build` field (`app-builder-lib` `util/config/load.js`), so the file is complete; relative `from` paths still resolve against `apps/desktop`; later `--config.*` flags merge on top. The derived config names artifacts `Polyth-<v>-<os>-<arch>-workstation.<ext>` (the edition after `<os>-<arch>`, so no standard-name filter can match it), drops the `polyth-link` extra resource, narrows the `packages` resource to `<id>/dist/web/**` and `<id>/assets/**` of workstation packages and sets the publish channel `workstation`. Output goes to `release/{mac-workstation-<arch>,win-workstation,linux-workstation}`.
- **Package check.** After electron-builder, `assertWorkstationPackage` fails the job when the unpacked app has any `resources/polyth-link` file, a `resources/packages/<dir>` outside the workstation list, or when `build-meta/main.metafile.json` (esbuild's inputs for `dist/main.js`) reads a feature package (`polyth.serverEntry`) outside the list. It also requires what the edition does ship: the `resources/chromium` browser and `playwright-core` in the main bundle.
- **SBOM and sums.** `workstationSbom` writes a CycloneDX 1.5 document from the same metafile (every bundled `node_modules` package, Electron, the bundled OpenCode); `update-feed.mjs` adds `SHA256SUMS-workstation.txt` over every workstation asset.
- **Updates.** The build reads `workstation*.yml` (channel `workstation`, prereleases off) from the latest stable release; see [release operations](../operations/releases.md#workstation-edition-assets). The Linux job runs the startup smoke test under Xvfb instead of `appimage-e2e.mjs`, which drives the Link host this edition does not ship. While the edition tracks devel, a nightly build replaces those assets on the newest stable release; the app code and its updater channel are unchanged.

## Window chrome and interaction

The renderer header is the title bar: one `--desktop-titlebar-h` band (52 px, mirrored
by `DESKTOP_TITLEBAR_HEIGHT` in `apps/desktop/src/windowChrome.ts`, pinned by tests) on
which macOS and Linux centre their caption controls; Windows keeps its native caption
height (below). `windowChrome.ts` owns the per-platform
`BrowserWindow` chrome:

- **macOS** — `titleBarStyle: "hidden"` with `trafficLightPosition` centring the native
  traffic lights on the header. The OS draws them in DIP, so they do not scale with page
  zoom while the header band does: the renderer (`MacCaptionSync` in `desktop.tsx`) sends
  the band height through `syncCaptionControls` (`desktop:window:caption`) on every resize
  or zoom change, main re-centres the lights in DIP (`macTrafficLightPosition`) and returns
  the applied position read back with `getWindowButtonPosition()`, converted to CSS px
  (`macCaptionGeometry`). The caption zone (`--desktop-macos-titlebar-inset`, inline on
  `<body>`) is that extent plus a 14 px gap: 86 px at 100 %, wider below it, where a fixed
  86 px ended under the green light. Electron exposes the lights' position but not their
  size, so the group's size is the one assumed constant, picked by
  `macTrafficLightGroup(process.getSystemVersion())`: 54×14 DIP up to macOS 15
  (`MACOS_TRAFFIC_LIGHT_GROUP`) and 68×18 DIP from macOS 26 on
  (`MACOS_26_TRAFFIC_LIGHT_GROUP`), which draws larger buttons for an app linked against
  its SDK, so the zone there is 100 px at 100 %. The larger size was measured from a
  screenshot of a real window (lights 2 px low and the first header control against the
  green light under the 54×14 assumption), not read from an API: re-measure it when a
  macOS release changes the buttons again. A shell without the call keeps the 86 px CSS
  default. The zone drops in fullscreen (the lights hide there).
- **Windows** — `titleBarStyle: "hidden"` with the native Window Controls Overlay, so the
  caption buttons, Snap Layouts flyout, rounded corners, and shadow are the operating
  system's. The caption zone takes the overlay's rectangle as `desktop.tsx` measures it
  with `navigator.windowControlsOverlay.getTitlebarAreaRect()` on every `geometrychange`
  (`--desktop-wco-left/-right`, inline on `<body>`, rounded up so at 125 % and 150 %
  scaling no sliver of content sits under a button's hover fill), falling back to the
  `titlebar-area-*` environment variables before the first measurement; its side comes
  from the same rect, so a mirrored system UI moves it. Real 125–150 % hardware is not
  verified. The overlay
  background is fully transparent: the renderer sends the window background with zero
  alpha (`#rrggbb00`), so Windows paints only the glyphs and their hover/press fills over
  whatever surface the layout puts in the zone — the header's material, a column's head,
  the workspace backdrop — instead of a solid patch of one sampled color that matches
  none of them. The glyphs take the header's control ink (`--text-dim`, the color the
  renderer's own caption buttons use, so both platforms read the same) and the overlay is
  as tall as the caption band (the `.desktop-caption-zone` box), which on Windows is the
  system's standard 32 px caption (`--desktop-caption-h`, mirrored by
  `WINDOWS_CAPTION_HEIGHT`, the overlay's height before the renderer reports): Electron
  keeps each caption button 46 DIP wide and stretches it to the full overlay height, so an
  overlay as tall as the 52–84 px header made tall slab buttons. The buttons sit flush in
  the window's top corner, as in native Windows apps. Both go through
  `setTitleBarAppearance`; main accepts `#rrggbbaa` for the background but only `#rrggbb`
  for the glyphs, scales the height by the page zoom (bounded to 28–160 DIP, the caption
  height at the 500 % zoom ceiling), and calls `setTitleBarOverlay`
  (Electron documents `#RRGGBBAA` overlay colors; below full alpha its caption-button
  container stops filling its layer). A shell that rejects the alpha form gets the opaque
  window background instead.
- **Linux** — frameless and transparent; the renderer clips the rounded sheet to
  `--radius-sheet` and draws Polyth's vector caption buttons inside the header row. The
  cluster is header chrome, not a bespoke surface: the same compact control geometry as the
  header's own icon buttons (`--control-h-sm`, `--radius-control`), the `--surface-overlay`
  fill (`--surface-overlay-hover/-strong` on hover/press), the cut-glass chip material under
  glass, and the shared danger pair (`--red` on `--red-ink`) on the close button's
  hover/focus/press. By default (`controlsFollowSystem`, the setting's **Auto**) the
  buttons follow the desktop environment's own layout — side, order and set — read by
  `apps/desktop/src/linuxButtonLayout.ts`: GNOME-family `button-layout` through
  `gsettings` (Cinnamon and MATE schemas too), KWin's `kwinrc` `ButtonsOnLeft/Right`, and
  xfwm4's `button_layout` through `xfconf-query`, each bounded to 1.5 s and `null` on any
  failure. GNOME's default `appmenu:close` shows Close alone; a split layout keeps only the
  side that holds Close. Main reads it when the window opens and again on focus (at most
  every 5 s), and sends it in window state (`systemControls`), so a change in the desktop's
  settings lands without a restart; `--desktop-controls-count` sizes the cluster. Choosing
  Left or Right turns following off (left uses close-minimize-maximize order); a settings
  file from before the option follows the system unless it had moved the buttons left, and
  a renderer that sends only a side also turns it off. Desktop settings also choose an
  Auto/Dark/Light button theme. Auto follows the Polyth theme; Dark/Light pin a
  fixed scheme over the sampled/glass look, and the setting never touches `nativeTheme`, so it
  cannot repaint the app through `prefers-color-scheme`.

Every platform names the corner its caption controls own, the **caption zone**:
`desktop.tsx` publishes its side as `body[data-desktop-caption]` (`left`/`right`, absent
in macOS fullscreen) and renders an empty, unpainted `.desktop-caption-zone` box in
`<body>`; `styles.css` sizes it per platform as `--desktop-caption-left/-right` (a
physical width at each top corner, breathing room included) and `--desktop-caption-h`
(the band the controls centre on). Nothing renders under the zone. The classic header pads
by it. In the full-height layouts (`columns`, `bare`) the workspace starts where the band
ends (`--desktop-caption-band`); an expanded navigator under the zone keeps its full height and
starts its content below the band, while a collapsed one (46–49 px, narrower than the
traffic lights or any caption cluster) starts below the band entirely, so the controls
never straddle its edge, and the navigator away from it keeps only the title
bar's drag band (a no-drag strip carves the taller band out of its rows); the launcher column on that side is narrower than the
zone (the Windows overlay alone is three 46 px buttons), so the whole column — idle strip,
pinned or floating window, full-window layer, and a closing window on its way back to the
tablet-width cluster — starts below the band, level with the workspace (a bottom or narrow
dock keeps its full-height host and moves only its strip); and the bar between the columns
measures the zone like its other overlays and stops a column gap short of it
(`shellLayout.css`, `Header.tsx`). On Linux the band is centred on the bar's row: it
grows by the row's top inset above and below — Floating columns' edge inset, and the
island capsule's extra step (52 px flush spread, 68 px floating spread or flush island,
84 px floating island). macOS keeps the window's traffic-light position and Windows its
32 px caption in the top corner; the drag band (`.app::before`) stays at least the title
bar's height there. Pinned by
`apps/web/test/desktopWindowChrome.test.ts`.

Window state (`maximized`, `fullscreen`, `focused`) reaches `<body>` as `data-desktop-*`
attributes: maximized/fullscreen windows square their corners and an inactive window's
Linux buttons fall flat — no fill, edge or shadow, a 55 % glyph, eased — and come back
on hover, while the Windows overlay's glyphs take the muted ink (`--muted`). The Desktop settings page shows the button preferences only on
Linux. A window saved maximized is maximized when first shown, never while hidden (on
Windows `maximize()` would show a start-hidden window).

The caption controls layer at `--z-window-controls` (`--z-overlay` + 5): above scrims and
drawers, so the window stays closable and movable-by-menu while Settings or a dialog is open,
but below toasts, popovers, and tooltips. They never cover content because every layer that
fills the window starts its content below the caption band (`--desktop-titlebar-reserve`,
equal to `--desktop-caption-h`: the title bar, taller where the bar's row hangs lower,
Windows' 32 px caption there):
dialog and
sheet backdrops, the Settings scrim and shell,
the lock screen, the phone-width session drawer, and the phone-width package layers
(`.module-view--main`, `.rail-fullscreen`, `.panel-sheet`). The scrim still dims the whole
window. A new full-window layer must honour the reserve; pinned by
`apps/web/test/desktopWindowChrome.test.ts`.

Renderer controls, dialogs, and modal scrims are explicitly excluded from Electron
drag regions. The Linux control group passes pointer events through its empty space, so
opening Settings or entering Canvas edit mode cannot make an underlying close/edit
control inert.

### Native menus

The application menu (macOS menu bar; Windows/Linux keep accelerators without an in-window
menu bar) carries Settings, New Chat, Search Chats, and Command Palette, and **Help → Send Feedback…** ([Feedback](#feedback)). Their shortcuts are
displayed with `registerAccelerator: false`: the renderer keymap (`@polyth/hotkeys`, which
honours remapping) stays the single owner, and a menu click sends a `desktop:command` that
the renderer maps to the shell's `cmd.*` commands. Electron draws no context menu by itself,
so main supplies one for text fields (undo/redo, cut/copy/paste, select all), selections,
external links, loaded pictures (**Copy Image**, `imageMenu.ts`), and spelling suggestions; a page that draws its own menu calls
`preventDefault()` and suppresses it. View's page zoom uses Electron's zoom roles; their
`CommandOrControl+Plus` registers as Ctrl+Shift+= on Windows/Linux and no role registers the
numeric keypad, so hidden items there (`zoomShortcuts.ts`) add Ctrl+=, Ctrl+Numpad+/− and
Ctrl+Numpad0. Windows sets the AppUserModelID to the installer
`appId` (`com.polyth.desktop`) so toast notifications and taskbar grouping are attributed to
Polyth. The tray glyph uses each platform's notification-area size (16/18/22 px).

Only Linux chrome has a real packaged-run check (the AppImage E2E below); macOS traffic-light
centring and the Windows overlay are source-inspected and fixture-rendered, not
device-verified.

## Background integration

Close-to-tray and start-hidden behavior are configurable on every platform. Launch at
login uses native login items on macOS and Windows, and an XDG autostart entry pointing
at the stable `APPIMAGE` path on Linux. Login starts pass `--background` so the app
opens directly into the tray. The optional keep-awake setting uses Electron's
app-suspension blocker for long-running agents. `keepAwakeMode` chooses when
main holds it: `working` (the default) only while the renderer reports a
working agent, `always` for as long as Polyth runs. A settings file written
before modes with `keepAwake: true` normalizes to `always`, so it keeps its
old behaviour. The renderer (`apps/web/src/desktopKeepAwake.tsx`) reports
`setAgentActivity` only on change (any session the window knows in `working`);
main forgets the report when the page navigates or the renderer dies, and the
page withdraws it on teardown. Main broadcasts `desktop:keep-awake:state`
(`enabled`, `mode`, `working`, `active`), which drives the status-bar cup
segment (`desktop.keep-awake`: faint when off, muted while waiting for work,
green with "Awake" while held; a click toggles keep-awake). The decision is
`keepAwakeWanted` in `apps/desktop/src/keepAwake.ts`. Only sessions this
window has loaded count as work; source-inspected and unit-tested, not
device-verified.

## Diagnosing a frozen window

The server runs inside Electron's main process, so anything that holds its thread
also stops the window: synchronous store reads, a synchronous process start, a long
JSON parse. `polyth-desktop.log` in the app's `desktop` user-data folder tells the
cases apart:

- `Event loop blocked for …s` means the server held the main thread.
- `Window page stopped responding` means the page itself froze while the main
  process kept running.
- Neither line during a freeze points outside this process: harness children, the
  disk or a scanner. Compare with Task Manager while it happens.

When a write to `polyth-desktop.log` fails (a full disk, a file another program
holds), the line goes to `polyth-desktop.log.fallback` beside it, the console gets
one error for the whole run of failures, and every later line tries the main file
again; the first line that lands there again is preceded by a note with the time,
the error code and how many lines went to the fallback or were lost
(`apps/desktop/src/desktopLog.ts`). A log that stops with no fallback file means
nothing more was logged, or the disk refused both files.

## Low-resource mode

Desktop settings includes an opt-in low-resource mode for older machines. It
disables interface animations and live backdrop blur immediately (the desktop
has no vibration motor; haptics are a per-device phone setting).
After restart it also:

- defers the OpenCode model/agent catalog until the first user interaction;
- disables built-in spellcheck;
- caps Chromium's disk cache at 32 MiB;
- reduces server terminal replay from 200 KiB to 64 KiB per terminal;
- reduces renderer terminal scrollback from 5,000 to 1,000 rows;
- limits concurrent terminal child processes to four; and
- starts with a smaller 1100×720 window when no saved bounds exist.

The independent **Reduce animations and effects** setting applies the same
motion and glass reduction without changing runtime or cache limits.

OpenCode starts normally as soon as the user interacts with the application, so
agent, model, terminal, and workflow behavior remains available.

Low-resource mode keeps GPU acceleration. A separate **Software rendering**
setting (`softwareRendering`, default off, applies after restart) calls
`app.disableHardwareAcceleration()`; it exists only as an escape hatch for
broken graphics drivers. On integrated GPUs software compositing moves every
scroll and typing frame onto the CPU and was measured to make the UI slower,
so the two settings must not be coupled again. Existing settings files that
enabled low-resource mode are not migrated to software rendering.

## Linux AppImage verification

The packaged smoke test extracts the AppImage (so FUSE is not required), launches it
under Xvfb, and drives the real renderer over Chromium DevTools Protocol:

```sh
xvfb-run -a node apps/desktop/test/appimage-e2e.mjs \
  apps/desktop/release/Polyth-*.AppImage \
  /tmp/polyth-appimage.png \
  /tmp/polyth-appimage.log \
  "$PWD"
```

It finishes first run the way the default "just me" answer does (`completeLocalSetup`,
no password; the account form only for shells without it), then checks server health,
the in-process owner session, the sandboxed preload bridge, the contributed Desktop settings
page, all three window controls, persisted chrome position/theme, tray creation and
close-to-tray, native file reveal, update wiring, and a model-catalog request through
the bundled OpenCode process.

For repeatable process-level profiling, run the AppImage under Xvfb with either
`standard` or `low-resource`. Each lifecycle state is sampled for 30 seconds by
default and the JSON includes per-process-group RSS, VMS, CPU, process count,
and disk I/O:

```sh
xvfb-run -a node apps/desktop/test/appimage-profile.mjs \
  apps/desktop/release/Polyth-*.AppImage \
  /tmp/polyth-profile.json \
  "$PWD" \
  low-resource
```

## Feedback

Every build, stable or nightly, in both editions, can send the team feedback: a bug, an
idea, "this is awkward", "this is good". Nothing is sent unless the person presses Send in
the sheet; there is no background call, no telemetry and no account anywhere. It goes to the
feedback intake of the report relay
([`packages/report-relay`](../../packages/report-relay/README.md#feedback-intake),
`https://reports.polyth.app`, `bugReportOrigin` in `src/bugReport.ts`), which keeps it in
its own store for the team's inbox. `POLYTH_BUG_REPORT_ORIGIN=off` turns it off for an
administrator ([workstation network behaviour](../security/workstation-edition.md#network-behaviour)).
In the workstation edition only the shell sends: the server route stays off there. The
nightly bug-report path (`POST /v1/report`, tester password, GitHub issues) is no longer
used by the app; the relay still answers it for older nightlies.

- **Opening.** ⌘⇧B / Ctrl+Shift+B (`reportBug` in `@polyth/hotkeys`, remappable),
  **Help → Send Feedback…** (a `report-bug` desktop command), or the command palette all run
  `capability.bug-report` (the capability and package id keep their legacy names), which the
  `@polyth/bug-report` package registers only when `bugReport.state().available` says so.
- **Capture first.** The sheet asks `desktop:report:capture` before it renders, so the
  screenshot shows the window as it was: `webContents.capturePage()` of this window only (no
  screen-recording permission, no other app), downscaled to 1600 px and re-encoded as JPEG
  until it is at most 1.5 MB (`encodeScreenshot`).
- **The sheet** (`widgets/ReportSheet.tsx`, "Tell us") has three views in one dialog. The
  form: a kind (Broken, Idea, Awkward, Like it) as one segmented control, then the person's
  text (required) in a large field whose bottom row holds the optional attachments, then
  two quiet extras that unfold in place. Its footer says whether the feedback is anonymous
  and opens the second view; Send (⌘/Ctrl+Enter) is the only action, and the title bar and
  Escape close it. The optional parts:
  - *Diagnostics* (a chip in the field): build, OS, the web build and server version, view
    name (never a session or project id), viewport, allowlisted `ui.*` settings from the
    page and `desktop.*` from main (`bugReportDesktopSettings`), enabled package ids and the
    tab's recent error notices (home folders replaced by `~`), plus, when the chat on
    screen never started, the code and message of its latest `session/start-failed` as one
    of those notices (never the prompt). Default on for Broken and Awkward.
  - *Screenshot* of this window, as a thumbnail in the field: a click marks it up, the
    corner button leaves it out, a chip brings it back. Default on for Broken and Awkward,
    off for Idea and Like it.
  - *Who I am*: a role and how used they are to AI tools, as two rows of chips; sent when a
    role is chosen (picking one shows "Sometimes" chosen if nothing was). The profile saved
    on this computer fills it in for the next sheet.
  - *I'd like a reply*: an email or handle (`isFeedbackContact`), a part of the feedback
    only when typed and valid.

  "What the team sees" lists each part in plain words, the exact payload (minus the image
  bytes) under a disclosure, and **Forget my earlier feedback**; Escape there returns to the
  form. After Send the dialog becomes one centred card without a title bar or footer, with the
  outcome (received, or saved to send later), until **Done** or Escape.

  The wire always carries `basics` (version, channel, edition, language) so a remark can be
  tied to a build; everything else is present exactly when its `consent.*` flag is (the
  contract `@polyth/contracts/feedback` rejects any mismatch and any unknown field). Never
  paths, server addresses, names, chat text outside the screenshot, tokens or Vault values.
- **Marking up.** A click on the thumbnail grows the same dialog into an
  editor (`widgets/ScreenshotEditor.tsx`): crop, pen, box and arrow in six colours, with undo
  (⌘Z / Ctrl+Z). Marks live in the screenshot's own pixels over the unmarked original
  (`src/annotate.ts`). **Done** burns them into a JPEG and hands it to the bridge
  (`annotate`): in the desktop shell `desktop:report:annotate` decodes it with `nativeImage`,
  refuses anything over 8 MB or not an image, re-encodes it with `encodeScreenshot` and
  replaces the held capture; in a browser it goes the way an attached image does. A shell
  without `annotate` gets no editor rather than send the unmarked image.
- **Blurring.** The editor's **Blur** tool turns a dragged area into large soft cells
  (`blurRects`/`blurCellFor` in `src/annotate.ts`, drawn by shrinking and stretching the
  pixels, since WebKit has no canvas `filter`). Private content is blurred on its own: in the
  same moment as the capture, `widgets/index.tsx` measures every visible host element marked
  `data-private` (the timeline viewport, the composer input, chat and project names in the
  navigator, the split-pane header and the phone header), clipped by its scrolling
  ancestors, and `viewportBlurs` maps those boxes onto the image; an image of another shape
  (not this viewport) gets none rather than blurs in the wrong place. A **Hide chats and
  names** chip, on by default, appears in the tray when there is something to blur, and
  turning it off sends the capture unblurred. Until the blurred JPEG is back the thumbnail is
  shown blurred and the screenshot is not part of the feedback; if blurring fails it stays
  out with a notice. The person's own pasted or attached image has no known private areas.
  New host UI that shows conversation text or a chat/project name marks it `data-private`.
- **Identity.** Two pseudonyms, both 32 hex and neither derived from anything about the
  person. Anonymous feedback carries an HMAC of a local secret and the UTC date, so the team
  cannot link two days. When the person says who they are or gives a contact, it carries
  the second one, stable until they press **Forget my earlier feedback** in the sheet
  (`desktop:report:forget`, bridge `forget`): the relay deletes everything stored under it
  (`POST /v1/feedback/forget`), the computer drops waiting copies and starts a new one.
- **From a browser.** A page opened in a browser has no desktop shell, so the Polyth server
  that served it sends instead (`@polyth/bug-report` server routes
  `GET /api/bug-report/state`, `POST /api/bug-report/send` and `POST /api/bug-report/forget`,
  `src/sender.ts`). It is on in the standard edition when the deployment is not
  `multi-tenant-sandboxed` and `POLYTH_BUG_REPORT_ORIGIN` is not `off`; the pseudonyms,
  profile and outbox belong to the server (`state.json`, mode 0600, in the package data
  folder), so everyone who sends from one server shares them. A desktop window keeps using its
  shell when the shell is on and falls back to the server when it is not.
  - *Screenshot:* in desktop Chromium the page asks for this tab with
    `getDisplayMedia({ preferCurrentTab })` straight from the key press or click, takes one
    frame and stops the capture; a window or a whole screen picked instead is dropped.
    Elsewhere (Safari, Firefox, phones), or when the person declines, the sheet takes a
    pasted (Ctrl/⌘+V) or attached image, downscaled and re-encoded to the same JPEG limits.
  - *What goes:* with technical details, the browser variant of `app` (`client: "browser"`,
    the server's version and OS, the browser's OS family and `Name major` such as
    `Safari 18`, never the raw user agent) and only `ui.*` settings.
  - *Access:* the routes follow the normal sign-in; paired devices reach them only with full
    access.
- **Limits and outbox.** Stage 1 limits what it must, not who: neither the shell nor the
  intake caps feedback per computer or address. The intake keeps one service-wide daily
  budget (2 000 by default); when it is spent the sheet says to try later and keeps nothing.
  An intake that cannot be reached, or answers `503`, leaves the feedback in
  `<userData>/desktop/bug-reports/` (at most 10, each dropped after 7 days); it goes at the
  next start or every 15 minutes. Stage 2 (per-install quotas, proof of work, or a verified
  contact) is deliberately not built yet: it needs the volume to be known first. The legacy
  nightly path (`POST /v1/report`) still takes a tester password or a group token
  ([the relay](../../packages/report-relay/README.md#authentication)) and its own caps.
- **Verified:** unit tests (`apps/desktop/test/bugReport.test.ts`, `packages/bug-report`,
  `packages/contracts`, `packages/report-relay`); not yet a packaged build, a render of the
  sheet on a deployed server, or the intake behind the production proxy.

## Security boundary

- Renderer: `sandbox: true`, `contextIsolation: true`, no Node integration.
- Preload: a fixed API for settings, window actions/state, title-bar overlay colors,
  native menu commands, updates, absolute local paths, the server list and feedback.
- IPC: decided per channel from the sender frame's own origin
  (see [What another server's page may do](#what-another-servers-page-may-do)).
- Navigation: a page stays on its own origin, and only the server list may hand the
  window to a server it connected; allowlisted HTTP(S)/mailto links open in the system browser.
- Second windows: a page's `window.open` of its own origin with a `window=chat|pane`
  role (a chat or a workspace window on another screen, [ui.md](ui.md#second-windows-a-chat-or-a-workspace-window-on-another-screen))
  opens a native window from `src/secondWindows.ts`; every other `window.open` is an
  external link. It wears the main window's chrome (`desktopChromeOptions`: no system
  title bar; traffic lights, the Windows caption overlay or Polyth's Linux buttons in
  the page's header) through its own least-privilege preload,
  `src/secondWindowPreload.ts` → `window.polythDesktopWindow`: that window's caption
  controls (state, minimize/maximize/close, traffic-light placement, overlay colours)
  and the five caption-related settings (`secondWindowSettings`), on the
  `desktop:second-window:*` channels (`src/secondWindowChrome.ts`). Main answers them
  only from a second window's top frame and acts only on that window; every other
  desktop channel still answers only the main window, so a second window has no
  `polythDesktop` bridge. It shares the session and navigation rule, and its
  requests pass the same local-server guard as the main window's. One window per chat,
  one pane window, and one per pane resource (`surface` plus `resource`, a saved app's
  own window); asking again focuses it. Source-inspected and unit-tested
  (`test/secondWindows.test.ts`, `test/secondWindowChrome.test.ts`; renderer side
  `apps/web/test/desktopWindowChrome.test.ts`); not yet run in a packaged app.
- Permissions: only audio capture (not camera/video), notifications, and clipboard read
  and write for the top page (`clipboardWriteAllowed`: writing never asks). Another server asks once for the microphone and once for the clipboard.
- Server: binds to `127.0.0.1` in desktop mode.
- Secrets: desktop settings contain presentation and lifecycle preferences only.
