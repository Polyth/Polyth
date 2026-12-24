# Bounded agent orchestration

Delegation is optional. One agent is often best for a local fix. Use a separate explorer for a difficult bounded question, implementers for independent write sets, and a verifier for consequential changes. Model names, subscriptions and capabilities change; inspect what is available rather than pinning a speculative model identifier in repository rules.

## Canonical delegation

Every delegated worker in Polyth is a canonical child session. Harness-native `Agent`, `Task`, `task`, `invoke_subagent`, custom-agent or equivalent spawn paths are not the product orchestration surface. Use the Polyth control capability with `agent.spawn`; the created session carries `parentId`, appears in the session tree, inherits normal authorization/recovery rules, and can itself spawn another canonical child.

The harness runtime layer forces native subagent capability reporting off and hides native-only subagent descriptors. Adapters additionally disable or block native delegation where their public integration surface permits it. Harnesses without a provider-level disable switch still receive the mandatory Polyth delegation instruction; do not claim stronger structural enforcement than that provider exposes.

## What a worker starts with

A chat opened with `agent.spawn` is marked once, by the server, on its row (`SessionProjection.delegated`, always beside `parentId`). It starts with less text than a chat a person opens, because another agent reads its answer: no rich-block, Apps, questions, chat-links, all-projects-rules or delegation-routing sections, no delegation, memory, CI or publishing instructions, and only the listed skills a worker can use, plus the person's and the project's own. It gets one short section instead: who reads the answer, how to end with a report, whom to ask. Its tools are the same as in any chat, except that Claude Code starts without the person's claude.ai connectors (mail, calendar): do such work yourself. The project-memory block stays and explains itself; the people block is left out of turns an agent writes and stays on turns a person writes.

A fork, a `session.create` chat, a workflow step, an automation and a child created before the marker start in full, and so does a worker on a harness that runs several chats in one process (OpenCode). Because the worker does not carry the memory or publishing rules, put what it needs of them in the packet. The set and its exceptions: [Context sources](../architecture/multi-harness.md), `packages/server/src/delegatedWorker.ts`.

## Choosing the worker model

Call the control capability's `agent.models` action once before `agent.spawn`. It returns a few plain lines, about 350 tokens for 12 rows. Each candidate line shows harness, provider/model, ★ favorite, turns/sessions and failure share over 30 days, its worst live quota fraction, and `BLOCKED`/`UNAVAILABLE`. Models are named as each harness's live catalog names them, so the id is one `agent.spawn` accepts: Claude Code's alias `anthropic/opus (Claude Opus 5.5)`, never the `claude-opus-5-5` its turns report. Models a harness no longer offers are left out, with a count. After the ranked rows comes every other model the enabled harnesses offer, one line per harness (15 names, the full list with `harnessId`), so a model nobody has starred or used is still visible; favorites stay the default, and the agent asks the person before spawning one of these when the ranked list has nothing usable or nothing fit for the task. One line per quota source follows with its windows and resets. Pass the chosen row's `harnessId` and `model` to `agent.spawn` exactly. A member account the Space disabled in Harness Settings while its family Relay is enabled (Relay-only use) is named by that Relay: its rows carry the `<family>-relay` harness id, verified against the Relay's catalog, with quotas still shown per member account; a harness the Space turned off with no Relay appears `UNAVAILABLE`. Optional `harnessId`, `limit` (default 12, max 50) and `windowDays` (default 30) narrow it. The data is Polyth's own: the account's synced model-picker favorites, the Usage analytics index, the Limits poller's cached snapshots and the server's harness model catalog, re-read through the harness registry when its copy is older than a minute. The call never runs a model turn or a quota request. Ranking and quota rules are documented in [the Usage package README](../../packages/usage/README.md#delegation-shortlist).

