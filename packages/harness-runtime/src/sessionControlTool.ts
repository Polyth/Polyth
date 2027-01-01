import type {
  AgentCapabilityContributionRegistry,
  DelegatedIsolationDto,
  HarnessContext,
  HarnessSelection,
  JsonObject,
  ModelRef,
  Project,
  SessionProjection,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import {
  isolationBlocksUserMutation, liveBackgroundWork, liveBackgroundWorkNote, parseSessionFind, resolveModelSelection, sessionFindSummaryQuery,
  sessionFindText, sessionMentionToken,
} from "@polyth/contracts";
import {
  SERVER_DELEGATION_GATE,
  SERVER_DELEGATION_POLICY,
  SERVER_MODEL_ROUTING,
  SERVER_RUNTIME_CATALOG,
  SERVER_SESSION_ISOLATION,
  SERVER_SESSION_WATCHES,
  serverServiceKey,
  type ServerDelegatedSessionCreated,
  type ServerPackageHost,
  type ServerSessionWatchDto,
  type ServerSessionWatchReason,
} from "@polyth/plugins";
import type { ContextualCapabilityContribution } from "./contextualCapabilities.ts";
import { delegationRunning, publicDelegation } from "./delegationMerge.ts";

const SESSION_TITLE_MAX = 120;
const SESSION_MESSAGE_LIMIT = 100;
const SESSION_QUERY_MAX = 200;
const SESSION_DEBUG_EVENT_LIMIT = 50;
const ACTIONS = [
  "project.list",
  "agent.list",
  "agent.models",
  "agent.spawn",
  "agent.merge",
  "agent.discard",
  "agent.resolve",
  "session.list",
  "session.find",
  "session.create",
  "session.get",
  "session.messages",
  "session.debug",
  "session.send",
  "session.cancel",
  "session.archive",
  "session.restore",
  "session.fork",
  "session.isolate",
  "session.switchHarness",
  "session.watch",
  "session.watches",
  "session.unwatch",
  "permission.reply",
] as const;
type Action = typeof ACTIONS[number];
// "normal" stays accepted for older callers; for a send it behaves as queue.
const SEND_DELIVERIES = ["queue", "interrupt", "steer"] as const;
type SendDelivery = typeof SEND_DELIVERIES[number];
const SEND_OUTCOME_NOTES = {
  started: "The chat was idle; your message started a turn.",
  queued: "Your message waits in the chat's queue and runs after the current turn and any messages queued before it.",
  interrupting: "The chat's running turn was asked to stop; your message runs next.",
  steered: "Your message was added to the chat's running turn.",
} as const;

const DESCRIPTION =
  "Control canonical Polyth sessions. "
  + "Polyth owns delegation: never use a harness-native Agent, Task, task, agent, invoke_subagent or equivalent; use agent.spawn (a canonical child of the caller with a durable parentId). "
  + "Call agent.models once before agent.spawn: it ranks the user's favorite and most-used harness/model pairs (live-catalog names) with quota headroom, then other models (ask first). Pass the chosen row's harnessId and model exactly. "
  + "A Claude Code child normally starts without the claude.ai connectors (mail, calendar): do such work yourself. "
  + "session.create files the chat under you; standalone=true makes it the project's own chat, no parent, for the person to steer. "
  + "If your work waits on a chat you create, pass watchCaller=true (or session.watch): nothing else wakes you; your chat shows what it waits for. "
  + "Several such chats wake you once, when the last has ended (at most 15 min after the first); a failure or a stop wakes you at once. wakeEach=true reports that chat's end at once. "
  + "An automation's session (Polyth Agent run, monitoring chat) has no subagents: agent.spawn and session.create there open a standalone chat in the project's list, isolated when asked, merged by the person from its isolation card (agent.merge n/a). "
  + "isolation: shared (default) uses your checkout and sees uncommitted files; isolated gets its own git worktree from your last commit, for parallel or risky edits. "
  + "Isolated work returns only via agent.merge (agent.resolve for conflicts, agent.discard to drop it); merge or discard every isolated child before finishing. "
  + "session.isolate moves a chat at rest (never your own running session) into a worktree from its checkout's last commit, leaving uncommitted files behind; work returns via agent.merge (your child) or its isolation card. "
  + "Your own project needs no per-call approval. project.list lists the Space's projects; projectId targets another, needing target-specific approval (once, session, or always for this source project). "
  + "session.watch signals completion without polling; session.watches/unwatch list and remove. "
  + "session.send to a busy chat, delivery: queue (default) waits its turn, interrupt stops the turn and runs yours next, steer joins the running turn; an idle chat starts at once. "
  + "session.cancel ends a chat's running work: only when the person clearly asked to stop that chat, or it is your own child's wrong or obsolete work; if their words can mean anything else, ask first. "
  + "session.messages: user and assistant messages, one per line, newest limit (20), narrowed by query (text contains), paged by beforeSeq/afterSeq; counts matches older/newer. "
  + "session.find, one chat per line, newest first: query words (title, branch, worktree) and filters is:working|waiting|idle|done|failed|archived|pinned|isolated|paused|attention|top|child (-is: negates), iso:<state>, label:, harness:, model:, parent:<id|me>, id:<prefix>, since:3d, text:\"in a message\", in:all. "
  + "session.debug: bounded, redacted diagnostics. "
  + "permission.reply (once|reject) only when the user delegated a subagent's permission request to you (you are woken with it); otherwise approval is the user's.";

// Deployment skill: always available in any project/Space, not a managed project skill.
// Design/debug skills remain opt-in; this only covers core session/subagent orchestration.
// Future per-user customization can replace this deployment text with a Space-scoped override.
export const polythDelegationPolicy = {
  descriptor: {
    id: "harness-runtime.polyth-delegation-policy",
    kind: "instruction" as const,
    owner: "harness-runtime",
    scope: "deployment" as const,
    revision: "4",
    title: "Polyth-owned delegation",
    text: "Delegation is owned by Polyth. Never use harness-native Agent, Task, task, agent, invoke_subagent, or equivalent subagent/spawn tools. When work should be delegated, use the Polyth control tool with action agent.spawn. Every delegated worker must be a canonical Polyth child Session with parentId set by Polyth. For asynchronous work, use agent.spawn with watchCaller=true or session.watch so completion is event-driven; do not poll session status in a loop. Use session.send, session.messages, session.debug, and polyth_peer to coordinate those child sessions. Choose each child's workspace deliberately with agent.spawn isolation: shared (default) when it only reads, makes a small sequential edit, or must see your uncommitted files; isolated for parallel or risky code changes, which get their own git worktree branched from your last commit. You own integration: review every isolated child's result and bring it into your checkout with agent.merge (agent.resolve for conflicts, agent.discard only to drop work on purpose) before you finish. Polyth reminds you about unmerged isolated work and refuses to merge or discard your own isolated workspace while delegated work still targets it. A session an automation started (a Polyth Agent's run) has no subagents: what it hands off opens as a chat of the project's own that the person sees, steers and merges.",
  },
} satisfies import("@polyth/contracts").AgentCapabilityContribution;

export const polythSessionsSkill = {
  descriptor: {
    id: "harness-runtime.skill.polyth-sessions",
    kind: "skill" as const,
    owner: "harness-runtime",
    scope: "deployment" as const,
    revision: "16",
    name: "polyth-sessions",
    title: "Polyth sessions",
    description: "Orchestrate Polyth sessions and delegated subagents in any project.",
    instructions: `Use the available polyth tool (its harness may prefix the name) to work with canonical Polyth sessions. This is a Polyth product capability — available in every project and not dependent on project-specific skill installs. The tool's own description lists its actions, isolation and delivery rules; they are not repeated here.
For delegated/subagent work, always use agent.spawn (title + optional prompt/harness). To choose the worker, call agent.models first — one cheap call returning ranked lines "N. ★ <harness> <provider>/<model> (<what an alias runs>) · <turns>t/<sessions>s · quota NN%" plus one quota line per source. Models are named as each harness's live catalog lists them (Claude Code takes alias rows such as anthropic/opus, not the concrete claude-… id it reports), and models a harness no longer offers are left out. After the ranked list, "Other models the enabled harnesses offer" names every model that is neither starred nor recently used, per harness (pass harnessId for that harness's full list): you can see everything, but when the ranked list has nothing usable or nothing fit for the task, propose one of those and ask the person before spawning it. Skip BLOCKED/UNAVAILABLE rows, prefer favorites with headroom, pass over a row whose shown failure share is about 30% or more while another row fits, match model strength to the task, and pass harnessId plus model {providerID, modelID} exactly as listed — never an id from memory or another harness. When the person set a routing policy (Settings → Orchestration), the output starts with "Routing policy": classify the work by its roles and use the model it names for that role; it takes precedence over the ranked list, its "never delegate to" models are left out of the list, and its concurrency limits apply. Optional parameters: harnessId (one harness), limit (rows, default 12), windowDays (default 30). Never invoke a harness-native Agent, Task, task, agent, invoke_subagent, or equivalent delegation tool. agent.spawn creates a canonical child Polyth Session with parentId set to the calling Session, so nested delegation remains a real session tree. In a session an automation started (a Polyth Agent's run, a monitoring chat) there are no subagents: agent.spawn and session.create open a standalone chat in the project's session list instead, isolated when asked, and the person reviews and merges it from its isolation card. Drive children with session.send / session.debug / session.messages. To find chats by state, label, isolation or error, use session.find with one query line (e.g. "is:failed is:top since:7d", "is:isolated iso:merge-ready", "label:bug text:\"rate limit\""); its rows are one line each. For asynchronous delegation, prefer agent.spawn with watchCaller=true: the child's end wakes you, whether it completes, fails or aborts (a person pausing it also wakes you, as "paused", and the watch stays armed until it ends; only that person can continue it). Children you wait for together wake you once for all of them, when the last one still at work has ended or 15 minutes after the first; one that fails, is stopped or paused wakes you at once, with the results so far and who still works. So start them together and end your turn. Pass wakeEach=true only for a child whose result you act on before the others are done. Use session.watch for other event-driven links and never poll session.get in a loop.
Brief a child with an outcome and facts, not with steps or the repository: what must be true at the end and the proof you expect (one command and its result, a screenshot, path:line), the person's own words that bind the work, the locations you already found, what to read, allowed write paths, what it may decide itself and what it brings back to you instead (scope, a shared contract, money, anything hard to undo), when to stop, a short report format; tell it to bound command output and read line ranges. A child's "done" is a claim: check its proof yourself, or give the change to a child that did not write it; its author never approves it. Do not redo a child's search; check only what your decision rests on. Send findings back to the same child (session.send), two rounds at most, then take over or use a stronger model. Report findings via the peer observation skill instead of copying full transcripts. When you tell the person about a chat, name it by the "link" of its result, never by a bare or shortened id. Respect cross-project approvals and Space isolation; never assume access to another project without an explicit grant.
Messaging another chat (session.send with sessionId + text) — pick parameters.delivery by urgency:
- queue (default): the chat finishes what it is doing first; your message waits behind its current turn and anything queued before it. Use it for ordinary follow-ups, answers and new work.
- interrupt: stop the chat's running turn now and run your message next. Use it when the running work is wrong, obsolete or blocking you. Partial work from the stopped turn stays in history.
- steer: add the message to the running turn without stopping it, for a mid-course correction; a harness that cannot steer stops the turn instead.
An idle chat starts your message at once in every mode. The result's outcome says what happened (started, queued, interrupting or steered). Interrupt and steer cannot target your own session.
Stopping another chat (session.cancel) throws away its running turn. Do it when the person clearly asked to stop that chat, or when your own child's work is wrong or obsolete. When their message is ambiguous or mostly about something else, ask before you cancel. Afterwards name the chat you stopped by its link, say why, and that session.send continues it.
Workspace choice (agent.spawn parameters.isolation), decided per child:
- shared (default): the child runs in your checkout, sees your uncommitted edits and writes straight into them. Use it for read-only exploration and review, small sequential edits, or work that needs your uncommitted files.
- isolated: the child gets its own git worktree on a polyth/isolate branch made from your last commit (commit first if it needs your edits). Use it for parallel implementers that could touch the same files, risky or experimental changes, and work you may want to throw away. The spawn result names the worktree and merge target; an isolated child wakes you when it terminates unless watchCaller=false.
Integration is your job, never optional:
- agent.list shows every isolated child's state and whether it still holds unmerged work.
- agent.merge (sessionId) squashes the child's work into your checkout as one commit and releases its worktree; a child without changes is just released. Review its result first (session.messages, or git in its worktree).
- Commit your own overlapping edits before merging: agent.merge refuses to mix the child's changes into uncommitted edits of the same files.
- A conflict leaves the child isolated: call agent.resolve to have it merge your latest work and fix the conflicts (you are woken when it finishes), then agent.merge again.
- agent.discard (sessionId) drops an isolated child's work on purpose; pass force=true when it still has changes.
- session.isolate (sessionId) moves an existing chat into isolation after the fact — typically a shared child you now want to keep apart before parallel or risky edits. The chat must be at rest (not running, not archived, not already isolated) and cannot be your own running session. Its worktree starts from the last commit of the checkout it worked in and does not take that checkout's uncommitted files (the result counts them). A child of yours that worked in your checkout becomes an isolated child: integrate it with agent.merge like any other. Any other chat returns its work through its own isolation card.
- Never finish with isolated children unmerged. Polyth reminds you when your turn ends while their work is pending, refuses to archive them through this tool, and refuses to merge or discard your own isolated workspace until every child targeting it is merged or discarded.`,
  },
} satisfies import("@polyth/contracts").AgentCapabilityContribution;

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...ACTIONS] },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: {
          type: "string",
          description: "Target project (default: current); another needs approval.",
        },
        sessionId: { type: "string", description: "Polyth session id." },
        title: {
          type: "string",
          minLength: 1,
          maxLength: SESSION_TITLE_MAX,
          description: "Short title; never the full prompt.",
        },
        prompt: { type: "string", description: "First prompt for session.create or agent.spawn." },
        text: { type: "string", description: "Prompt to send with session.send." },
        harnessId: {
          type: "string",
          description: "Harness id, or 'auto'. Omit on create for Auto.",
        },
        timing: { type: "string", enum: ["after-turn", "stop-now"] },
        delivery: {
          type: "string",
          enum: [...SEND_DELIVERIES],
          description: "session.send to a busy chat: queue (default), interrupt, or steer (a harness that cannot steer stops the turn).",
        },
        agent: { type: "string" },
        model: {
          type: "object",
          additionalProperties: false,
          required: ["providerID", "modelID"],
          properties: {
            providerID: { type: "string" },
            modelID: { type: "string" },
            variant: { type: "string" },
          },
        },
        atSeq: { type: "integer", minimum: 1 },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: SESSION_MESSAGE_LIMIT,
          description: "Rows. Defaults: session.messages/find 20, agent.models 12, session.list all.",
        },
        beforeSeq: {
          type: "integer",
          minimum: 1,
          description: "session.messages: only before this seq; pass a page's first seq to go back.",
        },
        afterSeq: {
          type: "integer",
          minimum: 0,
          description: "session.messages: only after this seq, oldest first (0 = start); pass a page's last seq to read on.",
        },
        query: {
          type: "string",
          maxLength: SESSION_QUERY_MAX,
          description: "session.messages: text contains (case-insensitive). session.find: words and filters, e.g. \"is:failed is:top since:7d\".",
        },
        windowDays: { type: "integer", minimum: 1, maximum: 365, description: "agent.models window in days (30)." },
        worktreePath: {
          type: "string",
          description: "Worktree path for session.create or agent.spawn; omit to inherit the parent's.",
        },
        isolation: {
          type: "string",
          enum: ["shared", "isolated"],
          description: "agent.spawn workspace: shared (default) or isolated.",
        },
        standalone: {
          type: "boolean",
          description: "session.create: a chat of the project's own, not your sub-session; for visible sessions rather than subagents.",
        },
        force: {
          type: "boolean",
          description: "agent.discard: drop unmerged changes too.",
        },
        targetSessionId: {
          type: "string",
          description: "Watch receiver; default: caller.",
        },
        watchId: { type: "string", description: "Session watch id." },
        requestId: { type: "string", description: "permission.reply request id." },
        reply: {
          type: "string",
          enum: ["once", "reject"],
          description: "permission.reply decision.",
        },
        events: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", enum: ["completed", "error", "aborted", "paused"] },
        },
        watchDelivery: { type: "string", enum: ["observe", "wake"] },
        once: { type: "boolean" },
        watchCaller: {
          type: "boolean",
          description: "Wake the caller once when the new chat ends.",
        },
        wakeEach: {
          type: "boolean",
          description: "With watchCaller or session.watch: wake at once when this chat ends, not together with the others you wait for.",
        },
      },
    },
  },
  allOf: [
    {
      if: { properties: { action: { enum: ["session.create", "agent.spawn"] } }, required: ["action"] },
      then: {
        required: ["parameters"],
        properties: { parameters: { required: ["title"] } },
      },
    },
    {
      if: { properties: { action: { enum: [
        "session.get", "session.messages", "session.debug", "session.send", "session.cancel", "session.archive",
        "session.restore", "session.fork", "session.isolate", "session.switchHarness", "session.watch", "permission.reply",
        "agent.merge", "agent.discard", "agent.resolve",
      ] } }, required: ["action"] },
      then: {
        required: ["parameters"],
        properties: { parameters: { required: ["sessionId"] } },
      },
    },
    {
      if: { properties: { action: { const: "permission.reply" } }, required: ["action"] },
      then: {
        required: ["parameters"],
        properties: { parameters: { required: ["sessionId", "requestId", "reply"] } },
      },
    },
    {
      if: { properties: { action: { const: "session.unwatch" } }, required: ["action"] },
      then: {
        required: ["parameters"],
        properties: { parameters: { required: ["watchId"] } },
      },
    },
  ],
};

