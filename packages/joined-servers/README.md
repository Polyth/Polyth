# @polyth/joined-servers

The Spaces of other Polyth servers that a person on this server joined: their
cached list, the person's own labels, the Space gate, request and WebSocket
forwarding, notifications from those Spaces, the `/api/joined-servers` routes
and the Settings → Spaces section (`settings.spaces.sections`, section `join`).

It provides `server.joined-spaces` (what the host consumes) and
`server.joined-transports` (what a transport contributes to). It reaches other
servers only through transports; Polyth Link (`packages/tunnel`,
`src/linkTransport.ts`) is one, and the package's own `address` transport
(`src/addressTransport.ts`) joins a server by its HTTPS address: the person
approves a device code on the other server, which mints a `joined-server`
token. `src/outbound.ts` is the network guard (HTTPS, SSRF rules). Neither package imports the other: they
meet through the `@polyth/plugins` contract (`JoinedTransport`,
`JoinedEndpoint`). Architecture and security rules: `docs/architecture/polyth-link.md`
"Joined Spaces".

Data lives in `packageDataDir(host)` as `<sha256(userId) 32>/account.json`
(0700 directory, 0600 file); each connection records its transport `kind`.
The address transport keeps `<sha256(userId) 32>/address.json` (same modes);
its token never leaves that file except as the `Authorization` of a forwarded
call. The join dialog (`widgets/JoinedServers.tsx`) takes a pairing link or an
address; `confirm` answers the retryable `authorization-pending` (409) while the
other server has no decision.
On first load of a person the core asks every transport for state it kept
before this package existed (`takeLegacyAccount`).

Tests: `node scripts/run-tests.mjs packages/joined-servers/test/<file>.test.ts`.
