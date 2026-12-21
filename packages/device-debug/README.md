# @polyth/device-debug

Lets a device share its live diagnostics (the host's client diagnostics ring and
on-demand snapshots) with agents for a limited time. Server side only; the
web entry comes in a later step.

**Security model.** Data lives only in memory, per owner (`spaceId` + `userId`);
another owner's stream is indistinguishable from a missing one. Sharing is a
per-device grant that lasts one hour on the server clock and needs the
`client.diagnostics.share` capability (paired devices and guarded accounts
default-deny). A device obtains a single-use 30 s ticket from
`POST /api/device-debug/ticket` (rate limited, bound to the calling principal)
and opens `/ws/device-debug?ticket=…`. The upgrade checks identity, then the
capability (the host does not enforce `remoteAccess.websocket`), then the
ticket; the principal is re-checked every 30 s and on frames, and a revoked
device is closed. At most 8 streams per owner, 2000 events / 1 MB per stream;
disconnected streams are dropped after 10 minutes. `POST /api/device-debug/stop`
(or a `stop` frame) purges the device and ends the grant.

## Frames

Client → server (JSON, ≤ 128 KB, unknown fields dropped, a bad frame closes 1003):

- `{type:"hello", platform, build, label?}`
- `{type:"events", events:[{seq, at, kind, name, data?}] (≤ 200), priorPage?}`;
  `data` holds primitives only, strings ≤ 1024 chars
- `{type:"snapshot", snapshot}` (object, ≤ 64 KB)
- `{type:"stop"}`

Server → client: `{type:"snapshot/request"}`, `{type:"read"}` (an agent just
read this stream), `{type:"expired"}`, `{type:"stopped"}`.

## Agent tool `polyth_device_debug`

Read-only (`mutating: false`, `trust: "pure"`: it only reads this package's
in-memory hub, so no approval card). Registered in `onEnable` through the
`harness.capabilities` registry and disposed in `onDisable`
(`src/agentTool.ts`). Actions:

- `devices`: one line per stream, `streamId · platform · build · label · connected|disconnected · Nm left`.
- `snapshot {stream, fresh?}`: the last snapshot (JSON); `fresh` asks the device (5 s), a stale one is marked.
- `events {stream, sinceSeq?, kinds?, limit?=50}`: `#seq HH:MM:SS.mmm kind/name key=value`, then `next sinceSeq: N`.
- `wait {stream, kinds?, match?, timeoutSec?=30}`: the next matching event, or `No matching event within Ns.`

Output is cut at 30 000 characters. Every successful read blinks the device.

**Who may read** (checked on every call, in order, failing closed; all four give
the same `Device diagnostics are not available in this chat.`):

1. The call has a `spaceId` and an `actorUserId` that is not a `system:` actor.
2. `host.sessionPrivacy(...).privateTo` is that person (a delegated child resolves to its share root; a shared chat has none).
3. No automation: no session on the `parentId` chain (max 16 hops, a missing parent refuses) has an `origin`, and neither the root nor the calling session was admitted `via` a schedule or judge.
4. The calling session's own `actor.userId`, when present, is that person.

Reads use the owner `{spaceId, userId}` of the caller, so another person's or
Space's stream is "not found".

## Device side (web entry)

`widgets/index.tsx` registers the **Device diagnostics** settings page (System group): one switch, "Let agents see this device (1 hour)", with the consent text. Switching it on starts one stream per tab (`src/web/stream.ts`): a fresh ticket, `/ws/device-debug` on the page's own origin (so it works over Polyth Link and in the native app), `hello`, a snapshot, prior-page events, then `host.diagnostics` events in batches every 250 ms (at most 200 events and 64 KB per frame). The server's `welcome {expiresAt}` frame sets the end of the hour and the status "Connected".

- Reconnects use exponential backoff with full jitter (1 s up to 30 s), pause while the page is hidden, and take a `fresh: false` ticket. A 409 `expired`, a 403, or an `expired`/`stopped` frame switches sharing off for good.
- Reload survival: `localStorage["polyth.deviceDebug"]` holds `{enabled, expiresAt}`, `sessionStorage["polyth.deviceDebug.tab"]` the tab id, and on `pagehide` the last 100 events go to `sessionStorage["polyth.deviceDebug.prior"]` to be sent first (`priorPage`) after the reload.
- While on, a sticky notification (`src/web/notification.ts`) reads "Agents can see this device · N min", counts down once a minute and blinks "Read just now" on each agent read. Its Stop action and closing it both stop sharing (`POST /api/device-debug/stop`). Without `host.notifications` the settings page status is the only indicator.
- Without `host.diagnostics` the switch is disabled.