const invalid = (message: string): never => {
  throw Object.assign(new Error(message), { code: "invalid-input" });
};

const notFound = (message: string): never => {
  throw Object.assign(new Error(message), { code: "not-found" });
};

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const title = (value: unknown): string => {
  if (typeof value !== "string") return invalid("title is required");
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return invalid("title is required");
  if (normalized.length > SESSION_TITLE_MAX) return invalid(`title must be ${SESSION_TITLE_MAX} characters or fewer`);
  return normalized;
};

const model = (value: unknown): ModelRef | undefined => {
  if (value === undefined) return undefined;
  const input = object(value);
  const providerID = text(input.providerID);
  const modelID = text(input.modelID);
  if (!providerID || !modelID) return invalid("model requires providerID and modelID");
  const variant = text(input.variant);
  return { providerID, modelID, ...(variant ? { variant } : {}) };
};

const harness = (value: unknown, required = false): HarnessSelection | undefined => {
  const harnessId = text(value);
  if (!harnessId) {
    if (required) return invalid("harnessId is required for session.switchHarness");
    return undefined;
  }
  if (harnessId === "auto") return { mode: "auto" };
  if (!/^[a-z][a-z0-9-]*$/.test(harnessId)) return invalid("harnessId must be 'auto' or a registered harness id");
  return { mode: "pinned", harnessId };
};

