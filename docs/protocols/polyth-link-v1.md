# Polyth Link protocol v1

- Ticket: `polyth://pair?v=1&t=<base64url-json>`; the QR code shows the
  compact `polyth://pair?v=2&t=<digits>` form of the same ticket (below)
- ALPN: `polyth-link/1`
- Invite secret: 256 random bits
- Pairing id: 128 bits, `base64url(SHA-256("polyth-link-pairing-id-v1" ||
  inviteSecret)[..16])` (`pairing_id_for_secret`), so the compact link can
  leave it out; the hash keeps the secret out of reach of anyone who sees only
  the id. Restored invitations may still carry an older random id; they keep
  the v1 link.
- Invitation TTL: 120 seconds, memory-only, host-authoritative
- One-time invitation TTL: 7 days (`Limits::v1().invitation_ttl_ms`),
  wall-clock expiry, host-authoritative

## Ticket payload

`PolythPairingTicketV1` in `@polyth/contracts`. Candidate `endpointId` values
must equal `host.endpointId`. Relay URLs must be `https` without credentials
or fragments.

A ticket carries `invitation: bool` (JSON `"invitation"`, omitted when false),
so live tickets stay byte-identical. `validate_ticket_time` accepts an
invitation ticket for the invitation TTL and a live ticket for the pairing TTL,
so older clients reject invitation tickets on the lifetime check and need the
current build.

## Share link

`SHARE_LINK_PREFIX` is `https://polyth.app/join#`; `share_link()` turns
`polyth://pair?v=1&t=<t>` into `https://polyth.app/join#v=1&t=<t>`.
`parse_pairing_ticket` accepts that form and the `https://polyth.app/join/#…`
spelling and nothing else: no other host, scheme, query or port.

## Compact QR link (v2)

A v1 link is 870–1330 characters (JSON, base64url, every local address), a
version 24–30 QR code that old or close-focusing cameras cannot read at the
Link page's size. `pairing.create` therefore draws `qrModules` from
`compact_pairing_link(ticket)` (`crates/polyth-link-core/src/ticket_compact.rs`):
the same ticket packed into bytes and written as decimal digits, which the QR
encoder stores in numeric mode (level M). A ticket with one relay is 81 bytes,
a version 6 code (41×41). `ticket` and `qrPayload` stay the v1 link (it is what
"Copy pairing link" copies, and older apps accept it); a ticket that cannot be
packed shows its v1 link in the code too.

Payload (big-endian):

| Bytes | Field |
| --- | --- |
| 1 | flags: bits 0–1 profile (`observe`, `interact`, `developer`, `full-remote`), bits 2–3 policy (`direct-preferred`, `relay-only`, `air-gapped`; 3 is invalid), bit 4 invitation, bits 5–7 zero |
| 32 | host endpoint id (lowercase hex in the ticket) |
| 32 | invite secret |
| 4 + 4 | `issuedAt`, `expiresAt` as Unix seconds |
| … | address records: tag `1` iroh public relay (`len`, label → `https://<label>.relay.n0.iroh.link./`), `2` relay URL (`len`, UTF-8), `4` IPv4 (4 + port 2), `6` IPv6 (16 + port 2) |

Digits: each 7-byte block is one 17-digit zero-padded number; a final block of
1–6 bytes takes 3, 5, 8, 10, 13 or 15 digits. The digit count alone fixes the
length, and every payload has exactly one spelling.

Left out, because the phone does not need them before it connects: the
protocol constants, the pairing id (derived), the host label (`label: None`),
and the direct addresses of a ticket that names a relay — iroh learns the
direct paths through the relay. A ticket without a relay (`air-gapped`) keeps
its IPv4/IPv6 addresses; one with nothing left to dial is not packed. A decoded
v2 ticket passes the same `validate_ticket` as a v1 ticket (`parse_pairing_ticket`
accepts both, and the `https://polyth.app/join#v=2&t=…` spelling). Apps
released before v2 answer a v2 code with `transport-version-unsupported`.

## One-time invitations

A host holds at most 64 pending invitations (`active_long_invitations`); live
codes stay capped at 3. Invitation expiry is wall-clock (`expires_at_ms`),
while live codes expire by a monotonic deadline. A verified proof of an
invitation sets `host_confirmed`, so no `pairing.approve` is needed and the
device's confirmation commits it. When the device's pairing connection ends
before it commits, `release_claim` returns the invitation to `created` and
keeps its proof-attempt count.

`pairing.create` takes `invitation: true` and `ttlMs` (clamped 60 s … 7 days)
and answers with `invitation: true`, `shareUrl` and `numericCode: null`.
`pairing.restore {invitations: [{ticket, grants, label}]}` re-admits up to 64
invitations after a host restart, after full revalidation and a host-identity
check, and answers `{restored, rejected: [{index, code}]}`. `pairing.get` and
the `tunnel/pairing-committing` event carry `invitation`.

## Pairing transcript

```
transcript = SHA-256(
  "polyth-link-transcript-v1" || version || pairingId ||
  hostEndpointId || deviceEndpointId || clientNonce || serverNonce || profile
)
proof = HMAC-SHA-256(inviteSecret, transcript)
safety = SHA-256("polyth-link-safety-v1" || transcript || proof)
```

Four words come from the embedded `polyth-link-words-v1` 2048-word list.

States (host): created → claimed → proof-verified → waiting-*-confirmation →
committing → committed. Terminal: expired, cancelled, rejected, failed.

Both device and host confirmations are required. The first valid proof binds
the invitation to one device EndpointId.

## Streams

QUIC streams, not a custom mux over one TCP socket:

| Kind byte | Use |
| --- | --- |
| 1 | Control |
| 2 | One HTTP request |
| 3 | One WebSocket |

HTTP/WS heads are `u32 BE length || CBOR`. No 0-RTT application data.
Mutations are not retried after an ambiguous disconnect
(`transport-outcome-unknown`). GET/HEAD/OPTIONS may bounded-retry only when
the stream was not admitted.

## Identities

Host secret: `<dataDir>/tunnel/identity` (mode 0600, fail closed).
Persistent bearer tokens are not used.
- Mobile: production Android/iOS adapters use the shared Link client through
  the native ABI. Device identity remains native: iOS uses Keychain and Android
  uses Keystore-backed encrypted storage. Pairing confirmation, reconnect, and
  loopback proxy lifecycle stay in the native/shared-client boundary; JavaScript
  receives only bounded connection metadata and bootstrap URLs.
