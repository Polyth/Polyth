# Polyth mobile architecture

## Runtime boundary

Polyth mobile is Mode A: a native client for an existing Polyth runtime.

```text
shared React UI (apps/web and feature packages)
        │
 Electron (apps/desktop)        Capacitor (apps/mobile)
 starts local server/OpenCode   connects to an existing server
```

The iOS and Android processes do not contain Node, SQLite, the Polyth server,
or OpenCode. Projects, worktrees, agent processes, event logs, and server-owned
configuration remain on the desktop/server host. The phone renders the same
React bundle as web and Electron and uses the same REST and WebSocket contracts.

`apps/mobile/capacitor.config.ts` is the native composition root.
`webDir` points at `apps/web/dist`; there is no second React entry or mobile UI
pipeline. `npm run build:mobile` builds the canonical web app and synchronizes
that output into both native projects.

## Connection and first launch

The packaged bundle opens the native Connection Hub before loading any remote
Polyth origin.

The production path is Polyth Link:

1. load native trusted connections;
2. on an ordinary cold start, reconnect the most recently used healthy trusted
   server automatically;
3. otherwise let the user choose a trusted server or pair by QR / nearby
   discovery plus six-digit code;
4. keep device identity material in Keychain/Android Keystore-backed native
   storage;
5. after trust and host approval, load the canonical Polyth UI through the
   native loopback proxy.

Automatic reconnect is suppressed for explicit server switching, pending
pairing, cross-server deep links and other intents that require a deliberate
server choice. The shared web UI then continues through its normal authenticated
server state, project restoration and session restoration.

**Connect by address** is the second, equally visible way in: a server with its
own web address (for example a Polyth on a VPS, or the store reviewers' demo at
`https://demo.polyth.app`). The connection screen shows it under the pairing
actions, and the servers used this way under **Your servers**. A typed address
without a scheme becomes `https://` unless it is an IP, `localhost`, a `.local`
name or carries a port (then `http://`, the usual LAN case). Connecting checks
`/api/auth/status`, asks the native `PolythNavigation.allowServer` to remember
the origin, stores it in Capacitor Preferences and loads it; the server's own
Polyth sign-in follows. These are not Polyth Link trust records.

## Network model and security

The server remains the security boundary. A server reachable beyond its own
machine must set `POLYTH_UI_PASSWORD`; without it, Polyth has no authentication.
HTTPS is required on untrusted networks. HTTP is supported for explicit
same-LAN development hosts, so Android cleartext WebView traffic and iOS local
network/WebView transport exceptions are declared in the native projects.

`capacitor.config.ts` lets the WebView load only the Link loopback proxy
(`allowNavigation: ["127.0.0.1"]`); Capacitor hands every other top-level host
to the system browser. The one exception is a server the person connected to
by address: `PolythNavigation.shouldOverrideLoad` (iOS `SceneDelegate.swift`,
Android `PolythNavigationPlugin.java`) allows an origin on the native
address-server list, which only the bundled connection screen can change
(`allowServer` / `forgetServer` reject any other page). Inside the app the
runtime bridge enforces application behavior:

- same-origin Polyth links stay in the WebView;
- `polyth:` project/session links route through canonical app history;
- other HTTP(S) links open in the platform browser;
- credentials embedded in connection URLs are rejected.

On iOS, `PolythFrameGate` (`SceneDelegate.swift`) sits in front of Capacitor's
bridge handler in both bridge view controllers: messages and cookie prompts from
embedded frames are dropped, and camera or microphone requests from them go to
the system prompt (GHSA-7h4g-wwcm-g79w). Keep it until Capacitor's own check
accepts the `http://127.0.0.1` shell.

The secure production path uses Polyth Link host identity, paired-device grants
and the native loopback proxy rather than treating a raw URL as device trust.
Connections by address rely on normal HTTP(S) reachability and Polyth web
authentication; a server reachable beyond a trusted LAN must terminate TLS in
front of Polyth and require sign-in.

## Authentication and reconnect

After connection, API fetches and `/ws` are same-origin, preserving the existing
Strict cookie and WebSocket authentication behavior. `apps/web/src/sync.ts`
remains the only session sync client: it reconnects with bounded backoff,
resubscribes with the last sequence, and deduplicates replay.