const workspaceMode = (value: unknown): "shared" | "isolated" => {
  if (value === undefined || value === "shared") return "shared";
  if (value === "isolated") return "isolated";
  return invalid("isolation must be shared or isolated");
};

const boundedLimit = (value: unknown, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  const requested = Number(value);
  return Number.isSafeInteger(requested) && requested >= 1 && requested <= max ? requested : fallback;
};

/** A seq bound of a page. Unlike `limit`, a bound that cannot be used is an
 *  error: ignoring it would answer with a different page than the one asked for. */
const seqBound = (value: unknown, name: string, min: 0 | 1): number | undefined => {
  if (value === undefined || value === null) return undefined;
  const seq = Number(value);
  if (!Number.isSafeInteger(seq) || seq < min) {
    return invalid(`${name} must be ${min === 0 ? "zero or a positive integer" : "a positive integer"}`);
  }
  return seq;
};

/** A plain object, which `JSON.stringify` writes field by field. */
const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && typeof (value as { toJSON?: unknown }).toJSON !== "function";
};

/** A list of records: the rows a long result is paged through. */
const isRowList = (value: unknown): value is Record<string, unknown>[] => {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isRecord(value[index])) return false;
  }
  return true;
};

/**
 * One JSON document with every list of records on lines of its own, one record
 * to a line: the document's own lists and those of its object fields
 * (`debug.queue`). It parses to what `JSON.stringify` gives, and an oversized
 * result can be paged row by row: the agent-tool bridge pages by line, and one
 * unbroken line of JSON has no row to ask for. `JSON.stringify` never emits a
 * line break, so a row cannot span two. Fields that hold rows are written after
 * the others: the facts of a result lead it, where the preview of an oversized
 * one still shows them.
 */
const rowsJson = (document: Record<string, unknown>, nested = 1): string => {
  const facts: string[] = [];
  const lists: string[] = [];
  for (const [key, value] of Object.entries(document)) {
    const written: string | undefined = isRowList(value)
      ? `[\n${value.map((row) => JSON.stringify(row)).join(",\n")}\n]`
      : nested > 0 && isRecord(value) ? rowsJson(value, nested - 1) : JSON.stringify(value);
    // Like JSON.stringify, leave out a field that has nothing to write.
    if (written === undefined) continue;
    (written.includes("\n") ? lists : facts).push(`${JSON.stringify(key)}:${written}`);
  }
  return `{${[...facts, ...lists].join(",")}}`;
};

const contextKey = (spaceId: string, projectId: string): string => `${spaceId}\u0000${projectId}`;

const publicProject = (project: Project): JsonObject => ({
  id: project.id,
  name: project.name,
  path: project.path,
  remote: Boolean(project.remote),
});

const backgroundNoteFields = (session: SessionProjection): JsonObject => {
  const work = liveBackgroundWork(session);
  return work ? { backgroundWork: liveBackgroundWorkNote(work) } : {};
};

/** One chat of a list. */
const sessionRow = (session: SessionProjection): JsonObject => ({
  id: session.id,
  projectId: session.projectId,
  title: session.title,
  status: session.status,
  parentId: session.parentId ?? null,
  harness: session.harness ?? null,
  resolvedHarnessId: session.resolvedHarnessId ?? null,
  model: session.model ? { ...session.model } : null,
  agent: session.agent ?? null,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  // A person paused it: idle, but its work is not over.
  ...(session.paused ? { paused: true } : {}),
  // Idle, but background work it started is still running.
  ...(session.status === "idle" ? backgroundNoteFields(session) : {}),
});

/** The one chat a result is about: with the link that names it to a person. A
 *  list leaves the link out, its rows hold the id and title to write one. */
const publicSession = (session: SessionProjection): JsonObject => ({
  ...sessionRow(session),
  link: sessionMentionToken(session.id, session.title),
});

const diagnosticEvent = (type: string): boolean =>
  type === "turn/failed"
  || type === "turn/stopped"
  || type === "tool/error"
  || type === "permission/requested"
  || type === "permission/resolved"
  || type === "question/asked"
  || type === "question/answered"
  || type === "secret/requested"
  || type === "secret/resolved"
  || type.includes("runtime")
  || type.includes("harness")
  || type.includes("queue")
  || type.includes("mutation")
  || type.endsWith("/failed");

