# @polyth/start

**Start** ("Старт", compass glyph) is every person's starting point. It has four parts.

- **The Start agent.** Each person gets one Polyth Agent per Space, created on their first visit. It lives in their private folder: the Personal project, or else their "Only me" room of the project they opened. It answers "how do I…" from the handbook, tells what's new and sends a weekly digest.
- **What's new.** Package news is shown in an announcement window with a picture and a **Show me** spotlight (arrows and captions over the real controls). Unseen news also gets "New" marks where it lives. A single unseen item that has a guide skips the window and opens the guide itself: a centred card saying what arrived, then the arrows, like the interface tour. Start's messages offer the same guide as a `[Show me](polyth://guide/<news key>)` link (`news/_index.md` lists the link for each item that has one), which the chat renders as a button. All of this uses the shell's `host.onboarding` primitives (`openTour`, `spotlight`, `badge`, `guideLink`; see `docs/dev/ui.md`) and costs no model tokens. An item for one kind of screen (`device: "phone"`) is announced only there and never causes the release nudge. The window shows eight items at most, newest date first, items of one date in the order their package lists them.
- **The compass.** Start itself lives on the Agents page. The compass on the rail is a temporary way in: it stays for the first two weeks after Start meets the person, or while news is unseen (it carries the "New" mark), and afterwards Start is reached from the Agents page, search and the command palette (`compassOnRail` in `src/index.ts`). The web entry decides once per load, so the compass never vanishes under the pointer, and keeps the last answer as a device hint to avoid a flash on the next load.
- **The handbook.** Any package registers a page and its news through the `PACKAGE_GUIDES` server service (`@polyth/plugins`). Start is the only provider, and nothing breaks when it is absent.

## Token budget

| Where | Cost |
|---|---|
| Charter (sent with every conversation) | A router of about 300 tokens (`src/content.ts`, test-capped). Instructions are written in English; the agent replies in the person's language. |
| Each wake | Reads the one file named by its wake note (`wakes/weekly.md`, `wakes/release.md`, …). |
| Handbook | `guide/_index.md` is one line per package; the agent opens one or two pages, each capped at 6 000 characters. |
| History | `new-session-per-run`: no rolling conversation that grows with every digest. |
| Quiet week | Skipped by the wake script (QuickJS sandbox in Agents) before any model runs. |
| Visual guides | Drawn by the interface, with no model at all. |

## Files in the agent's folder (`.agents/start/`)

```
README.md            what the layers are
core/voice.md        supportive tone, growth nudges
wakes/weekly.md      digest       wakes/release.md  late news nudge
wakes/tune.md        monthly self-tuning           wakes/first-run.md
guide/_index.md      handbook index, generated     guide/<package>.md
news/_index.md       what's new, generated
profile/tuning.md    the person's (digest every 1/2/4 weeks or off, tone, length, topics)
profile/observations.md
```

Managed files are written as copies with a hash ledger: Polyth refreshes a file only while it still matches what Polyth wrote last. `profile/*` is written once and then belongs to the person. Start never writes through a symlink and never outside the folder.

## Wakes

The package clock publishes targeted `start` integration events to the person's agent only:

- `weekly` fires on Monday at 10:00 in the person's time zone, once per digest period. The period comes from the `digest:` line in `profile/tuning.md`. Every fourth digest also tunes.
- `release` fires when news the window offered three days ago is still unopened.

The trigger's script skips a quiet week (no chats, no unseen news, no tuning due) and hands the model the one file to read.

## Self-tuning bounds

Start may change its tone, length, topics, quiet days and digest frequency, and it records each change with a reason. Anything that makes it louder or costlier (more wakes, longer digests, another model) is a question for the person. A file edit cannot change the agent's model or budget: those are app settings on the Agents page.

## Privacy and tenancy

The state is per Space (`spaceStorage(ctx).packageDir("start")/people.json`) and holds ids, times and file hashes only. A deployment-wide index lists (Space, person) pairs so the clock can find them. Routes need a person (`403` for background contexts and viewers), and the agent's folder is resolved through the person's own scoped project service. An account removal drops that person's state. If a person deletes the agent, Start is not recreated until they press Start again.

## Routes

`POST /api/start/ensure`, `GET /api/start/news?locale=`, `POST /api/start/news/seen` (only known keys). Paired devices are default-deny (`localOnlyRemoteAccess`).