A person can set their own routing policy in Settings → Orchestration (the removable [Orchestration package](../../packages/orchestration/README.md)). In its "By role" mode `agent.models` starts with a `Routing policy` block: for each kind of work (explore, implement, verify, review, vision, write, plus the person's own roles) the model to use now, its usable fallbacks, and the models skipped right now with the reason (quota at or above the person's threshold, over pace, exhausted, harness not running, no longer offered, never-delegate). Then come the never-delegate list (those models are also left out of the ranked list), the most children to run at once (advisory) and what to do when no role fits. The block takes precedence over the ranked list. In "Auto" mode, or without the package, the output is the ranked list alone. In both modes the ranked list follows the person's own order: pinned models first (marked `pinned by the person`, listed even when unused), then preferred harnesses, the rest, avoided harnesses and models they pushed to the bottom, with usable models still ahead of unusable ones; never-delegate models and harnesses set to Never are left out.

The per-task model class and thinking-variant routing policy (mechanical work to the cheapest adequate model and lowest advertised level, consequential work upward) lives in the [cost-aware delegation skill](../../.agents/skills/delegate/SKILL.md).

## Choosing the worker's workspace

Decide per child with `agent.spawn` `isolation`:

- `shared` (default): the child runs in the delegator's checkout, sees its uncommitted files and writes straight into them. Use it for read-only exploration and review, small sequential edits, and work that needs uncommitted context.
- `isolated`: Polyth gives the child its own managed Git worktree (`polyth/isolate/<id>`) branched from the delegator's last commit, with merge-back pointed at the delegator's checkout. Use it for parallel implementers whose write sets could collide, risky or experimental changes, and work that may be thrown away. When the delegator itself runs in an isolated checkout (or shares one as a child), the new child nests inside it: its merge lands on that isolate branch and reaches the project branch only through the owner's own merge.

When a child's turn ends with live background work (native harness background tasks that were not lost, or multirun/fusion/workflow counts), the wake says that the turn ended and the work still runs, never that the child completed, and adds `Background work: idle, but N background tasks still running: <names>`. The note is frozen into the child's `turn/stopped` event (`background`) when it is written, so a retried wake replays identical text; `session.get` shows the live `backgroundWork` note while the child is idle. Even a one-shot watch stays armed and fires again if the child takes another turn, so do not register it again. Work that ends without a new turn, or a process left running on purpose (a dev server, a watcher), gives no further wake: read the child's last message at once and continue if the deliverable is there; several watches between the same two chats give one wake per stop.

A delegator's own `session.cancel` is not news to it: the abort request records the calling chat (`turn/abort-requested.bySessionId`), the stop carries it as `turn/stopped.abortedBySessionId` (or `session/pause-ended.bySessionId` when it stops a paused child), and a wake watch whose target is that chat ends silently instead of waking it with `Result: was aborted`. Another chat's cancel, a person's Stop and observe watches still report. Its own `session.send` with `delivery: interrupt` (or `steer` on a harness that cannot steer, such as Claude, which Polyth turns into an interrupt) is not news either: the send passes the caller as `TurnAdmission.bySessionId`, the stop also carries `turn/stopped.interruptQueueId`, and the wake watch skips that stop but stays armed, because the message it sent runs next; it wakes the delegator when that turn ends. Caveat: if that queued message is removed before it runs, no later stop arrives and the watch waits until the child's next turn.

An isolated spawn returns the worktree, branch and merge target, reports how many uncommitted delegator files the child cannot see, and arms a one-shot completion wake unless `watchCaller=false`.

A person may pause a child from the subagent list. The delegator is woken with `paused` (the watch stays armed), sees `paused: true` in `session.get`, and must not message, replace or restart that child: only the person continues or stops it ([watch semantics](architecture.md)).

`session.isolate` (`sessionId`) moves an existing chat at rest into isolation after the fact, for example a shared child that should be kept apart before parallel or risky edits. It runs the same Git-owned flow as the session menu's **Move to › Isolated workspace** (see [workspace isolation](../dev/workspace.md#mutation-release-and-recovery)), through the acting person's scoped sessions. The rules:

- A running, archived or already isolated chat is refused, and so are a people-only conversation and the caller's own running session.
- The worktree branches from the last commit of the checkout the chat worked in, and merge-back returns there.
- Uncommitted files stay behind; the result reports how many as `uncommittedLeftBehind`.
- A child that worked in the delegator's checkout becomes an ordinary isolated child of the delegator, with the same `agent.merge` duty and merge reminder. Any other chat returns its work through its own isolation card.