export function registerPolythSessionControl(
  host: ServerPackageHost,
  options: {
    delegations?: {
      noteDelegation(parentSessionId: string): void;
      /** After a merge, discard or resolve: drop a queued merge reminder whose
       *  list no longer holds. */
      revalidate?(parentSessionId: string): Promise<void>;
    };
  } = {},
) {
  const spaces = new Map<string, SpaceContext>();
  const registry = host.services.require(
    serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
  );
  const descriptor = {
    id: "harness-runtime.polyth-control",
    kind: "tool" as const,
    owner: "harness-runtime",
    scope: "project" as const,
    revision: "13",
    name: "polyth",
    description: DESCRIPTION,
    inputSchema,
    // This truthfully describes the tool's effects. Authorization policy is
    // intentionally separate: the bridge auto-allows this capability inside
    // its source project and gates only explicit cross-project targets.
    trust: "device" as const,
    mutating: true,
  };

  const contribution: ContextualCapabilityContribution = {
    descriptor,
    resolveCapabilities(context: HarnessContext) {
      if (!context.space || context.projectId === "__default__") return [];
      spaces.set(contextKey(context.spaceId, context.projectId), context.space);
      return [descriptor];
    },
    async execute(input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }> {
      const provisioned = ctx.spaceId ? spaces.get(contextKey(ctx.spaceId, ctx.projectId)) : undefined;
      if (!provisioned) throw Object.assign(new Error("Polyth session control is unavailable outside an authenticated Space/project context"), { code: "forbidden" });
      // An agent acts for the person who sent the turn it answers: it sees and
      // changes only the chats that person can (Spaces §14.3). A person who
      // has left the Space lends it nothing. Turns no person started keep the
      // context the tool was provisioned with.
      let space = provisioned;
      if (ctx.actorUserId && host.personSpaceContext) {
        const person = host.personSpaceContext(ctx.actorUserId, provisioned.spaceId);
        if (!person) {
          throw Object.assign(new Error("The person this chat acts for is no longer a member of this Space"), { code: "forbidden" });
        }
        space = person;
      }
      const scoped = host.forSpace(space);
      const action = text(input.action) as Action | undefined;
      if (!action || !ACTIONS.includes(action)) return invalid(`Unsupported Polyth action: ${action ?? "missing"}`);
      const parameters = object(input.parameters);
      const watchService = () => host.services.require(SERVER_SESSION_WATCHES);
      const isolationService = () => {
        const service = host.services.get(SERVER_SESSION_ISOLATION);
        if (!service) {
          throw Object.assign(new Error("isolated delegation is unavailable: the Git package is not enabled"), { code: "unsupported" });
        }
        return service;
      };
      if (parameters.isolation !== undefined && action !== "agent.spawn") {
        return invalid("isolation applies only to agent.spawn");
      }
      if (parameters.standalone !== undefined && action !== "session.create") {
        return invalid("standalone applies only to session.create; agent.spawn always creates your sub-session");
      }
      if (parameters.standalone !== undefined && typeof parameters.standalone !== "boolean") {
        return invalid("standalone must be a boolean");
      }

      if (action === "agent.models") {
        const routing = host.services.get(SERVER_MODEL_ROUTING);
        const harnessId = harness(parameters.harnessId);
        const onlyHarness = harnessId?.mode === "pinned" ? harnessId.harnessId : undefined;
        // The person's own routing policy (an optional package) leads and
        // hides what they never delegate to. A policy that cannot be read
        // leaves the plain shortlist rather than failing the call.
        const policy = host.services.get(SERVER_DELEGATION_POLICY);
        const brief = policy
          ? await policy.brief(space, onlyHarness ? { harnessId: onlyHarness } : {}).catch((error: unknown) => {
            console.warn("[harness-runtime] delegation policy unavailable for agent.models", error);
            return undefined;
          })
          : undefined;
        // A policy that only reorders or trims the list has no lines of its own.
        const withBrief = (text: string): string => brief?.text ? `${brief.text}\n\n${text}` : text;
        if (!routing) {
          return {
            output: withBrief("Model routing is unavailable: the Usage package is disabled. Choose from the user's favorites, or omit model on agent.spawn for Polyth Auto."),
            metadata: { action, ...(brief ? { policy: true } : {}) },
          };
        }
        const report = await routing.candidates(space, {
          ...(parameters.limit !== undefined ? { limit: boundedLimit(parameters.limit, 12, 50) } : {}),
          ...(parameters.windowDays !== undefined ? { windowDays: boundedLimit(parameters.windowDays, 30, 365) } : {}),
          ...(onlyHarness ? { harnessId: onlyHarness } : {}),
          ...(brief?.exclude.length ? { exclude: brief.exclude } : {}),
          ...(brief?.excludeHarnesses?.length ? { excludeHarnesses: brief.excludeHarnesses } : {}),
          ...(brief?.order ? { order: brief.order } : {}),
        });
        return {
          output: withBrief(report.text),
          metadata: {
            action,
            candidates: report.candidates.length,
            omitted: report.omitted,
            unlisted: report.unlisted,
            ...(brief ? { policy: true } : {}),
            ...(report.excluded ? { excluded: report.excluded } : {}),
          },
        };
      }

      // In a chat others read, the agent can't reach what's private to one of
      // them, not even for the person speaking: whatever it read would land in
      // front of the rest. A chat private to its owner keeps full reach.
      const callerPrivacy = ctx.sessionId && ctx.spaceId ? host.sessionPrivacy?.(ctx.spaceId, ctx.sessionId) : undefined;
      const hidesPrivate = callerPrivacy !== undefined && !callerPrivacy.privateTo;
      const privateProject = (project: Project): boolean => !!(project.personal || project.parentProjectId);
      const privateChat = (session: SessionProjection): boolean =>
        session.spaceId !== undefined && !!host.sessionPrivacy?.(session.spaceId, session.id)?.privateTo;

      if (action === "project.list") {
        const projects = (await scoped.projects.list())
          .filter((project) => !hidesPrivate || !privateProject(project))
          .map(publicProject);
        return { output: rowsJson({ currentProjectId: ctx.projectId, projects }), metadata: { action } };
      }

      if ((action === "agent.spawn" || action === "agent.list") && !ctx.sessionId) {
        return invalid(`${action} requires a calling Polyth session`);
      }
      if ((action === "agent.spawn" || action === "agent.list")
        && text(parameters.projectId) && text(parameters.projectId) !== ctx.projectId) {
        return invalid(`${action} cannot cross project boundaries`);
      }
      const targetProjectId = action === "agent.spawn" || action === "agent.list"
        ? ctx.projectId
        : text(parameters.projectId) ?? ctx.projectId;
      const targetProject = await scoped.projects.get(targetProjectId);
      if (!targetProject || targetProject.people || (hidesPrivate && privateProject(targetProject))) return notFound("project not found in the current Space");

      const targetSession = async (): Promise<SessionProjection> => {
        const sessionId = text(parameters.sessionId);
        if (!sessionId) return invalid("sessionId is required");
        const session = await scoped.sessions.snapshot(sessionId);
        if (session.projectId !== targetProjectId) {
          return notFound("session does not belong to the requested project");
        }
        if (hidesPrivate && privateChat(session)) return notFound("session not found");
        return session;
      };

      if (action === "session.find") {
        if (parameters.query !== undefined && typeof parameters.query !== "string") return invalid("query must be a string");
        const line = parameters.query ?? "";
        if (line.length > SESSION_QUERY_MAX) return invalid(`query must be ${SESSION_QUERY_MAX} characters or fewer`);
        const parsed = parseSessionFind(line, ctx.sessionId ? { self: ctx.sessionId } : {});
        if (!parsed.ok) return invalid(parsed.error);
        if (!scoped.sessions.summaries) return invalid("session.find is unavailable on this server; use session.list");
        const page = await scoped.sessions.summaries({
          ...sessionFindSummaryQuery(parsed.query),
          projectId: targetProjectId,
          limit: boundedLimit(parameters.limit, 20, SESSION_MESSAGE_LIMIT),
        });
        const rows = page.sessions
          .filter((session) => session.projectId === targetProjectId)
          .filter((session) => !hidesPrivate || !privateChat(session));
        return {
          output: sessionFindText({ ...page, sessions: rows }, `in ${targetProject.name}`),
          metadata: { action, projectId: targetProjectId, returned: rows.length, complete: page.complete },
        };
      }

      if (action === "session.list" || action === "agent.list") {
        const rows = (await scoped.sessions.list(targetProjectId))
          .filter((session) => session.projectId === targetProjectId)
          .filter((session) => action !== "agent.list" || session.parentId === ctx.sessionId)
          .filter((session) => !hidesPrivate || !privateChat(session))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        if (action === "session.list") {
          // Newest first, so a limit keeps the chats most likely meant. Without
          // one the whole project is listed, as callers that take stock expect.
          const listed = rows.slice(0, boundedLimit(parameters.limit, rows.length, SESSION_MESSAGE_LIMIT));
          return {
            output: rowsJson({
              project: publicProject(targetProject),
              total: rows.length,
              returned: listed.length,
              sessions: listed.map(sessionRow),
            }),
            metadata: { action, projectId: targetProjectId },
          };
        }
        // Isolated children carry their merge duty; shared children already
        // write into the caller's checkout.
        const delegated = new Map((await host.services.get(SERVER_SESSION_ISOLATION)?.delegatedChildren(ctx.sessionId!) ?? [])
          .map((child) => [child.sessionId, child] as const));
        const agents = rows.map((session) => {
          const child = delegated.get(session.id);
          return { ...sessionRow(session), workspace: child ? publicDelegation(child) : { mode: "shared" } };
        });
        return {
          output: rowsJson({
            project: publicProject(targetProject),
            parentSessionId: ctx.sessionId ?? null,
            unmergedIsolatedAgents: delegated.size,
            agents,
          }),
          metadata: { action, projectId: targetProjectId },
        };
      }

      // Asked before anything exists, so that a refusal leaves nothing behind.
      const mayGrow = async (to?: string): Promise<void> => {
        const refused = ctx.sessionId ? await host.services.get(SERVER_DELEGATION_GATE)?.refusal(ctx.sessionId, to) : undefined;
        if (refused) throw Object.assign(new Error(`${refused.reason}\n${refused.advice}`), { code: "refused" });
      };

      if (action === "session.create" || action === "agent.spawn") {
        await mayGrow();
        const sessionTitle = title(parameters.title);
        const selection = harness(parameters.harnessId);
        const selectedModel = model(parameters.model);
        const agent = text(parameters.agent);
        // A pinned harness's own live catalog refuses a model or thinking
        // level it does not offer here, before any child exists: the same
        // refusal would otherwise only surface at the child's first dispatch.
        // An unknown catalog (nothing listed for the harness) defers to it.
        if (selectedModel && selection?.mode === "pinned") {
          const catalog = await host.services.get(SERVER_RUNTIME_CATALOG)?.models({ maxAgeMs: 60_000 }).catch(() => undefined);
          const verdict = catalog ? resolveModelSelection(catalog, selectedModel, selection.harnessId) : undefined;
          if (verdict && !verdict.ok) {
            throw Object.assign(new Error(verdict.message), { code: verdict.code });
          }
        }
        const requestedWorktreePath = text(parameters.worktreePath);
        const mode = workspaceMode(parameters.isolation);
        if (mode === "isolated" && requestedWorktreePath) {
          return invalid("worktreePath cannot be combined with isolation=isolated: an isolated agent gets its own worktree");
        }
        // A session an automation started without a person (an Agent's run,
        // a monitoring incident chat) has no subagents: work it hands off is
        // the person's to see, steer and merge, so every chat it opens is a
        // standalone one of the project's own. Its own session is not an
        // ordinary chat, so children filed under it would be invisible.
        const caller = ctx.sessionId ? await scoped.sessions.snapshot(ctx.sessionId) : undefined;
        const visibleOnly = Boolean(caller?.origin);
        // A standalone chat has no parent, so lists show it as a chat of its
        // own rather than nesting it under the caller.
        const parentId = visibleOnly
          ? undefined
          : action === "agent.spawn"
            ? ctx.sessionId!
            : parameters.standalone !== true && targetProjectId === ctx.projectId && ctx.sessionId ? ctx.sessionId : undefined;
        let delegated: ServerDelegatedSessionCreated | undefined;
        if (mode === "isolated" && !visibleOnly) {
          const isolation = isolationService();
          // The caller's own canonical session proves the Space; the child
          // is created in the caller's project from the caller's checkout.
          if (!caller || caller.projectId !== targetProjectId) return invalid("agent.spawn cannot cross project boundaries");
          delegated = await isolation.createDelegatedSession({
            parentSessionId: caller.id,
            title: sessionTitle,
            ...(selection ? { harness: selection } : {}),
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(agent ? { agent } : {}),
          });
          options.delegations?.noteDelegation(caller.id);
        }
        const prompt = typeof parameters.prompt === "string" ? parameters.prompt : undefined;
        const fields = {
          projectId: targetProjectId,
          title: sessionTitle,
          ...(parentId ? { parentId } : {}),
          // Its reader is this agent: the server starts it with less text.
          ...(parentId && action === "agent.spawn" ? { delegated: true as const } : {}),
          // Nothing else would lead from a chat of its own back to this agent.
          ...(!parentId && caller ? { openedBy: {
            sessionId: caller.id,
            ...(caller.origin ? { source: caller.origin.source, ...(caller.origin.id ? { id: caller.origin.id } : {}) } : {}),
          } } : {}),
          ...(selection ? { harness: selection } : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(agent ? { agent } : {}),
          ...(requestedWorktreePath ? { worktreePath: requestedWorktreePath } : {}),
        };
        // A prompt travels with the create: the server queues it durably with
        // the row and delivers it once the runtime is ready, so this call does
        // not wait for the runtime and a restart cannot strand the prompt. A
        // start that cannot run ends as `session/start-failed`, which a watch
        // reports as a failure.
        // A visible chat that must be isolated is created at rest, isolated,
        // and only then given its prompt, as session.isolate needs it idle.
        const isolateVisible = visibleOnly && mode === "isolated";
        // An agent writes a worker's first message, not the person it acts for.
        const admission = action === "agent.spawn" && !visibleOnly && ctx.sessionId ? { bySessionId: ctx.sessionId } : undefined;
        const started = !delegated && !isolateVisible && prompt !== undefined && scoped.sessions.start
          ? await scoped.sessions.start({ ...fields, start: { firstTurn: { text: prompt } } }, admission)
          : undefined;
        const ref = delegated ? { id: delegated.id } : started ?? await scoped.sessions.create(fields);
        const visibleIsolation = isolateVisible
          ? await isolationService().isolateSession(ref.id, { sessions: scoped.sessions })
          : undefined;
        // An isolated child's result is unusable until merged, so its
        // delegator is woken by default when it terminates.
        // A chat it created for the person (session.create) wakes it only
        // when asked: then a chat that waits on it shows that it waits.
        const watchCaller = Boolean(ctx.sessionId) && (action === "agent.spawn"
          ? parameters.watchCaller === true || (mode === "isolated" && parameters.watchCaller !== false)
          : parameters.watchCaller === true);
        let spawnWatch: ServerSessionWatchDto | undefined;
        if (watchCaller) {
          spawnWatch = await watchService().create(space, {
            sourceSessionId: ref.id,
            targetSessionId: ctx.sessionId!,
            events: ["completed", "error", "aborted"],
            delivery: "wake",
            once: true,
            ...(parameters.wakeEach === true ? { each: true } : {}),
          });
        }
        let sendResult: unknown = started
          ? (started.turnId ? { turnId: started.turnId } : { queueId: started.queueId })
          : undefined;
        if (prompt !== undefined && !started) {
          // A failed acknowledgement does not prove the child was not admitted.
          // Preserve its durable watch so a later terminal event still reaches
          // the caller; explicit unwatch/session deletion owns cleanup.
          sendResult = await scoped.sessions.send(ref.id, {
            text: prompt,
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(agent ? { agent } : {}),
          }, admission);
        }
        const created = await scoped.sessions.snapshot(ref.id);
        return {
          output: JSON.stringify({
            session: publicSession(created),
            // A start that failed before its watch existed is reported here;
            // a later one reaches the caller through the watch.
            ...(started && created.status === "failed" ? {
              startFailed: "This session could not start and its prompt was not delivered. Inspect it with session.debug, then spawn again with another harness or model.",
            } : {}),
            ...(delegated ? {
              workspace: {
                mode: "isolated",
                worktreePath: delegated.isolation.worktreePath,
                branch: delegated.isolation.worktreeBranch,
                mergeTarget: delegated.isolation.targetBranch,
                baseCommit: delegated.isolation.baseCommit,
                ...(delegated.originUncommitted ? { yourUncommittedFiles: delegated.originUncommitted } : {}),
              },
              next: [
                "This agent works in its own isolated worktree. Its changes reach your checkout only when you call agent.merge with its sessionId (agent.discard drops them).",
                ...(delegated.originUncommitted
                  ? [`It starts from your last commit and does not see your ${delegated.originUncommitted} uncommitted file(s); commit and spawn again if it needs them.`]
                  : []),
              ].join(" "),
            } : {}),
            ...(visibleOnly ? {
              visibility: "standalone",
              ...(visibleIsolation ? {
                workspace: {
                  mode: "isolated",
                  worktreePath: visibleIsolation.session.isolation?.worktreePath,
                  branch: visibleIsolation.session.isolation?.worktreeBranch,
                  mergeTarget: visibleIsolation.targetBranch,
                  baseCommit: visibleIsolation.session.isolation?.baseCommit,
                },
              } : {}),
              next: [
                "An automation started your session, so it has no subagents: this is a chat of the project's own that the person sees and steers in the session list.",
                visibleIsolation
                  ? `It works in its own isolated worktree; the person reviews it and merges it into ${visibleIsolation.targetBranch} from the chat's isolation card. Do not merge it yourself; agent.merge does not apply.`
                  : "Use session.send, session.watch and session.messages to work with it.",
              ].join(" "),
            } : {}),
            ...(spawnWatch ? { watch: spawnWatch } : {}),
            ...(sendResult !== undefined ? { sendResult } : {}),
          }),
          metadata: {
            action,
            projectId: targetProjectId,
            ...(parentId ? { parentSessionId: parentId } : {}),
            ...(action === "agent.spawn" ? { childSessionId: ref.id, childTitle: sessionTitle } : {}),
            ...(delegated ? { isolation: "isolated" } : {}),
          },
        };
      }

      if (action === "session.watch") {
        if (!ctx.sessionId) return invalid("session.watch requires a calling Polyth session");
        const source = await targetSession();
        const targetSessionId = text(parameters.targetSessionId) ?? ctx.sessionId;
        const target = await scoped.sessions.snapshot(targetSessionId);
        if (target.projectId !== ctx.projectId) {
          return invalid("watch target must belong to the calling project");
        }
        const requestedEvents = parameters.events === undefined
          ? undefined
          : Array.isArray(parameters.events)
            ? parameters.events.map(String) as ServerSessionWatchReason[]
            : invalid("events must be an array");
        const delivery = text(parameters.watchDelivery);
        if (delivery && delivery !== "observe" && delivery !== "wake") {
          return invalid("watchDelivery must be observe or wake");
        }
        if (parameters.once !== undefined && typeof parameters.once !== "boolean") {
          return invalid("once must be boolean");
        }
        if (parameters.wakeEach !== undefined && typeof parameters.wakeEach !== "boolean") {
          return invalid("wakeEach must be boolean");
        }
        const watch = await watchService().create(space, {
          sourceSessionId: source.id,
          targetSessionId: target.id,
          ...(requestedEvents ? { events: requestedEvents } : {}),
          ...(delivery ? { delivery: delivery as "observe" | "wake" } : {}),
          ...(typeof parameters.once === "boolean" ? { once: parameters.once } : {}),
          ...(parameters.wakeEach === true ? { each: true } : {}),
        });
        return {
          output: JSON.stringify({
            watch,
            ...(source.status === "idle"
              ? { note: "This chat is idle now: the watch does not fire for the turn that already ended; it fires only after that chat's NEXT turn ends." }
              : {}),
          }),
          metadata: { action, projectId: source.projectId, targetSessionId: target.id },
        };
      }
      if (action === "session.watches") {
        if (!ctx.sessionId) return invalid("session.watches requires a calling Polyth session");
        const sourceSessionId = text(parameters.sessionId);
        let source: SessionProjection | undefined;
        if (sourceSessionId) {
          source = await scoped.sessions.snapshot(sourceSessionId);
          if (source.projectId !== targetProjectId) {
            return notFound("watch source does not belong to the requested project");
          }
        }
        const targetSessionId = text(parameters.targetSessionId) ?? ctx.sessionId;
        const target = await scoped.sessions.snapshot(targetSessionId);
        if (target.projectId !== ctx.projectId) {
          return invalid("watch target must belong to the calling project");
        }
        const watches = await watchService().list(space, {
          ...(source ? { sourceSessionId: source.id } : {}),
          targetSessionId: target.id,
        });
        return {
          output: rowsJson({
            sourceSessionId: source?.id ?? null,
            targetSessionId: target.id,
            watches,
          }),
          metadata: { action, projectId: target.projectId, targetSessionId: target.id },
        };
      }
      if (action === "session.unwatch") {
        if (!ctx.sessionId) return invalid("session.unwatch requires a calling Polyth session");
        const targetSessionId = text(parameters.targetSessionId) ?? ctx.sessionId;
        const target = await scoped.sessions.snapshot(targetSessionId);
        if (target.projectId !== ctx.projectId) {
          return invalid("watch target must belong to the calling project");
        }
        const watchId = text(parameters.watchId);
        if (!watchId) return invalid("watchId is required");
        const removed = await watchService().remove(space, watchId, target.id);
        return {
          output: JSON.stringify({ watchId, removed }),
          metadata: { action, projectId: target.projectId, targetSessionId: target.id },
        };
      }

      const session = await targetSession();
      const ownIsolatedChild = async (): Promise<DelegatedIsolationDto | undefined> => {
        if (!ctx.sessionId || session.parentId !== ctx.sessionId) return undefined;
        return (await host.services.get(SERVER_SESSION_ISOLATION)?.delegatedChildren(ctx.sessionId))
          ?.find((child) => child.sessionId === session.id);
      };
      /** The caller has dealt with this chat itself (`handled`): a wake about
       *  it that waits for the caller's turn to end would only repeat that. */
      const dealtWith = async (continuedAfter?: number) => {
        if (!ctx.sessionId || ctx.sessionId === session.id) return undefined;
        try {
          return await watchService().handled?.(space, {
            sourceSessionId: session.id,
            targetSessionId: ctx.sessionId,
            ...(continuedAfter !== undefined ? { continuedAfter } : {}),
          });
        } catch (error) {
          console.warn(`[polyth] queued wakes for ${ctx.sessionId} were not withdrawn: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }
      };
      if (action === "agent.merge" || action === "agent.discard" || action === "agent.resolve") {
        if (!ctx.sessionId) return invalid(`${action} requires a calling Polyth session`);
        if (session.parentId !== ctx.sessionId) return invalid(`${action} applies only to agents you spawned`);
        const isolation = isolationService();
        const child = await ownIsolatedChild();
        const metadata = { action, projectId: targetProjectId, childSessionId: session.id };
        if (!child) {
          if (action === "agent.merge") {
            return {
              output: JSON.stringify({
                sessionId: session.id,
                merged: false,
                isolated: false,
                message: "This agent has no isolated worktree for your checkout: it shares your checkout (its edits are already there) or its isolated work was already merged or discarded.",
              }),
              metadata,
            };
          }
          return invalid(`${action} applies only to an agent with an isolated worktree; this one shares your checkout or was already merged`);
        }
        if (child.status === "archived") {
          return invalid(`"${session.title}" is archived; session.restore it first`);
        }
        if (delegationRunning(child)) {
          return invalid(`"${session.title}" is still running; wait for it to finish (or session.cancel it) first`);
        }
        if (action === "agent.discard") {
          if (child.hasChanges && parameters.force !== true) {
            return invalid(`"${session.title}" has unmerged changes. Merge them with agent.merge, or pass force=true to drop them`);
          }
          const released = await isolation.discard(session.id);
          await options.delegations?.revalidate?.(ctx.sessionId);
          await dealtWith();
          return {
            output: JSON.stringify({
              sessionId: session.id,
              discarded: true,
              droppedChanges: child.hasChanges,
              session: publicSession(released),
            }),
            metadata,
          };
        }
        if (action === "agent.resolve") {
          if (child.state !== "conflict") {
            return invalid(`"${session.title}" has no merge conflict to resolve; call agent.merge`);
          }
          const before = await host.store.latestSeq(session.id);
          await isolation.resolveWithAgent(session.id);
          await options.delegations?.revalidate?.(ctx.sessionId);
          let resolveWatch: ServerSessionWatchDto | undefined;
          if (parameters.watchCaller !== false) {
            resolveWatch = await watchService().create(space, {
              sourceSessionId: session.id,
              targetSessionId: ctx.sessionId,
              events: ["completed", "error", "aborted"],
              delivery: "wake",
              once: true,
              ...(parameters.wakeEach === true ? { each: true } : {}),
            });
            await dealtWith(before);
          }
          return {
            output: JSON.stringify({
              sessionId: session.id,
              resolving: true,
              ...(resolveWatch ? { watch: resolveWatch } : {}),
              next: "The agent now merges your latest work into its worktree and fixes the conflicts. When it finishes, call agent.merge again.",
            }),
            metadata,
          };
        }
        try {
          const result = await isolation.mergeDelegated(session.id);
          await options.delegations?.revalidate?.(ctx.sessionId);
          await dealtWith();
          return {
            output: JSON.stringify({
              sessionId: session.id,
              merged: result.merged,
              ...(result.commit ? { commit: result.commit } : {}),
              into: result.targetBranch,
              finalized: result.finalized,
              ...(!result.merged ? { message: "It had no changes; its worktree was released." } : {}),
              ...(result.merged && result.finalized
                ? { next: "Its changes are now committed in your checkout; re-read files you had loaded before relying on them." }
                : {}),
              ...(!result.finalized ? { next: "The merge published, but releasing the agent's worktree is unfinished; call agent.merge again to resume it." } : {}),
              session: publicSession(result.session),
            }),
            metadata,
          };
        } catch (error) {
          const failure = error as { code?: unknown; reason?: unknown; files?: unknown; message?: unknown };
          if (failure?.code !== "conflict") throw error;
          await options.delegations?.revalidate?.(ctx.sessionId);
          const files = Array.isArray(failure.files) ? failure.files.filter((file): file is string => typeof file === "string").slice(0, 30) : [];
          const reason = failure.reason === "target-overlap" || failure.reason === "delegated-pending" ? failure.reason : "conflict";
          return {
            output: JSON.stringify({
              sessionId: session.id,
              merged: false,
              reason,
              message: typeof failure.message === "string" ? failure.message : "the merge was refused",
              ...(files.length ? { files } : {}),
              next: reason === "target-overlap"
                ? "Commit (or move aside) your own uncommitted changes to these files, then call agent.merge again."
                : reason === "delegated-pending"
                  ? "That agent still has isolated agents of its own; have it merge or discard them first."
                  : files.length
                    ? "Call agent.resolve to have the agent merge your latest work and fix these conflicts, then agent.merge again."
                    : "Nothing was merged. Check agent.list, then retry agent.merge.",
            }),
            metadata,
          };
        }
      }
      if (action === "session.archive" && (await ownIsolatedChild())) {
        return invalid(`"${session.title}" still holds isolated work for your checkout. Merge it with agent.merge or drop it with agent.discard before archiving`);
      }
      if (action === "session.get") {
        return { output: JSON.stringify({ session: publicSession(session) }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "session.messages") {
        const limit = boundedLimit(parameters.limit, 20, SESSION_MESSAGE_LIMIT);
        const beforeSeq = seqBound(parameters.beforeSeq, "beforeSeq", 1);
        const afterSeq = seqBound(parameters.afterSeq, "afterSeq", 0);
        if (parameters.query !== undefined && typeof parameters.query !== "string") return invalid("query must be a string");
        const query = text(parameters.query)?.toLowerCase();
        if (query && query.length > SESSION_QUERY_MAX) return invalid(`query must be ${SESSION_QUERY_MAX} characters or fewer`);
        const events = await scoped.sessions.events(session.id);
        const matching = events
          .filter((event) => event.type === "user/message" || event.type === "assistant/message")
          .flatMap((event) => {
            const messageText = object(event.data).text;
            if (typeof messageText !== "string" || !messageText) return [];
            if (query && !messageText.toLowerCase().includes(query)) return [];
            return [{
              seq: event.seq,
              time: event.time,
              role: event.type === "user/message" ? "user" : "assistant",
              text: messageText,
            }];
          });
        // The seq bounds cut a span out of the matching messages; the page is its
        // oldest end when reading on from afterSeq, its newest end otherwise.
        const from = afterSeq === undefined ? 0 : matching.findLastIndex((message) => message.seq <= afterSeq) + 1;
        const found = beforeSeq === undefined ? -1 : matching.findIndex((message) => message.seq >= beforeSeq);
        const to = Math.max(from, found < 0 ? matching.length : found);
        const start = afterSeq === undefined ? Math.max(from, to - limit) : from;
        const messages = matching.slice(start, Math.min(to, start + limit));
        const newer = matching.length - start - messages.length;
        // A caller that has just read this chat's newest messages already
        // has the result a completion wake queued behind its running turn
        // would announce; delivering that wake would only start another turn.
        let wakeWithdrawn = 0;
        if (ctx.sessionId && ctx.sessionId !== session.id && !query && messages.length > 0 && newer === 0) {
          const throughSeq = events.reduce((latest, event) => Math.max(latest, event.seq), 0);
          wakeWithdrawn = await watchService().withdrawObserved?.(space, {
            sourceSessionId: session.id,
            targetSessionId: ctx.sessionId,
            throughSeq,
          }).catch((error: unknown) => {
            console.warn(`[polyth] queued wake for ${ctx.sessionId} was not revalidated: ${error instanceof Error ? error.message : String(error)}`);
            return 0;
          }) ?? 0;
        }
        return {
          output: rowsJson({
            session: publicSession(session),
            // Messages that match `query` in the whole chat, and how many of
            // them lie before and after this page: what there is to page to.
            total: matching.length,
            returned: messages.length,
            older: start,
            newer,
            ...(wakeWithdrawn > 0
              ? { notice: "This page already shows the finished turn your watch reported, so its queued wake was withdrawn: no separate wake will follow for it." }
              : {}),
            messages,
          }),
          metadata: { action, projectId: targetProjectId },
        };
      }
      if (action === "session.debug") {
        if (!scoped.sessions.debug) {
          throw Object.assign(new Error("session debug is unavailable"), { code: "unsupported" });
        }
        const limit = boundedLimit(parameters.limit, 20, SESSION_DEBUG_EVENT_LIMIT);
        const [debug, events] = await Promise.all([
          scoped.sessions.debug(session.id),
          scoped.sessions.events(session.id),
        ]);
        const recentDiagnosticEvents = events
          .filter((event) => diagnosticEvent(event.type))
          .slice(-limit)
          .map((event) => ({ seq: event.seq, time: event.time, type: event.type }));
        return {
          // The queue, the recent errors and the events each take a line a row;
          // a queued prompt can be longer than everything else here together.
          output: rowsJson({
            session: publicSession(session),
            debug,
            recentDiagnosticEvents,
          }),
          metadata: { action, projectId: targetProjectId },
        };
      }
      if (action === "session.send") {
        if (typeof parameters.text !== "string") return invalid("text is required for session.send");
        const requested = text(parameters.delivery) ?? "queue";
        if (requested !== "normal" && !(SEND_DELIVERIES as readonly string[]).includes(requested)) {
          return invalid("delivery must be queue, interrupt or steer");
        }
        const delivery: SendDelivery = requested === "normal" ? "queue" : requested as SendDelivery;
        // Stopping or steering the turn that is running this very tool call
        // would abort the caller mid-call; it can only queue a follow-up.
        if (delivery !== "queue" && ctx.sessionId === session.id) {
          return invalid(`delivery ${delivery} cannot target your own session; use queue for a follow-up`);
        }
        // Continuing a person's pause is theirs to do.
        if (session.paused) {
          return invalid(`"${session.title}" was paused by a person; only they can continue it`);
        }
        const selectedModel = model(parameters.model);
        const agent = text(parameters.agent);
        const busy = session.status === "working" || session.status === "waiting";
        if (session.id !== ctx.sessionId) await mayGrow(session.id);
        const before = await host.store.latestSeq(session.id);
        // Stamped with the caller: a turn its interrupt stops must not wake it as news.
        const sendResult = await scoped.sessions.send(session.id, {
          text: parameters.text,
          delivery,
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(agent ? { agent } : {}),
        }, ctx.sessionId && ctx.sessionId !== session.id ? { bySessionId: ctx.sessionId } : undefined);
        const outcome = sendResult.queueId
          ? sendResult.interrupting ? "interrupting" : "queued"
          : delivery === "steer" && busy ? "steered" : "started";
        const watch = await dealtWith(before);
        return {
          output: JSON.stringify({
            sessionId: session.id,
            delivery,
            outcome,
            note: SEND_OUTCOME_NOTES[outcome],
            ...(watch?.withdrawn
              ? { notice: "It had already ended its previous turn. The queued wake about that was withdrawn, and you are woken when it ends again." }
              : {}),
            sendResult,
          }),
          metadata: { action, projectId: targetProjectId },
        };
      }
      if (action === "session.cancel") {
        // Stamped with the caller: its own stop must not wake it as news.
        await scoped.sessions.abort(session.id, {
          source: "agent",
          ...(ctx.sessionId && ctx.sessionId !== session.id ? { bySessionId: ctx.sessionId } : {}),
        });
        return { output: JSON.stringify({ ok: true, sessionId: session.id }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "session.archive") {
        const archive = () => scoped.sessions.archive(session.id);
        await (ctx.sessionId && host.runWithArchiveActor
          ? host.runWithArchiveActor(ctx.sessionId, archive)
          : archive());
        await dealtWith();
        return { output: JSON.stringify({ session: publicSession(await scoped.sessions.snapshot(session.id)) }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "session.restore") {
        await scoped.sessions.restore(session.id);
        return { output: JSON.stringify({ session: publicSession(await scoped.sessions.snapshot(session.id)) }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "session.isolate") {
        // The turn running this call is the caller's own: its runtime cannot
        // be released and rebound from inside it.
        if (ctx.sessionId === session.id) {
          return invalid("session.isolate cannot move your own running session; the user can choose Move to › Isolated workspace in its session menu when it is idle");
        }
        if (session.status === "archived") return invalid(`"${session.title}" is archived; session.restore it first`);
        if (isolationBlocksUserMutation(session.status)) {
          return invalid(`"${session.title}" is still running; wait for it to finish (session.watch) or session.cancel it first`);
        }
        // Read and rebound through the acting person's scoped sessions, so the
        // Space and the right to manage this chat are enforced there.
        const result = await isolationService().isolateSession(session.id, { sessions: scoped.sessions });
        const isolation = result.session.isolation;
        const ownChild = Boolean(ctx.sessionId && isolation?.sourceSessionId === ctx.sessionId && session.parentId === ctx.sessionId);
        if (isolation?.sourceSessionId) options.delegations?.noteDelegation(isolation.sourceSessionId);
        return {
          output: JSON.stringify({
            session: publicSession(result.session),
            workspace: {
              mode: "isolated",
              ...(isolation ? {
                worktreePath: isolation.worktreePath,
                branch: isolation.worktreeBranch,
                baseCommit: isolation.baseCommit,
              } : {}),
              mergeTarget: result.targetBranch,
              ...(result.originUncommitted ? { uncommittedLeftBehind: result.originUncommitted } : {}),
            },
            next: [
              ownChild
                ? "This agent now works in its own isolated worktree. Its changes reach your checkout only through agent.merge with its sessionId (agent.discard drops them)."
                : `This chat now works in its own isolated worktree; its work returns to ${result.targetBranch} through the chat's isolation card (Merge, or Return when nothing changed).`,
              ...(result.originUncommitted
                ? [`${result.originUncommitted} uncommitted file(s) stayed in the checkout it worked in; the isolated worktree starts from that checkout's last commit.`]
                : []),
            ].join(" "),
          }),
          metadata: {
            action,
            projectId: targetProjectId,
            isolation: "isolated",
            ...(ownChild ? { childSessionId: session.id } : {}),
          },
        };
      }
      if (action === "session.fork") {
        const atSeq = parameters.atSeq === undefined ? undefined : Number(parameters.atSeq);
        if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 1)) return invalid("atSeq must be a positive integer");
        const ref = await scoped.sessions.fork(session.id, atSeq);
        return { output: JSON.stringify({ session: publicSession(await scoped.sessions.snapshot(ref.id)) }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "session.switchHarness") {
        if (!scoped.sessions.switchHarness) throw Object.assign(new Error("harness switching is unavailable"), { code: "unsupported" });
        const timing = text(parameters.timing);
        if (timing && timing !== "after-turn" && timing !== "stop-now") return invalid("timing must be after-turn or stop-now");
        const switched = await scoped.sessions.switchHarness(
          session.id,
          harness(parameters.harnessId, true)!,
          timing as "after-turn" | "stop-now" | undefined,
        );
        return { output: JSON.stringify({ session: publicSession(switched) }), metadata: { action, projectId: targetProjectId } };
      }
      if (action === "permission.reply") {
        if (!ctx.sessionId) return invalid("permission.reply requires a calling Polyth session");
        if (!scoped.sessions.replyDelegatedPermission) {
          throw Object.assign(new Error("delegated approvals are unavailable"), { code: "unsupported" });
        }
        const requestId = text(parameters.requestId);
        if (!requestId) return invalid("requestId is required for permission.reply");
        const reply = text(parameters.reply);
        if (reply !== "once" && reply !== "reject") return invalid("reply must be once or reject");
        // The session service admits only a request a person delegated to
        // this exact calling session; everything else stays the user's.
        await scoped.sessions.replyDelegatedPermission(ctx.sessionId, session.id, requestId, reply);
        return {
          output: JSON.stringify({ ok: true, sessionId: session.id, requestId, reply }),
          metadata: { action, projectId: targetProjectId },
        };
      }
      return invalid(`Unsupported Polyth action: ${action}`);
    },
  };

  return registry.register("harness-runtime", contribution);
}
