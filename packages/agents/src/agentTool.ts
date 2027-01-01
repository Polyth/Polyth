// `polyth_agents` agent tool and its skill: how a chat agent lists, creates,
// changes and wakes Polyth Agents — the named agents of the Agents page that
// wake on a schedule, a heartbeat or on demand and keep a notebook. Without
// it a chat asked to "create an agent in Polyth" has no way to do so.
// Server-only; it acts for the person of the turn, who owns what it creates.
import type { AgentCapabilityContribution, JsonObject, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import type { AgentEventSourceDescriptor } from "@polyth/plugins";
import { MAX_EVENT_TRIGGERS, type AgentEventTrigger } from "./agentEvents.ts";
import { defaultCheckIns } from "./agentHeartbeat.ts";
import { AGENT_ICON_IDS, zoneOf } from "./agentPrompt.ts";
import { AGENTS_PACKAGE_ID } from "./agentSession.ts";
import type { AgentColor, AgentNotifyPolicy, ScheduleService, ScheduleTask, ScheduleTaskInput } from "./index.ts";

export { AGENTS_PACKAGE_ID };
export const AGENTS_TOOL_ID = "agents.tool";
export const AGENTS_SKILL_ID = "agents.skill";
export const AGENTS_TOOL_NAME = "polyth_agents";

const ACTIONS = ["list", "get", "create", "update", "run", "next-wake"] as const;
type Action = typeof ACTIONS[number];
const COLORS: readonly AgentColor[] = ["neutral", "blue", "green", "amber", "purple", "red"];
const NOTIFY: readonly AgentNotifyPolicy[] = ["alerts", "updates", "off"];
/** Placeholder clock of an on-demand agent; it never fires while manualOnly. */
const ON_DEMAND_CRON = "0 9 * * 1";

interface AgentsToolDeps {
  service: ScheduleService;
  /** The person's context in the Space, or undefined (no such member). */
  personSpace(userId: string, spaceId: string): SpaceContext | undefined;
  /** The project as this person sees it, or undefined. */
  project(space: SpaceContext, projectId: string): Promise<{ id: string; name?: string } | undefined>;
  /** "own" | "admin" | "none", as the HTTP routes decide it. */
  access(space: SpaceContext, task: ScheduleTask): "own" | "admin" | "none";
  /** Registered integration event sources (GitHub, Monitoring…). */
  sources?(): AgentEventSourceDescriptor[];
  /** The notes for the next wake that may be shown; all of them without it. */
  notes?(task: ScheduleTask): ScheduleTask["nextWake"];
}

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "list: this project's agents. get. create. update: your own. run: wake now, optional message. next-wake: hold a message for the next wake; runs nothing now.",
    },
    agentId: { type: "string", description: "Agent id (all but list/create)." },
    projectId: { type: "string", description: "Default: this project." },
    name: { type: "string", description: "create/update: name." },
    charter: {
      type: "string",
      description: "create/update: standing instructions, second person: who it is, tone, what it watches, does, never does.",
    },
    description: { type: "string", description: "create/update: card line, max 280." },
    icon: { type: "string", enum: [...AGENT_ICON_IDS], description: "create/update: glyph." },
    color: { type: "string", enum: [...COLORS], description: "create/update: colour." },
    // Removing a clock or a heartbeat is a `null`, so the schema has to allow
    // one: a harness that validates arguments against it drops an unexpected
    // null and the update silently keeps the old wake.
    schedule: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["cron", "timeZone"],
          properties: {
            cron: { type: "string", description: "e.g. \"0 9 * * 1-5\"." },
            timeZone: { type: "string", description: "IANA zone." },
          },
        },
        { type: "null" },
      ],
      description: "create/update: five-field cron, at most hourly. Omit for on-demand/heartbeat only; null on update removes.",
    },
    heartbeat: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["everyMinutes", "timeZone"],
          properties: {
            everyMinutes: { type: "integer", minimum: 10, maximum: 1440 },
            random: { type: "boolean", description: "true: check in at random moments around everyMinutes, less often while quiet." },
            light: { type: "boolean", description: "true: each check runs in a short conversation of its own (cheaper)." },
            timeZone: { type: "string", description: "IANA zone." },
            activeFrom: { type: "integer", description: "Active hours start, minutes after midnight (540=09:00)." },
            activeTo: { type: "integer", description: "Active hours end (exclusive), same unit." },
            checklist: { type: "string", description: "Check each beat; empty = charter." },
          },
        },
        { type: "null" },
      ],
      description: "create/update: light check-in; quiet unless needed. Omit on create for random check-ins a few times a day; null = none, on update turns off.",
    },
    beatModel: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["providerID", "modelID", "harnessId"],
          properties: {
            providerID: { type: "string" },
            modelID: { type: "string" },
            variant: { type: "string" },
            harnessId: { type: "string" },
          },
        },
        { type: "null" },
      ],
      description: "create/update: model for light checks only; null = the agent's own.",
    },
    memory: {
      type: "string",
      enum: ["rolling", "fresh"],
      description: "create: rolling (default) keeps one conversation that remembers earlier runs; fresh restarts each run from charter+notebook. Heartbeat needs rolling.",
    },
    notebook: { type: "string", description: "create/update: facts it starts from and keeps current (preferences, constraints)." },
    duties: { type: "array", items: { type: "string" }, description: "create/update: what it looks after all the time, with no date, one text each; every wake carries the list, so keep it out of the charter. Update replaces all (`get` shows them); [] clears." },
    notify: { type: "string", enum: [...NOTIFY], description: "create/update: when a run notifies (default alerts)." },
    enabled: { type: "boolean", description: "create/update: false pauses (default true)." },
    eventTriggers: {
      type: "array",
      maxItems: MAX_EVENT_TRIGGERS,
      description: "create/update: event wakes, instead of or besides a clock. Update replaces all; [] removes. `list` names sources, event types, fields. integration: (source, on); session: a chat of this project finished (on: completed|failed|stopped); agent: another agent's run finished (agentId, on: ok|failed). filters e.g. {\"field\":\"repo\",\"op\":\"equals\",\"value\":\"owner/name\"}; none = the project's own github repo. Webhooks, wake scripts: Agents page.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "on"],
        properties: {
          id: { type: "string", description: "Short lowercase id, unique per agent." },
          kind: { type: "string", enum: ["integration", "session", "agent"] },
          source: { type: "string", description: "integration source, e.g. github." },
          agentId: { type: "string", description: "agent: whose runs wake it." },
          on: { type: "array", items: { type: "string" }, description: "Event types or outcomes." },
          filters: {
            type: "array",
            maxItems: 8,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["field", "op", "value"],
              properties: {
                field: { type: "string" },
                op: { type: "string", enum: ["equals", "not-equals", "contains", "not-contains"] },
                value: { type: "string" },
              },
            },
          },
          pace: {
            type: "object",
            additionalProperties: false,
            description: "Default: 1 min quiet, newest event, max 6/hour.",
            properties: {
              quietMs: { type: "integer", minimum: 0, description: "Wait after the last event." },
              coalesce: { type: "string", enum: ["latest", "batch"], description: "batch: one run for all waiting events." },
              maxPerHour: { type: "integer", minimum: 1, maximum: 60 },
            },
          },
        },
      },
    },
    message: { type: "string", description: "run: text from the person. next-wake: self-contained task." },
  },
};