## Integration duty

The delegator owns integration of every isolated child. `agent.list` reports each child's workspace, isolation state and whether it still holds unmerged work. `agent.merge` squashes a settled child's work into the delegator's checkout as one commit and releases its worktree; a child without changes is only released. It never prepares an AI repair of the delegator's uncommitted work: overlapping uncommitted edits are refused (`reason: "target-overlap"`) so the delegator can commit first. A content conflict leaves the child isolated with the conflicting paths; `agent.resolve` asks the child to merge the delegator's latest work and fix them, and wakes the delegator when it ends. `agent.discard` drops an isolated child on purpose (`force=true` while it still has changes).

Polyth enforces the duty in three places:

- A delegator that completes a turn while all its isolated children have settled and one still holds an isolation record is woken once with the pending list. Each distinct pending state reminds at most once; aborted or failed turns and still-running children never trigger it. The reminder can wait in the queue behind a turn that was already being admitted (a watch wake, a person's message), so `agent.merge`, `agent.discard` and `agent.resolve` — and every later turn stop of the delegator — revalidate a queued reminder against the children's current state and withdraw it when it no longer holds; the next completed turn sends a fresh one if work is still unmerged (`packages/harness-runtime/src/delegationMerge.ts`).
- The control tool refuses to archive an isolated child that still holds work.
- A managed checkout cannot merge, discard or be deleted while a delegated isolation still merges into it; its isolation status lists those children as `delegated` and the isolation card links to them. Lifecycle details: [workspace isolation](../dev/workspace.md#delegated-isolation).

## Task packet

Give each worker the requested behavior, baseline/dirty scope, owning skill, key files/symbols, constraints, allowed write paths, expected integration contract and verification requirements. Include only relevant evidence; do not broadcast the whole repo, logs or chat. A worker must verify an assumption before turning it into code.

The packet's exact fields (located facts, what to read, when to stop, report size), the standing lines every packet ends with, the scout-to-implementer hand-off through a scratch file and the order of result checks with their round limit are in the [cost-aware delegation skill](../../.agents/skills/delegate/SKILL.md#4-spawn-a-bounded-packet). The same rule in short form reaches agents in every project through the shipped `polyth-sessions` skill (`packages/harness-runtime/src/sessionControlTool.ts`). When a task fits a saved workflow template, an agent runs the template through the `polyth_workflow` tool instead of driving each worker by hand; its boundaries (own project, own chat's runs, never above the chat's approval level) are in [workflows](../dev/workflows.md#agent-tools).

## Ownership and integration

The parent is the architecture and integration owner: it owns shared contracts, host seams, renames/migrations and final diff, consumer, build and live-visual verification, while UI workers may own package content and scoped CSS. No two workers edit the same boundary concurrently without explicit coordination. A shared DTO/export/schema has one owner; dependents consume the reviewed change. Do not use hidden stashes or destructive git cleanup. After merging work, inspect the combined diff and re-run checks affected by integration. Branch-local success is not integrated success.

## Efficient reporting

Return status, changed paths, observed mechanism, test commands/outcomes and unresolved risk. Keep raw logs with the executor unless a small redacted excerpt is needed. Compress repeated context, not evidence. An expensive model should make consequential decisions, not repeatedly rediscover a documented package entry; a cheaper model should never be asked to guess an unknown contract.

The phrase “ponytail extreme,” when used by the task owner, should mean this concrete operating discipline: bounded reads, reused verified context, minimal duplication, deliberate delegation and evidence-based stopping. It is not a provider setting or an excuse to omit verification.

## Review honesty

A verifier reads actual source/diff and outcomes, not just summaries. If a separate agent is unavailable, label self-review honestly. Read-only roles may be unable to run tests that write artifacts. Do not fabricate a subagent run, external check or future background completion. Long tasks should leave a concise durable handoff with exact state and next verification point.