Under the page, the native Link client re-establishes a lost QUIC link behind
the unchanged loopback origin, so a suspended or roaming phone does not land
on a dead `127.0.0.1` port; API requests wait for the link instead of failing
(see `docs/architecture/polyth-link.md`).

Foreground resume asks that existing client to reconnect immediately. It does
not create a second socket, duplicate a projection cache, or invent native
offline state. Wave 2 recovery remains canonical: transient disconnects stay
quiet, then expose the same reconnect affordance while cached session content
remains visible.

## State restoration

Restoration has two layers:

- Native Polyth Link storage owns trusted connection identity, reconnect
  metadata and the currently active secure proxy.
- Capacitor Preferences owns only legacy/manual development runtime origins.
- The canonical web origin owns project, session, view, draft, pane, and
  timeline state through its existing storage and server projections.

Ephemeral menus and popovers are intentionally not restored. Drafts,
attachments, selected project/session, pane resources, and conversation
positions retain their existing durable behavior.

## Deep links

Both projects register the `polyth` URL scheme. Supported links include:

- `polyth://session/<session-id>`
- `polyth://project/<project-id>`
- `polyth://open/p/<project-id>/s/<session-id>`
- `polyth://open?session=<session-id>`

Links use the active validated host and enter through the existing
`/?session=` or `/p/:projectId/s/:sessionId` router. Dynamic server hosts make
universal/app-link domain association deployment-specific; the custom scheme is
the shipped cross-host foundation.

## Native bridge ownership

`apps/mobile/src/nativeBridge.ts` contains platform-only behavior:

- lifecycle and deep-link listeners;
- Android Back dispatch;
- native document/image picker conversion to browser `File` objects;
- platform browser routing;
- native clipboard fallback;
- download-to-cache followed by the native share sheet;
- subtle attachment/connection haptics;
- the semantic native-push bridge; and
- keyboard events.

Android safe-area values come from the Capacitor safe-area plugin and feed the
canonical `--safe-*` tokens. Native keyboard height feeds
`--keyboard-inset`; `--visual-vh` and `--visual-bottom` remain owned by
`apps/web/src/mobileViewport.ts`. Browser and Electron behavior is unchanged.

Native push is owned by the single native controller, not by ordinary web code.
The narrow app-owned plugin (not the generic Capacitor push plugin) keeps the
registration and the private content key in Keychain/Keystore-backed storage
and exposes status, enable/disable, and one bounded pending-open record (the
hub consumes it; the workspace page of the tap's own server may claim its
notification id in place). The
page receives the device's APNs/FCM token only to register it with its own
server over Polyth Link; that server sends through Polyth's push service
([notifications](platform-behavior.md#notifications)). The app enables it
after its first connection to a server, and it is not considered enabled until the authenticated server
confirms the same subscription id. The iOS environment is build-owned; no
build talks to a push service itself.

A provider payload has a validated subscription id, notification UUID, kind,
and opaque tag, plus, for a device that registered a content key, an opaque
`sealed` blob: the notification-centre title and body encrypted by the host
for that device (RFC 8291) and opened only on the device. The push service, APNs and
FCM never see the text, and the private key never reaches JavaScript. The
contract (key, registration, sealing, opening, compatibility) is
[native-push-content.md](native-push-content.md). A user tap records the
saved trusted connection/account mapping, returns to the bundled Connection
Hub, reconnects that exact saved Link connection, and forwards only the UUID to
the authenticated server for canonical notification lookup. Foreground delivery
for that exact mapping is suppressed in favour of WebSocket/in-app state; other
trusted mappings keep their OS notification. Browser/local fallback remains
when native push is disabled or unavailable.

The native controller and push-service contract are source-tested. APNs/FCM delivery,
Apple entitlement signing, Firebase project configuration, and physical-device
foreground/background behavior still require externally configured device
verification; no provider call is made during normal tests.

Forgetting a saved Link connection best-effort revokes and erases only its
native mappings before the Link identity is removed. Account deletion
immediately invalidates its paired ingress and notification delivery through
server-side account/membership revalidation; any stale local mapping remains
unable to open content without normal authenticated lookup.
