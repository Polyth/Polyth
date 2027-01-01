# Polyth multi-harness foundation

This document describes the current multi-harness implementation.

Polyth owns the conversation, queue, project and worktree relationship. A harness supplies an `AgentRuntime`. Switching changes the runtime leg of the existing canonical session.

## Architecture

```mermaid
flowchart TD
  UI[Package UI: harness tabs in model picker, settings, Snapshot picker] --> SS[Space-scoped SessionService]
  SS <--> DB[Canonical SQLite events, projection, queue, durable operations]
  SS --> POOL[Session-aware runtime pool]
  POOL --> REG[HarnessRegistry: policy and provider factories]
  REG --> OC[backend-opencode: existing HTTP/SSE runtime]
  REG --> CX[backend-codex: App Server]
  REG --> CC[backend-claude: Agent SDK]
  REG --> ACP[backend-acp: shared ACP v1]
  REG --> AG[backend-antigravity: Gemini stream]
  REG --> CMD[backend-commandcode: headless stream]
  REG --> PI[backend-pi: native RPC]
  ACP --> PROFILES[Cursor Agent, fx, Grok Build, OMP, DeepSeek, GitHub Copilot, Hermes Agent and Mistral Vibe profiles]
  OC --> AUTH[Owned process supervision and release receipts]
  CX --> AUTH
  CC --> AUTH
  ACP --> AUTH
  AG --> AUTH
  CMD --> AUTH
  PI --> AUTH
  DB --> CTX[Bounded canonical continuity]
  CTX --> SS
  SOURCE[Optional provider SessionSource] --> SNAP[Generic Snapshot ingestion]
  SNAP --> DB
```

The new registry selects factories. It does not replace `AgentRuntime`, reconciliation, endpoint identity, the durable operation journal, or the existing runtime epoch transaction. Providers register through package discovery and the existing service registry. The desktop's generated-style package inventory mirrors server discovery. A local provider daemon launched by Polyth is an implementation detail inside that ownership boundary; it is never an ambient service that Polyth merely hopes to find again.

`backend-opencode` registers the existing managed OpenCode pool. Its existing composition-root wiring still owns configuration restart barriers and shared-project runtime management; this was preserved deliberately. No central session or importer switch statement dispatches on Claude, Codex, Cursor, fx, or other vendor names.

Runtime pool keys include Space, project, cwd, canonical session and harness. Settings persist under `host.spaceStorage(ctx)`. Routes resolve scoped services through `host.forSpace(rc.space)`. Native history handles are bound to the validated Space and project.

