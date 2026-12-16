# @polyth/keep-warm

Keeps a chat's prompt cache warm between the person's messages, so the next reply reads the cached prefix (about a tenth of the input price) instead of re-writing it (1.25× for a 5-minute cache, 2× for the 1-hour cache Claude Code writes on a subscription). Keeping warm sends real, hidden model requests, so it is its own removable package; `@polyth/usage` only reports cache facts.

## What it does

- **Manual.** The composer's context card (slot `composer.context.details`, id `keep-warm.context`, order 11, under Usage's cache line) offers 30 min, 1, 2, 4 or 8 h with an estimate of the keep-alives each needs, and shows the running state with Stop.
- **Automatic.** After each completed turn (`SERVER_TURN_COMPLETION_BUS`) the Space's policy arms the chat with origin `auto`. The card then reads "Warm until 15:40 · automatic".
- **Planner** (`src/keepWarm.ts`, unchanged in behavior from Usage): a keep-alive goes out just before the cache would lapse (90 s ahead after a person's turn; after its own keep-alive twice the measured round trip plus 10 s, 20–60 s; never over a third of the lifetime), only while the chat is idle with an empty queue and no planned limit resend, never into a chat whose isolated work was merged back after its last turn (`sessionFinishedByMerge` in `@polyth/contracts`: such a chat is finished, its period stops with reason `finished`, and a new manual period gets 409 `finished`; the person's next turn opens it again), never once the cache outlives the period by itself, never to re-warm a cache that already went cold. Each keep-alive is verified (its response must read the cache); two misses, a failed send (never retried) or an unknown lifetime stop it. A keep-alive that meets a provider limit leaves the chat idle with no resend planned: the host never resends or waits out a keep-alive. An arm never shortens a running period: if an entry already runs to the same or a later end, it and its origin stay.

## Automatic policy (`src/autoPolicy.ts`)

Setting per Space: Off / 30 min / 1 h / **2 h (default)** / 4 h / 8 h past the turn, counted from the turn's last cache activity.

- Skipped: setting off, no cache reported, unknown lifetime, cached prefix under 20 000 tokens, or the cache itself outlives the window (a 1 h cache with a 30 or 60 min window).
- Short caches (lifetime under 30 min, the 5-minute tiers) are kept at most 10 min past the turn.
- Not armed for delegated children (`parentId` without `forkOf`), nor when the last non-ignorable user message has `author.via` (delegation, schedule, judge).
- Keep-alive turns fire no completion hook (by design), so re-arming happens only after a real turn.
- Automatic sends act as the Space's system context (`host.systemSpaceContext`); manual sends act as the requesting person. Saving `autoMinutes: 0` cancels that Space's automatic entries.

### Why these numbers

From session-history analysis: Claude Code writes a 1-hour prompt cache; person pauses after a turn are p50 6 min, p75 46 min, p90 7.5 h. Keeping warm for 2 h after a turn rescues about 8% of pauses at about 0.4 keep-alives per pause, and each keep-alive saves about 3× its cost; beyond 2 h the marginal value per keep-alive falls near break-even. For 5-minute caches anything past 10–15 min loses money.

## Settings

Settings → Workspace → **Keep warm**: one choice, the automatic period. Stored per Space as a revisioned document (`packages/keep-warm/settings.json` under `host.spaceStorage(space)`, `{ autoMinutes }`, only the offered values accepted).

## Routes (`remoteAccess`: local only)

- `GET /api/keep-warm?sessionId=` → `KeepWarmStatus & { cache: { lastActivityAt, ttlMs, ttlBasis, cachedTokens } | null, auto: { minutes } }`.
- `POST /api/keep-warm { sessionId, minutes }`: manual period; `0` stops, at most 480. 409 when the cache has no known lifetime, or `finished` when the chat's work was merged back after its last turn.
- `GET/PUT /api/keep-warm/settings` (`{ settings, expectedRevision }`, 409 on a stale revision). Only a Space admin may `PUT` (403 otherwise): the policy spends the Space's provider quota for every chat.

## Limits

- State is in memory: a server restart forgets every armed chat; the next completed turn re-arms it. At most 100 chats are kept warm at once.
- Only caches with a known lifetime qualify (`@polyth/usage/session-cache`, `ttlBasis` `reported`, `observed` or `provider-default`).
- The cache-expiry notice in Usage offers keep-warm actions through `@polyth/usage/keep-warm-provider`; this package registers itself there on enable and unregisters on disable. Scheduled agents (`keepWarm: "auto"`) and the `judges.keep-warm` Judgment use remain separate owners. Judges' use is off by default; with both on, each plans from the same cache facts and a ping by one moves the other's next check, but a near-simultaneous pair is possible.