export const agentsSkill: AgentCapabilityContribution = {
  descriptor: {
    id: AGENTS_SKILL_ID,
    kind: "skill",
    owner: AGENTS_PACKAGE_ID,
    scope: "deployment",
    revision: "4",
    name: "polyth-agents",
    title: "Polyth Agents",
    description: "Create, change, list and wake Polyth Agents: named agents that live on the Agents page, wake on a schedule, heartbeat, events or on demand, and keep a notebook.",
    instructions: `A Polyth Agent is a named, long-lived agent of a project that lives on Polyth's Agents page. It has a charter (standing instructions and character), a notebook (what it knows), and wakes on a schedule, on a heartbeat, on events or when the person runs it; every run is its own Polyth conversation the person can read and answer.
When the user asks to create, make or set up an agent "in Polyth" (any language, for example "створи агента в Політі", "агент Політу"), or describes a persistent assistant or persona with a name, make a Polyth Agent with ${AGENTS_TOOL_NAME} action "create". This is not a delegated child session (agent.spawn), not a harness agent file (.opencode/agents, .claude/agents) and not a persona written into AGENTS.md; do not substitute those.
Before creating: call ${AGENTS_TOOL_NAME} action "list" so you do not duplicate an agent of the same name (update it instead). Write the charter to the agent in the second person from everything the user said — its name, role, character and tone, what it watches, how and when it asks questions, what it suggests, its boundaries — and keep the user's language. Put facts it should start from (preferences, constraints, known context from memory or this chat) in the notebook, not the charter. Choose a fitting icon and colour.
When to wake: use the schedule or heartbeat the user asked for. A proactive companion that checks in "sometimes" or "if we have not talked for a while" fits a heartbeat with daytime active hours (for example every 240 minutes, 09:00–21:00) in the user's time zone; ask for the time zone if you cannot tell it. When the agent should react to something happening — new commits, issues, pull requests, comments, discussions or releases in a GitHub repository, a Monitoring alert, a chat of the project finishing, another agent's run — give it eventTriggers instead of polling on a heartbeat: action "list" names the event sources with their types and filter fields (GitHub watches the repository of a "repo equals owner/name" filter). With no timing at all, leave heartbeat out: a new agent with rolling memory checks in a few times a day at random moments by itself, slows down while nothing happens and stops once it has nothing to look after. Pass heartbeat null for an agent that must only run when asked, and use a fixed everyMinutes without random only when the interval matters. Light checks (heartbeat.light, on by default) run in a short conversation of their own and may use a cheaper model via beatModel. Keep rolling memory unless the user wants every run to start fresh.
After creating, report the agent's name and id and that it is on the Agents page; wake it with action "run" only when the user asks. When the user wants an agent to do something at its next wake (next run, next time) rather than now, use action "next-wake" with that request as the message: it waits on the agent's page and its next wake that is not a conversation carries it once. When the user wants an agent to look after something from now on, with no date, put it in "duties" rather than the charter. Change an existing agent with action "update" (only the fields to change). Agents defined by a repository file (.agents/agents/*.md) are changed by editing that file.
Once a week Polyth may review an agent's runs in a separate chat and suggest changes on the agent's planner. Only the person accepts or declines them, and only the person can switch the review off: on the agent's page, behind the three dots, under Fine-tuning.`,
  },
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const forbidden = (message: string): Error => Object.assign(new Error(message), { code: "forbidden" });

const date = (at: number | null | undefined): string =>
  at ? new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "never";

/** When an agent wakes, in a few words. */
export function wakes(task: ScheduleTask): string {
  const parts: string[] = [];
  if (!task.manualOnly) {
    const cadence = task.cadence;
    parts.push(cadence.kind === "cron" ? `schedule ${cadence.expression} (${cadence.timeZone})`
      : cadence.kind === "every" ? `every ${cadence.everyMinutes} min`
        : `once at ${date(cadence.at)}`);
  }
  if (task.heartbeat) {
    const beat = task.heartbeat;
    const clock = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    const window = beat.activeFrom !== undefined && beat.activeTo !== undefined ? ` ${clock(beat.activeFrom)}–${clock(beat.activeTo)}` : "";
    parts.push(`heartbeat ${beat.random ? "at random, about " : ""}every ${beat.everyMinutes} min${window} (${beat.timeZone})${beat.light ? `, light${task.beatModel ? ` on ${task.beatModel.modelID}` : ""}` : ""}`);
  }
  if (task.eventTriggers?.length) parts.push(`${task.eventTriggers.length} event wake${task.eventTriggers.length === 1 ? "" : "s"}`);
  return parts.length ? parts.join(", ") : "on demand only";
}

/** Timers this long, this many within a day, are a clock and not a wait. */
const CLOCK_TIMER_SECONDS = 30 * 60;
const CLOCK_TIMERS = 2;

/** Said to an agent in place of a timer that only keeps time: its own clock
 *  wakes it already, and each such timer is one more turn over its whole
 *  conversation, beside its runs. Undefined: the timer may be set. */
export function clockTimerAnswer(task: ScheduleTask, timer: { seconds: number; earlier: readonly number[] }): string | undefined {
  const before = timer.earlier.filter((seconds) => seconds >= CLOCK_TIMER_SECONDS).length;
  if (timer.seconds < CLOCK_TIMER_SECONDS || before < CLOCK_TIMERS) return undefined;
  const change = task.source === "loop-file" ? `it is set in ${task.sourcePath ?? "your repository file"}`
    : `change it with ${AGENTS_TOOL_NAME} (in polyth_more_tools when your tool list lacks it) {"action":"update","agentId":"${task.id}","schedule":{"cron":"0 * * * *","timeZone":"${zoneOf(task) ?? "UTC"}"}}`;
  return [
    `long timers already woke you ${before} times in the last day, and each such wake re-reads this whole conversation for one look. You are the Polyth Agent “${task.title || "Untitled"}” and have a clock of your own; it wakes you: ${wakes(task)}. Do what fits, then finish with your Report line:`,
    `- A regular check belongs to that clock. If it wakes you too rarely, ${change}.`,
    "- For something a command can tell, let a bounded background shell loop run it and create a file once it is so, and wait on that file.",
    "- For one later look, add a line \"Remember: <what to look at, and when>\": your next wake reads it.",
  ].join("\n");
}

const summary = (task: ScheduleTask): string =>
  `- ${task.id} · “${task.title || "Untitled"}”${task.description ? ` — ${task.description}` : ""} · ${task.enabled ? "active" : "paused"} · wakes: ${wakes(task)} · last run ${date(task.lastRunAt)}${task.source === "loop-file" ? ` · defined by ${task.sourcePath ?? "a repository file"}` : ""}`;

/** Fields shared by create and update, from untrusted tool input. */
function fieldsOf(input: JsonObject): Partial<ScheduleTaskInput> {
  const out: Partial<ScheduleTaskInput> = {};
  const name = text(input.name);
  if (name) out.title = name.slice(0, 120);
  const charter = text(input.charter);
  if (charter) out.prompt = charter;
  if (typeof input.description === "string") out.description = input.description;
  if (typeof input.icon === "string") {
    if (!(AGENT_ICON_IDS as readonly string[]).includes(input.icon)) throw invalid(`icon must be one of ${AGENT_ICON_IDS.join(", ")}`);
    out.icon = input.icon;
  }
  if (input.color !== undefined) {
    if (!COLORS.includes(input.color as AgentColor)) throw invalid(`color must be one of ${COLORS.join(", ")}`);
    out.color = input.color as AgentColor;
  }
  if (input.notify !== undefined) {
    if (!NOTIFY.includes(input.notify as AgentNotifyPolicy)) throw invalid(`notify must be one of ${NOTIFY.join(", ")}`);
    out.notify = input.notify as AgentNotifyPolicy;
  }
  if (typeof input.notebook === "string") out.notebook = input.notebook;
  if (input.duties !== undefined) out.duties = input.duties;
  if (typeof input.enabled === "boolean") out.enabled = input.enabled;
  if (input.heartbeat !== undefined) out.heartbeat = input.heartbeat;
  // The service validates it.
  if (input.beatModel !== undefined) out.beatModel = input.beatModel as unknown as ScheduleTaskInput["beatModel"];
  if (input.eventTriggers !== undefined) {
    if (!Array.isArray(input.eventTriggers)) throw invalid("eventTriggers must be a list");
    for (const raw of input.eventTriggers) {
      const trigger = raw as { kind?: unknown; script?: unknown };
      if (trigger?.kind === "webhook") throw invalid("webhook wakes are set up on the Agents page, where their URL is shown once");
      if (trigger?.script !== undefined) throw invalid("wake scripts are written on the Agents page");
    }
    // The service validates each wake (ids, kinds, types, filters, pace).
    out.eventTriggers = input.eventTriggers as unknown as AgentEventTrigger[];
  }
  if (input.schedule !== undefined && input.schedule !== null) {
    const schedule = input.schedule as { cron?: unknown; timeZone?: unknown };
    const cron = text(schedule.cron);
    const timeZone = text(schedule.timeZone);
    if (!cron || !timeZone) throw invalid("schedule needs cron and timeZone");
    out.cadence = { kind: "cron", expression: cron, timeZone };
    out.manualOnly = false;
  }
  return out;
}

export function createAgentsTool(deps: AgentsToolDeps): AgentCapabilityContribution {
  const personOf = (ctx: ToolExecutionContext): SpaceContext => {
    if (!ctx.spaceId || !ctx.sessionId) throw new Error(`${AGENTS_TOOL_NAME} needs a Polyth chat`);
    // An agent acts for the person who owns it; work with no person may not make one.
    if (!ctx.actorUserId || ctx.actorUserId.startsWith("system:")) {
      throw forbidden("Polyth Agents act for a person; this turn acts for no one");
    }
    const space = deps.personSpace(ctx.actorUserId, ctx.spaceId);
    if (!space) throw forbidden("The person of this chat is not a member of its Space");
    return space;
  };

  const projectOf = async (space: SpaceContext, input: JsonObject, ctx: ToolExecutionContext) => {
    const projectId = text(input.projectId) ?? ctx.projectId;
    const project = projectId ? await deps.project(space, projectId) : undefined;
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    return project;
  };

  /** An agent this person may see; `own` also demands full access. */
  const agentOf = async (space: SpaceContext, input: JsonObject, need: "own" | "see"): Promise<ScheduleTask> => {
    const id = text(input.agentId);
    if (!id) throw invalid("agentId is required");
    const task = deps.service.get(id);
    const visible = task && (!task.spaceId || task.spaceId === space.spaceId) && await deps.project(space, task.projectId);
    const access = visible ? deps.access(space, task) : "none";
    if (!task || access === "none") throw Object.assign(new Error("agent not found"), { code: "not-found" });
    if (need === "own" && access !== "own") throw forbidden("Only the person who owns this agent can change or wake it");
    return task;
  };

  const run = async (input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }> => {
    const action = input.action as Action;
    if (!ACTIONS.includes(action)) throw invalid(`action must be one of ${ACTIONS.join(", ")}`);
    const space = personOf(ctx);

    if (action === "list") {
      const project = await projectOf(space, input, ctx);
      const tasks = deps.service.list(project.id)
        .filter((task) => (!task.spaceId || task.spaceId === space.spaceId) && deps.access(space, task) !== "none");
      const where = project.name ? `${project.name} (${project.id})` : project.id;
      const sources = (deps.sources?.() ?? []).map((source) =>
        `- ${source.id} (${source.label}): types ${source.types.map((type) => type.id).join(", ")}${source.fields?.length ? `; filter fields ${source.fields.map((field) => field.id).join(", ")}` : ""}`);
      const sourceLines = sources.length ? ["", "Event sources an agent can wake on (eventTriggers kind \"integration\"):", ...sources] : [];
      if (!tasks.length) return { output: [`No Polyth Agents in project ${where} yet.`, ...sourceLines].join("\n") };
      return { output: [`${tasks.length} Polyth Agent${tasks.length === 1 ? "" : "s"} in project ${where}:`, ...tasks.map(summary), ...sourceLines].join("\n") };
    }

    if (action === "get") {
      const task = await agentOf(space, input, "see");
      if (deps.access(space, task) !== "own") return { output: summary(task) };
      const notes = deps.notes ? deps.notes(task) : task.nextWake;
      return {
        output: [
          summary(task),
          `Charter:\n${task.prompt}`,
          task.notebook ? `Notebook:\n${task.notebook}` : "Notebook: empty",
          ...(task.duties?.length ? [`Always looks after:\n${task.duties.map((duty) => `- ${duty.text}`).join("\n")}`] : []),
          ...(notes?.length ? [`For the next wake:\n${notes.map((note) => `- ${note.text}`).join("\n")}`] : []),
          ...(task.eventTriggers?.length
            ? [`Event wakes:\n${task.eventTriggers.map(({ tokenHash: _hash, ...trigger }: AgentEventTrigger & { tokenHash?: string }) => `- ${JSON.stringify(trigger)}`).join("\n")}`]
            : []),
          `Memory: ${(task.target?.mode ?? "new-session-per-run") === "dedicated-session" ? "rolling" : "fresh"} · notify: ${task.notify ?? "alerts"}`,
        ].join("\n\n"),
      };
    }

    if (action === "create") {
      if (space.role === "viewer") throw forbidden("Viewers can't create agents");
      const project = await projectOf(space, input, ctx);
      const fields = fieldsOf(input);
      if (!fields.title) throw invalid("create needs a name");
      if (!fields.prompt) throw invalid("create needs a charter");
      const memory = input.memory === "fresh" ? "fresh" : "rolling";
      if (memory === "fresh" && fields.heartbeat) throw invalid("a heartbeat needs rolling memory");
      const timeZone = fields.cadence?.kind === "cron" ? fields.cadence.timeZone
        : text((fields.heartbeat as { timeZone?: unknown } | undefined)?.timeZone) ?? "UTC";
      // Nobody chose a pace: it checks in by itself. A `null` chose none.
      if (memory === "rolling" && fields.heartbeat === undefined) {
        fields.heartbeat = defaultCheckIns(fields.cadence?.kind === "cron" ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone);
      }
      const created = deps.service.create({
        icon: "bot",
        color: "neutral",
        ...fields,
        projectId: project.id,
        spaceId: space.spaceId,
        ownerUserId: space.userId,
        prompt: fields.prompt,
        cadence: fields.cadence ?? { kind: "cron", expression: ON_DEMAND_CRON, timeZone },
        manualOnly: !fields.cadence,
        target: { mode: memory === "rolling" ? "dedicated-session" : "new-session-per-run" },
        ...(memory === "rolling" ? { keepWarm: "off" as const } : {}),
      });
      return {
        output: `Created Polyth Agent “${created.title}” (${created.id}) in project ${project.name ?? project.id}. It is on the Agents page; wakes: ${wakes(created)}; ${created.enabled ? "active" : "paused"}.`,
        metadata: { agentId: created.id, projectId: project.id },
      };
    }

    const task = await agentOf(space, input, "own");
    if (action === "update") {
      // What it looks after is its own state; the rest of a file agent is the file.
      const ownState = Object.keys(input).every((key) => ["action", "agentId", "projectId", "duties"].includes(key));
      if (task.source === "loop-file" && !ownState) throw Object.assign(new Error(`This agent is defined by ${task.sourcePath ?? "a repository file"}; edit that file instead`), { code: "conflict" });
      const fields = fieldsOf(input);
      const patch: Partial<ScheduleTaskInput> = { ...fields, spaceId: space.spaceId };
      if (input.schedule === null) patch.manualOnly = true;
      if (input.heartbeat === null) patch.heartbeat = null;
      if (Object.keys(patch).length === 1) throw invalid("update needs at least one field to change");
      const updated = deps.service.update(task.id, patch);
      return { output: `Updated “${updated.title}” (${updated.id}). ${summary(updated).slice(2)}`, metadata: { agentId: updated.id } };
    }

    const message = text(input.message);
    if (action === "next-wake") {
      if (!message) throw invalid("next-wake needs a message");
      const kept = deps.service.setAsideForNextWake(task.id, message);
      const when = kept.enabled && !kept.manualOnly && typeof kept.nextRunAt === "number"
        ? `its next scheduled wake (${new Date(kept.nextRunAt).toISOString()})` : "its next wake";
      return { output: `Kept for “${kept.title}” (${kept.id}): ${when} carries it once. It waits on the agent's page, where the person can take it back.`, metadata: { agentId: kept.id } };
    }
    const woken = await deps.service.runNow(task.id, message ? { input: message } : undefined);
    return { output: `Woke “${woken.title}” (${woken.id}); its run appears on the Agents page.`, metadata: { agentId: woken.id } };
  };

  return {
    descriptor: {
      id: AGENTS_TOOL_ID,
      kind: "tool",
      owner: AGENTS_PACKAGE_ID,
      scope: "deployment",
      revision: "4",
      name: AGENTS_TOOL_NAME,
      description: "List, create, change and wake Polyth Agents: named agents on the Agents page that wake on a schedule, heartbeat, events (GitHub, Monitoring, chats, other agents) or on demand and keep a notebook. Use it whenever the user asks to create or set up an agent in Polyth.",
      inputSchema,
      trust: "workspace",
      mutating: true,
    },
    // No auto-approval: an agent acts for the person and spends on their
    // accounts, so creating, changing or waking one stays their decision.
    execute: run,
  };
}
