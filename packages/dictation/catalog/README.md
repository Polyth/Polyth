# Voice catalog

`voice-catalog.json` is the list of ready-made voice choices ("offers") the
voice guide recommends from: recognition engines and read-aloud voices, each
with where the audio is processed, its languages, cost, speed, quality and
what has to be downloaded or typed first. Beside the offers it describes their
vendors: how to get a key and whether Polyth can show what is left of the
allowance. It is the only source: the server
reads this file at start, the browser gets it from `GET /api/voice/guide`,
and installed servers pick up a newer copy from Polyth's package site
(packages.polyth.app) without a release.

## Changing the list

1. Edit `voice-catalog.json`.
2. Raise `revision` by one and set `updated` to today. A copy with the same or
   a lower revision is ignored by every installation.
3. Set `checked` on each offer you verified to the date you read the vendor's
   page, and keep `sources` pointing at the pages the facts come from (at most
   six, which includes the pages behind the vendor's key steps).
4. Run `node scripts/run-tests.mjs packages/dictation/test/voiceGuide.test.ts`.
   It fails when an offer is skipped, undated, unsourced, or would move a
   recommendation the tests pin.
5. Merge to `master`, then publish it: in the `polyth-site` repository run
   `node scripts/update-voice-catalog.mjs --polyth <this checkout>`, which
   copies the file unchanged to `packages-site/static/voice/v1/catalog.json`
   and refuses a revision that does not move forward; commit it and deploy
   the package site, which serves it at
   `https://packages.polyth.app/voice/v1/catalog.json`. Installations fetch
   that address when a person asks for a refresh in Settings → Voice, and
   only then. The path carries the schema number: a document with another
   `schema` goes under its own `v<n>` and never replaces this one.

## What an offer may name

An offer is data over an adapter the code already has. `parseVoiceCatalog`
(`src/voiceCatalog.ts`) skips anything else, so a list can never reach past
the build that reads it:

- `apply.provider`: a recognition provider with `publicApi: true`
  (`src/providers.ts`) or a read-aloud service from `src/ttsCatalog.ts`.
- `apply.baseUrl`: OpenAI-compatible adapters only; `https` on a host in
  `VOICE_ENDPOINT_HOSTS` (each host has its own key variable in
  `VOICE_ENDPOINT_KEY_ENV`), or plain `http` on this computer for an offer
  that takes no key.
- `apply.localModel` / `apply.localVoices`: ids from `src/localModelCatalog.ts`
  and `src/localVoiceCatalog.ts`. A new archive needs a release: its size and
  SHA-256 are pinned in code, a voice is listed only after it was synthesized
  and transcribed back, and a recognition model only after it was loaded in the
  pinned runtime and run over the same clips as the listed ones (the timings
  and memory go into the offer's `needs`, `speed` and `scores`).
- `needs.key.slot`: `dictation:<provider>`, `tts:<provider>` or `stt`.
- `needs.region` (`{ "options": [...], "default"?: ... }`): Azure offers only.
  Every option must be in `src/azureRegions.ts`, because the region becomes
  part of the host that receives the key; a `default` must be one of them.
  Otherwise the whole offer is skipped. Leave `default` out unless one region
  is right for most people: a key only works in its resource's own region.

A new engine family, a new endpoint host, a new region or a new local archive
is a code change. Facts, key steps, rankings, model ids of existing services,
retiring an offer
(`"status": "retired"`) and new offers over existing adapters are list changes.

## Summaries and marks

Two optional offer fields feed the model list in Settings → Voice → Listening →
Models on this computer; an older build ignores both.

- `summary`: one plain line per locale saying what the choice is good for,
  at most 120 characters, the same plain-text rule as a how-to step. `en` is
  required; a translation that breaks the rules is dropped and English stands
  in.
- `scores`: `{ "accuracy": 1–5, "speed": 1–5 }`, both or neither. For local
  models they compare the models with each other as measured on one reference
  computer; they are shown as meters and never used to rank. `speed` and
  `quality` (1–3) stay the inputs of the recommendation.

## Vendors

`vendors` is a map from a vendor id (`a-z`, `0-9`, `-`) to
`{ name, keyUrl, howTo, usage? }`; an offer points at one with `vendorId`.
It is part of schema 1: an older build ignores it, and a document without it
still parses. A vendor that breaks a rule is left out (its offers stay and
lose the id).

- `keyUrl`: `https`, like `needs.key.url`.
- `howTo`: two to five steps per locale, each at most 160 characters of plain
  text on one line, without markup or addresses. `en` is required; other keys
  are the app's locales (`LOCALES` in `@polyth/contracts`), and a translation
  that breaks the rules is dropped. Check the steps against the vendor's own
  pages when you set `checked`.
- `usage`: the name of a reader in `src/voiceUsage.ts` (`elevenlabs`,
  `deepgram`, `soniox`); an unknown name is dropped. The reader, not this list,
  decides which key is used, which address is called and what is answered
  (`GET /api/voice/guide/usage?vendor=<id>`, only on the server's own screen).
  A new reader needs a release, and only for an endpoint the vendor documents
  for the ordinary key the voice settings already hold:

| Reader | Answers | Key needs |
| --- | --- | --- |
| `elevenlabs` | credits used, limit, next reset | "User: Read" on a restricted key |
| `deepgram` | prepaid balance of the key's project | Owner or Admin role; a Member key gets `none` |
| `soniox` | US dollars spent this calendar month (UTC) | "Usage and limits" |

## Writing the facts

- `languages` are primary subtags; `"*"` is a broad multilingual model, with
  `except` for what it lacks. `strong` only with published evidence for that
  language, `weak` when it lists the language and handles it poorly.
- `mixed` (switching language mid-sentence) only when the vendor documents it.
- `cost.kind`: `free`, `free-tier` (a standing allowance that covers everyday
  use), `credit` (free to start, paid after: a one-off credit or an allowance
  too small for daily use) or `paid`. `cost.note` is a few factual words; do
  not copy a promotion or a number you could not confirm on the vendor's page.
- `privacy.keeps` / `privacy.trains`: `"unknown"` when the vendor does not say.
  Unknown is shown as unknown, never as "no".
- `needs.memoryMb` only excludes computers that are clearly too small; leave
  it out rather than guess.
