# Context

`@polyth/prompt-context` shows what Polyth itself adds to a chat's first prompt,
source by source, and lets a Space keep parts of it out.

It owns no context of its own. The server assembles the context and exposes it
through the host seam `CONTEXT_SOURCES` (see *Context sources* in
`docs/architecture/multi-harness.md`); this package is that seam's policy
owner and its user interface. Remove the folder and every chat receives the
full set again.

## What a source is

- a section of the global behavior text (`behavior:<id>`): your own text, the
  credential boundary, each package's rule, the privacy default, the server's
  notes on long commands, shell tools and delegated-agent routing;
- a capability a package contributes: an instruction, a skill, an agent tool.

Each source reports its characters in the first prompt, the characters that
load only on demand, whether the server locks it, and its state.

## States

| state | meaning |
|---|---|
| `on` | delivered (the default) |
| `lazy` | agent tools only: callable, but not in the tool list; the model reaches it through `polyth_more_tools` |
| `off` | not delivered |

Locked sources (the privacy default, the credential boundary) and MCP servers
are shown but cannot be changed here.

## Profiles

A profile is a named set of rules. A rule key is a source id, `owner:<package>`
or `kind:<kind>`; the most specific key with a rule wins (id, then owner, then
kind). The implied `full` profile has no rules.

A scope takes its project's profile, else its harness's, else the Space's
(`profileFor` in `src/types.ts`). An assignment to `full` stops the
fall-through.

A Space that has not saved a policy reads `DEFAULT_POLICY`: one ordinary
profile, **Tools on demand** (`tools-on-demand`: `kind:tool` lazy, with the
everyday owners `memory`, `wait`, `web-search`, `files`, `todos`,
`harness-runtime`, `session-folders` and `secure-safe` on, except their rarely
needed members `polyth_peer`, `polyth_mcp`, `memory_feedback`,
`memory_search_projects`, `memory_get_project` and the vault's list and run
tools, which stay lazy by source id), assigned to the
harnesses that send every tool schema with every request and defer none
(`NON_DEFERRING_HARNESS_IDS`: `opencode`, `pi`, `omp`, `grok`, `deepseek`,
`vibe`, `copilot`, `commandcode`, `hermes`, `cursor`, `antigravity`). Their
account harnesses (`pi-<account>`, `antigravity-iryna`) have no assignment of
their own and inherit their base harness's (`harnessAssignment`: the exact id
first, then the id without its last `-` segment, and so on), so an account
follows what the Space sets for its base. The full set of Polyth package tools (about 108k characters,
~27k tokens, measured 2026-12-19) made an OpenCode "hello" cost 44k input
tokens and filled a 64k local model before the chat started, and put Pi's
average first request at 65.7k tokens. Claude Code (and its accounts) defers tools natively and keeps `full`; Codex
keeps `full` too: its first request carries no `tools` array, because Codex
defers MCP tools through its own `tool_search`. The first save
stores the default like any other policy, so a Space can edit or unassign it.

## Subagents

A chat another agent opened (`agent.spawn`, `scope.worker`) starts with a shorter
text the server chooses (`packages/server/src/delegatedWorker.ts`). The switch
**Shorter start for subagents** turns that off for the Space: `subagentStart:
"full"` in the policy; the default is not stored. Only Space admins change it.

The same switch keeps the claude.ai connectors out of a subagent's chat on Claude
Code, extra accounts included. No profile rule answers for them. Connectors the
person turned off in Claude Code's own settings stay off whatever the switch says.

The Space's own rules still answer first (`subagentRule` in `src/subagents.ts`):
`off` stays off, and an `on` rule of the profile that answers for the project,
harness or Space keeps a source in a subagent's chat. The `on` rules shipped with
**Tools on demand** keep everyday tools listed and do not count as such a wish
for text. In a profile, a package's "All of …" row writes an explicit `on`; a
single source set back to On only drops its rule.

The policy is one file per Space, `policy.json` in the package's Space
directory. Reading is open to Space members; saving needs the Space admin role
and the revision that was read.

## Routes

| route | |
|---|---|
| `GET /api/prompt-context/policy` | `{ policy, canManage }` |
| `PUT /api/prompt-context/policy` | `{ policy, expectedRevision }` → the saved snapshot; re-projects live chats |
| `GET /api/prompt-context/report?projectId=&harnessId=&sessionId=` | sources, totals and, for a chat that has made a request, the provider-counted input of its first request |
| `GET /api/prompt-context/chat?sessionId=` | one chat's switchable tools (by package) and skills, `canEdit`, `perChat` |
| `PUT /api/prompt-context/chat` | `{ sessionId, tools, skills }` (what the chat keeps out) → the chat's view; re-projects live chats |

## A chat's own switches

The composer's Add menu heads its list with **Tools** and **Skills** (an
`agent` section of `host.composer.registerAddMenuItem`, each with a submenu).
There a person turns a package's agent tools, or a single managed skill, off
for one chat; **Use now** on a skill inserts `/<skill> ` into the draft. A chat
can only take things away: what the Space's profile keeps out stays out and
shows as "Off for this Space". The answer is `off` for that `sessionId` and
wins over the profile (`chatRule` in `src/types.ts`).

Switches are stored per Space in `chats.json` in the package's Space
directory (at most 2000 chats; the longest untouched goes first). Reading
needs access to the chat (the Space-scoped session service refuses another
Space's chat as not found); changing needs the Space `member` role. Locked
sources (Polyth's own tools, MCP servers) have no switch here. A harness that
runs one runtime for several chats (OpenCode) mints one tool list for all of
them, so the view reports `perChat: false` and the menu says so instead of
offering switches. Whether a running chat drops a tool before its next turn
depends on the harness, as for any change here.

The measured first request covers everything the provider received, including
what Polyth does not own: the harness's own system prompt and tools, and the
person's instruction files, plugins and connectors. The per-source sizes cover
only Polyth's part and are characters, with tokens estimated at four characters
each. When Claude Code is installed, the Size section links to its harness
settings, where the claude.ai connectors are switched off.

## Limits

- No per-chat profile, only per-chat `off` switches (above), and those cannot
  reach a harness that shares one runtime between chats.
- Per-turn blocks (`<polyth-people>`, `<polyth-project-memory>`, package turn
  context) are not sources here; memory recall has its own limits in the
  project's Memory settings.
- A change applies to new chats. Whether a running chat picks it up depends on
  the harness (`mutability` of each capability kind).