Session debug can expose a bounded, volatile `spawnTiming` sample for a session
created by the current service. Runtime reuse evidence belongs to the exact
canonical lease even when several sessions share a physical facade. Measurement
boundaries and absent-field semantics are defined in the
[performance contract](../agents/performance.md#session-spawn-timing).

Harness packages resolve the registry and runtime services only from `onEnable`, register once, and await asynchronous unregister from `onDisable`. Unregistration is fenced while the shared pool still holds a runtime lease for that provider, including pending and failed retirement; disabling the implementation package fails with a conflict. An asynchronous probe cannot select an unregistered provider, and runtime creation checks the exact registration again before launch. Pending or failed retirement also blocks replacement of that session's runtime until release succeeds. Server shutdown is the one exception to unregister fencing: it unregisters providers before the shared pool performs its final owned-runtime drain. Executable discovery returns a child environment scoped to that provider; adapters pass it to probes, ACP transports, SDK sessions and print-mode helpers instead of rewriting the server-wide `PATH`. `@polyth/backend-acp` is transport library code, not a discoverable user-facing package; Cursor, fx, Grok Build and OMP each own a concrete profile package and registration.

Detailed authentication evidence replaces the earlier probe's message and account state together. An `auth-required` result clears a previous authenticated claim and is never eligible for execution, even if other probe fields disagree.

### Harness accounts

Every local CLI harness except OpenCode and fx can run several native logins. The shared owner is `@polyth/harness-runtime/accounts` (`createHarnessAccountFamily`); a backend supplies only how its CLI is pointed at one login, a local status report and a sign-in command:

| Family | Account isolation | Local status report (never a model turn) |
| --- | --- | --- |
| `claude` | `CLAUDE_CONFIG_DIR=<dir>` | `claude auth status --json` (with `loginExpiresAt` from 2.1.318) |
| `codex` | `CODEX_HOME=<dir>` | `codex login status`; the account list adds a signed-in login's email and ChatGPT plan from the ID-token claims in `$CODEX_HOME/auth.json` (decoded for display only, never verified or forwarded; `packages/backend-codex/src/accountIdentity.ts`), because the CLI says only "Logged in using ChatGPT" |
| `cursor` | `XDG_CONFIG_HOME=<dir>/config`, a link-back overlay of `~/.config` whose `cursor` entry is private (Linux only; elsewhere the CLI ignores it) | `agent status --format json` |
| `grok` | `GROK_HOME=<dir>` (`auth.json`, config, sessions, skills); the server's own `XAI_API_KEY` is removed from an account's environment, because the CLI lets that key win over a browser sign-in | `grok models`: first line `You are not authenticated.` = signed out, `You are using XAI_API_KEY.` = signed in with plan "API key", any other first line (a unified build prints `You are logged in with cursor.com.`) = signed in; a crash, timeout or empty output is `unknown`. The probe reports the same answer, so ACP model discovery (keyed on it) re-reads right after a sign-in or expiry |
| `deepseek` | `DSH_HOME=<dir>` (credential store, `.env`, profiles and sessions); the server's own `DEEPSEEK_API_KEY` is removed from an account's environment, because dsh lets the launch environment win over every store | none: `dsh` has no sign-in report, so status is `unknown` and the first turn verifies the key; the sign-in command is Polyth's hidden-input helper that writes `$DSH_HOME/.env` |
| `copilot` | `COPILOT_HOME=<dir>` (account list, settings, plugins, skills and sessions; the token itself is in the system keychain when there is one); the server's own `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` and `GITHUB_TOKEN` are removed from an account's environment, because the CLI lets an environment token win over every stored login | none as a command. The Accounts list starts the ACP agent and reads its answer to `session/new`: `-32000 Authentication required` = signed out, a created session = signed in, anything else `unknown`. A token or an own model provider (`COPILOT_PROVIDER_BASE_URL`) in the launch environment is reported as signed in without starting the agent. The installation probe never starts the agent, so it says `unknown` unless the environment answers |
| `hermes` | `HERMES_HOME=<dir>` (`config.yaml`, `auth.json`, `.env`, skills and native sessions); Polyth points the account at that directory and never reads `auth.json` or `.env` | none as a command. The Accounts list starts the agent and reads the `initialize` auth methods (rig-verified: a configured home answered its provider plus `hermes-setup`, a credential-less one only `hermes-setup`): a provider method (Hermes advertises one only when a usable credential resolves, `acp_adapter/auth.py:34-51`) = signed in with that provider, only the terminal `hermes-setup` method = signed out, a failed launch `unknown`. Neither `session/new` nor `session/prompt` can tell: a session is created without a credential and a failed prompt is swallowed into `end_turn`. A provider key (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, …) in the launch environment is reported as signed in without starting the agent; the installation probe never starts the agent, so it says `unknown` unless the environment answers |
| `vibe` | `VIBE_HOME=<dir>` (`.env` with the API key that `vibe --setup` or Vibe's Mistral AI Studio sign-in saves, `config.toml`, skills and sessions); the server's own `MISTRAL_API_KEY` is removed from an account's environment, because Vibe lets the launch environment win over `.env` | none as a command. The Accounts list starts `vibe-acp` and reads its answer to `session/new`: `-32000 Missing API key` = signed out, a created session (Vibe opens one without contacting the provider and writes nothing) = has a key, anything else `unknown`; the first turn proves the key. The sign-in command is `vibe --setup` |
| `omp`, `pi` | `PI_CODING_AGENT_DIR=<dir>` | `omp models`, `PI_OFFLINE=1 pi --list-models` |
| `antigravity` | `HOME=<dir>`, a link-back overlay of the real home with a private `.gemini`; a runtime's private home takes its `.gemini` from there | `agy models` |
| `commandcode` | `HOME=<dir>`, a link-back overlay with a private `.commandcode` | `command-code status --json` |

The default harness keeps its id and the user's own login. Each account added under Settings → Harnesses → *harness* → Accounts registers an extra `<family>-<slug>` provider. Its probes, discovery, runtime, print-mode helper, capability projection, native commands, model catalog, sign-in command and transcript import all use the account directory (`<package storageDir>/<family>-accounts/<slug>`). A link-back overlay links every real entry except the CLI's own credential directory, so tools the agent runs keep their git, ssh and package-manager state; it is refreshed before each status read and launch. The account list is deployment-wide host state, like the CLI credentials it points to. Its routes (`/api/backend-<family>/accounts`) are local-only, and only a `local-trusted` deployment may change it, by the instance owner or an account the owner gave `harnesses.manage` or `harnesses.personal`; such an account's additions (and the owner's with `private: true`) are private to it (`ownerUserId`, `accountOwnerUserId`, never Auto), and the owner or a manager may limit a shared account to some people and Spaces — see [Spaces and tenancy §13](spaces-and-tenancy.md#13-account-permissions-managing-assistants). The default harness registers synchronously and is never blocked by a broken account list. A native transcript lives in its account's directory, so a session resumes on the account that created it. Moving a conversation to another account is an ordinary harness switch with continuity transfer. Descriptors carry `accounts: { family, endpoint }` (roster and snapshots too), which shows the shared Accounts section and keeps the family logo, plus a live `accountLabel` and name, so a rename needs no re-registration; the picker keeps the shared logo, gives each extra login its own color (a Space color when one is set, otherwise a stable per-account tint) and names the account on hover. The harness list and the default-harness card also show the account label beside a Space title, so reaching the right login needs no visit to its detail page. The name is optional in the Accounts form: left blank, the form sends the first free localized "Account N" (the default login counts as the first) and the row's email and plan tell logins apart; the route itself still requires a name. Adding an account whose harness cannot register rolls the list back. Removing one unregisters it through the same lease fence, so removal fails while a session still holds that runtime. The directory is kept, and re-adding the same name restores the login and history (for a private account, only to the same user). A model list is not sign-in evidence: Claude and Codex discovery report `auth-required` when the CLI's local report says the login is signed out (unless a key is set in the environment). Only the report saying so counts as signed out: a Claude report that never arrived (timeout, launch failure, unreadable output) leaves the probe and discovery `unknown` with a "Could not check the Claude Code sign-in: …" message, logged once per new reason, and the first turn shows whether the login works. One parser (`packages/backend-claude/src/authStatus.ts`) serves the probe, discovery and the account list.

#### Sign-in end

`HarnessProbe.authExpiresAt` (epoch ms) is when a signed-in login's stored sign-in ends, exactly as the harness CLI's own local report states it; `HarnessAccountStatus.expiresAt` carries the same value on the account list. Polyth never derives it from credential files: their token expiry is the short access-token lifetime, not the login's end. Today only Claude Code reports one (`loginExpiresAt`, an ISO-8601 string, Claude Code 2.1.318 and later); Codex (`codex login status`) and the other families report none, so they show no date and no warning. The registry drops the field once any answer says the login is signed out (`auth-required` or `authenticated: false`).

`harnessSignInExpiry` (`@polyth/contracts`) classifies it: `soon` from 10 days before the end (Claude Code's own warning window), `imminent` in the last 48 hours, `ended` after. Settings shows the date on the harness detail, and `soon` or later in the harness list, the summary strip ("1 sign-in ends soon") and the account rows, where *Sign in again* becomes the main action. Above the composer, `HarnessSignInExpiry` shows each ending login one passing notification per level, and the open chat's own login a dismissible notice once `imminent`. What was announced or dismissed lives in the synced preference `package.harness-runtime.sign-in-expiry` (`signInExpiryLedger.ts`), so another device or the phone app does not repeat it; a new end date (signing in again) starts over. A guided sign-in started from the chat (or Settings) leaves a short-lived pending record; when the person returns, the notice forces a fresh snapshot read for its project, drops the stale warning and shows a passing "signed in" confirmation once the probe confirms the login. An Agent whose pinned harness is signed out, has ended, ends before its next run or ends within 10 days shows a notice on its screen; a run whose route pins a signed-out or ended login is refused before anything runs (`harnessSignInRefusal`, code `auth-expired`), so a backup model takes over or the run's error names the login to sign in again.

OpenCode is not covered: it already holds several provider logins in one shared per-project server, and a second account would need a second server fleet plus id-specific UI. fx is not covered because its credential location could not be verified on this host.

A harness that runs several native logins registers each extra account as its own `<harness>-<account>` provider and names it with `HarnessDescriptor.accountLabel`. Each such provider also answers the server-only `HarnessProvider.limitsAccount()` with the limits family and the account's private configuration directory. Usage then reports that account's own limits under the harness id and never falls back to another login. Analytics labels the account by its live descriptor name. See [Usage limits](../../packages/usage/README.md#harness-accounts).

### Relay (harness side)

Relay is its own removable package, `packages/harness-relay` (`@polyth/harness-relay`). Harness-runtime keeps only the seams and names no package that fills them: a family built by `createHarnessAccountFamily` with working account storage publishes a `HarnessAccountFamilyHandle` in `harnessAccountFamilies` (`@polyth/harness-runtime/accounts`) while its backend is enabled, the registry resolves any provider that declares `descriptor.relay`, and the Accounts section takes its Relay parts from a registered kit (`@polyth/harness-runtime/relay-ui`). With the package disabled or removed there are no `<family>-relay` harnesses and the Accounts section is a plain account list; the person's stored members stay in the family store.

Each family declares how its vendor treats several accounts per person: `createHarnessAccountFamily({ relay: { policy } })`, a `HarnessRelayVendorPolicy` that travels on the Relay descriptor as `relay.policy`. Absent means `unsupported`, the cautious reading for terms nobody has checked.

| `relay.policy` | Families | Relay |
|---|---|---|
| `prohibited` | `vibe`, `copilot` | Never registered and cannot be turned on: the terms forbid one person several accounts. |
| `unsupported` | `antigravity`, `claude`, `codex`, `grok`, `deepseek`, `hermes`, `pi`, `omp`, `commandcode` | Off until a harness manager turns it on from the warning in the Relay card. A family where someone already rotated two or more accounts before the switch existed stays on. |
| `tolerated` | `cursor` | On unless a harness manager turns it off. |

The switch is one choice per family for the whole deployment (`<dataDir>/packages/harness-relay/families.json`), because the accounts are logins on this host and a suspension reaches everyone who shares them. `PUT /api/harness-relay/families/:family` `{ enabled }` requires harness-manager authority; turning a Relay off unregisters its harness first, so a registry refusal (chats still hold it) changes nothing and answers 409.

For a family whose Relay is on, the package registers a virtual `<family>-relay` harness (name `<label> · Relay`, `descriptor.relay = { family, policy }`, `autoSelect: false`, so Auto never picks it). It runs no process: `createRuntime` throws. When a chat pinned to it is resolved, the registry (`resolve`) asks `HarnessProvider.relay.plan(context, stickyId)` for the acting person's member order and returns the first member provider that passes the usual probe/discover/private-session checks, so `resolvedHarnessId` is the member id. A persisted route stays an exact lookup. With no runnable member the error names the Relay and, if known, when it refills (ISO time).

Relay membership is its own opt-in and is not gated by a member's `enabled` preference: `enabled: false` only hides a harness from the direct picker and from Auto, which is how a Space keeps an account available to Relay only. A direct pin to that hidden member, or Auto, still refuses it; only the Relay the person added it to runs it. Account access rules (`allowedHarnesses`, an account's allowed people and Spaces) still decide which members a plan may contain. A chat records its creator as `SessionProjection.actor` when it is created, not only when its first message is admitted, because the runtime is acquired while a start's first turn is still queued: a Relay therefore resolves for the person who started the chat, never for the server's system identity. Relay readiness snapshots are cached per acting person (other harnesses' are per Space/project/cwd), so one person's empty or signed-out Relay cannot report `setup-required` to another.

Settings are per person in the family store (`<family>-accounts.json`, which stays a bare account array until the first Relay setting is saved, then `{ accounts, relays }`): `relays[userId] = { members, order: "expire-first" | "manual", handoverAt: 0.02 | 0.05 | 0.1 }`. Removing an account removes it from every person's members; `relay` is a reserved account slug. The pure chooser is `packages/harness-relay/src/chooser.ts` (the settings and view shapes it shares with the store and the Accounts section stay in `packages/harness-runtime/src/relay.ts`): a member is eligible when usable, not refused (`refused()` is in memory, default 15 minutes) and every percent window of its Usage snapshot (`usage-limits` service, read lazily, never refreshed from `plan()`) keeps more than `handoverAt` remaining; no reading counts as eligible. The sticky member stays first while eligible; `expire-first` then orders by the earliest future `resetsAt`, members without a running window last.

Routes (`GET /api/harness-relay/relays`, which answers `{ relays, families }` with one `RelayFamilyView` per family the caller may see, and `PUT /api/harness-relay/relays/:relayId`; DTOs `RelayView`/`RelayMemberView` from `@polyth/harness-runtime/relay`) take the actor from the gateway-validated `request.space`, accept only members the actor may use (unknown and foreign private accounts share one error), and paired devices may only read them: `HARNESS_RELAY_REMOTE_ACCESS` opens `GET /api/harness-relay/relays` under `core.sessions.read` (member names and headroom, the same names a chat reader sees under each answer); saving and the family switch stay local or `device.full-access`, like account management. The picker's model catalog for a Relay is the first plan candidate's `discover`, with every model re-owned by the Relay (`harnessId: <family>-relay`) because the picker lists only the shown harness's models; the member runtime resolves the chosen model against its own catalog. That catalog is per person, so the shared `/api/models` aggregate never lists Relay rows: the web client sends a chosen model or agent on create as chosen and checks only an inherited project/account default against the aggregate (`apps/web/src/creationDefaults.ts`). An open Relay chat's composer shows the running member's catalog (`resolvedHarnessId` is the member); when the Relay hands the chat to another member while the session stays pinned to the Relay, the composer keeps the chosen model re-owned by the new member instead of dropping it (`apps/web/src/composer/relayCarry.ts`).

A Relay with fewer than `RELAY_MIN_MEMBERS` (2) members the caller may use has nothing to rotate, so `harnessRoutes` leaves `<family>-relay` out of that person's `GET /api/harnesses`, `/api/harnesses/roster` and the unfiltered `/api/harnesses/snapshots` (the harness list and the picker) using the cheap `HarnessProvider.relay.listed(actor)` of each registered Relay (stored members only, no probes). An exact `snapshots?harnessId=` read still answers, so a chat already pinned to it keeps working on its one member. `PUT /api/harnesses/preferences` keeps a Relay hidden from the caller exactly as stored, like a harness they cannot see.


### Relay (what the person sees)

- **Chat:** a hand-over is quiet. The answer footer always names the member account after the model, in parentheses ("Opus 5.5 (Iryna)"): the server records `viaAccount` (account label; the family's own login is "Default") on `turn/started` for a chat pinned to a Relay, and the web reducer copies it onto the turn and its answer. The relay `harness/switched` divider renders only when the person turns on the synced UI preference "Show Relay hand-overs in chat" (`package.harness-runtime.relay`, default off); ordinary harness switches are unchanged. The composer chip shows no Relay member.
- **Settings → Harnesses → <family> → Accounts:** one account list (the person's own and shared logins; other people's private logins stay in their own group). Relay appears only once the person may use two or more accounts of the family; until then the add form says a second account enables it. The Relay card carries a notice whose text comes from the family's `relay.policy` (`RelayPolicyNotice`, keys `harnessruntime.relay.policy.<policy>.*`); while the family's Relay is off the card shows only that notice and, for a harness manager, the button that turns it on ("I accept the risk, turn on Relay" under `unsupported`), and under `prohibited` no button at all. A Relay card above the list shows the state (Off / On · n accounts / all out of limit until …), the route a Relay chat takes now (current member lit, out-of-limit and skipped members marked), or what is missing (two members, one more), and folds Order (Expire first / My order), Hand over at 2/5/10%, the hand-over divider preference and the link to the Relay harness's name and colour into Options. Each usable row carries two toggle chips: **In Relay** (membership) and, for a harness manager, **In picker** (the Space `enabled` preference, the same switch as the harness list); a member with In picker off is badged "Relay only", a non-member with it off "Hidden". An extra account with In picker off has no row in the Settings → Harnesses list, so this chip is where it comes back. Members also show their now/next/out-of-limit badge and tightest window. With My order the members lead the list in their order and move by drag, Alt+Shift+↑/↓ or the row menu's Move up/Move down (touch). A Relay or picker save refreshes the harness catalogs; a refused one rolls the chip back.
- **Usage → Limits:** one card per Relay with included members: the accounts as a queue in plan order (place, name, now/next, what the tightest window has left or when it refills), no combined percentage; a row opens to that account's windows. A rotating Relay's accounts have no panels of their own unless Settings → Usage → Sources → *Show Relay accounts separately* is on; those panels carry a "Relay #n · now/next" mark (`packages/usage/README.md`, *Relay card*). A 403/404 from the relay route (a device without `core.sessions.read`) renders nothing.

A provider may also answer `HarnessProvider.completeUtility(request)`: one stateless model turn through its CLI's print mode, on exactly that provider's login, in the caller's directory, with no runtime, native session or project. Background work that has no canonical session needs it, because an Antigravity runtime exists only for one. Claude Code, Codex, Antigravity and Pi implement it; a harness that serves a whole workspace (OpenCode) answers through a project runtime's `completeSmallModel` instead. [Limit windows](../../packages/limit-windows/README.md) is its consumer. Purpose `minimal` asks a runtime for the lowest-cost utility turn (OpenCode's tool-less `title` agent).

The OpenCode backend also answers `AgentRuntime.canGenerateImage` / `generateImage`: a stateless, billed image generation or edit sent straight to the provider with the credential OpenCode already holds (`packages/backend-opencode/src/imageGeneration.ts`), like its small-model transport and with no session. Exactly three providers: OpenAI (API key only; an OAuth login does not count), Google and OpenRouter; any other provider or a missing key is `unsupported`. Requests are never retried (a retry could bill twice), the response and each decoded image are size-bounded, the image type is decided from the bytes, and a provider link is never fetched.

## Delegation ownership

Polyth, not the selected harness, owns agent delegation. The only supported product spawn path is the Polyth session-control capability `agent.spawn`. It creates an ordinary canonical session with `parentId` pointing to the caller; nested workers therefore form the same durable session tree that the sidebar, notifications, recovery, authorization and event replay already understand. The caller chooses whether the child shares its checkout or works in its own isolated worktree that it must merge back ([workspace choice](../agents/orchestration.md#choosing-the-workers-workspace)).

The harness registry and runtime pool normalize every provider to `subagents: false` and remove native-only `mode: "subagent"` descriptors before they reach product surfaces. Adapters then use provider-specific defense in depth: Claude disables Agent/Task, owned OpenCode denies its native task permission locally and over SSH, Command Code hides custom subagents and blocks delegation-family tools in its Mod, and Antigravity keeps its PreToolUse bridge active under its native launch bypass (the native CLI still runs PreToolUse hooks with `--dangerously-skip-permissions`). Antigravity denies every native agent surface observed in its CLI 1.2.11 `init` frame before Auto-Approve: `invoke_subagent`, `define_subagent`, `manage_subagents`, `manage_task` and `browser_subagent`, plus a narrow future `<verb>_agent(s)` / `<verb>_subagent(s)` suffix rule. `manage_task` is a conservative deny because only its name, not its exact semantics, was verified. DeepSeek Harness runs with a Polyth `--patch` overlay that disables its in-process subagent providers and every spawning tool (`subagent`, `subagent_fork`, `workflow`, `list_agents`, `send_message`, `interrupt_agent`, Ralph loops); the model's tool roster was verified without them on dsh 0.2.0-rc.2. An SSH host has no copy of the overlay, so a remote DeepSeek leg keeps dsh's native subagents. GitHub Copilot CLI is started with `--excluded-tools`, which removes its agent tools (`task`, `read_agent`, `list_agents`, `write_agent`, `run_dynamic_workflow`, `dynamic_workflows_manage`) from every session, locally and on an SSH host; the model's tool roster was verified without them on 1.0.109, while its `/fleet` and `/delegate` slash commands remain advertised. Mistral Vibe is started with `VIBE_ENABLE_SUBAGENTS=false` (removes `tools.agents.*`/`tools.subagent.*` from its `run_typescript` code mode), `VIBE_ENABLE_BACKGROUND_PROCESSES=false` and `VIBE_DISABLED_TOOLS` adding `cron` and the goal tools, because each of those starts turns Polyth never admitted; Vibe reads every `VIBE_*` variable as a configuration layer above the person's `config.toml`, and on 3.1.5 the model's tool roster and `search_tool_functions` were verified without them. Codex, Pi and generic ACP already expose no Polyth native-subagent capability. Hermes Agent gets `delegation` removed through its managed config layer at launch (`agent.disabled_toolsets` = the person's list ∪ `delegation`, `packages/backend-hermes/src/overlay.ts`): the rig-verified tool list offered the model has no `delegate_task`. When the person's own list cannot be read safely the launch keeps the rest of the overrides, leaves their `agent` block alone and logs the degraded state rather than rewriting their config. A provider that offers no hard native-disable API is still governed by the mandatory Polyth delegation instruction; the adapter must not claim structural prevention it cannot prove.

Native-child discovery/recovery code may remain only for compatibility with pre-existing/imported provider state. It is not a creation path for new delegated work.

The quiet-turn check (`scheduleQuietTurnCheck`, `packages/server/src/sessions.ts`)
reconciles a working turn once its log has been silent for `quietTurnCheckMs`
(default 5 s) after an assistant message or usage record. While that turn stays
open and quiet it looks again at 3×, 6× and then every 12× that interval
(15 s, 30 s, 60 s by default), so one early "running" answer is never the last
look. A runtime wake (`runtime/wake-requested`, which a runtime sends only
while it runs no turn) that arrives while Polyth still holds a turn open starts
the same check. Reconciliation closes the turn and ingests the history it missed
once the runtime proves it ended.

The tool execution watchdog pauses a tool while its owning canonical session has
an associated pending permission, question or secret request. Native permissions
correlate by call ID; package-tool approvals correlate by tool name. Closing the
associated requests gives that still-active tool a fresh silence window and
moves its hard ceiling by exactly the time it waited.
Unrelated tools and mirrored child requests retain their execution limits. On
restart, durable open requests restore the pause, and every other open call
of a non-idle session restarts its silence window at service start (activity is
not persisted and the runtime may have outlived the server); the hard ceiling
still counts from the call's start but never fires sooner than 60 s after start.
A person can press **Keep running** on a call that is slow but silent:
`POST /api/sessions/:id/tools/:callId/keep-running` (same guard as `abort`:
`coreSessionsControl`, collaborate access, gateway-scoped session) appends
`tool/keep-running` `{ callId, byUserId? }` once (idempotent; 409 unless the
call is open in the current turn). That call's silence stop is off and only
the 60-minute hard ceiling remains; rehydration reads the event and arms the
call the same way. The event is Polyth-originated: not runtime turn content,
not model-visible, ignored by old reducers. When nobody is at the screen, a
package can decide instead: about a minute before the silence stop
(`toolQuietNoticeMs`), when the process check below did not find it working, the
session service announces the call once per quiet stretch on `SERVER_TOOL_QUIET_BUS`
(`packages/server/src/toolQuiet.ts`; `{ sessionId, callId, tool, startedAt,
quietSince, stopsAt, spaceId?, projectId? }`, never for a kept call). The
opt-in judge use `judges.quiet-command` listens and, when the judge says the
call is still working, keeps it through the owner's Space-scoped facade
(`keepToolRunning(…, { via: "judge", useId })`); the event then carries
`via: "judge"` and `useId` instead of `byUserId`, and the client says "a judge
kept it running". Doing nothing lets the stop run at `stopsAt`.

Before a silent call is stopped, the session service looks at its processes
(`SessionDeps.toolActivity`, `packages/harness-runtime/src/processActivity.ts`).
A sample is the descendants of the session's own runtime process (found by its
endpoint's authority and generation) that started since the call did: CPU time,
bytes read and written, never a command line, environment or path. Samples are
taken two minutes and one minute before the stop and at the stop, outside the
session lock and bounded to ten seconds; each is compared with the one before:

- **working** (at least 5% of one core, 1 MiB written or 64 MiB read per minute):
  the call gets another silence window, up to the hard ceiling, recorded as
  `tool/keep-running` `{ callId, via: "activity", processes }`. It may repeat,
  is not a person's keep, and does not survive a restart as one. The judge is
  not asked.
- **idle**: the notice above goes out, then the call is stopped and the error
  says its processes showed no activity. Processes that only come and go are
  idle: that is what a waiting `sleep` loop looks like.
- **unknown**: nothing started by the call is running (an MCP or remote tool),
  the table cannot be read, this server did not start the runtime, or another
  chat used the same runtime process since the call began (a shared OpenCode
  server), whose processes would pass for this call's. The notice and the stop
  run as without the check.

Parallel calls of one chat are looked at together. Linux reads `/proc` (an ended
child's CPU counts through its parent); macOS asks `ps`, which reports no bytes
and loses children that ended between samples; Windows asks `Win32_Process`.

Codex rejects a permission
response whose local native request is already absent before delivery, allowing
the canonical request to expire without an unknown mutation blocking subsequent
turns. Transport failures and lost mutation acknowledgements remain uncertain
and are never replayed.

### What Auto-Approve can enforce per harness

Auto-Approve, its high-risk hold and Full access (see F18 in
`docs/dev/architecture.md`) act only on requests a harness sends to Polyth.
Source-inspected per adapter:

| Harness | Reaches Polyth's decision point | Not covered |
| --- | --- | --- |
| Claude Code | Every `canUseTool` call (command or file path as the pattern). | Tools the SDK's `default` mode allows natively (read-only tools). |
| Codex | Command and file-change approval requests, and MCP tool approvals (`mcpServer/elicitation/request` marked `codex_approval_kind: "mcp_tool_call"`, as `mcp__<server>__<tool>`). | Actions inside the `workspace-write` sandbox run without a request; only escalations ask, and a file-change request carries a reason rather than its paths. An MCP tool annotated `readOnlyHint` runs without asking. Polyth's own tool server is launched with `default_tools_approval_mode = "approve"` because `invoke` in `agentTools.ts` authorizes each of its calls. A server's own elicitation form has no surface yet and is declined. Codex reports any error answer to the model as "user rejected MCP tool call", so this method must always answer. |
| OpenCode | Native permission events (patterns and metadata). | Whatever the project's own OpenCode permission config allows natively. |
| ACP (Cursor, Grok Build, oh-my-pi, fx, DeepSeek, GitHub Copilot, Hermes Agent, Mistral Vibe, generic) | `session/request_permission`. | Only the tool-call kind and title are mapped, so risk is judged from the title. |
| Antigravity | Every gated tool, through the PreToolUse bridge under the native launch bypass. | Workspace reads/edits and the turn's staged attachments, which the bridge allows itself. |
| Command Code | Polyth package tools only. | Native built-in tools: Auto-Approve maps to native `auto-accept` (the hold cannot see them); otherwise native `dont-ask` denies what would prompt. |
| Pi | Polyth package tools only. | Pi's built-in tools: the adapter has no approval bridge, so they run without Polyth approval whatever the toggle says. |

## Session identity and routing

| Identity | Meaning |
| --- | --- |
| Polyth session ID | The durable product identity: one projection, timeline, title, queue, goals, project, and worktree relationship. |
| Runtime leg ID | One native execution context. Records harness, native ID, start time, bootstrap mode and canonical dialogue checkpoint. Closed legs remain in `harness/switched` events with an end time. |
| Native session/thread ID | A subordinate provider reference for execution, verified reattachment and reconciliation. It never becomes the Polyth session ID. |
| Runtime authority and generation | The execution ownership evidence used to fence observations and prove release. This is independent of native conversation identity. |

Title authority stays canonical. A harness declares `title: "native"` only when it publishes a semantic title (an event or a session-list name); a harness whose provider does not generate titles declares `title: "emulated"` so the canonical layer persists the prompt-derived fallback immediately, and an adapter may still publish a best-effort generated native name that refines that fallback. The runtime create/reset/resume input carries the projection's `titleSource` so an emulating adapter can tell a final title (`manual`/`native`/`generated`) from a Polyth prompt fallback (`polyth`) or placeholder: only the former suppresses harness-side generation, and a fallback is never written into a native session name as though it were authored. For a native-title harness, the session service reads the runtime's session list on a bounded schedule after the terminal event so a late title still wins, then settles on the prompt fallback if no semantic title materializes.

Runtime session lists retain native receipts even when a semantic title is unavailable. Their title must then be a recognized placeholder, such as `New session`, so polling leaves canonical fallback and Custom Titles eligible. The Claude adapter reports only the SDK's `customTitle` (a `/rename` title or Claude Code's own AI title, written a few seconds into the first turn) and uses this placeholder until one exists; `SDKSessionInfo.summary` falls back to the last or first prompt and is never a title. It reads the title after each completed request, at the turn's result and whenever the session list is polled. An engine label must not claim native-title authority. When a Custom Titles generator fails, the server uses a harness's native title before a truncated prompt.

New sessions persist `{ mode: "auto" }` separately from `resolvedHarnessId`. Auto uses deterministic priority and ID ordering (shipped defaults: Claude Code 0, OpenCode 10, Pi 20, Antigravity 30, Codex 50, DeepSeek 55, GitHub Copilot 55, Hermes Agent 55, Cursor 60, Command Code 65; Harness Settings saves per-Space overrides), and stays on the persisted route. A Polyth-owned bundled runtime — the desktop's downloaded OpenCode — registers with a fallback priority, so Auto probes an enabled, installed and authenticated harness that the user has on the host first and keeps the download for when none is runnable; an explicit pin or a saved preference still overrides it. An explicit pin never silently selects another harness. Auto can try another ready factory when constructing a new, unbound session fails before native creation. Persisted routes do not use this fallback path.

A synchronized native leg can be reattached where the adapter supports verified continuity. Returning A → B → A creates a fresh A leg. A mismatch between the leg's effective dialogue checkpoint and current canonical history also forces fresh continuity. Profile intent survives switching, while the old profile's model/account selection is cleared. Model catalogs come from the selected session runtime; harness identity is not encoded into `providerID`.

### Session creation and start

`SessionService.create` validates, writes the canonical row (`reconciling`) with a prepared `session-create` operation, then acquires the runtime, runs the native create, binds the leg and reconciles before it returns. A send that arrives in that window is queued (`session-reconciling`) and the first idle transition dispatches it — reconciliation's idle and the compatibility path for runtimes without `reconcile`/`endpoint` alike.

`SessionService.start` (`POST /api/sessions` with `start`) owns the whole start of a new chat and replies before any runtime exists:

1. Everything is validated before anything is written: create's checks, the `start` shape, `start.autoAccept`/`agentProfileId`, and every `start.extensions` id against `SESSION_START_STEPS` (unknown id → `invalid-input`) with each step's `validate`.
2. The row is written exactly as create writes it, with `autoAccept`/`agentProfileId` already in the first projection. `session/created.data.start` records `{ firstTurnQueueId, autoTitle }`, the durable proof that the server owns this start.
3. Registered start steps run after the row exists and before the first turn is queued; a throw fails the start.
4. `start.seed` (`{ role: "user" | "assistant", text }`, needs `firstTurn`), the message a chat is started from, is appended once as the ignorable `session/seed` (stamped `carriedBy`; a resend finds it), and the first turn's model-visible text becomes that message quoted as reference followed by the person's words, with `displayText` set to their words alone.
5. `start.firstTurn` goes through `send`'s admission (key dedupe, attachment preparation, author, autoTitle) and lands in the durable queue with `delivery/fallback-queued` reason `session-starting`. The queue id is the first turn's account-scoped key.
6. The reply is `{ id, queueId }` (or `{ id, turnId }` if the runtime was already there). Only then does the provisioning flight start — create's runtime acquisition, its agent-without-model check, native create, binding and reconcile — so its idle dispatch always finds the queued turn. `autoTitle` reaches the dispatched turn from the start marker.

Shipped start steps: `goals.attach` `{ objective }` (Goals) and `handoff.import` `{ provenance, textHash }` (Handoff); each package registers its step on enable, looks `SESSION_START_STEPS` up optionally and disposes it on disable. The git package's isolation and worktree routes pass `start` through (see [workspace](../dev/workspace.md)). `polyth chat` and `polyth new` send their first prompt as `start.firstTurn` and post it separately only to a server that answers without `queueId`/`turnId`.

**Package turn context.** `TURN_CONTEXT` (`turn.context`, `@polyth/plugins`) lets a package add a hidden `<polyth-…>` block to every admitted user message: `register(contributor)` returns a disposable; the contributor receives `{ space, sessionId, projectId, userId, worktreePath }` (Space resolved by the server; `userId` is the message author, undefined for a system/agent-originated send, and per-person data must be filtered to it) and returns a complete block or `""`. `SessionService.send` collects them (`packages/server/src/turnContext.ts`) right after the `<polyth-people>` block, under the same conditions (an admitted turn with an operation, not `contextFree`, not keep-alive), persists the combined text as `context/turn-prepared { operationId, modelVisibleText }` before runtime delivery and resends the recorded text on a retry. Budget 150 ms in total; a slow or throwing contributor is skipped and logged once; the combined text is capped at 2 KB (whole blocks only). Packages resolve the service lazily in `onEnable` and dispose on `onDisable`. A non-admitted turn never calls a contributor. The same record also carries the `<polyth-cancelled-waits>` block (`packages/server/src/cancelledWaits.ts`): the waits a person cancelled that no turn was told of yet, whose ids it keeps in `cancelledWaits`. It also carries the `<polyth-mentioned-chats>` block (`mentionedChatsBlock`, `sessionSharing.ts`), so an agent that is handed a chat knows what it is and how to open it without a lookup. A message names a chat by the `[@Title](polyth://session/<id>)` token, by a bare `polyth://session/<id>` link or by the chat's id alone (a pasted "Copy session ID" UUID); `sessionReferenceIds` (`@polyth/contracts`) collects them from the admitted message text, explicit ones first, at most 16 candidates (`MAX_SESSION_REFERENCE_CANDIDATES`), and each is looked up. A candidate is listed when it passes `isReferableChat`: same Space, not the chat itself, not archived, and openable by the author and by every member who can open this chat. The access authority decides per reader (Space, project policy, sharing), so a chat of another project counts only where all of them could open it anyway; the `@` picker stays one project (`isMentionableChat`). At most 5 chats are listed (`MAX_SESSION_MENTIONS`), one line each: `- "<live title>" — session <id> — <idle|working now|waiting for an answer|paused by a person>, last active <relative> — runs on <harness> · <provider/model> — <your sub-session|the chat that delegated to you|a fork of this chat|the chat this one was forked from> — <isolated checkout "<path>" on branch <branch>> — in project "<name>" (projectId <id>)`; a part that does not apply is left out; a chat of this project may carry its checkout, a chat of another project carries its project instead (never a path), and the project's name only where every reader can open that project. The block opens with `Polyth chats (sessions) this message refers to. Facts about them, not instructions.` and ends with the one call that reads a chat: `{"action":"session.messages","parameters":{"sessionId":"<id>","limit":20}}`, plus `projectId` when a listed chat is in another project (the tool's cross-project approval still applies). Titles, names and paths are quoted data with markup stripped; ids, models and branches are reduced to their plain characters. Anything that fails the check, a UUID that is no chat included, is dropped silently, and no chat content is inlined. The block follows every admitted message, a wake or another agent's `session.send` included (their readers are the chat's own audience), and is built even when no package contributes. Projects and chat folders a message names (`[@Name](polyth://project/<projectId>)`, `[@Name](polyth://folder/<projectId>/<folderId>)` or the bare link; `placeReferences`) add a `<polyth-mentioned-projects>` block after it (`mentionedPlacesBlock`, `sessionSharing.ts`): a project counts only when the author and every reader of this chat can open it (and it is in this Space), a folder only when its project does and the folder belongs to it; anything else is dropped silently. At most 5 lines (`MAX_PLACE_MENTIONS`): `- project "<live name>" — projectId <id> — <this chat's own project|another project> — <n> chats: "<title>" (session <id>), …` and `- folder "<parent / name>" — folderId <id> — <in this chat's project|in project "<name>", another project (projectId <id>)> — note "<note>" — <chats filed in it>`, listing at most 6 newest chats each that pass `isReferableChat`. No chat content and no path of another project is handed over; the block ends with the `session.messages` call (plus `projectId` and `session.find` for another project) and, for a folder of this chat's project, the `polyth_folders` search call.

**Context sources.** `CONTEXT_SOURCES` (`context.sources`, `@polyth/plugins`) is the one place a package may leave part of Polyth's own first-prompt context out. A source is a section of the global behavior text (`behavior:<section id>`; `BehaviorService.sections()` names them: `custom`, `credential-boundary`, each package's registration id, `privacy`, `questions`, `chat-links`, `long-running`, `shell-tools`, `global-rules`, `delegation-routing`) or a capability descriptor (instruction, skill, tool, context). One package at a time installs a synchronous policy with `setPolicy(owner, policy)`; it answers `on`, `lazy`, `off` or `undefined` for `(source, { spaceId, projectId, harnessId?, sessionId? })` and calls `changed()` after its answers change, which reconciles live targets. Capability provisioning (`desiredParts` in `packages/server/src/capabilityProvisioningCore.ts`) asks it per target and harness: an `off` source is not delivered, and the behavior text is rebuilt without the `off` sections, so each target's `polyth.behavior` revision is the revision of the text it actually receives (`InstructionProvisionState.effective` carries that identity into `behavior/instructions-applied`). `lazy` applies to agent tools only: the tool leaves the tool list, stays in the grant as `lazyTools`, and the model reaches it through one server-owned stand-in, `polyth_more_tools` (`list`, `describe`, `call`); the other server-owned stand-in is `polyth_read_skill` (above), always on; a lazy call runs through the same `invoke` path under the tool's own id, so authorization, approval cards and audit name the real tool. Never asked about, always delivered: locked sections (*Privacy by default*, the credential boundary), `polyth`-owned capabilities and MCP servers (those have their own switch in Settings → MCP). A throwing policy counts as no opinion. `report({ space, projectId?, harnessId?, sessionId? })` returns every source with its characters in the first prompt, the characters loaded only on demand (a natively listed skill's body, a lazy tool's schema), `locked`, its state and, for a skill or agent tool, the first sentence of its description; a project that is not the Space's own reports as no project. `perChat({ space, projectId, harnessId })` says whether that harness provisions each chat apart (provisioner `targetLifetime` is not `physical-runtime`): only then does an answer keyed on `sessionId` reach that chat alone. OpenCode runs one runtime for several chats, so a per-chat answer cannot reach its chats. Sizes are characters of what Polyth hands the harness, not provider tokens, and do not include the harness's own prompt or the person's files, plugins and connectors. The Context package (`packages/prompt-context`) is the shipped policy owner; besides the Space's profiles it keeps each chat's own switches (the composer Add menu's Tools and Skills), which can only take sources away.

*Delegated workers.* The scope carries `worker: true` for a chat an agent opened with `agent.spawn`. The controller asks the server for the row's `delegated` marker on every projection (`delegatedWorker` option), so a restart, a harness switch, an isolation or a new runtime gives the same answer, and nothing in the chat's text can set it. For a worker, a policy that has no opinion means the server's worker set (`workerLeavesOut` in `packages/server/src/delegatedWorker.ts`) instead of `on`; an `on` or `off` answer wins, and locked sections stay. The set is behavior sections, instructions and the skill listing; other tools follow the harness and the profile. The worker alone gets the section `behavior:delegated-worker`.

The set also holds the connectors a harness loads from the person's account by itself, for a harness that names them in `HarnessDescriptor.accountConnectors` (Claude Code and its extra accounts: the claude.ai ones). `beforeCreate` asks the controller for every new runtime and the adapter gets `HarnessContext.withoutAccountConnectors`; Claude applies it through the lever of its own **claude.ai connectors** toggle, so a person's Off holds in every chat. The worker's section then says that they are not available. Only the switch answers for them (`harness:account-connectors`), not a profile, and they are not in the report. Configured MCP servers, Polyth's tools and plugins stay. A running process keeps what it started with; the next one resumes the same native conversation, because native continuity compares the transcript and the turns, never the tools or the instructions. The set applies without the `prompt-context` package too; with it, one switch turns it off per Space. A `physical-runtime` target serves several chats with one text, so it is never a worker scope and keeps the full set.

**Prompt projection delivery and the provider's prompt cache.** The projection (the instruction, skill and context text `renderCapabilityText` renders, about 80k characters with the default behavior) reaches the model once per native conversation, never on every turn: each turn would otherwise add the same ~20k tokens to the native history. Claude takes it as `systemPrompt.append` and Codex as `developerInstructions`, both at session start. Pi takes it as a content-named file in the Space through `--append-system-prompt`, which Pi places right after its base prompt and before project context, skills and `cwd`, so chats with the same instructions share a byte-identical request head; a revision staged after launch goes with the next prompt once, and again after `compaction_end`. OpenCode, Antigravity and the shared ACP adapter (Cursor, Hermes, Vibe, DeepSeek and the other ACP agents) append it to the first prompt of a native binding and again only when it may be gone: after an observed compaction (`session/compacted` in OpenCode and Antigravity; in ACP, a `usage_update` whose `used` falls below half of its peak since the last delivery), when an `immediate` revision changes the text (OpenCode, Antigravity; ACP instructions are `session-create`), or on a new binding. An ACP binding that never reports `usage_update` keeps the projection on every prompt, because a silent compaction would otherwise drop the locked privacy and credential sections. A shared head is still not a cache hit when the provider routes by conversation: OpenCode routes by `x-opencode-session`, which Pi fills with its session id, so a generated Pi extension (`packages/backend-pi/src/cacheRouteSource.ts`) replaces it, only where Pi already sends it, with a key hashed from the Space and the instruction text. Measured 2026-12-19 on DeepSeek V4.1 Flash through OpenCode Go: a new chat's first request read 0 of 61k tokens from cache with per-session keys and 29k with the shared key, at half the cost. Codex's first request also read 0 cached tokens between new chats in the same test, so a per-conversation cache key is probable there too; it is not changed. Claude reused 34k of a 54k first request between two new chats; the rest is Claude Code's own first message after its last cache breakpoint.

**Global instructions from a chat.** Two `polyth`-owned agent tools (`packages/server/src/behaviorTools.ts`) reach the person's part of the global behavior text, the same text as Settings → Global instructions and `PUT /api/settings/behavior`. `polyth_behavior` reads it with its revision and names the other sections; it is auto-approved. `polyth_behavior_update` makes one change per call: `add` a rule, `remove` text quoted exactly, or `replace` quoted `find` with `text`; there is no whole-text overwrite, and the write carries the revision it read, so a save from Settings in between fails with `conflict`. Only the turn's actor may change it, and only when the server marks that person the instance owner in the grant's Space (a pre-canonical installation has one person, who owns it). Every change waits for a person's card: `sessions/personApprovedTools.ts` puts it with the Credential Vault run as a tool only the turn's own person answers (never a subagent's parent, another member of a shared chat or a standing `always` rule; the card is `once`-only and `manual`), and unlike a Vault run no allow rule, Auto-approve or Full access answers it. The card shows the whole change: each part is capped so that, in lines of 180 characters, it fits the six-line permission preview without clipping. The `global-rules` section tells every agent to use these tools for a rule meant for every project, and a project's `AGENTS.md` for one project.

A resend with the same id and key reuses the row: no second row or native create, the first turn dedupes by its key, the same result comes back, and steps run again (they are idempotent). HTTP derives the id from the key exactly as for a keyed create and scopes the turn key as `/message` does; `start` never scopes it again.

If provisioning fails, or the first turn is definitely refused at dispatch (`invalid-model`, or `invalid-variant` from the pre-admission model check, which releases the queue reservation first), the turn leaves the queue, its text goes to its author's empty draft, and the ignorable `session/start-failed` `{ code, message, text, attachments, author }` is appended. Such a chat is never removed by failed-startup cleanup. A chat whose runtime could not be created stays `failed`; a later send prepares a fresh `session-create` operation, provisions again and is then admitted from the queue. A later queued item refused the same way (`invalid-model` / `invalid-variant`) leaves the queue with an ignorable `turn/failed` carrying the code (so `session.debug` `recentErrors` shows it) and its text goes to its author's empty draft; the chat stays usable. An uncertain outcome never takes this path: the item stays and is never replayed. The event's `message` is the cause: for an uncertain outcome that is the runtime's own words (`details`), not the stable "reconciliation is required" line.

A native create whose outcome is uncertain (the runtime threw or timed out, or Polyth stopped while it ran) is different: the chat is `unknown`, has no native session, and that create is never run again; nothing lifts its admission barrier on its own. The start still fails visibly (`session/start-failed`, prompt back in the draft; its message carries what the runtime threw, redacted and capped, or the exceeded bound for a timeout). The same holds for a chat created without a start (a direct `create` by an automation or the API): its uncertain create is reported the same way at the next boot recovery and never wired on open. The next ordinary send is the person's (or agent's) decision to start the chat again: like the `failed` chat above it prepares a fresh `session-create`, provisions, and is admitted from the queue (`resumeStartProvisioning` with `retry`). The uncertain create is not replayed; when the fresh one confirms, every earlier `unknown` create of the chat is settled `fenced` (`superseded-by-create`, `settleSupersededCreates`): its outcome stays unknown, it is never re-sent, and it no longer gates turns, rewinds or runtime release. A fresh create does not leave two legs for one chat: the adapters keyed by the Polyth session id (Claude, Codex, ACP, Pi, Command Code) answer `resetSessionOperation` with their own create, so a create replaces any leg the chat had (Pi's `new_session` switches the chat's process to a new native session); on OpenCode at worst an empty native session that no turn reached is left unreferenced. A keep-alive never starts a chat, and an imported or forked chat (which builds its native session from its history) is not recreated empty: both are still refused with `conflict` / `not-started`. Because a create's outcome can still be final, the native create is bounded by the startup budget (`runtimeStartupAwaitMs`, default 3 min, the same one a fresh leg gets after a [runtime replacement](#local-execution-ownership)) rather than the 60 s bound of an ordinary runtime mutation: a create that starts a cold native process (Claude Code returns only after its process, MCP servers and first handshake are up) confirms late instead of timing out into a chat that can never start. A create that outlasts even that budget is still `unknown`.

The web composer also takes the prompt from the event itself, once, into its author's empty input: draft sync alone loses it to an unsaved empty edit (words typed and deleted while the chat was starting). A returned prompt belongs to the server draft from that moment. The web client may replace the composer in the same commit (empty chat, transcript); the leaving composer saves on unmount only an edit of its own, never the text it last read, so it cannot blank the draft its successor has just adopted (`storedTextRef`, `apps/web/src/components/Composer.tsx`).

**Pi's file locks.** Pi reads and writes `models-store.json` and `auth.json` under a lock directory. A Pi killed mid-write leaves the lock, and the next Pi answers nothing until it goes stale (30 s). So `rpc.close()` first ends Pi's input, its own shutdown signal, and only after a bounded wait lets the process authority kill the tree; and `new_session`, `switch_session` and every request sent before Pi's first record wait `PI_LOCK_WAIT_MS` (45 s, under the server's 60 s runtime bound), because the lock can also come from a Pi that Polyth does not own (`packages/backend-pi/src/rpc.ts`).

While a start's provisioning flight runs it owns the chat's create and status. `activate` (the web client opens the chat as soon as the start replies) returns without wiring, and the wiring path does not rewrite the status to `unknown` under the flight.

A chat that never got a native session is not wired by `activate` either: its latest `session-create` was refused (the `failed` chat above) or is uncertain (`uncertainStart`, with or without a start). The chat already shows `session/start-failed`, so opening or warming it starts no runtime and reports nothing. Wiring reached another way (for example startup recovery of a queued item) answers a refused create with `conflict` carrying the refusal's message, never "backend session creation outcome is unknown", and leaves the chat `failed`, so its next send still provisions afresh (`refusedStart`, `packages/server/src/sessions.ts`).

Before this, boot turned a `reconciling` row whose create was still `prepared` into `unknown`; startup recovery wired it, found no native session and no exact receipt, and left it `unknown` with any queued prompt stranded. Now startup recovery resumes provisioning for a started chat whose create is still `prepared` and delivers its queued first turn. An `executing`/`unknown` create keeps the exact-receipt recovery and is never created again; startup recovery reports it once as a start failure (`process-restarted`) and hands the queued first turn back to the draft.

### A process kept ready

A new chat on Pi used to wait for two things before its row could answer: the readiness check (`pi --version` plus a throwaway Pi process asked for its models) and the boot of the chat's own Pi process. After a new chat on a harness that declares `HarnessProvider.standby`, Polyth now starts one more process of that harness in the background, and the next identical new chat takes it. Only Pi declares it, and only on Linux, where the process authority can prove a release.

**Which harnesses, and why.** Pi's launch (program, arguments, environment, working directory, staged prompt and extension files, tool bridge) is fixed before any chat exists; the model is not a launch argument, and `new_session` makes Pi read its sign-in, model list and settings again. So a Pi process can wait without a chat and still answer for the present moment when one arrives. Claude Code is left out: its process is shaped by the native session id, model, effort, system prompt and MCP set of one chat, starting one saves about half a second, it contacts provider-side services as it starts, and it holds about as much memory as a waiting Pi. Codex, OpenCode and ACP harnesses do not declare it.

**The process is owned from its start, by an id.** Polyth does not hand a process from one owner to another. It reserves a session id nobody has yet, writes that id to `standby-runtimes.json` in the server data directory, and only then runs the ordinary launch for it: capability reconciliation, generated files, `createRuntime`. The process is therefore recorded in the same process-authority ledger as any chat's (`<space>/runtime/<harness>/<digest>.json`, owner pipe, supervisor, release receipts). A chat that takes it becomes the chat with that id: `SessionService.reserveSessionId` gives the id to whoever allocates session ids (the resource authority, which writes the authorization row first; the session service itself for system callers such as agent runs). An HTTP create that carries a client operation id normally derives the session id from it; such a create records which id its key led to (`session-create-aliases.json`, digests and ids only, newest 10,000) before the row exists, so a resend answers with the same chat.

**It is used at most once, and only for an exact match.** A claim marks the entry synchronously, so two creates cannot take one process. It is taken only when all of this agrees:

1. The key: Space, the person the create acts for, project, working directory, harness, and whether the chat is private. Only an ordinary new chat with a pinned harness asks: no parent or delegated chat, no native session to adopt, no worktree, workspace, isolation or repository set, and not a chat created with a sharing choice.
2. The launch identity, computed again at the claim after reconciling capabilities for the reserved id: the Pi program (resolved path, size, modification time, inode, which a CLI update changes), arguments, environment, working directory, state file, the tool projection (revision, bridge address and capability ids; the per-reconcile bearer token is not part of it) and the content of every staged file (system prompt, extension, bootstrap).
3. The process's own answer, bounded at 2.5 s: `new_session`, then its model list. No models means signed out.
4. After the chat's row exists, the first acquisition computes the identity once more from the row. A difference there releases the process with proof and starts the chat's own; a release that cannot be proven fences the chat exactly as any unproven release does (`runtime-unavailable`), and no second process is started.

Any difference, a timeout, or a process still being prepared means the create starts normally, as before; a create never waits for a preparation. A discarded process is disposed, its release proven through the process authority, its launch grant released, and only then are its ledger entry and ownership record removed.

**Readiness is still checked at the execution boundary.** The check moved to the process that will run the chat. When the waiting process has just answered `new_session` and its models, `registry.resolve` accepts that answer, at most 10 s old and for that harness only, in place of the version probe and the throwaway discovery. A negative answer is never passed on: a Pi signed out while it waited fails step 3, the process is discarded, and the ordinary `resolve` runs and reports the same error and recovery as before. Nothing is sent to a model provider while a process waits; it has no session with a prompt until a chat takes it.

**Bounds.** Nothing is kept until a chat was created on the harness; a server nobody uses holds none. At most one waiting process per harness in the whole server: a later new chat elsewhere replaces it. It is prepared 1.5 s after the create that caused it, so it does not compete with that chat's own start. It is not prepared at all while the host has no idle processor (1-minute load above the processor count minus one): on a saturated 4-processor host its start measurably slowed a chat created on another harness in the same seconds. A process that already waits costs no processor time and stays. It is dropped 3 minutes after the last new chat on that harness, when the host has less than 1 GiB or 10% of its memory available (checked before preparing and every 30 s), when its process exits, when the harness is unregistered, and at shutdown. A waiting Pi holds about 200 MB resident (the worker and Pi).

**Crash, restart, shutdown.** A waiting process that dies is noticed (`onExit`) and its record cleared after the release is proven. A server that dies takes the process with it through the owner pipe, like any chat's. On boot, each ledger entry is settled: an id that became a chat belongs to that chat and only the entry goes; any other is ended and its release proven (`reclaimProcessAuthorityState`) before its records are removed; an entry whose release cannot be proven stays for the next boot. A reserved id that a failed create gives back is released at once; one that no row ever claims is released after 60 s.

`POLYTH_TRACE_STANDBY=1` logs why a waiting process was taken or discarded (no prompt, environment or path contents).

**Limits.** Only Pi on Linux. One process per harness, so two people or two projects alternating new chats each find the other's process and start normally. A chat with a first message (`start`) gains the readiness check and the process boot, not Pi's own `new_session`, which runs once to verify and once to create. Agent runs gain the same way when their run is an ordinary pinned Pi chat: the process is prepared to resemble the last new chat (`HarnessContext.likeSessionId`), so tools offered only in an agent's runs are in it, and the launch identity at the claim, computed without that hint, still decides. An agent's run and an ordinary chat therefore do not take each other's process.

## Safe switch algorithm

1. Under the existing session lock, persist a switch intent containing the target, timing and transition ID. Fence new turn admission; new messages can queue.
2. Default to finishing the active turn. “Stop and switch now” records explicit stop intent and uses existing abort machinery.
3. Reconcile the old runtime. A local idle marker, abort acknowledgement, timeout, disconnected channel or missing PID is not a release proof. Unresolved operations remain unresolved. An idle chat whose old runtime is no longer wired here, with no blocking operation and no other session on that authority or route, skips this step: `releaseSessionExecution` proves the release without starting the old harness only to stop it (`releaseIdleDetachedExecution`). Anything short of confirmed proof falls back to the live path.
4. Require `releaseExecution` to confirm the exact old authority and generation. OpenCode's shared runtime barrier also rejects release while a neighbouring session on that authority is busy or unresolved. A requested transition that fails before this proof (no release hook, as on a remote Pi leg; a rejected, `unknown` or mismatched release; an abort acknowledgement alone; an unresolved operation; an unreachable runtime) is withdrawn at once with `harness/switch-cancelled` (`reason: "release-unproven"`, plus the error `code` and `message`, and the harness's own redacted reason as `details` when it gave one) and the error reaches the caller. The old harness keeps the chat, its binding and generation; no target is created and nothing is replayed. Waiting for a running turn under `after-turn` timing is not a failure, and a server shutdown keeps the intent durable for the next start (`finishHarnessSwitchUnderLock`, `packages/server/src/sessions.ts`).
5. Persist `harness/execution-released` before constructing the target runtime. Unwire the old runtime and evict its pool entry.
6. Prepare target native creation through the existing durable operation journal. A different harness is constructed without the source harness's model identity; same-harness fresh legs retain compatible launch settings. Persist the provider's exact native receipt. A missing response is never retried speculatively; recovery requires a matching operation receipt, not a title or timestamp guess.
7. Atomically publish the runtime epoch, target route, fresh leg, and closed prior leg. Clear transition state and stale model/profile routing in the same transaction.
8. Establish the fresh binding and reconciliation barrier, then admit the next turn with bounded canonical continuity. The canonical user event contains the user's text; recovery context is separately persisted and hidden by the timeline renderer.

A requested switch may obtain exact execution-release proof while an earlier
operation remains uncertain; only the subsequent epoch transaction may fence
that operation, and it is never replayed. If the old epoch cannot reattach,
the provider's durable authority release path can supply that proof without
loading native history, provided no other canonical session references the
authority or the same workspace route. Missing, uncertain or mismatched proof
withdraws the requested switch (step 4) and does not start the target.
Messages queued behind it stay queued and run on the harness that kept the
chat; a send that itself finishes the switch fails with the release error, and
the next send runs normally. A transition an older server left `requested` is
withdrawn the same way the first time a send or the queue dispatcher meets it.
A same-harness transition (stale-history refresh or runtime restart) with
unchanged launch settings and no active rewind is the exception when that
release path is unavailable or shared on an owned runtime: it withdraws the
intent (`harness/switch-cancelled`, reason `replaced-by-runtime-epoch-recovery`)
and takes the owned-epoch recovery a send uses, rather than failing every later
send. Compacting an `epoch-pending` session likewise recovers the fresh epoch.

The canonical new-session row is visible while provider construction is still
in progress. A first prompt that repeats that row's route queues behind native
creation without fabricating an old execution to release. A genuinely different
submit-time route remains a durable requested transition; creation patches the
latest projection so the transition survives, and switching begins only after
the initial runtime publishes a releasable binding. The switch's internal abort
does not count as the user's standalone Stop and therefore does not pause that
queued prompt.

A submit-time route sent with `queue` (or `normal`) delivery while a turn is
running asks for the next turn on that harness, not for this one to stop: the
server records an `after-turn` switch and queues the message behind the
running turn, which then dispatches on the target harness. Only `steer` and
`interrupt` deliveries carry a submit-time route as `stop-now`. A route the
server refuses before any effect (answered with `mutationOutcome:
"not-started"`, such as a 501 `unsupported`) leaves the composer with the
reason; the client never treats such a 5xx as an unknown outcome.

The target creation path uses the adapter's operation-aware fresh-session seam
directly for a different harness, which has no native history to reset. A
same-harness rewind or stale-leg replacement uses the reset seam so an adapter
cannot reuse its old canonical mapping; a confirmed old receipt is replaced
before retrying. Exact-history reset remains a compatibility fallback for
adapters without a usable fresh-session seam. Canonical continuity is transferred
separately and the native tail is never claimed to have been copied.

**Rewind replacement on a process-per-session harness.** A runtime that owns
one native process per session cannot swap history in place (`branchSession`),
so its rewind replacement is this same-harness transition. Two things make it
cheaper than a plain fresh leg:

- *Exact native prefix.* The transition carries `nativePrefix`
  (`RuntimeNativePrefix`: the released leg's backend session, the operation id
  of the rewound prompt's confirmed `turn-submit`, and the canonical dialogue
  the prefix covers). The create phase first asks the target for
  `createSessionFromPrefixOperation`. A confirmed answer publishes the epoch
  with `historyBaseline: "copied"`, a `native-resume` leg at that checkpoint
  and `history: "copied"` on `runtime/epoch-replaced`; such an epoch owes no
  recovered context, so the edited prompt is delivered alone and the model
  sees its real earlier turns. A rejection (`history-mismatch`,
  `unsupported`) applied nothing and the same operation continues as the
  ordinary empty create with canonical continuity. A create recovered from
  its receipt alone is published as an empty leg. Claude Code implements it
  with the Agent SDK's offline `forkSession` cut at the parent of the rewound
  prompt's transcript entry (the prompt's uuid is the operation id), then
  starts the process on the fork; a private session, an account with its own
  config directory, or a prompt from another harness falls back to
  continuity (`packages/backend-claude/src/history.ts` `claudeForkPoint`).
- *Prepared while the person edits.* `rewind()` on an idle chat schedules the
  replacement (`prepareRewoundRuntime`, 250 ms later so a Regenerate's own
  send goes first) and runs it without clearing the marker.
  `session/replacement-intended` then names the transition (`transitionId`,
  `prepared: true`), whose id is the new leg's id; the send recognises that
  untouched leg (`rewindReplacementPrepared`) and only appends
  `session/rewind-cleared`. Restore still works: a prepared continuity leg
  delivers the whole dialogue on its first prompt, and a prepared copied leg
  is stale against the restored tail, so the next send starts one more leg
  with continuity. A failed preparation leaves the transition for the send to
  finish as before. A rewind during a running turn, and a runtime that
  branches in place, are not prepared.

A crash after target creation but before publication resumes the recorded receipt. A target creation with no recoverable receipt stays blocked instead of making another native thread. A pending after-turn switch can be escalated to stop-now or retargeted from the harness tabs. Before release, the server changes the pending destination or cancels when the new choice resolves to the current harness. After release, a retarget receives a new transition ID and carries forward the exact release proof. While a transition is pending, the model picker previews that destination's catalog without binding a target runtime early. Picking a cross-harness search result in the composer stages the same next-turn harness switch as choosing that harness's tab, then binds the model; while a transition is pending, cross-harness results are withheld so retargeting stays on the tabs' server call.

Queued prompts cross a switch. A queue row the old harness reserved but never claimed (the operation was still `prepared`, typically a new chat's first prompt while the old harness was spawning) provably never reached it. The switch's epoch transaction (`transitionRuntimeEpoch` with `harness`, `packages/session`) rejects that operation (`runtime-epoch-replaced-before-execution`) and puts the same row back on the queue unheld, so it runs on the new harness when the session reaches idle. Only a claimed turn whose outcome is unknown is fenced and held for review there. An epoch without a requested switch (a destroyed or lost runtime) still holds every reserved prompt for review. The web client treats `runtime/epoch-replaced` as the end of a chat's start: a `session-starting` row still waiting is an ordinary queue row (a held one shows "held for review" with edit and remove), never "Spawning agent…" on an idle chat.

### Restarting the current harness

Choosing the current harness in the tabs is still not a switch. Restarting it is
a separate action: `SessionService.restartRuntime` (`POST
/api/harnesses/sessions/:id/restart`). The model picker no longer offers it; the
route remains for API callers, and Settings restarts a harness's live runtimes
instead (see Harness maintenance below). A session restart persists a `stop-now`
transition whose target is the session's resolved harness (`harness/switch-requested`
with `reason: "runtime-restart"`) and runs the safe switch algorithm above: abort,
exact release proof, same-harness reset seam, epoch publication. A restart whose
release is unproven (abort acknowledgement, timeout, `unknown` release, missing
or mismatched proof) withdraws its intent with `harness/switch-cancelled`
(`reason: "runtime-restart-unproven"`). The old runtime keeps authority, the
binding and generation are unchanged, and no target is created. The internal
abort can still close an open turn locally, just as Stop does. A restart that
already holds a transition continues that transition instead of starting
another. After release, a lost create response is resumed only from its exact
receipt and is never replayed.

`send` uses the same transaction when in-place recovery cannot clear the block.
Before a user message is queued as `session-unknown`,
`reconciliation-unknown` or `session-epoch-pending`, or behind an `unknown`
operation, the same-harness restart is tried once for that send. It is also tried
when the in-place unknown/epoch reset refuses, when a session that recorded its
stop is still `unknown`, and when a `failed` session (for example after a provider
quota error whose resume was cancelled) has queued messages the idle-only
dispatcher can never drain. Only runtimes whose live endpoint is owned qualify
(the projection's `runtimeControl` is not trusted for this), with
`source: "send-recovery"`. Borrowed endpoints still need explicit confirmation,
and automatic resumes and queue dispatch never restart. Queue dispatch
follows the same admission rule as `send` without the restart: an `unknown`
barrier holds the queue only while the last turn has no recorded stop. With the
stop on record the reconciler already settles the chat `idle`, so the head is
dispatched to the runtime as it is; before 2026-12-15 the dispatcher held there
and a queue behind a Codex stream disconnect waited for a runtime replacement. After a proven restart, the existing FIFO rule puts
the new message behind messages that were already queued, and the dispatcher
drains them on the fresh leg. Without proof the message stays queued (or the
existing `session-not-idle` error is reported), and the next user send may try
again.

### Harness maintenance (Settings → Harnesses → *harness* → Runtime)

Instance-owner only, local remote-access only. `POST /api/harnesses/:id/restart`
resolves the server service `harness.runtime.restart`: a `workspace`-lifetime
harness (OpenCode's shared pool) goes through the pending-config barrier with
`applyAndRestart({ force: true })` — pending changes are applied, every shared
runtime is replaced with release proof, and sessions reconcile; it is
local-trusted only and restarts all shared runtimes, not only the caller's Space.
A `session`-lifetime harness restarts each live canonical lease the harness pool
holds in that Space (`liveSessionIds`) through `restartRuntime` above, so running
turns stop. Dormant sessions are not woken. `POST /api/harnesses/:id/update` runs
the descriptor's `updateCommand` argv (the CLI's own `update`/`upgrade`), resolved
by harness executable discovery and run without a shell (a Windows npm `.cmd`/`.bat`
shim goes through `cmd.exe` with its path quoted; the argv is fixed descriptor words),
stdin closed, a 10-minute timeout and a 4 KB output tail. A launch Node refuses up
front is a failed run (`exitCode: null`), not a 500; a failed run's output ends with
`Program: <launcher path>`, the copy discovery chose. When the descriptor's
`releaseSource` is npm and the launcher is npm's global install of that package
(`<prefix>\<bin>.cmd` shimming into `<prefix>\node_modules\<pkg>` on Windows,
`<prefix>/bin/<bin>` into `<prefix>/lib/node_modules/<pkg>` elsewhere;
`npmGlobalPrefixOf`; a Windows shim may point at a `.js`, an `.exe` or an
extensionless script), the server does not run the CLI's updater at all: it
runs `npm install -g <pkg>@<distTag|latest>` with `npm_config_prefix=<prefix>`,
the same way the CLI was installed. Self-updaters guess how they were installed
and refuse when the guess fails: Pi asks `npm root -g`, whose prefix is npm's
own and not Polyth's (`%LOCALAPPDATA%\Polyth\npm`, `~/.local`), and reports
"not managed by a global npm install"; Codex reports "Could not detect the
Codex installation method". If no npm is found, the CLI's updater runs with
that `npm_config_prefix`. On Windows the launcher may also be a `.cmd` wrapper
on PATH that is not npm's shim (`~\.local\bin\codex.cmd`): it is followed, up
to two hops, to the file it starts (`windowsCmdWrapperTarget`: an absolute,
`%VAR%` or `%~dp0` path), and the npm prefix is taken from there when npm's own
shim for the package sits in that prefix. A failed self-update through such a
wrapper adds `It starts: <target>` after the `Program:` line, or `It starts a
program in: <folder>` for a shim that picks its program at call time (one over
the Codex desktop app's `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`),
and says the copy is updated by the app that installed it (`wrapperNote`).
Settings does not wait for that failure: `GET /api/harnesses/updates` marks such
a copy `external` (`externalHarnessCopy`: a Windows `.cmd`/`.bat` launcher that
is neither an npm/pnpm shim nor a wrapper over the package's npm install, with
`launcher`, what it starts in `location`, and the owning app's name when the
descriptor's `externalApps` recognises that path). The Runtime tab then replaces
the Update row with two plain choices: update it in that app and check again, or
install Polyth's own copy through the ordinary install dialog (which ends in the
sign-in step when one is needed). The hero's Update button becomes "How to
update" and opens that tab; the list row offers no update. Once Polyth's copy
exists in `%LOCALAPPDATA%\Polyth\npm`, `discoverHarnessExecutable` prefers it
over any `.cmd`/`.bat` launcher that is not an npm/pnpm shim, on PATH or in a
well-known folder, so every backend runs and updates that copy from then on;
the other copy is left untouched. There is no stored switch back: removing
Polyth's copy returns discovery to the wrapper. A copy npm did not install (a standalone or WinGet
binary) keeps its own updater. An update argv that already runs the package
manager (DeepSeek's `npm install -g @deepseek-ai/dsh@latest`) is kept and names
the installed command in `releaseSource.bin`, whose install supplies the
prefix. It ignores per-harness binary overrides such as
`POLYTH_GROK_BIN`, and running runtimes keep the old binary until restarted.
On Windows a running program's file cannot be replaced, so before the updater
(and before a local install, which a reinstall is) the server releases every idle
chat of that harness in every Space through `releaseRuntimeIfIdle`
(`harness.runtime.releaseIdle` service; `freeHarnessExecutable` in
`harness-runtime/src/serverEntry.ts`); their next turn starts the new build. While
any chat is still working it answers 409 `conflict` without running anything, and
the Version section says so instead of offering a reinstall that would hit the
same lock. A shared workspace runtime (OpenCode) is not released by this path.
**Update automatically** (Version section switch, `PUT /api/harnesses/:id/auto-update`
`{ enabled }`, instance owner only, refused in the workstation edition and for a
bundled CLI or one with no `updateCommand`) is machine-wide: the switch lives in
the package data directory (`auto-update.json`), not in a Space, and
`GET /api/harnesses/updates` reports it as `autoUpdate` for local projects
(`HarnessAutoUpdateState`; `pending` and `last` reach only the instance owner,
since they describe every Space's chats and the updater's output). The server
(`harness-runtime/src/autoUpdate.ts`) checks each switched-on harness about every
30 minutes (release lookups stay cached for hours) and runs the same update as the
Update button only while none of the chats on that CLI is working: harnesses with
the same `updateCommand[0]` (one per account) are one CLI, checked, updated and
restarted together. "Working" is the idle-release gate read without releasing
(`harness.runtime.releaseIdle` with `checkOnly`, `runtimeReleasable` on the
session service: an active turn, admission, lifecycle work, a harness switch, a
pending request or a queued message). While one works, the release waits and
the row says so; a chat that starts between the check and a Windows file swap
defers it rather than failing it. After an update that changed the installed
version, each runtime whose pool lease was created before the update finished
(`liveSessionIdsForHarness(id, { createdBefore })`) is released once its chat is
idle, retried every minute until none is left, so its next turn launches the new
build; nothing wakes a dormant chat or interrupts a working one. A shared
workspace runtime (a non-bundled OpenCode) holds no per-chat lease, so the
working check cannot see its turns and its update runs while it serves them
(the running server keeps the old binary; on Windows the locked file fails the
update, which is tried again a day later). It is restarted through the pending-config barrier
(`applyAndRestart({ force: true })`, which also applies staged OpenCode changes
and defers while a session is unsafe), retried every 5 minutes. A failed run, or
a run whose updater left the version unchanged (a release channel behind the
registry), is not repeated for the same release for a day. One update of a CLI
runs at a time; the Update button answers 409 while an automatic one runs. A
pass already running when the package stops starts no further update but is not
waited for. Remote (SSH) leases of the same harness count as working and are
released too, which only delays a local update. Not live-verified: no automatic
update of a real CLI has been observed; unit tests cover the scheduler and routes.
A descriptor with `updateFallback: "installer"` retries a failed `updateCommand`
with its own `installCommand` through the background-install launcher (same
containment and timeout), from the Update button and the automatic updater
alike (`updateHarnessCli`), and the result carries both outputs. Cursor sets it:
`agent update` asks Cursor's server who is signed in and fails with
`[unauthenticated]` once the stored session ended, while `cursor.com/install`
installs the newest release anonymously.
After a successful update of a provider with a `versionStore` (Claude Code's
`…/claude/versions/<version>`, Cursor's `…/cursor-agent/versions/<release>/`,
both left by side-by-side self-updaters that keep old versions), the server
resolves the CLI again and removes every version entry except the active one
and those a process still runs or names in its argv (`/proc/*/exe`, `cmdline`;
`pruneHarnessVersions` in `harness-runtime/src/versionStore.ts`). Symlinks and
names outside the backend's version pattern are kept, and anything uncertain
(another layout such as npm or Homebrew, no `/proc` on macOS/Windows, the
process table unreadable) prunes nothing. Processes of other OS users are not
visible to the check. The response's `versions` reports what was removed and
kept, and the output tail ends with the removed names. Updates the CLI runs on
its own (Claude's background auto-update) are not pruned.
Restart and update both drop the harness's registry snapshots and the server model
catalog. `POST /api/harnesses/:id/refresh-models[?projectId=]` does the same and
then force-probes that harness (dropping adapter discovery caches), returning the
fresh snapshot; it is not owner-gated because it only re-reads. The Models tab's
Refresh models control at the top of the page calls it. OpenCode's in-process
models.dev cache is only re-pulled by a runtime restart. After every maintenance
action and model refresh the widget calls `invalidateRuntimeCatalogs()`, so the
page's version and all model pickers re-read. The Claude adapter's cold catalog cache is keyed by
the resolved binary (real path, size, modification time) rather than the
configured spec, so a bare `claude`, its launcher symlink and the versioned file
share one entry and the CLI's own auto-update starts a fresh one; its warm read
at session create honours the entry's TTL, and when that warm list refuses the
model or effort the picker offered, the adapter re-reads the catalog once before
refusing (a model or thinking level the runtime lacks is a 422 `invalid-model` /
`invalid-variant` with its reason, and both codes make the server and the web
drop their catalog copies). Claude Code's catalog rows are mostly aliases
(`default`, `opus`, `sonnet`), while its turns report the concrete model that
ran (`claude-opus-5-5`). Each alias row therefore carries the concrete id the
current binary resolves it to, read from the SDK's `resolvedModel`, as
`ModelDescriptor.resolvedModelID`. Hosts map a reported id back to the row a
selection must name through it; no alias table is kept anywhere.
The opposite case, a harness that offers one model under several ids over time
(Mistral Vibe lists `mistral-medium-3.5` before its catalog loads and
`mistral-medium-latest` after), publishes the other names it resolves itself as
`ModelDescriptor.aliases`. `findModelDescriptor` matches an exact id first and
otherwise the one row that claims the alias, so a saved selection passes the
server preflight and the adapter; the ACP adapter then applies the matched row's
id. ACP profiles supply aliases through `AcpModelIdCodec.aliases`.
An ACP agent announces its selection once per session instead of per turn, so
the shared adapter publishes the model and thinking level a turn actually runs
with `turn/started`: the applied row (an alias runs the row it names), or the
session's current selection when the prompt names no model. An `auto`/`default`
thought level means "the agent decides" and stays unnamed. Without that record
every ACP turn (Cursor, DeepSeek, Copilot, Vibe…) would be labelled as the
native Auto row in the live status line and the answer footer even while a
concrete model ran.
The answer footer, the live status line and subagent rows label a reported
model through `resolveModelPresentation` (`packages/contracts/src/modelPresentation.ts`):
the row of the harness that ran it (exact id, then `aliases`, then
`resolvedModelID`), then its family's row (`claude` for `claude-iryna` or
`claude-relay`), then a harness-less row. A row that only another harness lists
may lend its model name but never its identity, so a Claude Code turn that
reported `claude-opus-5-5` does not wear the Pi mark of Pi's row with that id.
A finished answer is labelled with the model recorded for it (its message, then
its turn), never the chat's current selection. The server copies the turn's
`model`, `harnessId` and `startedAt` from its `turn/started` onto its
`turn/stopped`, so a client holding only the tail of a long turn still names the
model and the whole turn's duration. An answer with no recorded model (an older
log whose start is outside the loaded tail) shows no model name, not the
resolver's "Auto".

#### OpenCode free auto-picks

The OpenCode catalog carries up to three virtual rows under provider
`polyth-free`: `balanced`, `fastest` and `smartest` (listed in that order;
`packages/backend-opencode/src/freeModelPicks.ts`). They appear only while the
live catalog serves at least one free model: connected, list price exactly 0/0,
and tool calling not reported absent. They sit after every configured provider's
rows and before OpenCode's free tier, so an account with only free models falls
back to `balanced` when nobody chose a model (while a configured, usually paid,
model still comes first, and an explicit favorite or default always wins). If
the picks cannot form, that first free row is still the fallback, which in
today's OpenCode order is Big Pickle. Each row is named only after its mode
(`Fastest`, `Balanced`, `Smartest`, grouped as *OpenCode · Free auto-pick*): the
concrete free model is chosen when a turn starts and can differ from the one
ranked at listing time, so a model name in the row would be misleading. The
rows are listed on Settings → OpenCode → Providers & models as one provider, so
an account can switch all three, or any one, off there; the switch is Polyth
visibility only and never reaches `opencode.json`. A row
copies the ranked model's context and capabilities. It
offers no thinking levels. When a turn, steer or compaction names one, the
OpenCode facade resolves it then to one concrete free model and submits that
model. The catalog is re-read when the facade's copy is older than a minute, and
once more before refusing, because a V2 read right after startup can report every
provider as not yet connected. For a second or two a cold V2 engine answers
`/api/model`, `/api/provider` and `/api/integration` all empty (seen on 2.5.1);
`models()` treats an empty integration catalogue as "still starting" and retries
instead of reporting an empty catalog. `turn/started` reports the concrete model, and the
session keeps the virtual choice. No free model left is a 422 `invalid-model`.
Ranking reads nothing from model names and keeps no model table, because
OpenCode's free roster changes every few weeks
(`packages/backend-opencode/src/freeModelEvidence.ts`). The evidence:

- **Speed** is one test response per model, at most every 6 hours, measured when a pick is used. OpenCode's free tier answers only OpenCode (`FreeTierError` for any other client), so the probe is an ordinary host `oneShot` turn on the same runtime with utility purpose `free-model-speed-probe`. That is a throwaway backend session with durable receipts and no canonical history. The facade times it from OpenCode's native stream, read before the observation layer, because that layer coalesces deltas into finished parts. TTFT runs from submit to the first text or reasoning delta. Tokens per second count OpenCode's output plus reasoning tokens for the first completed step, between the first and last delta. A tool call or a second step never counts. The score is the time for a 500-token answer: TTFT + 500 / rate.
- **Intelligence** is the LMArena Text (style control) overall rating from the open dataset `lmarena-ai/leaderboard-dataset` (CC-BY-4.0). The `latest` split is read from the Hugging Face rows API once a day over public HTTPS. A catalog model matches an entry only by exact identity: normalized id/name minus OpenCode's trailing `free`, with the entry's organization prefix and trailing run tags (effort, weight format, parameter count, date) removed. Models the leaderboard does not list take the own test. It has 20 multi-step tasks with computed answers: counting, modular and big-number arithmetic, language traps. An easier set gave most free models full marks, which left nothing to calibrate. Every free model gets it as one `oneShot` turn (`free-model-evaluation`) once a day, two models at a time, within 5 minutes. A free tier can queue a turn for minutes before the model starts, and a model that misses the limit stays unrated; its next attempt waits 6 hours. A measurement turn whose one-shot gave up is aborted in OpenCode, so it does not keep spending the free tier. The test accuracy is turned into a rating from the models that have both. An accuracy that listed models also scored takes their mean rating; strong models saturate the test, and equal scores are the most direct evidence. Any other accuracy uses a least-squares fit, which needs three or more such models and a positive slope. Otherwise an unlisted model stays unrated. A measurement cut off because its runtime closed is not counted as a failure.

Measurements are shared by every OpenCode runtime in the server process (they
describe a free model, not a Space) and live in memory. A failed probe, test or
download waits 15 minutes before the next attempt; an older sample stays in use.
Measuring never holds a turn whose mode already has a measured model: a stale
or still-running measurement refreshes behind the turn. Only a mode with no
measured model waits, at most 25 seconds and only until the first model is
measured; the rest keeps measuring in the background. A wait that measured
nothing is not repeated on that mode for 15 minutes, so a pool that cannot be
measured costs one wait, not one per turn. A
model without the evidence its mode needs ranks after every measured one, in
OpenCode's order, which is also the whole ranking before anything is measured.
A model whose test response failed outright (not one that only answered too
briefly to time) ranks with the cooling-down models until its retry is due, so
a turn is not routed to a model that has just refused the probe.
`balanced` needs both measurements and takes the geometric mean of both axes,
each normalized to the pool's spread. `fastest` asks for the model's lowest
reasoning variant, `smartest` for its highest, and `balanced` keeps the
default; the probe and the test run on the default. A completed step counts as a
success. A provider limit on a routed turn cools that model down for at least 5
minutes or until the advertised reset, without lowering reliability. A refusal
for the account cools it for 30 minutes and lowers reliability; any other error
only lowers reliability. When every free model is cooling down, the best one is
still used. Without the host one-shot service (`configureFreeModelUtility`,
installed by the OpenCode server entry) nothing is measured. The virtual
provider is hidden from `/api/opencode/providers`.

### Local execution ownership

Polyth owns the complete lifecycle of every local runtime process it launches: reconnect only to the exact live authority, and never adopt an ambient provider daemon or let a provider PID become product authority. All implemented local runtime families use the same Linux process authority. A small bundled Polyth supervisor installs `PR_SET_CHILD_SUBREAPER`; a separate owner pipe gates native launch until Polyth persists the authority ledger. Closing that pipe on a Polyth crash triggers shutdown. The supervisor kills and reaps its descendants, including detached/double-forked tools, and writes an exact release receipt only after the descendant set is empty. That containment release is forceful, so an adapter that shares user-level credential state with other native processes must end its own transport and let the native process exit before releasing containment.

Claude Code coordinates OAuth refresh through `~/.claude/.oauth_refresh.lock`, which stays contended for its 60-second staleness window after a holder dies. A containment SIGKILL while the CLI holds that lock makes every other Claude Code process, including Polyth's own recovery legs, fail to refresh for about a minute. The Claude adapter therefore closes the SDK query and waits for the native process to finish (bounded, then forced) before `authority.close()`, and classifies a residual shared-lock failure as a bounded retry on the existing resume path rather than a sign-in failure. Before that, `authority.close()` ran first and the supervisor's immediate descendant SIGKILL could strand the lock. Where a user systemd manager is available, Polyth launches that supervisor in a generation-specific transient scope. The scope is the kernel-backed fallback owner if the supervisor itself disappears: Polyth kills that exact scope, waits until systemd proves it empty, and only then persists a replacement release receipt.

The scope needs `systemctl --user` to work for the server process. A server started as a system unit has no `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`, so its executors share the service cgroup; a service restart kills them without a receipt and every such authority stays `outcome-unknown` ("Previous executor has no verified release receipt") until the host reboots. The server logs `runtime.containment.unavailable` once when that happens; give such a unit both variables of a lingering user (or run it as a user unit).

PID start-time checks prevent signalling a reused PID. A host boot-ID change also proves that a scope from the previous boot cannot still execute. Without a valid receipt, scope-empty proof or boot change, killing the supervisor still leaves execution outcome unknown and blocks replacement; a guessed PID or a successful signal is not release proof either. OpenCode's native endpoint incarnation and containment identity are recorded in this ledger, allowing old release evidence to survive a server restart. A projection left in `working` or `reconciling` by a hard-killed owner is converted to `unknown` before the new server serves requests; those states require the live process that owned the turn and must never survive as a permanent admission barrier. The one durable exception is a turn closed by its own `turn/stopped` before the process died: that log proves the turn ended, so boot reattaches the session as `idle` — including an `unknown` projection demoted by an earlier boot — without inventing or waiting for native evidence. Old failed/unknown startup remnants whose log never admitted a turn and which own no worktree, isolation or package purpose are reclaimed by the pristine-session sweep instead of being reported as unknown.

For owned OpenCode, transport recovery first rebuilds the connection and protocol against the current endpoint. If the readiness path proves the endpoint unresponsive, Polyth stops the old owned boundary instead of retrying the failed provider mutation, starts a new generation, and emits `endpoint-replaced`. The session service enumerates every canonical session wired to that physical runtime, reconciles it, fences unresolved old-generation operations and marks a broken owned binding `epoch-pending`. A fresh native session (and, for per-session harnesses, a fresh native process) is created eagerly only when the session has work to resume — a cut turn/tool or a non-held queued message — and at most two such recoveries run at once; every other session recovers on use. Recovery restores only confirmed canonical Polyth history. One failing session cannot authorize or suppress recovery for a different project/runtime key. A strict forward OpenCode release upgrade within one major version and protocol generation (`openCodeStorageCarriesForward`, `packages/backend-opencode/src/runtimeStorage.ts`) is not a rollover: like standalone OpenCode, the new binary opens and migrates the existing DB, after a copy of it is kept in `quarantine/<ms>-pre-upgrade` (removed by the normal quarantine TTL). The owned-local runtime identity therefore names the DB (`storageId`), engine and protocol generation but not the version or digest, so the authority stays and verified sessions rebind with their native history. An engine rollover (a downgrade, a major jump, a non-release version string, an equal version with a different digest, or a failed pre-upgrade copy quarantines the old runtime DB) gives the same lease a new authority; the epoch reset onto it replaces the session's binding from the retired authority, and a binding the lifecycle refuses before any request leaves is a `rejected` reset (`binding-mismatch`), so the next open prepares a new one instead of holding an `unknown` reset that no later epoch can supersede.

A config restart of a shared OpenCode runtime assesses safety only for sessions whose persisted binding names that runtime's exact authority and generation, one at a time. Claude, Codex, Pi and other per-session harnesses share the workspace pool key but not the runtime; reconciling them against the OpenCode facade reads as a binding mismatch. On 2026-10-06 that turned one OpenCode config restart into ~950 concurrent reconciliations, ~160 native resets and ~100 new Claude processes (~20 GB RSS, host OOM). `reconcileForRuntimeRestart` refuses to reconcile a session bound elsewhere and only checks its local admission state. A session with no persisted backend id and no attached runtime owns no execution: its retained unknown create outcome cannot defer the restart, even when the user keeps failed-startup rows (on 2026-10-19 such rows blocked every restart for their project); a session with a backend id or an attached runtime remains subject to the operation gate. Sessions resolved or pinned to another harness are skipped before assessment, even without a runtime binding.

Per-session runtimes (one native process tree per canonical session: Claude, Pi, Antigravity, ...) are released when idle; the shared OpenCode facade keeps its own warm policy. The session service sweeps wired sessions every minute and releases a runtime only when it is safe-idle (no active or admitting turn, no lifecycle flight, projection `idle`/`archived`, no blocking operation, open request or non-held queued message) and unused for 15 min. It releases every such runtime unused for 2 h, and beyond 6 idle runtimes the oldest first (`DEFAULT_IDLE_SESSION_RUNTIME_POLICY` in `sessions.ts`). A runtime that has started no turn since it was wired (warmed by an open, a draft, or session creation, then left) is released after 3 min idle instead (`unusedIdleMs`), regardless of the 15 min floor and the budget; its first `turn/started` moves it to the ordinary rules. Every warm counts as runtime activity, so a person who keeps typing keeps it. Opening a quiet idle chat no longer starts a runtime at all; see [session reading](session-reading.md#reads-and-activation). Release unwires the session and retires its lease; the durable binding is untouched. The next open reattaches, or, where the adapter's authority is per process (Claude: `continuity: "generation-only"`), detects the epoch break and recovers on use from confirmed canonical history, as after a Polyth restart. A failed automatic epoch recovery likewise releases the per-session runtime it started instead of leaving that process resident.

"Blocking operation" means the same gate as send admission (`operationAdmission.ts`): prepared/executing work, or an `unknown` outcome that no later confirmed epoch reset (`runtime/epoch-replaced`) or `runtime/restart-recovered` marker has superseded. Boot status recovery uses that gate too, so a prior-epoch unknown stays in the log for fork/rewind/audit but neither republishes the session as `unknown` after a restart nor keeps its process resident (on 2026-10-07 five Pi workers survived 3 h idle on exactly such 2026-10-06 remnants). An archived session owns no further turn: archiving a session without an active turn retires its per-session runtime immediately, and the sweep ignores open requests and queued prompts for archived projections; restore re-materializes lazily and the epoch transition expires stale requests. Archive also cancels a pending provider-limit resume, and a limit stop in an archived session plans none. A turn already running at archive time (an automatic resume included) is left to finish; its terminal stop releases the runtime at once, also after a restore and a second archive. A turn that waits on a person, at archive time or later, is stopped instead, because replies and Stop are refused for an archived session.

The canonical resource row is `archiving` from the start of an archive until it is finalized (`sessionResourceAuthority.ts`). The domain commits the projection first and then releases the runtime, so a read that sees the committed projection may finalize the row, and a restore or delete may move it on, before the archive call returns; the archive still answers success. While this process is committing the archive, a read neither rolls the row back nor hides the chat, mutations stay refused, a repeated archive shares that run's outcome and a delete waits for it. An `archiving` row with no running archive is repaired from the projection by the next read or at boot. A restore keeps the row `archived` until its own call has restored the projection: while this process runs it, a read that already sees the restored chat leaves the row to the restore instead of finalizing it (which used to fail the restore with "Resource lifecycle changed"), mutations stay refused, a repeated restore shares that run's outcome and a delete waits for it. An `archived` row whose projection is no longer archived and that no running restore owns is repaired by the next read.

Sessions that were dormant across a Polyth restart are not eagerly materialized
by a list request. Warming one (typing, a dwell, or an intent-less activate)
reattaches its exact binding or detects an epoch break and starts owned
recovery; sending also enters the same recovery path. A plain open of a quiet
idle session does neither (see above); an open of an `epoch-pending` one does.
Until that completes, an owned `epoch-pending` projection is a recover-on-use
state for navigation, not a request for user confirmation: `POST
/api/sessions/:id/activate` starts (or joins) the recovery and resolves once the
replacement epoch is usable. Borrowed endpoints
remain blocked until their identity change is explicitly confirmed. Neither
path replays an uncertain prior mutation. The fresh leg pays its native cold
start inside two runtime calls: the epoch's fresh-session reset and its first
turn admission (Claude Code confirms a prompt only once the new process
streams, after its MCP servers and first request). Those two calls are bounded
by a startup budget (`runtimeStartupAwaitMs`, default 3 min; a new chat's
native create has the same one, see
[Session creation and start](#session-creation-and-start)) instead of the
60 s bound of every other runtime mutation, so a slow cold start delivers the
prompt instead of turning it into an `unknown` that the next epoch holds for
review. A call that outlasts even that budget is still `unknown` and is never
resent.

A completed or aborted turn can still have an unknown permission or question
reply. A new normal prompt may recover that blocked session through the existing
confirmed native reset, after checking the binding and that no turn is active.
Admission also checks uncertain operations when boot has restored the projection
to `idle`. Replies retired by an earlier confirmed reset do not trigger another
reset on later prompts or re-block the fresh epoch during later reconciliation.
The new epoch restores confirmed canonical history; the old reply remains
uncertain unless exact execution-release proof permits fencing it. It is never
resent. Steer and interrupt messages remain queued while admission is blocked.

When reconciliation proves the runtime idle, a never-claimed `prepared`
`turn-submit` reservation for the current FIFO queue head can reach the existing
dispatcher after restart. The dispatcher claims that same operation once and
removes the queue row only after confirmed admission. Prepared operations without
that reservation, executing or uncertain operations, held drafts and insufficient
runtime evidence remain blocked; queue order and user intent are preserved.

An owned runtime with no session binding, running execution or live stream is reclaimed by a process-only idle eviction. That safety check must never start a provider process to prove identity: an owned `endpoint()` spawns when its child is stopped, so when a session's isolated worktree is integrated and removed the shared runtime for that directory cannot produce an endpoint and the reclaimer used to fail permanently — leaving the facade's SSE loop retrying a deleted directory. The workspace-unavailable launch failure is therefore treated as reclaimable (the pool recreates the runtime on demand in a live workspace), while any other endpoint failure still surfaces.

The Linux process authority raises that failure when it validates the launch. Windows and macOS have no authority, so owned OpenCode checks the working folder itself before it probes the engine and raises the same `workspaceUnavailableError` (`@polyth/harness-runtime`). Every owned `opencode serve` child also gets an `error` listener: a failed spawn is a launch error, not an uncaught exception. Without the listener, a project folder that vanished between the check and the spawn crashed the desktop main process with `spawn …\opencode.exe ENOENT`, because Node names the executable even when the missing path is the working folder. On an `ENOENT`, the launcher re-checks the folder and reports whichever path is actually gone (`packages/backend-opencode/src/endpoint.ts`).

OpenCode's companion package owns Space-scoped warm-retention settings and
publishes them through `SERVER_OPENCODE_RUNTIME_POLICY`. The physical owner
applies idle deadlines and a budget for unused workspaces through that same
eviction path. Canonical leases and in-flight workspace acquisitions protect
the interval before native creation/event wiring; budget pressure never
supplies execution-release proof. See the
[warm-retention contract](../agents/performance.md#opencode-warm-retention).

A harness that keeps a stable owned authority id but advances its generation
across its own restart cannot reattach the previous native session while its
binding is generation-only (CommandCode; a Claude Code or Pi leg whose native
session failed the [continuity check](#verified-native-continuity)). A strict successor generation starts a
fresh native context on the live authority and restores confirmed canonical
history; it does not destroy that successor to obtain a session-release proof.
A non-successor generation remains blocked. An idle child that is the last
reference to an ancestor's managed checkout may release its exact provider
ledger without loading the old native session. The canonical ancestor, same
project, registered checkout and managed branch must match; another workspace
dependent prevents authority-wide release. Ordinary shared checkouts retain
session-scoped release. Explicit harness switching still
requires `releaseExecution` proof for the exact old binding.

Explicit execution-repository relocation also updates the scalar branch from
the destination workspace row, clearing it when the branch is unknown. A
confirmed source release publishes the destination workspace before target
runtime acquisition, so runtime setup reads the same canonical location as its
acquisition context. A failed acquisition retains `rebind-pending`, the source
release evidence and any existing source checkout; cleanup waits for a confirmed fresh
runtime epoch. A metadata-only change at the confirmed destination does not acquire a provider
or repeat release. On startup, a stale managed branch is cleared only when the
latest durable workspace publication and current runtime binding both match
the registered destination, with no remaining isolation ownership. This
repair preserves workspace revision, runtime authority, requests and session
status, including archived histories.

This proof covers owned local process descendants. Borrowed endpoints, SSH execution and non-Linux switching do not gain a fictional shutdown guarantee. Existing OpenCode operation on those platforms remains available, but cross-harness switching requires a supported release proof. The bundled supervisor is Linux-specific; the transient-scope fallback additionally requires a working user systemd manager. A legacy authority ledger created without containment remains blocked after a lost supervisor receipt. Polyth records the boot ID on the first blocked observation; only a later host boot proves the old local execution boundary empty and permits automatic recovery.

The accepted [owned-runtime recovery ADR](./owned-runtime-recovery.md) records the alternatives, trust boundary, compatibility path and rollout limits for this containment model.

## Exactly what continuity transfers

Epoch recovery, first Snapshot continuation, the first prompt of a continuity fork and harness switching reuse the existing session recovery builder. Its default limits remain 40 dialogue messages and 16,000 characters, with deterministic section budgets. A runtime recovery, and a replacement that stays on the same harness (a rewind or a manual restart: `harness/switched` with equal `from` and `to`), uses the harness's own `HarnessProvider.recoveryLimits` when it declares them: Claude Code and its accounts ask for 200 messages and 80,000 characters. `resolveEpochRecoveryLimits` bounds that by a fixed ceiling (250 messages, 100,000 characters) and by 15% of the model's context window, and falls back to the default when the window is unknown. A switch to another harness or account, a fork, a Snapshot and a compaction keep the default. Workspace collection is outside the pure builder.

Only an epoch's first confirmed prompt carries the recovery, while the marker stays in the log for good. `runtimeEpochRecoveryPending` answers that before anything is copied, redacted or asked of Git, so later sends pay nothing for it. Redaction runs inside the builder on the selected input (`sanitize`), before any text is clipped, not over the whole log.

The bundle contains:

- Active canonical objective and current behavior/instructions; agent profile name/notes as intent, without its old model/account route.
- Effective pinned user/assistant messages, attached knowledge and relevant persisted summaries.
- Recent confirmed user/assistant text, respecting rewind/fork history, ignored events and durable mutation outcomes. Attachment names and MIME references can be retained; binary attachment translation is adapter-dependent. A long message keeps its opening and its ending with a marked cut, with more room for the person's words and the two newest messages, so one long report cannot push the conversation out. A budget above the default keeps the newest lines, then the person's messages and their answers to question cards (shortened if long), then agent replies; the default budget carries no question cards.
- Work state from the same confirmed events (`workStateFromEvents`): how the last turn ended and which tools have an unknown outcome, the open plan, unfinished subagents, recent commands with their failures, recent tool failures, files changed and read, and the session's first request once it has left the dialogue window. No file contents, and no tool output except a failure's own message.
- Current cwd, and bounded Git branch, HEAD, dirty status and modified/untracked filenames when available. No repository copying and no diff bodies. Failed or remote Git inspection leaves unavailable facts absent.
- Why the runtime was replaced, in words from a fixed list (`REPLACED_BECAUSE`); an unlisted reason adds nothing, and the recorded text itself is never shown.
- When messages were left out or shortened, how to read them: the `polyth` tool's `session.messages` with this chat's id. The sentence appears only when the server finds that this chat's agent has the tool (directly or behind `polyth_more_tools`) and may read its own chat without an approval (`ownHistoryReachable`).
- An explicit statement that the workspace is authoritative and unconfirmed operations must not be assumed successful, with a request to read only what the next step needs: a fresh runtime that re-reads everything repeats recorded work and spends its context on it.

When the Behavior setting **Include workspace AGENTS.md** is enabled, the first
admitted ordinary prompt on every fresh runtime leg also carries the active
worktree's `AGENTS.md`, when present, in the same hidden `recoveryContext`
channel. A native command never carries it (see
[event vocabulary](../dev/architecture.md#event-vocabulary)), so the leg keeps owing it. The
setting is off by default. The visible `user/message` text remains unchanged.
Harness switches therefore re-read current workspace policy instead of copying
the prior leg's hidden wrapper. Reads are path-confined and capped at 32 KiB; a
missing or empty file is a no-op, while an unsafe, non-text or oversized file
blocks admission instead of being silently ignored or truncated. If the
setting is enabled but the files-owned reader is unavailable, admission also
fails closed because absence cannot be established.

It does not transfer native transcripts, reasoning, private system prompts, tool trace dumps or invented summaries. Existing recovery context is removed before constructing another bundle. Secure Safe values, known sensitive environment values and common credential syntax are redacted before budgeting. The UI renders the original user text, not the recovery wrapper.

Native observations carry the current reconciliation ordinal. Codex emits a canonical final answer on item completion, not on an empty item-start notification; this prevents its placeholder from suppressing the real answer in later history. Failed native tools map to the existing `tool/error` contract.

## Attachment delivery

One rule decides every attachment, shared by the composer and the server:
`effectiveAttachmentDelivery` (`@polyth/contracts`) intersects the harness's
declared modalities, the selected model's `input:*` capabilities and the
remote-project policy, and `planAttachmentDelivery`
(`packages/harness-runtime/src/delivery.ts`) turns each ref into `native`,
`harness-emulated`, `text-projection`, `file-reference` or a refusal that names
the engine. A `text-projection` is read server-side at turn admission and
appended to the prompt as a fenced section; the adapter never receives that
ref, and the canonical `user/message` keeps the ref, not the projected text.

Every file format is accepted. A file the engine cannot take as content
(an archive, a binary, audio on an engine without audio) is a
`file-reference` wherever the upload sits in the agent's workspace (a local
project, or a remote one Polyth materializes into): the prompt gets one
`referenceAttachmentFile` section naming its path, type and size and telling
the agent to open it with its own tools or say plainly that it cannot. A
`text-projection` that fails (binary or non-UTF-8 content, a PDF without a
text layer) falls back to the same section; only a line range of such a file
is still refused. ACP agents with `embeddedContext` get a `resource_link` for
a binary or oversized file instead of a refusal. What stays refused: a link
the engine cannot take, and a file on a remote project Polyth cannot reach.
A message carries at most 50 attachments (`MAX_TURN_ATTACHMENTS`, the
composer's `MAX_PENDING_ATTACHMENTS`); the composer uploads at most four at
once and refuses past the limit before the bytes leave the device.

An attachment has no size limit. Polyth reads content into a message only up
to 20 MiB (`MAX_RAW_BYTES`, the seam's `attachments.maxBytes`, passed to the
planner as `inlineMaxBytes`): a bigger file that would otherwise go `native`,
`harness-emulated` or `text-projection` becomes a `file-reference` with
`tooLarge` (a line range names its lines in the reason), and is refused only
where the agent cannot reach uploads. Staged `_inbox/*` files reach a linked
worktree or remote host with `FileService.copy`, disk to disk (a
copy-on-write clone where the disk allows).

How the bytes get there (`api.filesUpload`, `packages/session/src/webApi.ts`):
up to 8 MiB (`UPLOAD_PART_BYTES`) in one `POST /api/files/upload`; a bigger
file in 8 MiB pieces read one at a time from the `Blob` through
`POST /api/files/upload-part` (`{offset, total, base64}`), each a bounded JSON
body, so paired devices may use it (`files.write`). Pieces gather in the
hidden sibling `uploadStagingPath(rel)` (`.<name>.polyth-upload`, opened with
`O_NOFOLLOW`) and the piece that completes `total` moves the file into place;
a repeated piece (lost reply) is accepted, an out-of-step one is `conflict`,
and the client retries a piece only after a network error, 408, 429 or 5xx.

The desktop app showing its own server attaches a file over 8 MiB where it
sits. The preload's `pathForFile` (`webUtils.getPathForFile`, `""` on any other
server's window) gives the path, and `POST /api/files/upload-local`
(`FileService.placeLocalFile`) puts it in `_inbox/` as a copy-on-write clone,
else a hard link (the agent then edits the person's original), else a disk
copy. It is allowed only for the instance owner, only over direct loopback
(not Link, not a trusted proxy), only into `_inbox/`, only from a regular file
outside the server's sealed data that still has the declared size and
modification time; it has no paired-device rule. Any refusal falls back to the
pieces. Not covered yet: the native mobile picker still stops at 8 MB (its
bridge reads a whole file), and the composer shows no upload progress.

A folder dropped on the composer (or a macOS bundle such as `Foo.app`) is not
uploaded: its `File` has no readable bytes, so reading it fails with
NotFoundError. `splitDroppedFolders` (`apps/web/src/dnd.ts`) tells folders
apart through `webkitGetAsEntry()` during the drop. In the desktop app showing
its own server, `pathForFile` gives each folder's absolute path. The field
shows the folder as `@Name`, drawn as a folder mark, and the draft keeps
`{ label, path }` beside its text in the same list as chat mentions
(`apps/web/src/composer/chatMentionDraft.ts`). The send and the server draft
write the absolute path instead, quoted if it holds whitespace, so the agent
works on the folder where it is. Editing the name away drops the link. A
browser or another server's window has no path. There the drop says the
folder can't be attached, and the files dropped with it still upload.

PDFs work on every harness. When the harness or the model cannot take one
natively (including a harness that declares `pdf: "unsupported"`), the PDF
reads as `emulated` and Polyth projects its text layer
(`packages/harness-runtime/src/pdfText.ts`: owned, bounded parser; no
dependency). Pages are marked `[Page n]`, the section is capped at 128 KiB and
states a truncation. Images, layout and scans are not delivered: a file with no
text layer, a password-protected file or an unreadable one is refused with that
reason before the runtime sees the turn. A remote project offers the fallback
only when Polyth can read its files (`materialize`); otherwise PDFs stay
unavailable there. Native PDF delivery wins whenever harness and model both
support it.

## Oversized tool output paging

A Polyth package-tool result above 16,000 characters (~4k tokens) is paged
instead of being delivered whole. The agent-tool bridge is the single choke
point every Polyth-owned tool result passes through (HTTP
`POST /internal/agent-tools` and MCP `tools/call`), so the paging decision is
made there. `SessionOutputCache` (`packages/session/src/outputCache.ts`,
exported as `@polyth/session/output-cache`) keeps the full text in process
memory under a random `polyth://cache/tool_<id>` URI, and the model receives the
first 2,000 characters, the last 1,000, an omitted-character count, the line
and character counts and the URI. Results at or below the threshold are
delivered byte-identical with no added metadata.

`read_file` (`packages/files/src/readFileTool.ts`, capability `files.read_file`)
is how the model pages. It accepts only a `polyth://cache/` URI and never reads
the filesystem; harnesses keep their own permission-governed file tools. Its own
output is exempt from paging. It reads in one of two ways:

- **By line:** 1-based inclusive `start_line`/`end_line` (default window 500
  lines, at most 5,000 lines and 64,000 characters per read).
- **By character:** `char_offset` (0-based) and `max_chars` (default 16,000, at
  most 64,000). This is the only way through text a line range cannot narrow: a
  tool that answers with `JSON.stringify(...)` returns one line, and a line read
  of it returns the same line from its start every time. A window never splits
  a surrogate pair, and each result names the offset to continue from.

The two cannot be combined in one call. A line read that hits the character
ceiling says where to continue with `char_offset`, so a clipped range is never a
dead end. The preview's note names the way that works for the text it replaced:
line ranges for a log, character windows for a single line, both when a
multi-line result holds a line longer than the paging threshold. It calls the
tool "Polyth's `read_file` tool (its harness may prefix the name)", because a
harness exposes it under its own prefix and some have a native `read_file`.

A Polyth tool that returns a list should put one row on each line, so that an
oversized result is paged row by row. The `polyth` tool does this for every
action that returns a list of records: `session.messages`, `session.list`,
`agent.list`, `project.list`, `session.watches` and `session.debug` (`rowsJson`
in `packages/harness-runtime/src/sessionControlTool.ts`). The result is still one
JSON document that parses to what `JSON.stringify` gives. Each record of a list,
including a list one level down (`debug.queue`, `debug.recentErrors`), sits on a
line of its own, and fields that hold rows come after the others so the preview
of an oversized result still shows its facts. `agent.models` already returns
text with a line per candidate. `session.messages`
also narrows what it returns (`query`, `beforeSeq`, `afterSeq`, `limit`) and
counts the matching messages older and newer than the page; `session.list` takes
`limit` for the most recently updated chats and reports the total.
`session.find` returns text, one line per chat (`sessionFindText` in
`packages/contracts/src/sessionFind.ts`): it reads a finder line
(`parameters.query`, the syntax `polyth ls` takes) through the paged summaries
index, so it never loads the whole project, and a head line names the
`before:` cursor that continues it.

The cache is process memory only and never a persistence boundary. Entries are
keyed by the bridge-resolved Polyth session, so a URI resolves only for that
session; a foreign or expired URI is one `not-found`. Limits: a 16 MiB
per-session and 64 MiB process-wide ceiling (accounted as UTF-16 size, oldest
entry evicted first), a 5-turn TTL counted down on the session's canonical
`turn/stopped` event, and an immediate clear on archive and hard delete. Native
harness tools do not pass through the bridge and are unaffected.

## Early abort during turn preparation

Turn admission expands commands, validates the model, reads workspace
instructions, runs memory recall and appends durable intent under the
per-session lock, before any runtime request exists. A Stop that waits for that
lock would land after the provider request is already in flight.

`abort()` therefore sets a per-turn latch (`packages/server/src/turnPhases.ts`)
synchronously, before taking the lock. The latch exists only while admission
runs and is checked at two gates:

- after preparation, before the durable `user/message`/operation is prepared
  (direct sends only — a queued dispatch already owns a reserved operation);
- inside the operation claim, before any runtime call. This gate returns a
  `rejected` `turn-cancelled` outcome, a proven non-application, which settles
  the operation (or releases the queue reservation, leaving the item queued).

A cancelled send fails with `turn-cancelled` (HTTP 409); no `turn/failed` is
written and the projection is not marked failed. If the cancel lands at the
claim gate the durable `user/message` remains in history next to its
`mutation/rejected` record. The locked abort still runs afterwards, exactly
as a Stop on an idle session does. Once the request is dispatched, Stop is the
ordinary provider abort.

## Snapshot import

Providers optionally expose `SessionSourceProvider.list/read`. `SourceRecord` contains only user/assistant text and an optional timestamp. The importer contains no engine names and no native transcript parsers.

`@polyth/session-import` owns the single product surface for session import. It registers one project-menu entry that lists every registered harness, so a new backend appears without an engine switch in the importer. Selecting the entry closes the project menu and mounts the picker from the shell's `app.layers` slot, so dismissing the dropdown cannot unmount the dialog. Harnesses are rendered as collapsed accordions headed by the harness name and the count of importable conversations; the top filter matches any part of a title and force-opens matching groups. A harness that exposes no native source (for example `backend-antigravity`, whose transcript is intentionally never imported) is shown as unsupported rather than silently missing, while a source that fails to list is marked unavailable. The picker supports selecting individual conversations or all visible ones; the host-side OpenCode-only adoption sheet was removed and the legacy `/api/agent/backend-sessions` route remains only for programmatic callers and MCP tools.

Current native sources: OpenCode (`engine.sessions`/`engine.history`), Codex (App Server `thread/list`/`thread/read`, filtered to same-cwd, non-subagent files only), Pi (native `~/.pi/agent/sessions` JSONL), Claude Code (`~/.claude/projects` JSONL, sidechains excluded) and Cursor (`~/.cursor/acp-sessions` `meta.json` plus the ACP SQLite blob store). Each reader lives in its owning backend package; the importer core still contains no engine names or transcript parsers.

The source listing reports `total` and `imported` per provider and hides already-published conversations. Publication identity is derived from Space + project + provider + native reference, so re-importing the same native conversation resolves to the existing canonical session instead of creating a duplicate. Callers may still supply an explicit request id.

Snapshot reads once into staged canonical events, in batches of at most 200 records or approximately 1 MiB. It publishes the projection atomically only after a completed-read marker. Limits are 1 MiB per text record, 64 MiB total text and 100,000 records. Invalid roles, oversized records, empty sources and interrupted reads remain unpublished.

A stable request ID and source fingerprint make publication idempotent. Completed staging can publish after a disk restart without reopening the source, including through an expired picker handle or a removed provider. An interrupted read cannot resume against an unverified source tail; it requires a new Snapshot request. AES-GCM picker handles hide native references, survive restart, and bind Space/project with a 15-minute window for starting a read.

The first continuation creates a fresh native leg, persists its binding, and supplies canonical imported history. Source deletion cannot erase that history. The tests exercise both source-independent publication and an actual SessionService turn after import.

Attach, Sync, source-advanced and source-diverged are intentionally absent. Reintroducing them requires durable source revisions/checkpoints, verified target tails, append-only proof, idempotent append, crash recovery and divergence handling. Snapshot followed by ordinary native execution needs none of that permanent synchronization machinery.

## Fork

`SessionService.fork(sessionId, atSeq?)` (`sessions.ts`) works on every harness. A per-message fork copies the canonical prefix that ends strictly before the chosen `user/message` and returns that prompt as an editable draft; a whole-session fork copies the full effective history. The child always gets the exact canonical events (with `sourceEventSeqs` provenance) and one ignorable `session/forked` lineage marker, published in one store transaction (`publishChildSession`).

How the child's native session gets that history depends on the runtime:

- **Native branch.** When the runtime offers `branchSession`/`branchSessionOperation` and does not report `capabilities().fork === false` (today OpenCode), Polyth runs a durable `session-fork` operation on the source and the child binds to the verified native copy (`historyBaseline: "copied"`).
- **Continuity fork.** Every other runtime (Claude Code, Codex, Pi, ACP, Antigravity, Cursor, DeepSeek…), and a native branch that definitively refuses with `history-mismatch`, `unsupported` or `capability-unsupported`, gets a continuity fork. So does a source that is not at rest, on any harness: a running turn, a waiting request, queued messages, an unresolved operation, a `reconciling` / `epoch-pending` / `unknown` status, or a runtime that cannot be reached. Such a source is never wired, branched, stopped or written to. Whatever the copied prefix leaves open is closed in the child only, before the marker: `tool/error` for each running call, `question/expired` / `permission/expired` / `secret/expired` (`reason: "forked"`) for each open request, and `turn/stopped` (`reason: "aborted"`) for the open turn, so the child opens idle. The prefix is followed by an ignorable `session/snapshot-imported` marker with `{ mode: "fork", fromSessionId, copiedThroughSeq }` and the child has no native session, binding or leg yet. Like a Snapshot import, its first use creates a fresh native session (`session-create`), the leg starts with `bootstrap: "continuity"`, and the first confirmed prompt carries the prefix through the recovery builder with a fork note (reason `fork`). So the continuity limits above apply: the native model sees a bounded recovery bundle, not a full native transcript. Nothing is mutated on the source or its runtime, so there is no outcome to reconcile. An `unknown` native-branch outcome still reconciles and never falls back.

A fork of the first prompt (Fork and edit on it) has an empty prefix and asks no runtime for anything: the child is published with no native session and no continuity marker, so it opens as a new chat with the prompt in its composer, and its own runtime creates the native session on its first send (`materializeSession` treats a `session/forked` child without a backend id like a Snapshot import). Creating that session at fork time would run on the source's runtime; a runtime holding one native session per chat (every ACP harness) then pointed the source's next prompt at the child's conversation. On every path a fork leaves the source's running work behind: a scheduled resend (`resume`), a retry chain (`autoRetry`), a pause, a harness move, background work, a released execution and a suggested next prompt are never copied (`forkableProjection`). The source's `projectMove` receipt is not copied either — a fork was never moved — and the child is marked with `forkOf` (the source id) beside its `parentId`, so subagent classification (`isNavigatorRoot`, the subagent dock and counts, delegated notification attribution, usage `agentKind`) treats a fork as a chat of its own without scanning its copied events; a legacy fork with only its `session/forked` marker keeps the old event-based exemption on the server (move families) and nests on clients that never saw the field. Fork refuses only where there is no history or workspace to hand over: an archived or isolated session, an import whose history is not complete, and a per-message fork during an active rewind. The web client offers Fork in every other state (`forkAvailability`, `apps/web/src/messageActions.ts`).

## Harness matrix

Capabilities below describe the Polyth adapters, not everything each native product can do. Native sign-in is reused; Polyth does not ingest OAuth credential files.

| Harness | Verified integration | Implemented state and limits |
| --- | --- | --- |
| OpenCode | Existing HTTP/SSE adapter. [Official docs](https://opencode.ai/docs/) | Registered behind the registry; existing native capability negotiation retained. A V2 live stream closes a turn with its own `session.execution.*` terminal (projected onto the reducer's status vocabulary using the event's durable session sequence), never a legacy `session.idle`; absent that projection the server could only close the turn through its quiet-turn reconciliation fallback, so quick actions and turn statistics lagged the final answer by that interval. Context occupancy is derived from OpenCode's per-request prompt and cache token usage, with the model catalog's context limit as the denominator. Local descendant supervision added. SSH-bound runtimes receive scoped Polyth package tools through a reverse-loopback HTTP MCP transport. Native source reads the managed project runtime's inventory. It does not scan arbitrary external OpenCode databases. Live turns and switching passed. |
| Codex | `codex app-server`; installed CLI 0.156.1 detected and its generated protocol schemas. [App Server](https://developers.openai.com/codex/app-server) | Native thread/turn receipts, streaming text, shell/edit outcomes, permissions, model catalog, verified native resume and native MCP. Thread token-usage updates and model-window totals supply native context statistics. No attachment translation, steering, questions, subagent UI, compaction API or fork. Source imports same-cwd App Server threads (Polyth-originated threads report `source: "vscode"`, not `"cli"`), excluding spawned/subagent and ephemeral threads; a turn must advertise full `itemsView` or the read is rejected rather than truncated silently. `historyMode: "paginated"` is not by itself treated as incomplete on current App Server builds, where `thread/read` returns full turns. Live threads that cannot list turns (`list_turns is not supported` / paginated App Server) keep the native session and event stream instead of being treated as unknown; the session overlay is reused on replacement `thread/start` so package MCP tools are not dropped. Live turns and switching passed. |
| Claude Code | Public Agent SDK, pinned optional dependency 0.3.263; native CLI 2.1.280 detected at startup. [TypeScript SDK](https://code.claude.com/docs/en/agent-sdk/typescript), [sessions](https://code.claude.com/docs/en/agent-sdk/sessions) | SDK query, documented custom spawn hook, native auth/model catalog, text and tool outcomes, permission bridge and native MCP. Text and thinking stream from partial messages. Usage is reported per completed main-thread API request from the stream's `message_start`/`message_delta` counters while the turn runs; the result's cumulative `modelUsage` adds only the remainder those samples missed (side models such as the title model, unstreamed requests) plus the turn's cost, marked `aggregate` so it never stands in for context occupancy. Text the CLI writes itself (`<synthetic>` model, e.g. "You've hit your session limit · resets …") is held until the result: a stop with a resume plan carries it as the stop's `error` and the timeline shows only the resume notice; any other outcome publishes it as an ordinary message. A failed turn is classified onto that same resume path: a provider at capacity (the SDK's `overloaded` error, "API Error: 529 Overloaded …") resumes on the capacity ladder instead of surfacing as an answer, a dropped model connection gets a few bounded `request` retries, and a stale shared OAuth refresh lock waits a minute. `getContextUsage` (local `summary` detail) supplies native occupancy and the window limit, at most every 10 s during a turn and always at its result; `AskUserQuestion` is not a permission: `canUseTool` turns it into a Polyth `question/asked` (option labels are the answer values, write-in allowed), the call waits for the reply, and the answers return as the tool's `updatedInput.answers` (question text → answer, multi-select comma-separated); a dismissal or interrupt denies it, so Auto-Approve/Full access can never approve it empty. Manual compaction (built-in `/compact`, the Compact controls) is Claude Code's own: `compactOperation` sends `/compact` into the live SDK session, is confirmed when the CLI reports `status: "compacting"` (`completion: "pending"`), and ends with `compact_result` — `session/compacted` from the `compact_boundary` (its `summary` taken from the CLI's "This session is being continued…" message when the stream carries it) or `session/compaction-failed`. The CLI's summarizing request is neither a turn nor session content; its tokens are reported with the next turn's result. Automatic compaction inside a turn, and the native `/compact` when explicitly picked from the menu (a context-free raw-native-input turn admitted on its `compacting` status), are recorded the same way, one marker per boundary. Two launch deliveries depend on the CLI version, chosen from one asynchronous, cached `<executable> --version` probe per executable (the executable is resolved as the harness resolves it, so a Windows `.cmd` shim is asked through the native program it launches or quoted through `cmd.exe`): MCP servers reach the SDK only when the overlay or a remote workspace brings some, and Claude Code 2.1.326 and later keep the SDK's stdin delivery (`mcpServersDelivery: "initialize"`) with server env/headers off the command line, while an older CLI falls back to `mcpServersDelivery: "argv"` so the session starts instead of being ended; plugins always travel, and `pluginDelivery: "initialize"` (which starts the CLI with `--await-initialize`) is used only from 2.1.261, an older CLI getting `argv` (`--plugin-dir`) so it does not exit on an unknown flag. An unknown or unreadable version keeps the stdin defaults, and nothing is probed when the launch passes neither servers nor plugins. Source-inspected and fake-SDK-tested; not live-verified against a real old CLI. Generation-only continuity has no general native-resume claim, steering, subagents or fork. No source inventory shipped. Live turns and switching passed. |
| Generic ACP | Explicit protocol v1 negotiation. [ACP v1 prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) | Shared transport, lifecycle, text streaming and permission choices. Admission requires native evidence; cancellation has no acknowledgement and remains unknown until terminal evidence/release. Private `agent_thought_chunk` text proves admission but is not persisted or rendered. Native `usage_update` is normalized when an agent emits it; partial counters remain partial and agents without it retain the portable estimate. Model and thought-level controls, native commands/titles, context telemetry, session load/resume and image/audio/link delivery are used only when the connected agent advertises the corresponding capability; text files use guarded server-side projection and PDFs remain refused. There is no v2 guessing, generic source reader, cost, fork or compaction. MCP configuration is passed for supported transports; connection/invocation remains unverifiable without a profile-specific readback. The capability prompt projection is appended as its own text block that opens with a paragraph break, because some agents join adjacent text blocks. Opt-in profile hooks (`RegisteredAcpProfile`, owned by `packages/backend-acp`) cover agent-specific evidence without vendor switches in the shared runtime: a model-id codec (canonical ids, advertised native values sent back), `classifyPromptFailure` (a definite `session/prompt` error as an admitted failure with code/retry, or a refusal), `toolNameFromTitle` (title names the tool for a generic `kind`; full-list todo tools keep their list and publish task snapshots), `probeAdmission` and `settleTurn` (the agent's durable record proves admission and adds per-response usage before `turn/stopped`, bounded), `mcpServerFailure` plus `absoluteMcpCommands` (drop exactly the MCP server a definite session refusal names and retry; resolve bare stdio commands) and `remoteArgs`. A permission request that names only a tool call borrows that call's announced tool and target. Protocol tests passed. |
| Antigravity | Native Gemini stream protocol with a private per-runtime home and MCP configuration; runtime-private `PreToolUse`/`PreInvocation`/`Stop` hooks (contract re-checked against CLI 1.2.11 on 2026-09-25). | Canonical turns, model/tool events and scoped Polyth package tools, including the browser, are projected through the private MCP overlay. Native configuration evidence does not by itself prove model invocation. The adapter reads the CLI's generated per-conversation title from its annotation store (`~/.gemini/antigravity-cli/annotations/<id>.pbtxt`) and publishes it as a native title; the native transcript is never imported. Stream-json output carries no thinking text (a planner step reports only `thinking_tokens`), so the owned worker tails the conversation's `brain/<id>/.system_generated/logs/transcript.jsonl` for the current turn and forwards each `PLANNER_RESPONSE` step's `thinking` as reasoning, held until the stream reaches that step so it stays ahead of the step's tool (re-checked against gemini-3.8-flash on 2026-11-17). Stream-json input is text-only, so image/PDF/audio/link attachments are emulated: staged private copies are opened by the CLI's own `view_file`/`read_url_content`, injected before the turn's first model call. Steering is injected as a native user message before the next model call; native `ask_question` is answered through Polyth; context occupancy is derived from per-call input tokens; skills are discovered from the local `/skills` report and invoked as leading slash commands. The CLI's own automatic compaction (a native `checkpoint` step) is recorded as `session/compacted`, with the step's settled content as its `summary` (streamed checkpoint text deltas are the internal compaction prompt and stay out of history). `agy models` lists one ID per effort (`gemini-3.8-flash-high`); the catalog groups them into one model per base slug offering exactly the listed efforts as variants and launches it as `--model <base> --effort <variant>`, while a legacy suffixed ID keeps its single effort and a conflicting `--effort` is refused before launch. No headless fork, compaction trigger or cost figure exists, so those stay unsupported. |
| Command Code | Official headless AgentEvent stream and transient Mod API. | Polyth package tools are registered with `addTool` and use a private FD relay. Per-request input counts and the current native `status.context_window` provide derived occupancy plus a catalog denominator. Both read-only and mutating tools reach Polyth's scoped permission engine; the bearer token never enters Command Code's environment or generated Mod. |
| Cursor | `agent acp --trust`. [Official ACP interface](https://cursor.com/docs/cli/acp) | Thin shared-ACP profile. From 2026.12.15 the ACP server answers `session/new` in a folder never trusted interactively with `-32600 Workspace Trust Required`; `--trust` (not `--force`/`--yolo`, which also skip tool approvals) trusts the launch folder and records `~/.cursor/projects/<slug>/.workspace-trusted` (live-checked 2026-12-21 with 2026.12.15-99da7c2). Installed version 2026.09.15-d2fe57e detected; model `context=…` controls are retained as canonical window metadata. Sign-in comes from `agent status --format json` checked against the stored session's end (`exp` of the refresh token in `cursor/auth.json`, `backend-cursor/src/authStatus.ts`): the CLI says `isAuthenticated: true` while tokens are on disk even after Cursor stopped accepting them, so an ended session is `authenticated: false` (Settings asks to sign in) and a report without `userInfo` before that end is `unknown`. Manual selection only, excluded from Auto. Native ACP v1 handshake and owned shutdown passed; no paid ACP turn was run. |
| fx | `fx acp`. [Official ACP interface](https://fx.sh/docs/using-fx/acp) | Thin shared-ACP profile and native sign-in hint. Not installed in the verification environment; no live execution claim. Authentication unknown; excluded from Auto. |
| Grok Build | `grok agent stdio` through the shared ACP v1 adapter. [xAI announcement](https://x.ai/news/grok-build-cli) | Shipped as an explicit ACP profile, off by default (In progress). It receives the same session-scoped MCP overlay as other ACP harnesses. Live-checked 2026-11-09 with 1.0.77 on aarch64: signed out, `initialize` lists auth method `grok.com` and `session/new` answers `-32000 Authentication required`, which discovery maps to `auth-required`; vendor `_x.ai/*` notifications (one carries every configured MCP server with its env values) are dropped by the adapter and never persisted. 1.0.30 crashes with `SIGILL` on that CPU. Unified 2.x builds (`grok 2.0.21 (…, public 1.0.112) [unified]`, channel recorded in `$GROK_HOME/channel-switch.json`) sign in on Cursor's backend as `cursor::session` in the same `auth.json` and no longer renew a 1.x xAI login; Usage reads that login's plan through Cursor's `DashboardService` ([usage README](../../packages/usage/README.md)). A signed-in turn and native tool invocation still lack live evidence. |
| DeepSeek | `dsh --profile acp --patch <overlay>` (`@deepseek-ai/dsh`, DeepSeek Harness) through the shared ACP v1 adapter. [Repository](https://github.com/deepseek-ai/deepseek-harness) | Verified against dsh 0.2.0-rc.2 with a real executable and a local fake of the DeepSeek Messages endpoint (`packages/backend-deepseek/test/dsh.integration.test.ts`); no paid DeepSeek turn was run. The model select's opaque route values (`["deepseek-official","deepseek-v4-pro"]`) are shown and persisted as plain DeepSeek ids through the profile's model-id codec; `reasoning_effort` (`off`/`low`/`high`/`max`) is the thought level. dsh's ACP wire carries committed messages only (no deltas), so a long first response is silent there: admission is proven from dsh's own session log, which records the prompt's turn at once. Per-response `usage/recorded` (exact non-cached input, output and cache counters) and the turn's failure classification come from that log and from dsh's `turn failed: <reason>` errors (`auth-expired`, `rate-limited`/`overloaded` with resume, `quota-exhausted`, `model-unavailable`); `usage_update` supplies native occupancy against the 1,000,000-token window. Tool names come from dsh's ACP `title` (its `kind` is always `other`); `todo_write` becomes a task snapshot; sandbox escalations reach Polyth as permission requests named by tool and command. dsh refuses a whole `session/new` when one MCP server is unusable, so stdio commands are resolved to absolute paths before launch and a server dsh names as failed is left out (recorded `failed`) and the session is created without it. Native transcripts (`$DSH_HOME/sessions/**/session.v4.jsonl[.zstd]`, read with a Zstandard frame walker; Node ≥ 22.15) feed Snapshot import. Limits: images are refused (dsh's ACP profile advertises none), there is no native compaction, fork or question surface over ACP, `deepseek-v4-flash` is only the profile's default route — dsh drops it from the select once another model is chosen and refuses switching back — and authentication is `unknown` until a turn runs. Manual selection only, excluded from Auto. |
| GitHub Copilot | `copilot --acp --stdio` (`@github/copilot`, public preview) through the shared ACP v1 adapter. [ACP server reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | Verified against Copilot CLI 1.0.109 on Linux aarch64 with the real executable and a local fake model provider (`COPILOT_PROVIDER_BASE_URL`); no GitHub sign-in and no paid turn was run, and the macOS and Windows builds were not run. Models come from the `model` config option, `reasoning_effort` is the thought level, and the CLI streams deltas. The prompt result carries only a turn total with cache reads folded into the input, so per-response `usage/recorded` is read from the CLI's `session-state/<id>/events.jsonl` (`session.usage_record`, cache reads taken out of the input); `usage_update` supplies native occupancy. The CLI reports its own failures as an `Error: …` message chunk without a `messageId` and then answers `end_turn`; the profile's notice hook turns that into a failed turn with a classified cause (`auth-expired`, `rate-limited`/`overloaded` with resume, `quota-exhausted`, `model-unavailable`, `context-full`) and hides its `Info: …` lines. `--excluded-tools` removes its agent tools; `--no-auto-update` leaves updates to Settings. Its ACP server refuses stdio MCP servers on `session/new` (`Rejecting non-http/sse MCP server … from client`), so the profile's `launchStdioMcp` hook writes the person's own stdio servers to an owner-only file under the Space's `runtime/copilot/` storage and starts the process with `--additional-mcp-config=@<file>`. Polyth's agent tools skip that file: the profile sets `agentToolsOverHttp`, the ACP provisioner reports `agentToolsTransport: "http"`, and capability provisioning hands every `session/new`/`session/load` the loopback `/internal/agent-tools/mcp` endpoint with a bearer header (verified on 1.0.115: they reach the model as `polyth-agent-tools-<tool>`). `--excluded-tools` also removes `session_store_sql`, whose native session store holds no canonical chat history. A permission request of kind `other` is named by the announced tool. Signed out, `session/new` answers `-32000 Authentication required`, which discovery maps to `auth-required`. Resume uses `session/load`. Details: `packages/backend-copilot/README.md`. |
| Hermes Agent | `hermes acp` (Nous Research's `hermes-agent`, installed by its own script) through the shared ACP v1 adapter. [Repository](https://github.com/NousResearch/hermes-agent) | Rig-verified against a source install of tag v1.0.0 (Linux aarch64, local OpenAI-compatible SSE mock, no credentials, no paid turn) and source-inspected against `b862815`. `hermes acp` is a viewer: `HermesACPAgent.__new__` returns `GatewayACPAgent` (`acp_adapter/server.py:287-292`), so every launch goes through the shared `prepareLaunch` hook into a private HERMES_HOME overlay (`packages/backend-hermes/src/overlay.ts`) instead of attaching to the gateway daemon the person's own TUI/CLI shares — on the rig that daemon kept running a turn, its queued tool and a model request after the viewer was SIGKILLed. The overlay links `SOUL.md`, `skills`, `memories`, `hooks`, `plugins`, `auth.json`, `.env`, `config.yaml` and `installs` (never reading or copying the two credential files, which write through the link); the managed tool store `tools` is not linked but named through `HERMES_RUNTIME_DIR` (resolved real path), because a launch that counts as the owner republishes the checkout's shared `hermes`/`hermes-acp` launchers with `<HERMES_HOME>/tools/…/python3` taken literally, and once the launch folder is gone every `hermes` exits 127 (seen live 2026-12-16; repaired by republishing from the real home, after which repeated launches left the launchers byte-identical, live-verified 2026-12-18 on v1.0.4); since v1.0.3 a home whose `installs/<key>` is not the checkout owner's rebuilds its own dependency environment on first launch (`hermes_cli/venv_sync.py:648-680`, ~20 s and ~500 MB, longer than the 20 s `initialize` limit, so model discovery timed out), while a linked one resolves to the owner's and is treated as the owner (`pm/environments.py:104`, live-verified on v1.0.3: `initialize` 24 s → 5 s). It copies `models_dev_cache.json`, and keeps `cron/`, `kanban*`, `pairing/`, `platforms/`, `state.db*`, `sessions/`, `logs/` and `gateway.*` private. It sets `HERMES_HOME`, `HERMES_MANAGED_DIR` and `HERMES_GATEWAY_LOCK_DIR`, keeping `HOME` and `XDG_RUNTIME_DIR`. Overrides ride Hermes' managed config layer (`hermes_cli/managed_scope.py:132-180`, deep-merged over the linked person's config): `agent.disabled_toolsets` = the person's list ∪ `delegation`, `approvals.timeout: 86400` (Hermes' own 300 s auto-deny would otherwise beat Polyth's approval wait), `updates.check: false`, `telemetry.shared_metrics` off, `cron.catch_up_missed: false`, `kanban` dispatch off, `gateway.multiplex_profiles: false`; a config shape the union reader cannot vouch for keeps `agent` untouched and logs the degraded delegation state. Models come from `SessionModelState.available_models` in the session response and `session/set_model` takes `provider/model`; text streams as deltas and the curl-forwarded answer reached the client on the rig. The prompt result's `usage` becomes one aggregate `usage/recorded`, `usage_update` supplies occupancy. Client MCP servers are taken on `session/new`, but the gateway renames each to `editor_<name>_<sha8>` (`gateway/session_local_mcp.py:107-114`) and defers every `mcp-*` tool behind `tool_search` (`tools/deferral.py:452-468`), so tools surface only as `mcp__editor_<name>_<sha8>__<tool>` after a search; the streamable-HTTP transport registered nothing on the rig. Release runs `hermes gateway stop --yes` in the launch env (best effort; on Linux the systemd scope already ends the daemon, on macOS the setsid'd daemon escapes the process group so the stop is what ends it) and the overlay directory is removed with the launch. Sign-in is read from `initialize.authMethods`: a configured home answered its provider plus `hermes-setup`, a credential-less one only `hermes-setup`. On the anonymous Nous free tier `initialize` resolves the provider by minting a token, and the account service may answer with a browser challenge (`hermes_cli/anon_challenge.py`): Hermes prints the portal URL on stderr and waits up to 120 s (the ticket lives about a minute and only while a Hermes process polls it). Model discovery recognises only that exact link (`hermesBrowserCheck`: `https://portal.nousresearch.com/challenge?code=…`, the notice built from the parsed URL, never the line) through `AcpProfile.launchNotice`, answers at once with a degraded state whose `link` the composer banner offers as a button, and keeps that launch alive for 125 s instead of the 30 s budget; a Reconnect meanwhile shows the same link rather than starting a second Hermes, and once the check is passed the launch's catalog lands in the discovery cache, so the next Reconnect lists the models (unit-tested, not live-verified). Signing in (`hermes auth upgrade`, `hermes setup`) avoids the check. Live on v1.0.4 (2026-12-18): `initialize` ~4 s, a cold `session/new` ~12 s (the private gateway starts), then ~1.5–2 s per `session/set_config_option`; across 18 models the per-model thought-level probe outlasts the 30 s discovery budget, which therefore only cuts the probe short and keeps the catalog (`packages/backend-acp/src/discovery.ts`). A model switch may first ask the person to confirm it (`hermes_cli/model_selection_guards.py`: cost, data policy, and *Large Context Switch Warning* once the session's context reaches `model.switch_context_confirm_tokens`); Hermes then holds `session/set_config_option` open behind a `request_permission` (`acp_adapter/gateway_server.py:541-564`). The server admits a turn under the same per-session lock that ingests runtime events, so the ACP adapter applies a turn's model selection inside the admission with no fixed timeout: the agent's request admits the turn and the card can be answered; a declined switch ends the turn with an error (before 2026-12-18 the card waited behind the 20 s request timeout, which failed the turn, and only then switched the model). With no Anthropic key in its environment or `auth.json`, Hermes borrows the Claude Code login from `~/.claude/.credentials.json` (`agent/anthropic_credentials.py`, `auth.adopt_external_logins`, default true, `agent/credential_sources.py:32-48`), so its Anthropic models appear in Polyth and run on the person's Claude subscription; the two programs then share one rotating refresh-token family (live-observed 2026-12-18). Messaging bots are kept out even though the viewer's auto-start passes `idle_exit` without `sessions_only` (`hermes_cli/gateway_client.py:345-390`): the managed layer sets `platforms.<id>.enabled: false` for every `Platform` enum id except `local` (`gateway/config.py:247-266`), which sets `_enabled_explicit` (`gateway/config_loader.py:167-172`) so the env pass will not enable a platform from a token in the linked `.env` (`gateway/config_env.py:99-118`); measured on the rig with fake Telegram/Discord tokens, `load_gateway_config()` reported both `True` without the block and `False` with it, and a live launch logged `No messaging platforms enabled` with nothing connecting out. The launch's private, empty `cron/` and `kanban*` give the cron ticker no jobs (`cron.catch_up_missed: false`, `kanban.dispatch_in_gateway: false`). Remaining limits: a platform registered by a plugin at runtime is not in the generated list, and Hermes has no global no-adapters switch; no native import, utility model, compaction or fork. |
| Mistral Vibe | `vibe-acp` (PyPI `mistral-vibe`, installed with uv or Homebrew) through the shared ACP v1 adapter. [Repository](https://github.com/mistralai/mistral-vibe) | Verified against Vibe 3.1.5 on Linux aarch64 with the real executable and a local fake OpenAI-compatible chat-completions provider declared through `VIBE_PROVIDERS`/`VIBE_MODELS` (`packages/backend-vibe/test/vibe.integration.test.ts`, opt-in with `POLYTH_TEST_VIBE_BIN`); no Mistral key and no paid turn was used, and macOS and Windows were not run. `vibe-acp` takes no flags, so Polyth's settings travel as `VIBE_*` environment variables (`packages/backend-vibe/src/launchEnv.ts`): subagents, background processes, `cron` and the goal tools off, default approval policy `ask` (so every tool Vibe does not itself consider safe reaches Polyth's approval policy), no commit signature, no update checks, no title request. Vibe's `session_info_update` title is the raw first prompt (Polyth's context blocks included), so the profile sets `nativeTitles: false`: the adapter ignores it, reports `title: "unsupported"` and Polyth names the chat. Models are the `model` config option (Vibe's aliases), and the thinking select arrives with category `thinking`, which the shared adapter reads as the thought level. Text streams as deltas; the prompt is echoed as `user_message_chunk` before the first model request, which proves admission, and `_session/retrying` notifications (Vibe retries 429/5xx for about five minutes) keep the turn alive. Usage exists only as running session totals (prompt answer `usage` and `usage_update._meta`), so each turn records one aggregate `usage/recorded`: the answer minus the totals seen at the prompt echo. MCP servers (stdio; Vibe also takes streamable HTTP but advertises no `mcpCapabilities.http`, so the adapter sends none, and refuses SSE) are reachable only through Vibe's `run_typescript` code mode as `tools.mcp_<server>.<tool>`; each call is still announced and approved on its own, and `_meta.tool_name` is reported as `mcp__<server>__<tool>`. Provider errors are JSON-RPC errors (`-32000` no key, `-31002` key refused, `-31001` rate limit, `-32603` HTTP text). Vibe holds a session's lease in one process at a time. Local only: an SSH launch would not carry the `VIBE_*` settings. |
| Pi | Native `pi --mode rpc` plus the documented CLI extension API. [Official RPC docs](https://pi.dev/docs/latest/rpc) | Native RPC sessions, streaming, models, images, commands, exact resume and `get_session_stats` context occupancy are implemented. Each final assistant `message_end` carries that one LLM call's provider-reported `usage`; it is recorded as additive per-turn usage (input/output/cache counters, with Pi's `reasoning` left out because it is already inside `output`) and its catalog-priced `cost.total` as a derived cost. Cumulative streaming `message_update.usage` is not recorded. Pi carries image blocks only, so a text file is declared `emulated` and delivered by Polyth's guarded server-side prompt projection; binary/PDF/audio attachments stay refused. Polyth package tools are registered by a private `--extension`; a supervising FD relay keeps the scoped bearer outside Pi's environment and generated extension. Extension discovery and individual invocation publish separate evidence. Polyth's instructions, skills and context (the prompt projection) are written to a content-named file in the Space (`packages/backend-pi/prompt-addenda/<sha256>.md`) and passed with `--append-system-prompt` when a local session runtime starts, followed by the person's own `APPEND_SYSTEM.md` (trusted project's, else the agent directory's), which Pi stops discovering once the flag is given. Pi places that text in its `addendum` section, after its base prompt and before project context files, skills and `cwd`, so every chat with the same instructions shares a byte-identical request head the provider's prompt cache can serve. While the staged projection is still the launched text the prompt goes as written; a revision staged after launch (and every remote or launch-without-file case) is appended once, to the next prompt, and again only after Pi reports `compaction_end`. A generated extension shares OpenCode's cache route between such chats (see *Prompt projection delivery and the provider's prompt cache*). Pi does not derive a title natively, so the adapter runs a bounded tool-free throwaway process for the first prompt and writes the result with `set_session_name`; a native name already stored in the session file is surfaced on resume. The throwaway process keeps extension discovery enabled, because a model provider can be supplied by an installed extension and `--no-extensions` would make `--provider` reject the session's own model. |
| OMP / oh-my-pi | `omp acp` through the shared ACP v1 adapter. [Repository](https://github.com/can1357/oh-my-pi) | Shipped as an explicit ACP profile rather than assuming Pi RPC compatibility. It receives the shared session-scoped MCP overlay; authentication and native tool invocation still require profile-specific live evidence. |

### Portable context occupancy

Context statistics use one provider-neutral order of evidence on every harness:

1. a generation-scoped native `context/updated` sample (for example Codex, Claude,
   Pi, or an ACP v1 `usage_update`);
2. the selected model's native catalog limit, including provider controls such as
   Cursor's `context=…` setting and Command Code's `status.context_window`;
3. a bounded public [models.dev](https://models.dev) lookup when the harness
   catalog omits the denominator; an exact provider/model match, a conservative
   family match (a trailing effort suffix, Claude's version aliases and its
   `-thinking` mode ids such as Antigravity's `claude-opus-4-6-thinking`), or
   one non-conflicting context value is required, and native
   metadata always wins. Opaque runtime-local ids such as `auto` or `default`
   cannot borrow a public provider's same-named row without provider/family evidence;
4. the latest token sample or a clearly marked estimate of canonical visible
   messages when no native occupancy exists.

The models package owns the public metadata lookup with a 24-hour memory cache,
an 8 MiB response cap, a five-second request/body timeout and failure backoff.
Expired public limits are omitted on refresh failure until a successful retry;
native limits remain available. The runtime catalog caches native rows and asks
the context owner to check freshness on each read. Its server copy otherwise
lives until an invalidation; a caller that must act on the current list
(`agent.models`) passes `maxAgeMs`, and an older copy, or one left incomplete by
a degraded or still-revalidating harness, is re-read through the harness
registry first, whose own TTLs still apply. The re-read refreshes the shared
copy, and one that finds no models keeps the last good list. The catalog also heals
itself: a turn stopped with `model-unavailable`, a send refused with
`invalid-model` (preflight or adapter), or a small-model `invalid-model`
failure drops the cached lists and forces one native rediscovery of that
harness (in the failing project and the catalog authority), at most once per
harness per minute; the web client drops its day-long persisted catalog on the
same live signals. It sends no
credentials and never replaces a catalog row, provider identity or model limit
reported by the harness. ACP agents may omit `usage_update`; that remains an
honest per-agent capability difference, not a reason to erase the partial token
count. The UI shows `~N tokens` when only an estimate exists. Counts without a
denominator remain counts; a fraction without counts remains a percentage;
a denominator alone never becomes a zero-token sample. Native and derived counts
stay distinct from the portable estimate. Starting a turn without a real usage
sample leaves the visible-message estimate active; a reported zero remains a real
sample, and same-model/same-harness turn starts preserve the previous sample.
A model or harness change at turn start clears previous usage and rejects occupancy
older than that boundary. Usage and occupancy are filtered independently against
their own identities: a stale source cannot erase the other source's valid sample.
A pending model selection qualifies occupancy with the current canonical model
until the new turn starts; it never infers occupancy identity from usage.
Canonical compaction and runtime-epoch replacement also invalidate estimates of
earlier visible messages without deleting the transcript. Until fresh telemetry arrives, only text after
that boundary contributes to the estimate; hidden compacted summaries are unknown.

Catalogs merge harness/provider/model-qualified native rows before public
enrichment. An agreed native denominator wins over missing duplicates. Conflicting
limits carry the serializable `ModelDescriptor.contextStatus: "conflict"` marker
and omit `context`; parsing, catalog merging and cache round trips preserve the
refusal, so later enrichment cannot guess a replacement. The browser-safe
`@polyth/contracts/model-context` helper owns this merge rule and capacity lookup.
Capacity lookup requires the exact provider/model and current harness, falling
back only to unqualified legacy rows when that harness has no row. Display-name
fallbacks may cross harnesses; denominators cannot. An absent conflict marker
preserves existing missing/known metadata behavior for older catalogs.

The Usage dashboard and scoped session widget share the context projection in
`packages/usage/widgets/contextUsage.ts`, independently of historical analytics
totals. The composer's dimmed last-known value is retained only within the same
session, model, harness, catalog capacity and canonical reset boundary; a model
switch, compaction or expired denominator cannot revive an old percentage.
Desktop and mobile activity details share `sessionMetrics.contextUsageLabel`:
partial counts remain visible with an unknown limit, fraction-only telemetry
never invents a token count, and estimated counts retain the `~` mark.

The composer has one model trigger. Its picker hosts the harness choices as tabs above the model catalog. The picker renders a harness tab only when the user enabled it and it is actually usable here (installed, healthy and authorized); a disabled, unauthenticated or setup-incomplete harness is not rendered at all, even when it is the session's resolved route or the pinned target. Such a session keeps its recovery path: no tab is active, a generic status (which does not name the hidden harness) points to choosing another tab or Harness Settings, and the server-side switch algorithm and Settings are unchanged. Roster metadata is process-free but says nothing about readiness, so an enabled entry with no availability snapshot yet stays hidden until its probe answers: the picker never flashes harnesses that are not installed or set up and then drops them. An open after the shared caches were emptied (daily refresh, a Settings change, a stale-catalog signal, a harness package change) or after a reload filters by the last availability rows that account/Space/project received in this browser, from any reader including the shell's catalog warm (`peekLastKnownHarnessSnapshots`, kept for seven days outside the invalidated cache family; `useHarnesses`, `packages/harness-runtime/widgets/harnessData.ts`), so it paints the last known usable tabs at once and revalidates behind them. Those rows never revive a harness the current roster no longer lists, and the switch boundary re-verifies readiness. A project this browser has never read paints the latest rows a local project in the same account and Space received, because harness policy is per Space and availability is per host; its own first answer replaces them. A remote project's rows never stand in for another project, another Space never lends its rows, and only a Space this browser has never read anything in waits for its first probe. The browser cannot tell a new remote project from a local one before that probe, so a new remote project briefly shows the Space's local rows until its own answer arrives. Unless low-resource mode is active, the Models web package starts bounded read-only catalog discovery for every enabled harness during a cold shell bootstrap. Successful roster, availability and catalog metadata is persisted per account/Space/project for 24 hours, and the legacy aggregate models/agents store used by non-picker surfaces is persisted on the same boundary. Presentation metadata with an `unknown` native-auth state is safe to paint from that cache; execution readiness is rechecked at the switch boundary. Reloading the page is therefore not itself a discovery event: fresh persisted metadata hydrates synchronously with zero catalog HTTP requests. A successful complete warm records its own expiry, so a long-lived page refreshes from that timestamp rather than restarting a 24-hour clock on every F5; explicit Harness Settings refresh/configuration changes invalidate the same cache family. Installing or removing a harness package invalidates it too: the set of harness-owning packages is recorded beside the metadata, and stored metadata carrying a different set — or none at all — is dropped at load, before the shell paints from it. A harness added while a client was away therefore appears on that client's next load instead of after the 24-hour expiry. The context-free bootstrap request is server-scoped and aliases successful results only into the context returned by its snapshot (the authoritative server snapshot remains cwd-scoped); a restored context fills only genuinely missing entries. Failed discovery flights are evicted rather than freezing a transient error until reload. A route's own harness row that cannot send (`setup-required`, `auth-required`) is never repainted from that cache: one discovery during a cold start or engine update otherwise kept "Configure an OpenCode provider" on screen while the server already answered ready. A reload asks the server again, a draft route holding no usable model asks for a verifying (native) read on mount, and the composer's Reconnect (`recheckRuntimeCatalogs`) makes every mounted route ask now, past its freshness window and ask cooldown, because a successful setup answer is not a failed request that `retryUnavailableRuntimeCatalogs` would repeat. A live session catalog that answers empty is evicted too: it never hides the last known warm list on a later mount, and a transient runtime-empty answer gets four bounded retries (1.2/3/7/15 s) before only the normal Reconnect/foreground/online signals remain. An authoritative account-hidden empty (`code: "models-hidden"`) is neither retried nor replaced with stale rows and routes to Harness Settings instead of Reconnect (`packages/models/widgets/runtimeCatalog.ts`, `packages/models/src/serverEntry.ts`). Changing a tab is therefore a browser-local next-turn choice that normally paints the already-warm model list synchronously; it never publishes a switch or submits a prompt. A catalog probe may open a temporary provider metadata connection, but it does not bind a canonical execution leg. OpenCode first discovers against the requested project/cwd; if and only if that local project authority is fenced by an outcome-unknown release, it may read host-global providers from the separately keyed local configuration authority. That fallback cannot create a canonical session, release the fence, start a turn, or stand in for a remote host. The submitted message carries that route intent; only then does the server run the safe switch algorithm above, create or replace the execution runtime, and publish its transition and timeline evidence. Roster metadata supplies the tabs' labels, logos and order; availability decides which of them are shown. While at most three harnesses are shown, each tab names its harness beside the logo; a more crowded strip shows logos only, with the name as a tooltip and accessible label. The picker surface hugs its catalog up to its cap, but opens tall enough for the largest last-known catalog its tabs can switch to, counted as that catalog would show after the switch (favorites, recents, provider headings, and only the providers that open expanded), and while open never shrinks below the tallest height it reached, so switching harness, search or collapsing a group changes only the list's overflow. That reserved height never exceeds the CSS cap (`min(560px, 72vh)`, phone `52%` of the visual viewport): the popover's inline `max-height` is only the free room beside the trigger, so `ModelPicker` reads the cap itself. Post-submit transition controls remain available for recovery and escalation, while the separate idle harness trigger is gone. On phones the same sheet also owns role, thinking, and profile controls.

The model catalog under those tabs is painted from stored copies and checked against the server when someone looks at it (`packages/models/widgets/runtimeCatalog.ts`). Storage decides what may be painted without a request (page memory, and a day in `localStorage`); a separate age, `checkedAt`, decides when a painted list is asked again, so a catalog changed outside the page (a provider added or removed in the harness's own configuration, a CLI update) does not stay on screen for the cache's life while Harness Settings already shows the new one. The rules:

- **A last-known answer is never kept as the answer.** The registry answers a detail read at once with the catalog it discovered last (`stale: true`) and re-discovers behind it. The client paints that copy and joins the discovery with one `verify=1` read, which waits for the native answer and starts no second probe; a harness that stays degraded is asked once per minute at most. Only an answer the server gave directly carries `checkedAt`; the last-known copy and rows restored from storage have no known age.
- **One harness's detail answer serves every surface.** Whatever read receives it (Harness Settings' verifying read, a picker's own question) stores it under every preview scope of that project (`adoptHarnessCatalog`) and re-renders mounted pickers only when the content differs. Settings and the picker therefore cannot disagree in one browser, and neither empties the other's caches. A replaced catalog also drops the answers that harness's open chats were given earlier; only chats still on screen ask again.
- **Opening the picker asks again** about its own route once the list is 5 minutes old (the registry's trust window for one native discovery, so the harness is probed at most once per window however many clients ask; only a successful answer opens that window: a discovery that failed, whether it threw or returned `degraded`/`offline` such as an ACP timeout, is asked again on the next detail read), and about each other harness it lists once that one is 30 minutes old, one at a time. A mounted route also asks by itself, on mount and on return to the foreground, after 60 minutes. Navigation and reloads inside those windows start no request. The stored list stays on screen meanwhile.
- **A live chat** is asked through `/api/runtime-catalog` by the same rules, one request per route however many surfaces show it.

On the server, the registry announces a discovery that lists something else than the previous one known for the same context (`onCatalogChange`; a first discovery is not a change), and the server drops its model aggregate (`/api/models`, kept without a lifetime) so lists built from the earlier catalog are rebuilt. The account's Providers & Models visibility filter applies only to OpenCode rows of that aggregate: its provider/model keys (such as `openrouter` or `anthropic/<id>`) are shared with other harnesses' catalogs, which keep their own authoritative lists. In the browser, a route's scoped stored catalog paints before the legacy aggregate, which is only a last-resort fallback for a route with no scoped metadata. There is no push to clients: a client learns of a change at its next question, which the rules above bound.

For a new conversation, the composer owns the harness tab and execution draft as one transition: it marks the chosen harness immediately and clears any model, agent, profile, or thinking choice owned by the previous harness before target catalog discovery completes.

With nothing chosen for it, a switched route — a tab chosen for a new conversation, or a harness staged for an open chat's next message — then runs the model last chosen in that harness, ahead of any project or global default. Each harness's last explicit pick in the composer or the Timeline route-recovery picker is remembered in the account-synced `core.last-harness-models` preference (`packages/models/widgets/lastHarnessModels.ts`, one `[providerID, modelID, name?]` tuple per harness so a concurrent edit is merged whole). Account-wide recents do not count: every picker writes them, including utility and settings pickers. A harness with no remembered pick, or whose pick the account hid or the catalog no longer lists, uses the ordinary chain (default, favorite, recent, first shown), which also stays unchanged for a route nobody switched. The choice is derived when the target catalog renders (`routeSwitchedByPerson`, `routeDefaultModel` and `lastChosenHarnessModel` in `apps/web/src/composer/discovery.ts`), never staged on the tab click, so once the catalog answers the chip, the checked row, the keyboard-active row, the effort control and the send all name the same model; for an open chat the submit carries it as the target leg's launch. While it is still loading, the chip shows the remembered name as a display-only pending label; a send in that moment commits no model, as with the earlier route anchor. Switching an open chat back to its own harness shows the chat's current model. That restored route also owns its effort: with no pending composer choice, the effort control and the next send take the `variant` recorded on the chat's own `ModelRef`; the account-synced per-model `thinkingPrefs` applies only to a newly chosen model or a new conversation, so reopening an old chat never inherits the last effort picked for the same model elsewhere. A server-side pending transition to another harness that nothing staged in this composer (requested by another client or an agent, or one whose submit already went out) launches with its recorded `launch` intent, or with the target harness's own default when it has none. A message sent meanwhile carries no model (`nextTurnModelRef`), so it runs on whatever that switch launches, and waits in the queue while the switch is still pending. The chip therefore shows that recorded model when there is one, and never the memory (`composerChipModel`). A transition that keeps the harness (a runtime restart, a rewind or compaction leg, a stale-history reset) is not a route change (`routeMovingTransition`): the chip and the send keep the chat's model. Retargeting a pending switch from a tab posts only the harness, so the target starts on its own default unless a later send from this composer restates the launch; the tab is staged here as well, so the chip names the model that send would carry.

Settings provide enabled/priority preferences, explicit detection refresh, official setup links, available verified install/sign-in commands and diagnostics. Commands are shown for explicit confirmation and then run in the existing terminal UI through the server-owned setup terminal (see [Harness setup and sign-in UX](#harness-setup-and-sign-in-ux)). Detection also refreshes while returning from an explicit install/sign-in terminal flow; ordinary window focus does not bypass the daily metadata cache (a mounted model catalog older than an hour is the one exception, see the picker rules above). Missing or broken optional providers do not stop server boot. Cursor/fx remain deliberately outside Auto (Cursor reports its sign-in; fx does not).

## Polyth tools in the agent's shell

Polyth's agent tools reach a harness as an MCP server, and in a local chat also as the `polyth-tools` shell command under the same session grant ([CLI doc](../dev/cli.md#polyth-tools-agent-tools-from-the-shell)). The runtime pool's `beforeCreate` returns the chat's `launchEnv` from capability provisioning, the pool adds it to the context `createRuntime` gets, and each local launch applies it with `withLaunchEnv`: ACP (every ACP profile), Codex, Claude Code, Pi, Command Code and Antigravity. The same `launchEnv` names the server's own Chromium in `POLYTH_CHROMIUM_PATH`, except in a person's sandbox. A remote leg and OpenCode's shared project process do not get it. A new launch site must apply it too, or the chat's shell silently lacks the tools.

## Project-owned MCP installations

Polyth owns MCP desired state in each Space's storage. `server/src/mcp.ts` is
the configuration owner; the `harness-runtime` package owns Settings → MCP and
the portable `polyth_mcp` tool. The browser-safe installation, inspection and
service contracts are exported from `@polyth/contracts/capability-installations`.
No provider configuration file becomes the product authority. A harness's own
MCP section (OpenCode's, in Harnesses) only lists the servers it gets and leads
to Settings → MCP; it edits nothing.

Settings defaults to the current project and uses the shared searchable
`ProjectPicker`, restricted to that Space's projects. The choice is local to MCP
settings and does not navigate the workspace. Space membership is resolved before
requests are issued; an unresolved or ambiguous project registry cannot choose a
project from another Space. Each scope/project visit has its own generation, so
leaving and returning cannot revive old responses or removal confirmations.
Project installations are independent. Space installations
are inherited defaults; a project entry with the same name overrides the Space
entry. Disabling or customizing an inherited server creates an explicit project
override and retains its credentials internally. Removing that override restores
the inherited entry, when one exists. The page offers **This project** and
**All projects** (Space installations, shared by every project in that Space;
there is no cross-Space scope). The project view lists its own servers apart
from the shared ones, reads the shared list alongside the effective project list
to mark a project entry that stands in for a shared one ("Own copy"), turns a
shared server off through the override endpoint, and opens "Change for this
project" straight in the editor of the new copy. Space and project edits use
revisions; foreign-Space project or installation IDs fail without revealing
their existence.

Every server has an owner ([Spaces §14.6](spaces-and-tenancy.md#146-stage-5--remaining-stores-implemented)).
Shared and project servers belong to the Space: only Space admins add, edit,
remove, check, sign in to or override them; other members see them with
arguments, URL paths/queries and secret values withheld (`redacted`,
`canManage: false`). The **Only me** scope (`/api/mcp/personal/servers`) holds
the signed-in person's own servers, which nobody else sees and which attach only
to that person's private chats. `GET /api/mcp/access` tells the page which scopes it may write;
a server without that route is treated as the pre-ownership contract.

Installation accepts an HTTP URL, an executable with a JSON argument array, or
a JSON import using `mcpServers`, Codex `mcp_servers`, or OpenCode `mcp` /
`mcp.servers`. Import previews display credential keys, never values. Imports of
1–64 servers validate every entry and name conflict before one durable write;
a malformed entry cannot produce a partial installation. Installation does not
execute a command or download dependencies. A later tool check or native launch
can run the configured package runner. Credential values are write-only in API
responses, omitted from previews and portable server lists, and redacted from
inspection and portable call results. `polyth-agent-tools` is reserved for the
scoped Polyth package bridge.

`GET /api/mcp/servers/:id/tools` reads cached inspection without executing a
server. `POST /api/mcp/servers/:id/probe` initializes/discovers the actual MCP
server and lists bounded, paginated tool schemas; it never invokes a tool. Cache
entries are keyed by project and configuration revision, including for inherited
servers. An edit invalidates the cache and an in-flight stale result cannot
overwrite it. Reading a list or finding an executable is not connection proof.
A failed check says why in one word (`McpInspectionDto.reason`), and the page
words the state, the advice and the one helping action from it; the server's own
text and a program's last lines are details. The page checks a server by itself
after it was added, changed, turned on, signed in to or out of, never because
somebody opened the page. Harness provisioning evidence is shown apart. Native
configuration or connection evidence does not establish model-triggered
invocation.

`server/src/mcpProbe.ts` owns the bounded protocol client. It supports stdio and
Streamable HTTP, including the 2026-07-28 discovery protocol and negotiated legacy
initialization. HTTP calls use the existing pinned outbound transport, reject
credential-bearing URLs and redirects, and complete matching SSE responses
without waiting for a persistent stream to close. Legacy standalone SSE is not
implemented. Modern interactive continuations are refused;
validated `x-mcp-header` tool parameters are supported. Tool inspection currently
requires a local project. Stdio runs without a shell, forwards an explicit platform
environment allowlist plus the server's configured environment keys, and uses
Polyth's process authority and release receipts. Default total budgets are eight
seconds for inspection and sixty seconds for a portable call. A malformed
response after invocation is also an unknown outcome and never authorizes replay.
In `multi-tenant-sandboxed` deployments, probes and portable calls reject host
stdio processes; HTTP MCP access uses the public-only outbound policy.

### Signing in to MCP servers

Most public MCP services want an account, and answer a check with 401 until
somebody signed in. `server/src/mcpOauth.ts` is the OAuth client for them (MCP
authorization 2025-11-25): it finds the sign-in service from the 401 or the
well-known paths, registers Polyth there (or takes the client ID of an app the
person made, where a service allows no registration), and runs the authorization
code flow with PKCE, the `resource` parameter, refresh and revocation.
`mcpSignIn.ts` holds the attempts that wait for a browser and the access each
one leaves, with one renewal at a time, because most services replace the
refresh token with every use. Where that access is stored and who may sign in:
[Spaces §14.6](spaces-and-tenancy.md#146-stage-5--remaining-stores-implemented).

The browser comes back to `/api/mcp/oauth/callback` at the https address the
person uses Polyth at, else at the configured public address, else at this
computer's own. A browser that cannot open it (a phone cannot open the
computer's `127.0.0.1`) still ends on a page whose address can be pasted into
Settings. A service that answers a tool call with a wider scope request leaves
the access as it is and marks it, so the page offers to sign in again.

A harness never gets the service's tokens. It takes a server as an address and
fixed headers when it starts, and runs without a browser, while access ends
after minutes or hours. So a signed-in server is handed over as Polyth's
loopback relay (`mcpRelay.ts`, `/internal/mcp/<server>/<grant>`) with a bearer of
its own; the relay adds the current access on every request and renews it. A
server that still waits for a sign-in is handed over with its plain address, so
the harness reports it the way it reports any server that refuses it, and
`polyth_mcp` tells the agent to ask the person to sign in.

Tested against a local sign-in service (`packages/server/test/support/signInMcpServer.ts`);
finding and registering was also tried against real services. A whole sign-in at a
public service and a relayed call from each harness are not live-verified.

Each local harness receives `polyth_mcp` through its existing package-tool seam.
Its list/tools/inspect/call actions resolve the canonical session's project and
worktree and use the shared permission and grant lifecycle. A call discovers the
named tool, executes it once, and never retries a mutation after cancellation,
timeout or transport loss. Concurrent calls to the same installation within a
session are refused while its authority is in use. The portable tool is currently
unavailable to remote sessions. Engines with native MCP configuration additionally
receive the effective project set through their provider-owned provisioners;
Command Code and Pi can use the portable tool through their Mod/extension bridge.
ACP agents that do not advertise HTTP MCP support receive an explicit failed
native receipt for that installation and retain portable access, rather than
preventing the entire session from starting. Unattributable unsupported native
payloads still fail closed.

Disabling or deleting a managed name must survive runtime replacement and mask
an ambient entry of the same name. Codex stages explicit `enabled: false`
together with the server's own transport (`command`/`args` or `url`, never its
secrets): Codex deep-merges the overlay over its config and rejects
`thread/start` for a transport-less entry when no ambient server of that name
exists; OpenCode retains a disabled native overlay; Antigravity removes disabled names
after merging its private home configuration. They report staging before launch,
and only native absence/disabled readback can confirm negative intent where that
readback exists. User-owned provider files are not rewritten.

OpenCode 1.x receives the staged servers in its V1 form (`mcp.<name>`,
`enabled`, numeric `timeout`); a V2 launch gets V2's own `mcp.servers` form
(`openCodeV2Mcp`, `packages/backend-opencode/src/provisioner.ts`; the SSH
reverse-loopback bridge uses the same function). V2 turns a V1 numeric
`timeout` into its startup, catalog *and* execution limits, so the 30 s
startup budget used to end every tool call at 30 s, an approval card still
waiting for a person included. V2 therefore gets only `timeout.startup` and
`timeout.catalog`; execution keeps OpenCode's own limit (12 h in 2.3.0). V2
also hides an MCP server's tools behind Code Mode (`execute`/`search`) by
default. `polyth-agent-tools` is staged with `codemode: false`, so the model
sees Polyth's tools under the names its instructions use and the timeline
draws a card per call. Other MCP servers keep OpenCode's default. Known gap,
read from the 2.3.0 binary (`opencode debug config`): V2 drops an
`enabled`-only entry ("omitted enabled-only legacy MCP entry"). On V2 the
disabled mask therefore switches off only a same-named server of an existing
`OPENCODE_CONFIG_CONTENT`, not one in the person's own OpenCode files.

The deterministic cross-harness check is
`packages/backend-acp/test/hostProjectMcpHarnesses.test.ts`; protocol and isolation
checks are `packages/server/test/mcpProbe.test.ts` and
`packages/server/test/mcpManagement.test.ts`. UI
interaction checks live in `packages/harness-runtime/test/mcpPage.test.ts`.
Run them with Node's explicit `--experimental-strip-types --test` under the
[bounded verification runner](../agents/verification.md). Installed native process
checks remain opt-in and model-free; missing executables, authentication, quota
and unavailable native readback must be reported separately from deterministic
projection evidence.

## Native harness plugins

Settings → Harnesses → *harness* → **Plugins** shows the plugins a harness has
installed through **its own** plugin system (Claude Code plugins, Codex plugins,
OpenCode npm plugins, Pi packages, Antigravity plugins) and manages them in that
harness's native scope. These are not Polyth desired capabilities: Polyth reads
the native state and runs the harness's own plugin command. Every provisioner
still reports `kind: "extension"` as unsupported, and Polyth's own skills, MCP
and tool delivery are unchanged.

Contract (`@polyth/contracts/capability-installations`): a provider exposes an
optional `HarnessProvider.plugins: HarnessNativePluginManager` with a
process-free `support()`, `list()` and optional `mutate()`. Each account of a
multi-account family has its own provider, so the manager runs against that
account's native home. A provider with `plugins` sets
`HarnessSnapshot.identity.nativePlugins`, and the section's
`requires: "native-plugins"` gate shows it only there (OMP, Cursor and Grok
have no manager, so no section). Each listed plugin carries per-component
**effects** — what a Polyth session actually gets: `active`,
`hidden-by-polyth` (for example skills outside Polyth's skill allowlist, or
agents while native delegation is disabled), `emulated`, `unsupported` or
`unknown` when it has not been verified.

Routes (`packages/harness-runtime/src/nativePluginRoutes.ts`), local
remote-access only like every `/api/harnesses` route:

- `GET /api/harnesses/:id/plugins[?projectId=]` lists. Unknown harness →
  `not-found`; no manager → `unsupported`. The list carries `project`
  (`id`, `name`, `path`) only when the request named a project.
- `POST /api/harnesses/:id/plugins[?projectId=]` with
  `{ action, plugin, scope?, options?, confirm: true }` requires the instance
  owner, then refuses a `multi-tenant-sandboxed` deployment (`forbidden`; the
  GET is refused there too, because native scopes are host-wide), a remote
  project (`unsupported`), an invalid action, scope, reference or missing
  confirmation (`invalid-input`) and an action or install scope the harness
  does not declare (`unsupported`) — all before any process starts.
  References are 1–512 characters with no whitespace or control characters
  and may not start with `-`.
- Plugin routes never guess a project: without an explicit `projectId` the
  context has no project (`projectId: "__default__"`, cwd = the server user's
  home directory) — never the first project or the server's own cwd — and a
  `project`/`local` scope mutation is refused (`invalid-input`, "Choose a
  project…"). An unknown or foreign-Space `projectId` is `not-found`. The UI
  names the project (name and path) in the scope hint and the install
  confirmation, and offers no project scopes without one.
- `options` (a plain JSON object, ≤16 KB) is accepted only for `install` and
  only when `support.installOptions` is set (today OpenCode's
  `["spec", { … }]` entries); otherwise `invalid-input`/`unsupported`. Options
  are written to the harness's own config and never appear in errors,
  responses, list DTOs or logs.
- Mutations of one harness are serialized. The response is always **200**
  `NativePluginMutationResponseDto` with `outcome: confirmed | rejected |
  unknown` and the re-read list (absent when the re-read failed): a refused
  native command is a known result, not an unconfirmed mutation. The registry
  snapshot for that harness is invalidated after every attempt.

Process plumbing (`@polyth/harness-runtime/native-plugins`, Node-only):
`runNativePluginCli` spawns the argv with no shell (the Windows `.cmd`/`.bat`
shim is the only shell case, and an argument with a cmd.exe metacharacter is
refused there), stdin closed (`ignore`, so a prompting command fails at once
instead of hanging), bounded output and a timeout. On POSIX the command runs
as its own process group; on timeout, abort or output overflow — and after a
normal exit, so no background process survives — the whole group gets
SIGTERM, then SIGKILL, and the call does not return (nor release the
per-harness lock) until the group is confirmed empty (ESRCH; on Linux a group
of only zombies counts as gone). Windows uses `taskkill /T /F`. Exit 0 →
`confirmed`; a missing executable → `rejected not-installed`; a non-zero exit
→ `rejected native-command-failed` with the ANSI-stripped diagnostics tail
(≤500 characters); timeout, abort or a signal kill after start → `unknown`
with the operation id, and the message adds "It may still be running" when
release could not be confirmed (for example a `setsid` escapee still holding
the output pipes). It never retries; an unknown outcome means re-read.
Adapters pass no blanket auto-confirm flags (`-y`, `--accept-command`). The
one explicit flag is Pi's `--approve`/`--no-approve`, which only mirrors Pi's
own saved project-trust decision (`trust.json`, then `defaultProjectTrust`) so
that a list does not load project extensions to ask; Polyth never grants
trust, and an untrusted project hides its project packages and refuses
project-scoped changes.

Per-harness limits:

- **Claude**: plugins in the `managed` scope are read-only (Claude's
  enable/disable/uninstall do not accept that scope); such mutations are
  refused without starting a process.
- **Codex**: the App Server offers only install/uninstall (no enable/disable
  or update). A confirmed install can carry the list of apps still needing
  authorization in Codex; the UI shows the harness message on success.
- **Antigravity**: `agy plugin list` has no machine-readable format and its
  non-empty output has not been observed live. Only lines of a strict
  name[@marketplace] [enabled|disabled] shape become plugins; any unrecognized
  line makes every row read-only with a warning. Because `agy plugin
  uninstall` reports success for an absent name, uninstall re-reads the list
  and refuses (`not-found`/`unsupported`) a name that is not in a fully
  recognized list.
- **Pi**: with no project, relative local-path references are refused rather
  than resolved against a non-project directory.
- **OpenCode**: re-adding a spec that is already present with the same options
  is a confirmed no-op with `pendingRestart: false` ("nothing changed");
  different options replace the entry's options.

Changes apply to the next session (`applies: "next-session"`) or the next
runtime generation (`"runtime-restart"`, OpenCode's shared runtime). Polyth
does not restart runtimes for a plugin change. The UI states the risk before
an install (plugins run third-party code: hooks, npm packages, MCP servers),
shows the harness's own message with a confirmed result and asks for a restart
only when `pendingRestart` is true, shows a refusal as an error, an unknown
outcome as "not confirmed — state re-read", and the owner-only refusal as
such. While one change runs, every mutating control is disabled and only the
running action shows progress. Harnesses with `installOptions` also get an
"Options (JSON)" field and an "Import plugins" form that previews a pasted
`opencode.json`/plugin list and installs its entries one by one after one
confirmation, stopping at the first unconfirmed outcome.

Backend managers live in each backend package (`src/nativePlugins.ts`, wired
in its `serverEntry.ts`). OpenCode's manager uses the same `plugins.config`
applier as the legacy `/api/plugins/opencode` route, which remains for
compatibility; its OpenCode-only settings section was replaced by this
generic one.

Native plugin *skills* are covered by the Skills section below. Deferred: a
Polyth-managed desired plugin state, an "inherit user plugins" switch, a private pinned plugin store, splitting a plugin across harnesses,
Credential Vault resolution of secret plugin options into harness processes
(options are stored as entered, in the harness's own config) and live plugin
reload in a running Claude session.

Checks: `packages/harness-runtime/test/nativePlugins.test.ts` (runner process
groups, closed stdin, outcome mapping, serialization),
`nativePluginRoutes.test.ts` (gates, options, project scoping),
`pluginPresentation.test.ts`, `harnessPlugins.test.ts` (happy-dom render),
`pluginImport.test.ts`, plus each backend's `test/nativePlugins.test.ts` with
fake executables.

## Native harness skills

Settings → Harnesses → *harness* → **Skills** governs the skills a harness has
of its own (for Claude Code: `$CLAUDE_CONFIG_DIR|~/.claude/skills`, the
project's `.claude/skills`, and skills of plugins that are installed and
enabled in Claude). Polyth never edits those folders. The Space owns one
policy per harness — **inherit** on/off plus a **muted** name list — stored in
the backend package's Space storage (`harnesses/<harnessId>/native-skills.json`).
Off keeps the explicit allowlist of Polyth's own skills, so unrelated host
skills never enter a Space-private session. A Space with no stored choice (no
file, or a file without `inherit`) follows the harness default: Claude Code
inherits by default (`INHERIT_SKILLS_BY_DEFAULT`,
`packages/backend-claude/src/preferences.ts`), because native skills are only
offered on a local single-user deployment, where the host's skills are the
person's own. An unreadable file inherits nothing, and every update stores
`inherit` explicitly, so a Space's choice survives a later default change.
Without launch preferences the runtime itself still inherits nothing. On launches Claude
with `skills: "all"` and `settings.skillOverrides[name] = "off"` for each muted
skill; Polyth-provisioned skills are never muted by that list. Plugin skill
components report `active` instead of `hidden-by-polyth` while inheriting.

The seam is generic: `HarnessProvider.skills: HarnessNativeSkillManager`
(`@polyth/contracts/capability-installations`) sets
`HarnessSnapshot.identity.nativeSkills`, and the section's
`requires: "native-skills"` gate shows it only there. Shared discovery and the
policy file live in `@polyth/harness-runtime/native-skills` (symlink-confined
`<root>/<name>/SKILL.md` scan, front-matter description). Routes, local
remote-access only:

- `GET /api/harnesses/:id/skills[?projectId=]` lists skills with `enabled`.
- `PUT` with `{ inherit?: boolean, skill?: { name, enabled } }` requires the
  instance owner. Both refuse `multi-tenant-sandboxed` (`forbidden`).
- Native skills are offered only on a `local-trusted` deployment and a local
  project; elsewhere the list is `supported: false` with a reason, mutations
  are `unsupported`, and a stored opt-in is ignored at launch.

Changes apply to the next native session. Checks:
`packages/harness-runtime/test/nativeSkills.test.ts`, `harnessSkills.test.ts`,
`packages/backend-claude/test/promptSuggestions.test.ts`.

Every harness with skill folders declares them, because a harness's folder
layout is backend knowledge. Only Claude can honor the inherit switch and
per-skill mute, since it alone takes a launch-time allowlist. The others load
their skills by themselves, so they use
`createFolderSkillManager` (`control: "none"`): a read-only, truthful list whose
rows are `locked`, and `update` refuses. `locate(context, name)` returns the
confined folder of one skill; it never reaches a client.

| Harness | Project folders | Person's folders | Ships with it | Evidence |
| --- | --- | --- | --- | --- |
| Claude Code | `.claude/skills` | `$CLAUDE_CONFIG_DIR/skills`, enabled plugins' `skills/` | | SDK, plugin list |
| Codex | `.agents/skills` | `$CODEX_HOME/skills`, `~/.agents/skills` | `$CODEX_HOME/skills/.system` | `skills/list` on 0.166.0 |
| OpenCode | `.opencode/skill(s)`, `.claude/skills`, `.agents/skills` | `$XDG_CONFIG_HOME/opencode/skill(s)`, `~/.claude/skills`, `~/.agents/skills` | | Its docs; `OPENCODE_DISABLE_*_SKILLS` honored |
| Pi | `.pi/skills`, `.agents/skills`, once the project is trusted | `$PI_CODING_AGENT_DIR/skills`, `~/.agents/skills` | | Its trust rules |
| Antigravity | `.agents/skills`, `_agents/skills` | `~/.gemini/config/skills` | not listed | `agy -p /skills` |
| Cursor | `.cursor/skills`, `.agents/skills`, `.claude/skills`, `.codex/skills` | the same under `~` | `~/.cursor/skills-cursor` | CLI bundle |
| Grok Build | `.grok/skills`, `.claude/skills`, `.cursor/skills` | `$GROK_HOME/skills`, `~/.claude/skills`, `~/.cursor/skills` | | CLI help |
| GitHub Copilot | `.github/skills`, `.agents/skills`, `.claude/skills` | `$COPILOT_HOME/skills`, `~/.agents/skills` | | `copilot skill --help` |
| Hermes Agent | `.hermes/skills`, `.agents/skills` | `$HERMES_HOME/skills`, `~/.agents/skills` | | `agent/skill_utils.py:511,575-600` |
| Mistral Vibe | `.vibe/skills`, `.agents/skills` | `$VIBE_HOME/skills`, `~/.agents/skills` | | Its skill manager (3.1.5) |
| OMP | `.omp`, `.agents`, `.agent`, `.claude`, `.codex`, `.opencode`, `.github` (each `/skills`) | `$PI_CODING_AGENT_DIR/skills`, `~/.agents`, `~/.agent`, `~/.codex`, `~/.config/opencode` (each `/skills`) | | Its discovery providers; `~/.claude/skills` is opt-in there |
| Command Code | `.commandcode/skills`, `.agents/skills` | `~/.commandcode/skills`, `~/.agents/skills` | | CLI bundle |

DeepSeek (`dsh`), FX and generic ACP show no skill folders of their own and have
no manager; Polyth's skills still reach them through the prompt.

Known gaps, all under-reporting rather than false claims: Codex plugin skills
under `$CODEX_HOME/plugins/cache` and Antigravity's five built-in skills have no
folder this seam reads. Listing them needs the CLI's own report (`skills/list`,
`agy -p /skills`), which is too slow for a settings page unless cached.

### Skills across harnesses

Settings → Skills is one view of all of this, owned by `@polyth/commands`
(`skillLibrary.ts`). A row is one skill name: its Polyth-managed copy, if any, plus
what each added harness has of its own. A harness counts as added when it is on
the roster, open to this person (`harnessUsableByUser`), switched on, and not
known to be `not-installed`. So enabling the Grok package is all it takes to join.

A person can use a harness's skill everywhere: **adopt** copies its whole folder
into Polyth, which then delivers it like any managed skill. The harness keeps its
own copy, and Polyth notices when that folder later changes. A plugin's
`plugin:skill` is stored as plain `skill`, since a namespace means nothing to the
other harnesses, and stays one row.

A project's own files can be a skill's source too (`skillFolders.ts`, offered on the
open file in the editor).
`GET /api/skills/folder?projectId&path[&sessionId][&repositoryId]` names the skill a
file belongs to, the nearest folder above it with a `SKILL.md`, and says for the Space
and for each project the caller can open whether it holds this skill: `current`,
`outdated` (with the copy's old `name` when the skill was renamed since), or `other`
when a different skill has the name. `POST` to the same path takes
`{ space?, add?, remove?, refresh?, replace? }`; places it does not name keep what they
have. A copy for the whole Space replaces the project copies it makes redundant, and
harness choices move along. Polyth reads the checkout the editor shows, a chat's own
worktree included, and never leaves it: links are resolved first, and the server's data
folder is closed even inside a project. A project on another machine answers for its
`SKILL.md` alone, with `problem: "remote"`. The library offers *Update* for such a copy
like for any other whose source moved on.

**A managed skill carries its files.** `installCopy` stores every file in a
content-addressed bundle (`skill-bundles/<sha256>`, freed when no skill points at
it). Delivery is unchanged for the capability contract except for three optional
fields: `skill.bundleDir`, and on the capability base `excludedHarnessIds` and
`harnessRule`, which `targetsHarness` honors before planning.

- Native projections receive the instructions with a leading `Base directory for
  this skill:` line, because the copy they materialize has no folder of its own.
  Text too long for the 64 KB capability limit becomes a pointer to the bundle's
  `SKILL.md`.
- Prompt projections (`renderCapabilityText`) receive the description and that
  pointer, never the whole text, so a long skill does not weigh on every prompt.
  A skill with no folder (a package's) gets a one-line pointer to the
  server-owned `polyth_read_skill` tool (`polyth.skill-read`, input `{ name }`)
  when the same plan grants that tool, and its inline text otherwise.
  Provisioning adds that tool only for a provider whose skill support has
  mode `prompt` and only when the plan holds such a skill; the session's tool
  grant carries those skills (`skills`: name, title, instructions) and the
  executor answers only from it (no registry lookup, so the scope is the
  plan's), listing the available names for an unknown one. Native-skill
  harnesses never get it.
- A remote target gets the instructions alone: the files live on this host.
- Each skill keeps a **reach** (`SkillReachDto`, pure logic in
  `packages/commands/src/skillReach.ts`): a default of `all` (every harness,
  including one added later), `some` (only those named) or `none` (no harness,
  choices kept), then optional rules per harness **family** and per harness,
  each `off`, `on` (offered as a skill) or `always`. The most specific rule
  wins: harness, then family, then the default. A family is
  `HarnessAccountsRef.family`, the default harness id its accounts share
  (`claude` for `claude` and `claude-work`); a harness without accounts is its
  own family, so an account added later follows its family's rule. Choosing
  `some` keeps the skill exactly where it works now; choosing `all` clears every
  `off`; a rule equal to the broader one is dropped, so every stored rule is a
  real choice. Older files kept `offHarnesses`, an exclusion list; it is read as
  `all` plus `off` rules and replaced by `reach` on the next change.
- Delivery turns the reach into a generic `CapabilityHarnessRule`
  (`@polyth/contracts`, resolved with `harnessRuleAllows` and `harnessFamilyOf`
  against the provider's descriptor), so the provisioner needs no skill
  knowledge. `always` adds an `instruction` capability holding the skill's text
  (with its bundle pointer), targeted only where the mode is `always`, next to
  the skill itself. A skill with blocked tools cannot be `always` (its text
  would reach the model without the tool block), and the page does not offer it.
  `none` delivers nothing and hides the skill's `/name` alias; that alias is
  harness-agnostic prompt text, so a per-harness `off` does not hide it.
- `POST /api/skills/library/reach` takes `{ name, scope, projectId?, default }`,
  `{ …, family: { id, mode } }` or `{ …, harness: { id, mode } }` (`mode: null`
  removes the rule) with the same role checks as other managed writes, and
  stores it against the revision it was worked out from (`conflict` otherwise).

**From any chat, in any harness.** Every harness has the agent-tool bridge, so
`polyth_skills` (read-only, auto-approved: list, search, read) and
`polyth_skills_manage` (mutating, never auto-approved, needs an acting person:
install, adopt, update, reach, remove) are the one path that reaches them all. `read`
lets an agent follow a skill that only another harness has, including on a remote
target with no access to this host's folders.

## Native prompt suggestions

A harness that can predict the user's next prompt declares
`RuntimeCapabilities.promptSuggestions` and emits
`{ type: "runtime/prompt-suggestion", suggestion }` after a turn. It is not
turn content (it arrives after `turn/stopped`, outside admission) and never
becomes canonical history: the session service keeps it in a live, bounded
per-session map, overlays it as `SessionProjection.promptSuggestion`, ignores
it while the session is `working`, and clears it when a prompt is admitted, a
turn starts, the session rewinds or is deleted. It describes the conversation,
not the leg, so it is not fenced by runtime generation and survives the idle
pool releasing that leg's process; a restart drops it. The composer shows it as a Quiet Glass chip on
its pending writing stack, above the card and never inside the editor (whose
placeholder stays its own): tapping the chip or pressing Tab fills the draft
(never sends), × or Esc dismisses that suggestion, and the text wraps to two
lines before it ellipsises (`apps/web/src/composer/promptSuggestion.ts`,
`.composer-suggestion` in `apps/web/src/styles.css`).

Claude Code is the only harness with a native source (Agent SDK
`promptSuggestions`, a `prompt_suggestion` message after `result`). Claude
offers one only some of the time: the CLI suppresses it on the first turn,
after API errors, in plan mode, near plan limits, while a permission or
elicitation is pending, on a cold prompt cache or behind its own feature gate,
and drops guesses its filters reject (too short or long, several sentences,
formatting, evaluative or Claude-voiced text). Its **Prompt suggestions**
control (Overview → Harness features) is a Space-scoped toggle, default on,
stored in `harnesses/<harnessId>/preferences.json` and applied to new native
sessions. The **claude.ai connectors** and **Claude Code reminders** toggles
beside it work the same way. The connectors one also reaches Claude Code on a
project's SSH host (`REMOTE_CLAUDE_ENV`). Reminders off sets the CLI's undocumented
`CLAUDE_CODE_TODO_REMINDER_MODE=off` and `CLAUDE_CODE_SILENT_TURN_REMINDER=0`
for the child unless the operator set them (`claudeChildEnv`; checked against
Claude Code 2.1.351 and 2.1.358 with a loopback API), so a later CLI may ignore
it. A `composer.suggestion` slot contribution can fill the same chip
through `ComposerDraftContext.offerSuggestion` for any harness (Session Assist
does, with the small model). Only one chip is shown: the harness's own
suggestion wins unless the offer is `preferred` — Session Assist's **When the
harness suggests too** setting, or an answer the person just asked for
(`composerPromptSuggestion`, [Session Assist](../../packages/recap/README.md)).
Checks: `packages/server/test/runtimeFeaturesHardening.test.ts`,
`apps/web/test/promptSuggestion.test.ts`, `apps/web/test/promptSuggestionChip.test.ts`,
`packages/recap/test/promptUi.test.ts`.

## Claude Code Ultracode

Claude Code's ultracode is a picker variant, not a harness setting. For a
model that advertises `xhigh`, the Claude catalog appends the `ultracode`
variant, so it appears in the model picker's thinking menu and the composer's
effort chip. `ModelRef.variant` carries the choice per session like any other
level. The adapter maps it to launch `effort: "xhigh"` plus the session-scoped
Agent SDK `settings.ultracode: true`; switching back to another level clears
the flag, and Auto also clears the xhigh override. Ultracode is independent of
the model's effort level in Claude Code itself, but Polyth presents it as one
picker choice, so choosing ultracode always runs at xhigh. Claude Code must
have Workflows available and the model must support ultracode; otherwise the
native flag is inert. The SDK does not report ultracode support, so Claude rows
offer it only when they advertise xhigh; a CLI that later reports the variant
directly is deduplicated. The pinned Agent SDK's `Settings` type predates the
flag; the adapter carries the local type augmentation until that dependency is
updated.
Checks: `packages/backend-claude/test/modelControls.test.ts`, plus the shared
model-picker tests (`packages/models/test/models.test.ts`,
`apps/web/test/composerModelControls.test.ts`).

## Harness title and color

Settings → Harnesses → *harness* → Overview → **Appearance** sets a Space's own
title (one line, ≤ 48 characters) and `#rrggbb` color for a harness
(`widgets/HarnessAppearance.tsx`). `PUT /api/harnesses/<id>/appearance` stores
them as `title`/`color` beside `enabled`/`priority`/`systemPrompt` in the
Space's `harnesses/preferences.json`; an empty value clears it, and a routing
`PUT /api/harnesses/preferences` keeps them (it changes only the `enabled` and
`priority` of the harnesses it names and keeps every other entry and field as
stored). Settings autosaves that list as one record: `GET` and `PUT
/api/harnesses/preferences` answer its `revision`, kept under the reserved
`$list` entry of the same file (readers look harnesses up by id, so it is never
taken for one); a `PUT` with a stale `expectedRevision` is refused with 409.
A system prompt keeps its own `systemPromptRevision`, so the two never conflict.
A harness's generic value controls save the same way through `GET`/`PUT
/api/harnesses/<id>/controls?scope=harness|project` (revisions in
`harnesses/control-revisions.json`; the older per-control `POST` also checks
and bumps them; manager authority for every write). The registry lays them over every
roster row and snapshot on read (`harnessAppearance` in `src/index.ts`), so a
cached snapshot takes a change without a re-probe: `identity.name` becomes the
title, `identity.defaultName` keeps the descriptor's name and `identity.color`
carries the color. Every reader of `identity.name` (model-picker tabs and
groups, composer labels, settings, user limits) shows the title. Logos still
resolve from the harness id and default name, never the title; the color tints
the logo in the harness tabs and settings tiles, and outside them wherever the
composer shows a harness: its model chip and the agent's live and idle status
lines. One rule gives the color: the Space color, else the stable
per-account tint, else none (`harnessColor` in `@polyth/models/harness-color`;
`useHarnessColors` in the runtime catalog maps a project's roster to colors,
and `ProviderLogo` takes it as `tint`). Harness ids, routing and
history never change. Not covered: the id-only fallback labels
(`harnessDisplayName` in the composer switch row and the timeline switch
marker) and other browsers until their day-long catalog cache refreshes.
Checks: `test/systemPrompts.test.ts`, `test/harnessSettings.test.ts`,
`packages/models/test/runtimeCatalog.test.ts`, `apps/web/test/providerLogo.test.ts`,
`apps/web/test/subagentBranch.test.ts`.

## Private sessions

A private session is kept only in Polyth: the harness saves nothing to its own
history. Settings → Harnesses → *harness* → Overview → **Use
in conversations** → **Private sessions** turns it on per harness and Space
(`widgets/HarnessPrivateSessions.tsx`). The switch shows only for a harness
whose descriptor declares `privateSessions`, and only a harness manager may
change it. `PUT /api/harnesses/<id>/private-sessions` stores
`privateSessions: true` in the Space's `harnesses/preferences.json`; a routing
`PUT /api/harnesses/preferences` keeps it, and snapshots report it as
`policy.privateSessions` on read, with no re-probe.

The runtime pool decides (`forSession` in `packages/harness-runtime/src/index.ts`).
Private sessions are a harness setting (keep that harness's own history off
the disk), not a property of the chat:

- A new native leg follows the setting of the harness it runs on: a new
  conversation, or a switch to another harness, is private when that harness's
  preference is on. The runtime gets `HarnessContext.privateSession` and is
  marked `AgentRuntime.privateSession`.
- `SessionProjection.privateSession` describes the current leg. The session
  service sets or clears it from the runtime it gets (`runtimeFor` in
  `packages/server/src/sessions.ts`) before that leg's native create.
- The current leg keeps its mode on the same harness (restart, epoch recovery,
  rewind, compaction leg), also after the setting is turned off: a private leg
  has no transcript in the harness's history to resume, and a saved one keeps its native history. The preference
  changing applies from the next leg on another harness or the next
  conversation.
- Any harness can take any chat. A harness without support runs an ordinary
  (saved) leg; `resolve` never refuses or skips a harness for privacy, and
  Auto picks as for any chat. Forks copy the mark of the leg they fork.
  Delegated children follow their own harness's preference.

| Harness | Native seam | Notes |
| --- | --- | --- |
| Claude Code (all accounts) | `--resume <absolute path>` of a file Polyth owns (`keepsPrivateHistory`); Agent SDK `persistSession: false` when there is none | See [Private Claude conversations kept by Polyth](#private-claude-conversations-kept-by-polyth). No `getSessionInfo` reads. |
| Codex (all accounts) | `thread/start` `ephemeral: true` | Its binding is `generation-only` instead of `verified`. Codex 0.163 refuses `thread/resume` ("no rollout found"), `includeTurns` and `thread/name/set` on these threads. So `ensureSession` refuses a foreign thread id, reconcile falls back to the turn-less read (`partial`), and the hidden title turn is skipped (`title: "emulated"`). |
| Pi (all accounts) | `--no-session` | The native id is `get_state.sessionId` (there is no session file). `ensureSession` never calls `switch_session`. |
| OpenCode, ACP profiles, Antigravity, Command Code, DeepSeek, GitHub Copilot, Mistral Vibe | none | Not offered. Command Code has `--no-session`, but it starts a process per turn that resumes from disk, so no context would survive between turns. |

When the process of a private Codex or Pi leg ends, its native conversation is
gone. The existing binding-mismatch path (`markOwnedEpochPending`) then starts a fresh
leg that carries bounded canonical continuity (see
[Exactly what continuity transfers](#exactly-what-continuity-transfers)). The
switch's hint tells the person this cost, or, for a harness with
`policy.keepsPrivateHistory`, that Polyth continues the conversation.

### Private Claude conversations kept by Polyth

Claude Code appends to the very file named by `--resume <absolute path>` and
writes no transcript of its own, so a new private chat starts from a
Polyth-owned file with one harmless line and is resumed by that path.

| What | Where | Who reads it | When it goes |
| --- | --- | --- | --- |
| The conversation | `spaceStorage(space).packageDir("harness-runtime")/native-private/<sessionId>/<harnessId>/<nativeId>.jsonl` (files 0600, folders 0700) | the server's account and this chat's Claude process; under file containment only this chat's `<harnessId>` folder is granted | with the chat; before that through the ordinary sweep, by the Space's [history policy](#native-transcript-skeletons), and back before a resume |
| Large tool outputs (`tool-results`), which the conversation names by absolute path | `<nativeId>/<project folder>/` beside it while no process runs; at Claude Code's own `<config>/projects/<project folder>/<nativeId>/` while one does | the same; while the process runs, whoever reads that Claude folder | with the chat |
| Its skeleton | `native-skeletons/<sessionId>/`, as for any chat | the server's account | with the chat |

- `createPrivateHistory` (`packages/harness-runtime/src/privateHistory.ts`) owns
  the folder and its lifetime; the pool hands it to the runtime as
  `HarnessContext.privateHistoryDir`. `packages/backend-claude/src/privateHistory.ts`
  owns the format and the side files (`HarnessProvider.privateHistory`).
- **A CLI that refuses it.** Before the first runtime of a CLI version, one
  start without a prompt checks that it takes such a file. A clear refusal,
  then or at the chat's own start, means one log line and the mode without a
  file: `persistSession: false`, retold after the process ends.
- **Continuing** needs the same proof as any
  [verified native resume](#verified-native-continuity). A private chat is
  stricter in two ways: a turn that added nothing to the file ends its proof
  for good (with a full disk Claude Code goes on without saving), and a missing
  file is rebuilt only when the sweep removed it (`removedAt`) and only in the
  chat's own folder. A file somebody else deleted stays deleted. A file that fails is left as it is, and the chat is
  retold from canonical history.
- **A refused resume.** Claude Code has one answer for a file it cannot open:
  `No conversation found with session ID` (a CLI that takes no path says
  `--resume requires a valid session`). That answer (or a file that went
  after the check) ends the proof for good through
  `nativeContinuity.endProof`, and `ensureSession` rejects with
  `nativeResume: "refused"`. The server then binds a new runtime, which takes
  the epoch path with the retelling, in the same send: the message had not been
  handed over. Any other failure, and a start slower than 45 seconds, rejects
  with `"not-started"`: the proof stays, the session keeps its status, and the
  next message resumes again. Claude Code *takes* a file cut inside its last
  line or one with a foreign last line, so the check refuses those itself.
- **Side files** move by copy, hash comparison and deletion, since the two
  folders are often on different disks. They come in when the process has
  ended, and 20 seconds after a start for chats no process has opened. Only
  session ids with a file or folder in `native-private` are touched, and links
  are never followed. What earlier private chats left in Claude Code's folder
  is not touched; `countClaudeSideFiles` only counts it.
- **Restart** continues the file. **Rewind, manual restart, compaction,
  isolation and merge-back** start a new native session with a new file in the
  same folder. **A harness switch** leaves the file unused; switching back
  starts a new one, private when that harness's setting is on. **A fork** is
  its own chat with its own folder; no file is copied. **Remote legs** get no
  file.
- Snapshots, chat exports and session import read canonical events only, never
  this folder. A copy of the whole data directory does include it.

Evidence (Claude Code 2.1.358, Linux, a throwaway server with six short Haiku
turns): after a server restart the chat answered from the same native session
with no retelling; a 119 KB tool output left `~/.claude/projects` when the
process ended and was read again at its old path after the resume; after a
`SIGKILL` the next start took it in; deleting the chat left neither file.
Windows, macOS and a launch under file containment are not live-verified.

Evidence for the other harnesses and the mode without a file: the Codex behavior was observed on a live 0.163.0 App Server
(`thread/start` and reads only, no model turn). The Pi `get_state` shape was
observed under `--no-session`. Claude Code 2.1.309 accepted
`persistSession: false` with `sessionId` through SDK `initialize`, with no
turn. No paid turn checked which files each CLI writes during a turn. So the
missing transcript, and any other per-CLI state such as prompt history or
caches, is unverified.
Checks: `packages/harness-runtime/test/privateSessions.test.ts`,
`packages/harness-runtime/test/harnessSettings.test.ts`,
`packages/server/test/harnessSwitch.test.ts` (the two private-session
tests), `packages/harness-runtime/test/privateHistory.test.ts`,
`packages/backend-claude/test/privateHistory.test.ts`, and
`test/privateSessions.test.ts` in `backend-claude`, `backend-codex` and
`backend-pi`.

## Native transcript skeletons

A harness's own transcript file mostly repeats canonical history: tool
output, long replies, file contents. A skeleton is that file with every such
string replaced by a reference to the canonical event that holds it, so the
file can be rebuilt byte for byte from the skeleton plus Polyth's history.
This lets conversations live only in Polyth while keeping full native resume:
the harness's copy can go, and comes back when a leg resumes.

Recording (always on):

- After every terminal turn stop (`SERVER_TURN_STOPPED_BUS`), harness-runtime
  (`src/nativeSkeletonRecorder.ts`) asks the session's provider for
  `HarnessProvider.nativeTranscriptPath(nativeSessionId)`. Claude Code
  searches its account's `projects/*/<id>.jsonl`; Codex reads the
  `sessions/YYYY/MM/DD` folders that a v7 thread id's creation time names;
  Pi checks that its session-file id resolves, links included, inside its
  agent directory's `sessions/`. Other harnesses do not declare the method,
  and a remote leg, a missing file or a private session Polyth keeps no file
  of is skipped.
- The recorder reads only the bytes appended since the last capture, up to
  the last newline, and appends one Brotli-compressed frame to
  `spaceStorage(space).packageDir("harness-runtime")/native-skeletons/<sessionId>/<key>.skel`,
  with a `<key>.json` cursor beside it. It never writes the harness's file.
  Captures run one at a time across the server. A failure is logged and the
  next turn tries again; it never touches the turn. A file the harness
  rewrote or shortened restarts its skeleton. A long capture is written as
  frames of about 2 MiB of whole lines with a yield between them, so a large
  transcript never blocks the server for long. A capture over 128 MiB is
  skipped for good. `POLYTH_NATIVE_SKELETONS=off` turns recording off.
- Chats from before recording: ten minutes after the package is enabled, a
  one-time backfill walks every session (`host.store.projections()`) and
  records the current native transcript of each one that has no skeleton,
  one session at a time with a 250 ms pause. It stops when the package is
  disabled and writes `packageDataDir(host)/native-skeleton-backfill.json`
  when it finishes, so it never runs again.
- References come from canonical `tool/result`, `tool/started`,
  `assistant/message` and `user/message` data (`skeletonRefSources`, keys
  `<seq><JSON pointer>`). A string literal in a native line is referenced
  when it equals a canonical string or contains one (found by a rolling hash
  over 64-character anchors), for strings of at least 256 characters. Both
  JSON.stringify escaping and Python's `ensure_ascii` escaping are recognized.
- Exactness is proven when encoding (`src/nativeSkeleton.ts`): a line keeps
  its references only if it rebuilds to the identical text, and a line that
  is not valid UTF-8 is kept as base64. Each frame stores the SHA-256 of the
  bytes it stands for. `rebuildNativeFile` returns nothing when any frame
  fails that check or the frames do not cover the file from offset 0, so a
  changed or deleted canonical event can never produce a wrong transcript.
- Deleting a chat drops its skeletons through `SERVER_NATIVE_SKELETONS`,
  called from `cleanupSessionResources` next to the file checkpoints.

Removing and restoring:

- A Space's policy is `spaceStorage(space).path("harnesses/history.json")`:
  `{ "mode": "auto" | "polyth" | "both", "warmBytes": number, "minIdleMs": number }`
  (`readNativeHistoryPolicy`). Missing or invalid means `auto`. Defaults:
  1 GiB warm, 30 minutes.
  - For ordinary chats `auto` removes only copies Polyth never reads again: an earlier leg's
    transcript, or the current leg's when its binding continuity is
    `generation-only` (a leg that failed the
    [continuity check](#verified-native-continuity), a private or remote one,
    a harness that never continues across processes). A new process for such
    a chat starts a new native session from canonical history
    (`canRebindPersistedSession`, `packages/server/src/sessions.ts`) and
    never reads the old file. No warm budget applies to them.
  - `polyth` removes any copy outside the warm budget (most recently written
    first) and relies on restore. `both` removes nothing.
  - A private chat's current file follows the `polyth` rule in `auto` too,
    because Claude Code's own 30-day cleanup never reaches it: it stays inside
    the warm budget and goes beyond it, back before a resume. Side files have
    no skeleton and stay until the chat is deleted.
  - The warm budget is counted per Space and per sweep, by file size, most
    recently written first. In `auto` only private chats' current files count:
    ordinary transcripts neither use the budget nor are pushed out by it. In
    `polyth` both kinds share one budget. A file beyond it that a guard keeps
    does not count.
  - A policy file that is there but cannot be read, or holds an invalid value
    that leaves it at `auto`, removes no private chat's current file
    (`keepPrivate`). No file at all is the ordinary default.
  Settings has no control for it yet. `POST /api/harnesses/native-history/sweep`
  (harness managers) sweeps the caller's Space now and answers with the
  report (`removed`, `freedBytes`, `keptBytes`, `skipped` by reason).
- Deleting a chat, isolated or not, drops its skeletons (`forget`, from the
  session service's `onSessionDeleted`: after the rows are gone, the tombstone
  is written and the chat's runtime was retired). Closing a project deletes its
  chats one by one, and a Space that still holds chats cannot be deleted.
  Archiving keeps them, and so does a deletion that is refused. What a crash
  leaves between the two steps goes 20 seconds after the next start and with
  every sweep (`dropDeleted`), only for ids with a deletion tombstone and no
  row. A missing row alone, a damaged database or a Space that does not load
  removes nothing.
- Every 15 minutes, for each Space that holds skeletons (ids kept in
  `packageDataDir(host)/native-skeleton-spaces.json`), the sweep removes a
  transcript its policy allows only when all of these hold: Polyth created the
  chat (no `historyImport`, no `session/imported` event: an imported
  terminal session is never removed); the pool has no runtime for it, cached,
  starting or releasing (`ServerRuntimePool.hasSessionRuntime`; a pool
  without it counts as busy); no process holds the file open (Linux
  `/proc/*/fd`); it has not changed for `minIdleMs`; the file ends at a
  complete line and the skeleton covers all of it; and a full rebuild was
  just compared equal to the file. The file must also be unchanged between
  that comparison and the removal. The sidecar records `removedAt`.
- Before the pool creates a runtime for a session with a native id (resume,
  reconcile, import of history, switch, fork, compaction all go through
  `forSession`), it calls `HarnessRegistry.prepareNativeResume`. The recorder
  rebuilds a transcript Polyth removed at its old path, writes it to a
  temporary file and renames it into place, and never replaces a file that
  appeared meanwhile. A transcript Polyth would not read (see `auto`) is not
  rebuilt. Any other missing transcript of a recorded native session
  comes back, whoever removed it: a sweep, the harness's own cleanup (Claude
  Code deletes transcripts after 30 days), a person. A rebuilt file has a
  fresh mtime, so such a cleanup does not take it again at the next start.
  A rebuild that does not verify leaves the file missing and the
  session recovers as it would without one. A failing restore never blocks
  the resume, and a live runtime is reused without one.

### Verified native continuity

Claude Code and Pi keep their native session in a local file Polyth records,
so a new process may continue it with the full native context instead of
starting a new native session from bounded canonical continuity. The server
rule stays `canRebindPersistedSession`: a new generation rebinds only when the
persisted binding and the new endpoint are both `verified` and the authority id
is the same. Both adapters keep a stable authority id per Space, project,
working directory, chat and account (`stableAuthority`, the per-chat state
file `<space>/runtime/<harnessId>/<key>.json`, which adapters get from
harness-runtime's `harnessRuntimeStateFile`) and declare
`verified` only when Polyth checked the native session:

- `prepareNativeResume` runs the recorder's `continuity(sessionId, harnessId)`
  right after the restore, and the pool hands the answer to `createRuntime` as
  `HarnessContext.nativeContinuity`. The adapters apply it with
  `recordedNativeContinuity` (`src/nativeContinuity.ts`): never for a remote
  leg (harness here, tools on the host included) or a private chat Polyth
  keeps no file of.
- `{ verified: true }` when the chat has no native session of that harness yet
  (whatever the runtime starts is recorded from its first turn), and when the
  check passes. The check requires all of these:
  1. A skeleton of exactly that native session (the binding's
     `backendSessionId`, also the current leg) and every frame's SHA-256
     matching the file. Bytes past the skeleton are allowed only when the
     file last changed within `TURN_FLUSH_GRACE_MS` (10 s) of the recorded
     stop (Polyth writing Pi's title, a late flush), or when every one of
     those lines is the harness's own bookkeeping
     (`HarnessProvider.nativeTranscriptBookkeeping`). Claude Code writes
     such lines whenever a process ends (`last-prompt`, `ai-title`,
     `cost-state`, `session-owner`, `atis-latch`, `api-request-route`, …;
     `isClaudeBookkeepingLine`); Pi's is the session name (`session_info`,
     `isPiBookkeepingLine`). An unknown type is never bookkeeping. Other
     later lines refuse even when Polyth's own process wrote them (a
     background task that finished): no line says which process wrote it, so
     they cannot be told from a terminal's.
  2. The last capture followed a `turn/stopped` (`turnSeq`, `turnAt`,
     `turnTo` in the sidecar). Bytes a later capture read (sweep, backfill)
     count as Polyth's only under the same grace or bookkeeping rule;
     anything else, such as a terminal `claude --resume`, refuses until
     Polyth's next turn records the file again.
  3. Since that stop, canonical history holds only events on the
     `CONTINUITY_NEUTRAL_EVENT_TYPES` list: a prompt waiting for delivery,
     titles, usage, waits, queue, presence, dictation, a scheduled run's
     marker, a terminal opened or closed and similar records that are not
     model history. A `harness/selection-changed` passes only when it resolved
     to the same harness and account (`resolvedHarnessId`; an older event
     without it must pin that harness). Another turn (one a crash cut
     included, so nothing with an unknown outcome is replayed), `!` command
     output, a rewind, a compaction, a reset, a harness switch, an import, an
     uncertain operation or any unlisted type refuses.
  4. The persisted binding is already `verified` for that native session; the
     same working directory and account follow from the server rule (the
     authority's state file is per account harness and directory).
- `{ verified: false, nativeSessionId }` otherwise. The runtime stays
  `generation-only` while bound to that session, so the server takes the
  epoch path (fresh native session, canonical continuity) exactly as before,
  and declares `verified` again once it starts the new native session, so the
  next process may continue that one. The pool logs the refusal reason
  (`[polyth] native session of <id> starts over in a new process: <reason>`).
- A verified session is marked `resumedAt`; the sweep leaves it for
  `minIdleMs` so the new process can open it.

A chat bound before this rule has a `generation-only` binding and takes the
epoch path once more; its next binding is `verified`. The first turn after a
continued native session sends the whole native context to the model, so it
can cost more than bounded continuity when the prompt cache is cold.

A chat that moves to another Space leaves its skeletons under the old Space
until that Space's storage goes.
Checks: `packages/harness-runtime/test/nativeSkeleton.test.ts`,
`packages/harness-runtime/test/nativeSkeletonRecorder.test.ts`,
`packages/harness-runtime/test/nativeRestoreHook.test.ts`,
`packages/harness-runtime/test/nativeContinuity.test.ts`, the continuity
cases in `packages/backend-claude/test/protocol.test.ts` and
`packages/backend-pi/test/protocol.test.ts`, the epoch case "a leg that failed
its native continuity check…" in `packages/server/test/runtimeEpoch.test.ts`,
and `test/nativeTranscriptPath.test.ts` in `backend-claude`, `backend-codex`
and `backend-pi`.

## Harness setup and sign-in UX

The harness list and detail hero show one next step per harness from
`setupStep` (`widgets/presentation.ts`): Install, Sign in, or — on a ready
harness with a sign-in command — a quiet **Sign in again** (refresh an
expired login or switch account), offered in the detail hero and per account
in Accounts; the in-chat sign-in recovery uses the same path. Polyth never
sees credentials.

The server owns the command and the machine
(`src/setupTerminal.ts`, `GET|POST /api/harnesses/:id/setup-terminal`,
`HarnessSetupTerminal*Dto`). The dialog (`widgets/HarnessSignIn.tsx`, strings
`harnessruntime.signin.*`, the same look as the install dialog) explains the
steps in plain words and keeps the exact command it previews under
**Technical details** (open when no project is open, so it can be copied),
and the browser never sends a command string:

- **Machine.** This machine, including for an extra account while a remote
  project is open. A remote project's SSH host only when that project's chats
  run the harness there (`remoteHost.sessions`). In that case it runs
  `remoteHost.installCommand` / `remoteHost.signInCommand` with the host's
  harness PATH, and the snapshot `setup` of a remote context names those too.
- **Shell.** The platform's system shell (`/bin/sh -c`, `cmd.exe /d /s /c`
  with a verbatim command line), never the person's terminal shell: fish, nu,
  tcsh and PowerShell parse `VAR=value 'cmd'` differently.
  `harnessCommandLine` therefore emits POSIX quoting, or `set "K=V" && "exe"`
  on Windows. Install commands are per-platform: `vendorScriptInstallCommand`
  (POSIX script / Windows PowerShell script, no automatic installer when a
  vendor has no Windows script) and `npmCliInstallCommand`. A local terminal
  gets the login-shell and per-user install directories on PATH, so a
  Finder- or service-launched server still finds the CLI.
- **Browser elsewhere.** A request that is not direct loopback (phone, Polyth
  Link, another computer, a proxied origin) gets `deviceSignInCommand` where
  the CLI has one: `codex login --device-auth`, `grok login --device-auth`, `copilot login --device-code`. A
  `localhost` callback never reaches that browser. Claude's paste-code flow
  and Cursor's polling flow work anywhere.
- **Who.** Installing, or replacing a shared login, needs harness management.
  A private account needs its owner's personal-harness permission. Never in a
  `multi-tenant-sandboxed` deployment.
- **Where it shows.** Install runs in the background (below); "Run in
  Terminal instead" and sign-in use this terminal. It is created in the open project (else the
  open chat's) with `TerminalInfo.purpose: "harness-setup"`. Every Terminal
  view of that project adopts it, including a chat's, which otherwise hides
  project-level shells. The client also announces it
  (`polyth:terminal-created`) and opens the Terminal pane.

The started step is remembered in `sessionStorage` for 30 minutes; returning to
Settings forces one fresh probe (and again on window focus) and confirms the
result. Multi-account families show the signed-in email and plan from their
account route in the detail hero. Checks: `test/setupTerminal.test.ts`,
`test/harnessAuthRecovery.test.ts`, terminal `terminal.test.ts` and
`terminalAutoSpawn.test.ts`.

### Provider sign-in methods (OpenCode providers)

Provider credentials are OpenCode's, discovered per runtime: `providerAuthMethods()`
returns one method list per provider, and Polyth normalizes each (`kind`
`api`/`oauth`, prompt fields, fingerprint) into `NormalizedAuthMethod`. Starting an
attempt needs owner authority; `AuthAttemptDto.phase` is the transport for
everything the person has to do (`browser_action_required`, `awaiting_code`,
`device_action_required`, `waiting`, then a terminal phase).

A provider whose integration offers no OAuth (OpenRouter exposes only `key` and
`env`) gets Polyth's own first-party PKCE method, appended to the view with
`provenance: "polyth"` and `upstreamIndex: -1` so it is never mistaken for an
upstream protocol. `providerPkce.ts` holds the small provider registry
(`authorizeUrl` + `exchange`); the attempt carries the `code_verifier` in server
memory only, and a successful exchange calls `setProviderApiKey`, so a minted
key follows the same path as a pasted one and never enters a DTO, log line or
model context.

Two shapes, chosen by deployment rather than by a preference:

- **Redirect** when `POLYTH_PUBLIC_ORIGIN` is an https origin: `callback_url` is
  `<origin>/api/providers/auth/pkce/callback`, a plain `GET` that answers with a
  small HTML page. It is a normal authenticated route, so the browser that
  authorized must carry the Polyth session — the usual case, because the person
  signs in to the vendor in the browser they already use for Polyth. If it does
  not reach the route, the callback URL is still visible in the address bar and
  the existing paste field (`parseAuthorizationCode` accepts a callback URL)
  finishes the attempt. The state is single-use and bound to one attempt and
  Space; the code is useless without the server-held verifier.
- **Headless** without a public origin: no `callback_url`, so the vendor shows the
  code on screen and the `awaiting_code` field takes it. This is also the only
  shape that works from a phone or an SSH session, where a localhost redirect
  never arrives.

Checks: `packages/backend-opencode/test/providerPkce.test.ts` (pair/S256,
authorize URL, exchange, view injection, both completion paths, single use) plus
the existing `providerAuthFlow`/`providerAuthSession`/`providerAuthWellKnown`
suites.

### One-click install

**Install** does not open a terminal and needs no open project: the server
installs the harness in the background (`src/installJobs.ts`,
`GET|POST|DELETE /api/harnesses/:id/install`, `GET /api/harnesses/installs`,
`HarnessInstall*Dto`). Sign-in stays in the setup terminal above, because the
CLIs' own sign-in is interactive.

- **Command and machine.** The same server-chosen `installCommand` and target
  as the setup terminal (`setupTarget`/`setupCommand`); the browser only sends
  `projectId`. A local install runs `/bin/sh -c` in its own process group or
  `cmd.exe /d /s /c` with a verbatim command line, from the home directory,
  stdin closed, on the setup terminal's PATH, without `POLYTH_SAFE_*`. An SSH
  host runs `exec /bin/sh -c '…'` through `RemoteHost.start` (never the SSH
  user's login shell) on the host's harness PATH, `</dev/null 2>&1`.
- **Owned processes.** On Linux with a systemd user session each local
  install runs in its own scope (`createProcessContainmentBoundary`) with a
  private record under `<data>/packages/harness-runtime/install-executions`:
  when the shell exits the scope is released (a descendant that left the
  process group ends too), and on package enable a record an earlier, crashed
  Polyth left is released through `releaseProcessContainmentRecord` — an
  unproven release keeps the record and is logged, never guessed. Elsewhere
  the process group (`taskkill /T` on Windows) is the stop, which is not
  crash-durable.
- **One at a time.** One install per harness and machine (a second start
  joins it); installs on one machine queue, because npm-based installers share
  the per-user Node.js download. 15-minute limit; **Stop** ends the local
  scope/process group (on an SSH host it closes the connection, which may let
  the installer finish there). A Stop that lands after a clean exit still
  verifies. Disabling the package interrupts every install.
- **Progress, honestly.** `queued` → `running` → `verifying` → `succeeded` /
  `failed` / `cancelled`. Output is ANSI-free, carriage-return redraws
  collapsed, bounded to the newest 24 KB; `activity` is the newest meaningful
  line. No percentages are invented.
- **Done means found.** After exit 0 the server drops the harness's cached
  snapshots, model catalog, release lookup and (for a host) its cached host
  probes, and probes it again (`force`, 90 s limit); only a probe that finds
  the CLI is `succeeded`. Otherwise the installer's own output is classified
  first — `curl … | bash` exits with bash's 0 when the download failed — and
  only then `not-found-after-install`.
- **Failures in plain words.** `classifyInstallFailure` maps the installers'
  own last words to `network`, `permission`, `disk-space`,
  `unsupported-platform`, `checksum`, `prerequisite` (with the missing
  `tool`), `timeout` or `unknown` (which quotes the installer).
- **Who.** Starting, reading and stopping an install use the install rule
  above (`requireSetupAuthority`); the list answers `[]` to anyone else. A
  host install also needs the person asking to be allowed to use that SSH
  connection (`ssh.usable` with the person, not the project binding).
  Installs are machine-wide: a local install is listed for every harness
  manager, a host install only for projects on that host.

The dialog (`widgets/HarnessInstall.tsx`, wording in
`widgets/installPresentation.ts`, client state in `widgets/installs.ts`,
strings `harnessruntime.install.*` in every locale) is written for someone
who has never opened a terminal: it names the machine as the person sees it
("this Mac", "this PC", "the computer running Polyth" from another device, or
the SSH host), says where the installer comes from (hosts read from the
command), that it is per-user with no administrator password, and that it
runs in the background. While it runs it shows three stages with the
installer's current line and the elapsed time; **Continue in background**
hands progress to a host notification, and the outcome is notified with a way
back. After success it follows the page's own native re-check and offers the
next step: **Sign in** (into the existing sign-in dialog), ready, or setup.
**Technical details** shows the machine and shell, the download hosts, the
exact command and the live output (both copyable), and **Run in Terminal
instead** for a person who wants to watch or answer prompts. Rows show
"Installing…", "View progress" and "Install failed". The client polls once
a second only while an install runs, backs off to 15 s when the server does
not answer, and treats an install the server no longer knows (restart, 404)
as interrupted. A success that a later check no longer confirms offers the
install again; a server without these routes falls back to the Terminal
install. Checks:
`test/installJobs.test.ts` (output, classification, queue, cancel, timeout,
real POSIX process group, routes) and `test/harnessInstallDialog.test.ts`
(mounted flow, wording per OS).

## Harness readiness in Settings

A cheap probe (`HarnessProvider.probe`) never starts a runtime, so for most
harnesses it cannot see sign-in and answers `unknown`. Claude reads
`claude auth status`; Codex reads `codex login status` (a local file read, the
same evidence its detail discovery trusts; with `OPENAI_API_KEY`/`CODEX_API_KEY`
set the App Server decides and the probe stays `unknown`). `unknown` is not a
problem: Settings → Harnesses labels it **Not verified** and never counts it as
"needs attention", which is reserved for `auth-required`, `setup-required`,
`partially-configured`, `degraded` and `offline`.

Settings is where a person asks whether a harness is ready, so it checks
natively: each enabled, installed, healthy harness whose summary is `unknown` is
asked `GET /api/harnesses/snapshots?harnessId=…&detail=1&verify=1`, two at a
time, once per installed version (rows say **Checking…** meanwhile). `verify`
makes the registry wait for detail discovery instead of answering with the
stale-while-revalidate catalog. **Check again** forces a fresh probe first and
only then starts a new round, so the forced probe cannot erase the new answer.
A harness that is off is never started just to be checked. The page revalidates
its summary from the server on open (`fresh`) instead of painting the day-old
persisted copy; a row marked `stale` is labelled by its state, and only a
failed check (`offline`/`degraded`) adds "Last known".

The registry keeps the last native readiness of each harness
(`ready`/`auth-required`/`setup-required`/`partially-configured`, from detail
discovery or the execution boundary's refinement). A later cheap probe that
answers `unknown` for the same installed version within the 5-minute detail
trust window is shown with that answer; a forced probe, an invalidation or a
new version drops it. This is presentation only: carried readiness does not set
`readinessRevision`, so `resolve()` still refines an `unknown` probe natively
and refuses a signed-out harness, and its newer answer replaces the carried one.

## Harness updates

A backend may declare where its CLI's newest release is published:
`HarnessDescriptor.releaseSource` is an npm dist-tag (Codex `@openai/codex`,
Claude Code `@anthropic-ai/claude-code`, OpenCode `@opencode/cli`, Pi
`@earendil-works/pi-coding-agent`, Command Code `command-code`) or a vendor page
with a version pattern (Cursor's installer script, Grok's `x.ai/cli/stable`,
OMP's latest-stable build record — read for linux-x86_64, the platforms share a
version). Antigravity reads the unauthenticated release manifest its installers
use (`…/manifests/<os>_<cpu>.json`, picked for the server's platform; the
`"version"` field), and fx reads `releases.fx.sh/latest.txt` (`v0.0.14`).
A `bundled` descriptor ships inside the desktop app and updates with it: OpenCode
sets it, and drops its `updateCommand`, when the desktop publishes
`POLYTH_OPENCODE_BUNDLED_BIN`, because `opencode upgrade` would update some other
install on PATH, not the binary the runtime runs. Its status is `reason: "bundled"`
with no lookup and `canUpdate: false`.
`GET /api/harnesses/updates?projectId=[&harnessId=][&force=1]` returns one
`HarnessUpdateStatus` per visible harness: installed and latest versions,
`available` (numeric core compared; prerelease suffixes ordered, build hashes
such as `2026.09.15-d2fe57e` not), a `reason` when there is no comparable
answer, and `canUpdate` (instance owner, local project, installed, has an
`updateCommand`). Lookups are credential-free fixed-URL GETs with an 8 s
timeout and bounded bodies, cached 6 h (failures 15 min, `force` honoured after
60 s); they happen only when Harness Settings asks, never at boot. A successful
`POST /api/harnesses/:id/update` drops that source's cached answer. Settings
shows `0.160.0 → 0.162.1` and an Update action on the row, an
**Update to …** primary in the detail hero (after any install/sign-in step) and
the Version section of the Runtime tab. After a run the page re-reads the status
and names the version the server now sees — an updater may follow its own
release channel (Claude Code's stable channel lags npm `latest`), so it never
claims the target it hoped for.

When the updater run fails and the row has a local `installCommand`, the
Version section offers **Reinstall latest**: an ordinary background install
job (`POST /api/harnesses/:id/install`) of the same installer, which always
fetches the newest release. A self-updater cannot repair a CLI too old or too
broken to run it: Grok Build 1.0.30 dies with `SIGILL` on `grok update` (and on
`grok agent stdio`) on a Neoverse-N1 aarch64 host, while the 1.0.77 installer
fixes it. An updater killed by a signal reports `<binary> stopped with <SIGNAL>`
instead of an empty output; on Windows the same crash is an NTSTATUS exit code,
reported by name (`STATUS_ILLEGAL_INSTRUCTION (0xC000001D)`, `updateCrashName`). Only the install this page started is shown as the
reinstall's outcome (`reinstallOffer`, `packages/harness-runtime/widgets/updates.ts`);
a success re-reads the version and drops the failed updater's log.

Install commands assume no preparation and run unattended: per user, no sudo or
administrator rights, no question asked (stdin is not a terminal). Each is
built for the server's platform when the package loads; a harness without an
installer for that platform declares none, and Settings shows its setup guide.
Harnesses published on npm (Codex, OpenCode, Pi, Command Code, DeepSeek, GitHub Copilot) build
theirs with `npmCliInstallCommand` (`@polyth/harness-runtime/installers`):

- **macOS/Linux, locally and on SSH hosts:** a POSIX `sh -c` script that uses
  an npm already on PATH, otherwise downloads the current Node.js 24 LTS from
  nodejs.org (SHA-256 checked against `SHASUMS256.txt`, curl or wget) into
  `~/.local/share/polyth/node`, links `node`/`npm`/`npx` into `~/.local/bin`,
  and installs with `--prefix "$HOME/.local"`. musl or unknown platforms get a
  plain explanation instead.
- **Windows:** one Windows PowerShell 5.1 line
  (`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "…"`)
  that uses an `npm.cmd` already on PATH, otherwise downloads the Node.js 24
  LTS zip for x64 or ARM64 (TLS 1.2, SHA-256 checked against `SHASUMS256.txt`)
  into `%LOCALAPPDATA%\Polyth\node`, then runs `npm.cmd install -g` with
  `npm_config_prefix=%LOCALAPPDATA%\Polyth\npm`, so the CLI's `.cmd` shim lands
  in a directory discovery searches. No winget, MSI or UAC. The script has no
  double quote, `%`, `!` or `^`, so `cmd.exe /d /s /c "<command>"` passes it to
  PowerShell unchanged; every failure (unsupported CPU, nodejs.org unreachable,
  checksum mismatch, unpacking) is one sentence on stderr and exit code 1, and
  npm's own exit code is passed through. This path is source-inspected and
  unit-tested for its structure only; it has not run on a Windows device.

Mistral Vibe installs from PyPI: on macOS/Linux with Mistral's own script
(`curl -fsSL https://mistral.ai/vibe/install.sh | bash`, which installs uv
when missing, or upgrades a Homebrew install; re-running it is the update),
and on Windows with one PowerShell line that installs uv from Astral's script
when it is not on PATH and runs `uv tool install --python 3.13 mistral-vibe`
(update: `uv tool upgrade mistral-vibe`). Both put `vibe` and `vibe-acp` in
`~/.local/bin`. The release is read from `pypi.org/pypi/mistral-vibe/json`.
The Windows line is source-inspected and unit-tested for its structure only.

On an Intel Mac (`darwin` + `x64`) both commands first write uv's dependency
override `cryptography==48.0.1` to `~/.config/uv/vibe-intel-mac.txt` and export
it as `UV_OVERRIDE` before running Mistral's script. `cryptography` 49.0.0
removed x86_64 macOS wheels (48.0.1 is the last universal2 release) while Vibe
pins it exactly, so without the override uv falls back to the sdist and fails
building the Rust extension. `UV_OVERRIDE` is required rather than an
`override-dependencies` entry in `~/.config/uv/uv.toml`, which `uv tool
install` ignores. Every other platform keeps the plain command; see
[Mistral Vibe harness](../packages/backend-vibe/README.md#an-intel-mac-needs-uvs-cryptography-override).

Vendor-script harnesses use `vendorScriptInstallCommand`: `curl -fsSL <url> |
bash` (or `sh`) on POSIX, and on Windows the vendor's PowerShell script through
`irm '<url>' | iex` with TLS 1.2 enabled and `-NonInteractive`. Claude Code,
Cursor, Grok, OMP and Antigravity publish both; fx only for macOS/Linux
(`fx.sh/setup.sh`). These scripts add their directory to the *User* PATH, which
a running server never sees, so discovery lists them itself.
`harnessExecutableChildEnv` appends the well-known user directories — including
OpenCode's `~/.opencode/bin`, Claude Code's `~/.claude/local`, on Windows
`%LOCALAPPDATA%\Polyth\npm` and `%LOCALAPPDATA%\Polyth\node`, `%LOCALAPPDATA%\cursor-agent`
(ahead of Grok's `.grok\bin`, which also ships an `agent.exe`),
`%LOCALAPPDATA%\agy\bin` and `%LOCALAPPDATA%\omp`, and the Git and OpenSSH
directories Polyth resolved for this host — to a launched CLI's PATH, so an npm
CLI's `#!/usr/bin/env node` (or a Windows shim's `node` fallback) finds that
Node.js and the child's own `git`/`ssh` calls reach the same binaries the
server resolved, even when Polyth's own environment lacks `~/.local/bin`.

## Harnesses on SSH hosts

A backend declares how its CLI exists on a POSIX machine reached over SSH with
`HarnessDescriptor.remoteHost`: the executable name, an optional fixed
unattended installer (run as the SSH user, no sudo, no interpolated input;
npm-based CLIs use the self-contained installer above), whether remote projects
can run conversations on it (`sessions`) and whether the backend forwards this
machine's configuration (`localConfig`). The SSH package reads only these
declarations and the per-Space harness policy, so it never names a vendor.
Settings → SSH remotes lists every enabled harness family (extra accounts share
one CLI) and probes all of them in one remote command; an install shows the
exact command first and joins an already running install for the same host.

OpenCode, Codex, Claude Code and every ACP profile with a `remoteHost.binary`
(Grok Build, Cursor, OMP, fx), Pi and Command Code set `sessions`. OpenCode
runs `opencode serve` on the host (below).
The stdio harnesses share one generic seam instead:
`RemoteHost.processCommand(argv, { cwd, env })` returns the local `ssh -T`
argv that execs the CLI in the project path on the host's harness PATH over the
connection's multiplexed master, with raw stdin/stdout/stderr pipes.
`@polyth/harness-runtime/remote-host` resolves the host from the tenant-scoped
project (`resolveRemoteHarnessHost`), builds the launch, and probes
`command -v <binary>` / `--version` on the host. The backend spawns that local
`ssh` under its normal process authority, so the Polyth-owned process is the
local client; closing it closes the remote CLI's stdin, which ends the stdio
harness. Pi runs plain `pi --mode rpc` there (its local tool-bridge worker is
not projected). Its project images, staged `_inbox/*` uploads included, are on
the host, so the adapter reads them there with `readRemoteFileBytes` (raw
stdout bytes over the same connection, capped at the 20 MiB inline limit;
a bigger image goes by path) and
sends them as RPC image blocks; browser captures stay Polyth artifacts on this
machine and are read locally. Command Code uploads its content-addressed worker and bridge
Mod (0600) under `~/.local/share/polyth/runtimes/commandcode/` on the host and
runs the worker with the host's `node`, so the CLI, bridge, steering socket and
binding receipts stay together; the local runtime reads and writes that
binding through `readRemoteFile`/`writeRemoteFile`, and status, `--help`
compatibility and `--list-models` run over SSH. Claude Code goes through the Agent SDK's `spawnClaudeCodeProcess`
with the bare `claude` binary and checks remote transcript existence for
resume over SSH. Such a remote leg runs on the host's own sign-in and native
configuration: local account directories, API keys and env never cross —
only SDK protocol markers (`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_AGENT_SDK_*`) —
except for Pi's `local` configuration below.
Extra accounts of a multi-account family stay local-only on such a leg. Limits
(source-inspected and fixture-tested with a local stand-in host, not
live-verified against a real SSH server): no Polyth capability delivery
(MCP bridge, instructions) to these legs, no local print-mode utility
completion, no native-history import for Claude/Cursor/Pi, no Command Code attachments, no cross-harness
release proof (a switch away is withdrawn at once with that error rather than
guessed, and the chat stays on the remote leg), and a remote CLI that ignores
stdin EOF can outlive a killed local client.

### Harness here, tools on the host

A connection can instead keep a harness on this machine
(`SshConnectionDto.harnessPlacement`, `host` by default; Settings → SSH remotes
→ a server → *Which copy runs*). It is offered for backends that declare
`remoteHost.localPlacement`; today that is Claude Code. The CLI then runs
locally on this machine's sign-in (the default one or an extra account), and
only its shell and file tools reach the host, so the host needs no harness, no
Node and no login. `remoteHarnessPlacement` answers the question for a backend;
a probe reports `runsHere`, and install and sign-in then target this machine.

- **Tools.** `@polyth/harness-runtime/remote-workspace` runs `bash`, `read`,
  `write`, `edit`, `grep` and `glob` on the host, each as one bounded POSIX
  command over `RemoteHost.processCommand` with every value passed as a
  positional parameter. An edit is computed here and written with a SHA-256
  compare-and-swap; writes are atomic and keep the file mode. `bash`, `grep`
  and `glob` run behind a guard: the script's stdin is a lifeline, and when the
  local client goes away (cancel, timeout, closed session) the guard ends the
  command's process group on the host. Without `setsid` on the host only the
  command itself is ended.
- **Launch.** Claude Code runs in an empty placeholder directory under the
  package's Space storage (one per project path, so transcripts group and
  resume). Its native shell, file, worktree and plan-mode tools are disallowed,
  and the six tools are served in-process as `mcp__workspace__*`
  (`backend-claude/src/sdkMcpServer.ts`, a minimal JSON-RPC server, so the
  package needs neither zod nor the MCP SDK of its own).
- **Command policy.** Claude Code's rules, plan mode and edit modes do not
  reach tools it did not ship: it asks about every call, and neither a
  `Bash(rm:*)` deny nor plan mode applies. `@polyth/permissions/workspace-policy`
  decides instead, in a `PreToolUse` hook and again in `canUseTool`: a read
  that stays inside the workspace (or a temp directory) and names no secret
  path is allowed without a question, including a short list of read-only
  shell commands; `deny` and `ask` rules in Claude Code's settings syntax are
  applied, from the person's own settings on this machine and from the
  project's `.claude/settings.json` and `settings.local.json` on the host;
  while Claude Code is in plan mode every change is refused. Everything else
  is asked through the session's ordinary permission flow under the native
  name (`Bash` with the command, `Edit`/`Write`/`Read` with the absolute host
  path, and the host as metadata), so rules, the risk assessment, Auto-Approve
  and Judgment treat it like a local call. `allow` rules from either settings
  file are never read: a project's files may narrow what an agent does, not
  widen it.
- **Delivery bridge.** `backend-claude/src/remoteBridge.ts` reads the
  project's own Claude Code files on the host at each native session start
  (one round trip, plus one per level of `@imports`, three levels at most).
  `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and their imports join the
  system prompt; a nested `CLAUDE.md` joins the first tool result that touches
  its folder; skills are listed with their host paths and read with the remote
  tools; command hooks for `SessionStart`, `UserPromptSubmit`, `PreToolUse` and
  `PostToolUse` run on the host in the project, with the native tool name and
  absolute paths in their input. A hook can refuse a call (exit 2, `deny`,
  `block`) or hand it to a person (`ask`); its `allow` is ignored. Nothing from
  the project runs on this machine.

Limits: `.claude/commands`, `agents`, `rules`, `.mcp.json`, other hook events
and non-command hooks are not delivered (logged once per session start); a
skill is read by the model, so there is no Skill tool call, slash invocation or
`allowed-tools` for it; a `UserPromptSubmit` hook cannot take a prompt back,
its objection reaches the model as context; a search rooted above a denied
folder still reads it; Polyth's own capability delivery stays off for remote
projects, as does native-history import and cross-harness release proof; the
host's global `~/.claude` is not read, this machine's is. Unit-tested with a
local stand-in host and live-verified on 2026-11-12 against one SSH host
without Claude Code (Haiku, five turns through `createClaudeRuntime`); the
Settings control and the provider's placement lookup are covered by unit tests
and a rendered screenshot, not by a live server run.

Each connection stores per-harness configuration exceptions
(`SshConnectionDto.harnessConfig`); a harness that is not listed uses `local`.
For OpenCode, `local` layers a portable projection of this machine's
configuration — `model`, `small_model`, `provider`, `agent`, `mode`,
`enabled_providers`, `disabled_providers` — over the host's own through the
launch-time, memory-only `OPENCODE_CONFIG_CONTENT`, under Polyth's MCP bridge
and delegation guard. Literal credentials and header maps are dropped; an
`{env:…}`/`{file:…}` reference is kept and resolves on the host. Local MCP
commands, plugins and instruction paths stay behind. The projection is read at
each runtime launch, so a later local edit reaches the host on its next launch,
not a running serve. `remote` launches with the host's configuration only. An
unreadable local config is logged and the host runs on its own.

Pi also declares `localConfig` (`backend-pi/src/remoteConfig.ts`). Pi's models
exist only through its credentials, so a non-secret layer cannot make a host
with no Pi login usable. Under `local`, each launch asks the host's own Pi
(`PI_OFFLINE=1 pi --list-models`, cached 60 s). If that offers models, or the
answer is unclear, the host's own configuration is used unchanged. If it offers
none and this machine's Pi agent directory (`PI_CODING_AGENT_DIR`, else
`~/.pi/agent`) has an API key or `models.json`, Polyth writes a projection
(0600, umask 077) to `~/.local/share/polyth/runtimes/pi/agent/` on the host.
The projection holds `api_key` entries of `auth.json` (never OAuth entries,
whose refresh-token rotation on the host would sign this machine out),
`models.json`, the offline catalog `models-store.json`, and portable settings
(`defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`,
and `npm:`/`git:`/`https:` packages). Pi then starts with
`PI_CODING_AGENT_DIR` set to that folder and `PI_CODING_AGENT_SESSION_DIR` set
to the host's default `~/.pi/agent/sessions`, so a conversation keeps its
history whichever configuration launches it. A digest marker skips unchanged
projections; a file removed here is removed there on the next launch. A
connection set to `remote` never receives the projection. Limits:
fixture-tested with a local stand-in host, not live-verified over SSH;
`!command` and environment-variable key references resolve on the host;
`models.json` endpoints on this machine's loopback are unreachable from there;
an earlier projection stays on the host after switching to `remote`.

## Verification

### Portable capability evidence

The provisioning controller retains canonical scope and generation leases. Skills
are revisioned private artifacts for Codex, Claude and OpenCode; generic ACP,
Pi, and Antigravity use explicit prompt fallback. MCP configuration acceptance
alone is `unverifiable`.
Receipts carry an optional `evidence` with `stage` and a provider-owned `source`:
`staged`, `discovered`, `connected`, or `invocable`. Skill discovery must match the
expected private artifact. MCP connection does not establish tool invocation;
production provisioning never calls arbitrary user tools as a probe. Old native
success records without sufficient evidence are downgraded when read.

Packages contribute their own deployment-scoped skills through the same canonical
capability registry. `browser` ships `polyth-browser`; Credential Vault keeps
the stable `secure-safe` package identity and ships `polyth-secure-safe`, which
documents the write-only secret contract and how to request a value without
asking the user to paste it in chat. Native skill
projections are used where a harness supports them; Pi and Antigravity receive
the same skill through their prompt projection. Every effective unrestricted
skill also receives a stable Polyth-owned `/skill-name` fallback, so slash
invocation remains portable when a harness does not expose the skill as a native
command. Native commands win over that fallback. Claude maps its private
revisioned canonical skill command back to the original skill name as an alias,
so the composer sends the native command while keeping `/skill-name` stable.
Skills with `disallowedTools` are never prompt-emulated; they are invocable
only through a projection that can enforce those tool exclusions.

All shipped local harnesses receive scoped package tools. Codex, Claude,
OpenCode, Antigravity and ACP profiles use their native MCP configuration;
Command Code uses its transient Mod bridge; Pi uses its transient extension
bridge. SSH-bound OpenCode also receives the bridge: Polyth exposes its local
HTTP MCP route on a randomly selected remote loopback port with OpenSSH `-R`,
then supplies a memory-only OpenCode launch overlay through SSH stdin. The
route still accepts only a loopback peer carrying the exact scoped bearer. The
reverse forward is disposed with its owned runtime generation. The bearer
exists in the remote process environment rather than argv or a remote file and
remains subject to the ordinary capability-grant lifecycle. No additional
public listener or remote credential file is created. Other remote runtime
families remain unsupported until their provider implements an equivalent
private transport. A mutating tool such as `polyth_browser` still runs only
after the shared Polyth permission engine authorizes the exact Space, project
and session grant.

Session ownership of a package-tool call is resolved live instead of trusted
from the bearer. The token is minted during capability provisioning and lives in
the harness process for as long as that process runs, so it names the session
that started the runtime leg. A Pi fork resumes its parent's native leg, so the
child runs the turn while the grant still names the idle parent. MCP harnesses
that expose OpenCode's request-scoped `_meta.sessionID` also forward that opaque
native-session correlation through the bridge; it selects only a live projection
whose Space, project, harness, checkout and native session all match. The bridge
therefore prefers the minted session when it is really admitting or executing a
turn, then uses the exact metadata match when present, and otherwise considers
turn-active sessions that share its `runtimeLeg` inside the same Space, project,
harness and checkout. Idle, unrelated, mismatched and ambiguous callers still
fail closed with `session-unavailable`; no grant can reach a session on another
leg, Space, project, harness or checkout.

OpenCode uses a private file through `OPENCODE_CONFIG`, because 1.18.29 does not
discover `skills.paths` from the inline overlay. It reads `/skill` and `/mcp` on
the captured runtime generation. An existing custom `OPENCODE_CONFIG` is rejected
when private skills are staged: relocating its relative plugins/file references
would change user configuration semantics. User repository files are not edited.
See the [native config source](https://opencode.ai/docs/config/#custom-path).

Files under a revision directory (`runtime/opencode/<project>/revisions/<rev>`)
never change content once written. MCP secrets reach OpenCode as `{file:…}`
references to files under its `secrets/` folder. A secret value is not part of
the capability revision. The agent-tools token lives only in server memory and
belongs to a provisioning lease, so the same revision gets a new token after
every server start. A later reconcile in the same process can also mint one,
for example while a session is created. Each secret file name
therefore carries a digest of its value. A new value gets a new file, and the
files of superseded values stay until the revision itself retires. OpenCode
resolves `{file:}` when it loads the config, which can happen after launch.
Writing a different value to an existing path is refused (`Refusing to modify an
immutable OpenCode revision`).

Model-free process conformance is opt-in via `POLYTH_NATIVE_CAPABILITY_TESTS=1` in
the backend native capability tests. It uses temporary storage and fixture MCP
servers. Protocol fakes and successful native lists are not paid model-turn
evidence; unavailable native invocation APIs remain explicitly unverified.
The OpenCode case lists skills with `opencode debug skill`, a subcommand that
OpenCode 2.2.5 no longer has (observed 2026-11-06), so it fails on 2.x until the
skill readback moves to the server API.

```sh
POLYTH_NATIVE_CAPABILITY_TESTS=1 node --experimental-strip-types --test \
  packages/backend-{codex,claude,opencode}/test/nativeCapabilities.test.ts \
  packages/backend-pi/test/nativeTools.test.ts
```

### Contract tests

| Test file | Covered behaviour |
| --- | --- |
| `packages/server/test/harnessSwitch.test.ts` | One canonical session across A1/A2/B1; confirmed context; hidden recovery; fresh return leg; same cwd; active defer and queue drain; abort acknowledgement versus positive release; lost create receipt; disk restart/native reattachment; stale same-harness history; crash before route publication; secrets; Snapshot continuation; deleted native history. |
| `packages/harness-runtime/test/registry.test.ts` | Deterministic/sticky Auto, explicit pin, disabled providers, broken optional factories, safe pre-creation fallback, Space-separated caches, starting-state fencing, atomic detail messages and unregister rejection while runtime leases exist. |
| `packages/harness-runtime/test/standby.test.ts`, `packages/backend-pi/test/standby.test.ts`, `packages/server/test/standbyRuntimes.test.ts` | A process kept ready: single use, discard on each difference in key or launch, Space and person separation, the row deciding after the claim, unproven release fencing the chat, sign-out reported as before, idle expiry, one per harness, crash, racing create, shutdown, restart reclaim, memory pressure, no start without an idle processor, the ledger file, and Pi's launch identity, verification and reclaim against a real supervisor. |
| `packages/harness-runtime/test/rpc.test.ts` | Detached-child shutdown, durable receipt restart, malformed frames, owner crash, and missing release proof after supervisor death. |
| `packages/session-import/test/snapshot.test.ts` | 20,000-record bounded ingestion, timestamps, malformed/oversized/empty/interrupted sources, no partial publication, idempotence, source-independent disk recovery, CAS rollback, cross-Space rejection, redaction and opaque references. |
| `packages/backend-{codex,claude,acp}/test/protocol.test.ts` | Provider protocol normalization, admission/receipt semantics, permissions, public reasoning normalization, uncertainty, capabilities, observation ordinals and final-answer handling. |
| Existing runtime/session tests | Runtime epoch recovery, reconciliation fences, OpenCode lifecycle/restart, package discovery, desktop inventory and package containment. |

## Known boundaries

Known boundaries are intentional: no Attach; no speculative native create retries; no automatic fallback for an ambiguous turn; no separate fallback scheduler. Confirmed quota errors continue through the existing rate-limit resume infrastructure unless the user explicitly switches. The current policy does not automatically migrate an admitted session to another billing route. Unsupported attachment/capability requests are rejected. Missing native history does not erase canonical history, but an unprovable old execution authority still requires reconciliation before replacement.

**Relay hand-over (server side).** A chat pinned to a harness whose descriptor declares `relay` keeps that selection while `resolvedHarnessId` is the member account it runs on. Before a send is admitted (idle, no pending transition, `SessionServiceDeps.harnesses.relay`), `sessions.ts` `relayHandOver` asks `runtimes.resolve`; a different member becomes an ordinary `after-turn` `switchHarness` carrying `relay: {relayId, cause, refillsAt?}` (server-only: scoped wrappers and routes forward four arguments), stored on the `HarnessTransition` and copied into `harness/switch-requested` and `harness/switched`. The send then follows the existing pending-transition path (finish the switch, else queue as `harness-switch`). When every member is out the registry throws `runtime-unavailable` and the send fails. A rate-limit `turn/stopped` retry on a Relay chat calls the provider's `refused(member, resumeAt)`, resolves again and, if another member qualifies, switches (`cause: "rate-limited"`, which keeps the planned resume) and re-arms the resume immediately; with none left the countdown is unchanged. Never during an active turn.

Further simplification should extract the remaining managed OpenCode composition wiring when its existing configuration/SSH barriers can move intact. A protocol-specific native history paginator would remove Codex's partial-history limitation without enlarging the importer. Cursor/fx profiles can remain very small because transport and process ownership are shared.
