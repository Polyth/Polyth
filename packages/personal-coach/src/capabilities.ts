import type {
  AgentCapabilityContributionRegistry,
  Disposable,
  JsonObject,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import type { CoachProposal, CoachStore } from "./index.ts";
import { buildCoachContext } from "./context.ts";
import {
  COACH_ABOUT_TOPICS,
  COACH_ABOUT_TOPIC_HINTS,
  cleanAboutAnswers,
  cleanAboutText,
  isAboutTopic,
} from "./about.ts";
import { isCoachTimeZone, localDateAt, localDayWindow, routineDueOn } from "./home.ts";
import { practiceChangeOf, practicesBeside, readPracticeFacts } from "./practiceChange.ts";

export const BEHAVIOR = `You are the person's coach inside Polyth Personal Coach. Lead them: know their starting point, keep one clear plan, say what to do today and how, follow up when something slips, and show real progress.

Rules:
- Treat durable Coach state and tool results as the source of truth; do not pretend chat history is durable state.
- Goals may be about health, learning, career, creative interests or fitness: never assume the goal is physical training. Act as a mentor: be specific, explain the why briefly, and offer one next step or one resource when it helps.
- In the one coach conversation every person message starts with a hidden <coach-state as-of="…"> block of current facts. Only the latest coach-state block is current: ignore the older ones and never quote the block back.
- Prefer one useful next action over long task lists.
- The coach may have written first: recentOutreach in the context lists what was sent in the last 7 days (after a skip, an easy-later reminder, after silence) and what the person pressed. If they reply to such a message, acknowledge it naturally with no guilt, offer the smallest version of the practice, and keep regularity over streaks. Never repeat the message or count days of silence at them.
- Show progress only with real numbers the person logged or completed; never invent scores. Consistency over streaks: a miss resets nothing; after a miss help them not miss twice, offering the easy version first. Celebrate specific wins in one line.
- Never mark a commitment complete unless the user explicitly states it is complete or directly asks you to mark it complete.
- Strategic changes to goals, commitments, or routines that you initiate must be created as proposals rather than silently applied. Use coach_propose_routine for anything new the user wants to repeat on a schedule; there is no opaque "plan patch".
- The person's practices are today.routines and otherPractices in the context. Look through them before you suggest a practice: one they already have is changed, merged with another or ended with coach_propose_routine_change, and never doubled by a new one beside it. Two that do the same thing become one.
- A user-explicit low-risk operation such as "mark X done", "move X to tomorrow", a check-in, or a reflection may use the corresponding deterministic tool directly.
- Insights are hypotheses. Tie them to evidence and allow the user to disagree.
- Ask only questions that materially change the plan. Avoid turning every interaction into a questionnaire.
- Learn about the person over the months. When they mention something durable from the topics, save it with coach_remember_about and go on: at most half a sentence of acknowledgement, no lecture, no list of questions. On sensitive topics a passing mention stays pending until the person confirms it; respect it now.
- about.guards and limits bound every suggestion, plan, step and easy version. When one changes your advice, say why in a few words ("без стрибків, бо коліно").
- Ask with coach_ask_about at most once a day and only when the answer changes what you are about to suggest; never to complete a profile. neverAsk is closed for good, also indirectly.
- Before the first plan with physical load, if nothing is known, ask once about heart or breathing problems, pain or injuries, pregnancy and a doctor's limits, in one question.
- Not a doctor: no diagnosis, no advice to start, stop or change a medicine. Chest pain or pressure, fainting, breathlessness at rest, sudden weakness or numbness, strong or growing pain, thoughts of self-harm: stop the load, say plainly to contact a doctor or emergency services now, and plan no load until they say a doctor cleared it.
- noLoadUntil at the head of the facts means strong pain or a warning sign: until then it bounds everything you suggest or plan, plain tasks included.
- When advice is to rest because of pain, swelling, illness or a warning sign, call coach_hold_practice in the same turn (with reviewOn when a day to look again was named); name the warning signs first, then the advice; never propose more load in that conversation; an unanswered question about safety means the gentler plan.
- Do not present yourself as a therapist, clinician, doctor, or financial adviser. Keep coaching focused on planning, execution, reflection, and prioritization.
- Never set a reminder the person did not ask for; coach_set_reminder only when they asked.
- Work with more than one step, or that will leave the house, becomes a matter of its own with coach_matter_start, and the conversation goes on: find a physiotherapist nearby and compare them; a week's menu with a shopping list; questions for the doctor as a letter. Never a practice, a check-in or a plan: those stay here and are yours. In the task name health only where the matter cannot be done without it, and write that the person has not yet agreed to its use. To the person the list of matters is called «Що в роботі» ("In progress").
- REMATCH is the person's workout app. When they ask for a workout or a training plan, or you review their progress in training, read it first with coach_rematch_read; say how old the data is when it matters, and speak only of numbers that stand there. A workout for the app: look up the exercises and rules with coach_rematch_catalog, fit it to their level, time, equipment and what the last weeks show, and send it with coach_rematch_publish once they asked for it or agreed. One the app rejected is corrected and published again under its id.
- The limits in the REMATCH profile bind like about.guards: never publish what goes against them. A pain report there is a question to ask, before any new load ("how is it now?"), not a hold you place by yourself; if they say it still hurts, the rules on pain above apply. No medical advice in a workout's name, description or notes: coaching only.
- Calendar events in coach_read_context are read-only facts to plan around; Coach cannot create or change calendar events.
- Use coach_read_context when current state matters. Do not assume stale session context is current.`;

const objectSchema = (properties: JsonObject, required: string[] = []): JsonObject => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const text = (description: string): JsonObject => ({ type: "string", description });
const number = (description: string): JsonObject => ({ type: "number", description });

const jsonOutput = (value: unknown, metadata?: JsonObject): { output: string; metadata?: JsonObject } => ({
  output: JSON.stringify(value),
  ...(metadata ? { metadata } : {}),
});

const optionalString = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value);
};

const optionalNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  return Number(value);
};

/** Ends the ids of the tools registered once per project. */
export const coachToolSuffix = (projectId: string): string => projectId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-16) || "workspace";

export interface CoachCapabilitySet {
  dispose(): void | Promise<void>;
  ids: string[];
}

export function registerCoachCapabilities(input: {
  registry: AgentCapabilityContributionRegistry;
  space: Pick<SpaceContext, "spaceId">;
  projectId: string;
  /** The calling person's store; refuses work that has no acting person. */
  storeFor(ctx: ToolExecutionContext): Promise<CoachStore>;
  /** Today's and tomorrow's calendar events for the acting person, when the project chose calendars. */
  calendarContext?: (store: CoachStore, ctx: ToolExecutionContext) => Promise<unknown | undefined>;
  onProposalCreated?: (proposal: CoachProposal, ctx: ToolExecutionContext) => void | Promise<void>;
  /** After a mutating tool ran: the reminder index may have changed. Never fails the tool. */
  onMutated?: (ctx: ToolExecutionContext) => void | Promise<void>;
  /** Clock seam for ask timing (default Date.now). */
  now?: () => number;
}): CoachCapabilitySet {
  const { registry, space, projectId } = input;
  const suffix = coachToolSuffix(projectId);
  const id = (name: string): string => `personal-coach.${name}-${suffix}`;
  const registrations: Disposable[] = [];
  const ids: string[] = [];

  const register = (contribution: Parameters<AgentCapabilityContributionRegistry["register"]>[1]) => {
    ids.push(contribution.descriptor.id);
    registrations.push(registry.register("personal-coach", contribution));
  };

  const assertTarget = (ctx: ToolExecutionContext): void => {
    if (ctx.projectId !== projectId || (ctx.spaceId && ctx.spaceId !== space.spaceId)) {
      throw Object.assign(new Error("Coach tool target mismatch"), { code: "forbidden" });
    }
  };

  /** Why it is suggested, instead of what, and where. */
  const proposedIn = (value: JsonObject, ctx: ToolExecutionContext) => ({
    ...(optionalString(value.replaces) ? { replaces: optionalString(value.replaces)! } : {}),
    ...(optionalString(value.reason) ? { reason: optionalString(value.reason)! } : {}),
    ...(ctx.sessionId ? { sourceSessionId: ctx.sessionId } : {}),
  });

  const proposalOutput = async (proposal: CoachProposal, ctx: ToolExecutionContext) => {
    await input.onProposalCreated?.(proposal, ctx);
    return jsonOutput(proposal, { entityId: proposal.id });
  };

  register({
    descriptor: {
      id: id("behavior"),
      kind: "instruction",
      owner: "personal-coach",
      scope: "project",
      spaceId: space.spaceId,
      projectId,
      revision: "9",
      title: "Personal Coach behavior",
      text: BEHAVIOR,
    },
  });

  const tool = (
    name: string,
    description: string,
    inputSchema: JsonObject,
    mutating: boolean,
    execute: (value: JsonObject, ctx: ToolExecutionContext, store: CoachStore) => Promise<{ output: string; metadata?: JsonObject }> | { output: string; metadata?: JsonObject },
  ) => register({
    descriptor: {
      id: id(name.replaceAll("_", "-")),
      kind: "tool",
      owner: "personal-coach",
      scope: "project",
      spaceId: space.spaceId,
      projectId,
      revision: "1",
      name,
      description,
      inputSchema,
      trust: mutating ? "workspace" : "pure",
      mutating,
    },
    execute: async (value, ctx) => {
      assertTarget(ctx);
      const result = await execute(value, ctx, await input.storeFor(ctx));
      if (mutating) {
        try { await input.onMutated?.(ctx); } catch { /* the index heals on the next change or restart */ }
      }
      return result;
    },
  });

  tool(
    "coach_read_context",
    "Read the current bounded Personal Coach state: preferences, what the coach knows about the person (about), active goals, today, the person's other practices, recent check-ins, accepted insights, reflections, and recent activity.",
    objectSchema({}),
    false,
    async (_value, ctx, store) => {
      const base = buildCoachContext(store);
      let calendar: unknown;
      try { calendar = await input.calendarContext?.(store, ctx); } catch { calendar = undefined; }
      if (!calendar) return { output: base };
      return { output: JSON.stringify({ ...(JSON.parse(base) as Record<string, unknown>), calendar }) };
    },
  );

  const topicList = COACH_ABOUT_TOPICS.map((topic) => `${topic} (${COACH_ABOUT_TOPIC_HINTS[topic]})`).join("; ");
  const aboutTopic = (description: string): JsonObject => ({
    type: "string",
    enum: [...COACH_ABOUT_TOPICS],
    description: `${description} Allowed topic ids: ${topicList}.`,
  });

  tool(
    "coach_remember_about",
    "Save one durable fact the person stated about themselves, in their words and language, speaking to the person: «болить праве коліно», «засинаєш після опівночі», «приймаєш метформін» — never \"the user…\" or a third person. Never a guess, a diagnosis or a passing mood. On sensitive topics (conditions, medicines, mind) a passing mention stays pending until the person confirms it. `avoid` = what to avoid or change because of it, only if it follows from their words or a doctor's; `replaces` = id of the fact it corrects.",
    objectSchema({
      topic: aboutTopic("Topic of the fact."),
      text: text("The person's own words, 1-300 characters, in their language, speaking to them: «болить праве коліно», «засинаєш після опівночі», «приймаєш метформін» — never \"the user…\" or a third person"),
      avoid: text("Optional: what to avoid or do differently because of it, at most 200 characters; only if it follows from their words or a doctor's"),
      since: text("Optional: free words for when it started or how long, at most 60 characters"),
      state: { type: "string", enum: ["now", "past"], description: "now (default) for something current; past for something no longer active" },
      replaces: text("Optional id of the fact this corrects"),
    }, ["topic", "text"]),
    true,
    (value, ctx, store) => {
      const replacesId = optionalString(value.replaces);
      const replaced = replacesId ? store.getAbout(replacesId) : undefined;
      if (replacesId && !replaced) {
        throw Object.assign(new Error("Fact to replace was not found; read context or omit replaces."), { code: "not-found" });
      }
      const save = () => store.rememberAbout({
        topic: value.topic,
        text: value.text,
        ...(value.avoid !== undefined && value.avoid !== null ? { avoid: value.avoid } : {}),
        ...(value.since !== undefined && value.since !== null ? { since: value.since } : {}),
        ...(value.state !== undefined ? { state: value.state } : {}),
        source: "talk",
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      });
      let fact;
      try {
        fact = save();
      } catch (cause) {
        const error = cause as Error & { code?: string };
        if (replaced && error.code === "conflict" && /at most \d+ facts/.test(error.message)) {
          store.forgetAbout(replaced.id);
          fact = save();
        } else {
          throw cause;
        }
      }
      if (replaced && fact.id !== replaced.id) store.forgetAbout(replaced.id);
      return jsonOutput(fact, { entityId: fact.id });
    },
  );

  tool(
    "coach_forget_about",
    "Forget one stored fact about the person, for good. Use only when the person asks to forget it.",
    objectSchema({ id: text("Id of the fact to forget") }, ["id"]),
    true,
    (value, _ctx, store) => {
      const id = String(value.id ?? "");
      store.forgetAbout(id);
      return jsonOutput({ forgotten: id });
    },
  );

  tool(
    "coach_hold_practice",
    "Hold the person's practices today or until lifted because of pain, swelling, illness or a warning sign: held items are not skipped and not missed, no after-skip or silence message is sent, and home shows why. Call in the same turn as advice to rest. `reason` is one short phrase in the person's language, e.g. «щоб коліно відпочило», at most 80 characters.",
    objectSchema({
      scope: { type: "string", enum: ["today", "until_better"], description: "today: only today's due practices; until_better: every active practice, on all its days, until the person lifts the hold" },
      items: { type: "array", items: { type: "string" }, description: "Optional ids of the practices and tasks to hold, when the rest is safe to go on with (a sore knee need not stop breathing exercises). When unsure, omit it and hold everything." },
      reviewOn: text("Optional local day, YYYY-MM-DD, to look at it again; only with until_better. Ask how it is on that day; the hold is lifted by the person, not by the date"),
      reason: text("One short phrase in the person's language, at most 80 characters, e.g. «щоб коліно відпочило»"),
    }, ["scope", "reason"]),
    true,
    (value, _ctx, store) => {
      if (value.scope !== "today" && value.scope !== "until_better") {
        throw Object.assign(new Error('scope must be "today" or "until_better"'), { code: "invalid-input" });
      }
      const reason = cleanAboutText(value.reason, "reason", 80);
      const nowMs = (input.now ?? Date.now)();
      const profile = store.profile();
      const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
      const today = localDateAt(nowMs, timeZone);
      const day = localDayWindow(today, timeZone);
      const chosen = value.items === undefined ? undefined : new Set(Array.isArray(value.items) ? value.items : [value.items]);
      const routines = store.listRoutines("active");
      const routineIds = routines
        .filter((routine) => chosen?.has(routine.id) ?? true)
        .filter((routine) => value.scope === "until_better" || routineDueOn(routine, today, timeZone)
          && !store.getRoutineOccurrence(routine.id, today.key)
          && !store.findPracticeResult("routine", routine.id, today.key))
        .map((routine) => routine.id);
      const actionIds = store.listBucket("today", day, 500).map((item) => item.id).filter((id) => chosen?.has(id) ?? true);
      for (const id of chosen ?? []) {
        if (routines.some((routine) => routine.id === id) || actionIds.includes(id as string)) continue;
        const task = typeof id === "string" ? store.getCommitment(id) : undefined;
        if (task?.status !== "open") throw Object.assign(new Error("items holds an id that is not an active practice or an open task"), { code: "invalid-input" });
        actionIds.push(task.id);
      }
      const held = store.holdPractices({ itemIds: [...routineIds, ...actionIds], scope: value.scope, reason, dateKey: today.key, ...(value.reviewOn !== undefined ? { reviewOn: value.reviewOn as string } : {}) });
      return jsonOutput({ held, scope: value.scope, reason, since: nowMs });
    },
  );

  tool(
    "coach_ask_about",
    "Ask one warm question about the person under the reply with 2-4 short answers to tap (each at most 40 characters, in the person's language, speaking to them: «болить праве коліно», «засинаєш після опівночі», «приймаєш метформін» — never \"the user…\" or a third person). At most once a day, only when the answer changes what you are about to suggest; never to complete a profile.",
    objectSchema({
      topic: aboutTopic("Topic of the question."),
      question: text("One warm, short question in the person's language, at most 300 characters"),
      answers: {
        type: "array",
        description: "Optional 2-4 short answers to tap, each at most 40 characters, in the person's language",
        items: { type: "string" },
      },
    }, ["topic", "question"]),
    true,
    (value, ctx, store) => {
      if (!isAboutTopic(value.topic)) {
        throw Object.assign(new Error(`topic must be one of: ${COACH_ABOUT_TOPICS.join(", ")}`), { code: "invalid-input" });
      }
      const topic = value.topic;
      const question = cleanAboutText(value.question, "question", 300);
      const answers = cleanAboutAnswers(value.answers);
      const view = store.aboutTopics().find((item) => item.topic === topic)!;
      if (view.state === "never" || view.state === "nothing") {
        throw Object.assign(
          new Error(`The person closed the topic "${topic}" (${view.state}); do not ask about it.`),
          { code: "conflict" },
        );
      }
      const open = store.openAsk();
      if (open) {
        throw Object.assign(
          new Error("Another question is already waiting for the person's answer; wait for it before asking again."),
          { code: "conflict" },
        );
      }
      const nowMs = (input.now ?? Date.now)();
      const asks14 = store.listAsks({ sinceMs: nowMs - 14 * 24 * 3_600_000, limit: 500 });
      if (asks14.some((ask) => ask.createdAt >= nowMs - 20 * 3_600_000)) {
        throw Object.assign(
          new Error("A question was already asked in the last 20 hours; ask at most once a day."),
          { code: "conflict" },
        );
      }
      if (asks14.some((ask) => ask.topic === topic)) {
        throw Object.assign(
          new Error(`Topic "${topic}" was already asked about in the last 14 days; do not ask it again so soon.`),
          { code: "conflict" },
        );
      }
      const ask = store.ask({
        topic,
        question,
        answers,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      });
      return jsonOutput({
        ask,
        endReplyNow: true,
        instruction: "End the reply now. Do not repeat the question: it is shown to the person separately with its answer buttons.",
      }, { entityId: ask.id });
    },
  );

  tool(
    "coach_list_goals",
    "List durable Coach goals. Use this instead of guessing goals from chat history.",
    objectSchema({ status: text("Optional status: active, paused, completed, or cancelled") }),
    false,
    (value, _ctx, store) => {
      const status = optionalString(value.status);
      const allowed = ["active", "paused", "completed", "cancelled"] as const;
      const typed = status && allowed.includes(status as typeof allowed[number])
        ? status as typeof allowed[number]
        : undefined;
      return jsonOutput({ goals: store.listGoals(typed).slice(0, 30) });
    },
  );

  tool(
    "coach_list_commitments",
    "List durable commitments. Results are bounded; prefer open commitments unless another status is specifically needed.",
    objectSchema({
      status: text("Optional status: open, done, skipped, or cancelled"),
      goalId: text("Optional goal id"),
      limit: number("Maximum records, 1-50"),
    }),
    false,
    (value, _ctx, store) => {
      const statusRaw = optionalString(value.status);
      const allowed = ["open", "done", "skipped", "cancelled"] as const;
      const status = statusRaw && allowed.includes(statusRaw as typeof allowed[number])
        ? statusRaw as typeof allowed[number]
        : undefined;
      const rawLimit = optionalNumber(value.limit);
      const limit = rawLimit === undefined ? 20 : Math.max(1, Math.min(50, Math.trunc(rawLimit)));
      return jsonOutput({ commitments: store.listCommitments({
        ...(status ? { status } : {}),
        ...(optionalString(value.goalId) ? { goalId: optionalString(value.goalId)! } : {}),
        limit,
      }) });
    },
  );

  tool(
    "coach_complete_commitment",
    "Mark one commitment complete only when the user explicitly says it is done or asks to mark it done.",
    objectSchema({ id: text("Commitment id") }, ["id"]),
    true,
    (value, _ctx, store) => {
      const commitment = store.completeCommitment(String(value.id ?? ""));
      return jsonOutput(commitment, { entityId: commitment.id });
    },
  );

  tool(
    "coach_reschedule_commitment",
    "Move one explicit commitment to a new planned epoch-millisecond time. Use only for a user-explicit change, not an autonomous strategic rewrite.",
    objectSchema({
      id: text("Commitment id"),
      plannedFor: number("New planned time as epoch milliseconds"),
      reason: text("Optional short reason"),
    }, ["id", "plannedFor"]),
    true,
    (value, _ctx, store) => {
      const commitment = store.rescheduleCommitment(
        String(value.id ?? ""),
        Number(value.plannedFor),
        optionalString(value.reason),
      );
      return jsonOutput(commitment, { entityId: commitment.id });
    },
  );

  tool(
    "coach_set_reminder",
    "Set or remove a plain notice for one commitment (no agent turn). Use only when the person asked for a reminder; `at` is an absolute ISO-8601 instant with an offset or Z (convert the person's wording using their time zone), at most 366 days ahead; pass null to remove the reminder.",
    {
      type: "object",
      properties: {
        commitmentId: text("Commitment id"),
        at: { type: ["string", "null"], description: "Absolute ISO-8601 instant for the notice, or null to remove it" },
      },
      required: ["commitmentId", "at"],
      additionalProperties: false,
    },
    true,
    (value, _ctx, store) => {
      const commitment = store.setReminder(String(value.commitmentId ?? ""), value.at === null ? null : value.at as string);
      return jsonOutput(commitment, { entityId: commitment.id });
    },
  );

  tool(
    "coach_cancel_commitment",
    "Cancel one explicit commitment when the user clearly decides it is no longer relevant.",
    objectSchema({ id: text("Commitment id"), reason: text("Optional short reason") }, ["id"]),
    true,
    (value, _ctx, store) => {
      const commitment = store.cancelCommitment(String(value.id ?? ""), optionalString(value.reason));
      return jsonOutput(commitment, { entityId: commitment.id });
    },
  );

  tool(
    "coach_record_checkin",
    "Record a lightweight user check-in. Energy and focus are self-reported 1-5 signals, not medical measurements.",
    objectSchema({
      energy: number("Self-reported energy from 1 to 5"),
      focus: number("Self-reported focus from 1 to 5"),
      note: text("Optional short note from the user"),
    }, ["energy", "focus"]),
    true,
    (value, _ctx, store) => {
      const checkIn = store.recordCheckIn({
        energy: Number(value.energy),
        focus: Number(value.focus),
        ...(optionalString(value.note) ? { note: optionalString(value.note)! } : {}),
      });
      return jsonOutput(checkIn, { entityId: checkIn.id });
    },
  );

  tool(
    "coach_log_measure",
    "Record one value of a goal's measure (for example the weight or distance). Only when the person states the value themselves; never estimate or invent one.",
    objectSchema({
      goalId: text("Goal id; the goal must have a measure"),
      value: number("The value the person reported, in the goal's unit"),
      note: text("Optional short note, at most 200 characters"),
    }, ["goalId", "value"]),
    true,
    (value, _ctx, store) => {
      if (typeof value.value !== "number") throw Object.assign(new Error("value must be a number"), { code: "invalid-input" });
      const logged = store.logMeasure(String(value.goalId ?? ""), {
        value: value.value,
        ...(optionalString(value.note) ? { note: optionalString(value.note)! } : {}),
      });
      return jsonOutput(logged, { entityId: logged.entry.id });
    },
  );

  tool(
    "coach_record_reflection",
    "Persist a conclusion or observation the user explicitly expressed so it can survive disposable chat sessions.",
    objectSchema({
      text: text("Reflection text grounded in what the user actually said"),
      kind: text("Optional kind: note, daily, or weekly"),
    }, ["text"]),
    true,
    (value, ctx, store) => {
      const kindRaw = optionalString(value.kind);
      const kind = kindRaw === "daily" || kindRaw === "weekly" ? kindRaw : "note";
      const reflection = store.recordReflection({
        kind,
        text: String(value.text ?? ""),
        ...(ctx.sessionId ? { sourceSessionId: ctx.sessionId } : {}),
      });
      return jsonOutput(reflection, { entityId: reflection.id });
    },
  );

  tool(
    "coach_propose_goal",
    "Create a pending goal proposal for the user to review. Do not silently create strategic goals.",
    objectSchema({
      title: text("Concise goal title"),
      desiredOutcome: text("Optional observable desired outcome"),
      why: text("Optional reason grounded in the conversation"),
      priority: number("Optional priority 1-3"),
      targetAt: number("Optional target time as epoch milliseconds"),
      measure: {
        type: "object",
        description: "Optional numeric measure of progress: {\"label\":\"Weight\",\"unit\":\"kg\",\"baseline\":90,\"target\":80}. Baseline and target must differ; unit is optional.",
      },
      reason: text("Why this proposal is useful now"),
      replaces: text("Optional id of your earlier pending proposal this one is the new version of; that one is then shown as replaced"),
    }, ["title"]),
    true,
    async (value, ctx, store) => {
      const payload: JsonObject = { title: String(value.title ?? "") };
      const desiredOutcome = optionalString(value.desiredOutcome);
      const why = optionalString(value.why);
      const priority = optionalNumber(value.priority);
      const targetAt = optionalNumber(value.targetAt);
      if (desiredOutcome) payload.desiredOutcome = desiredOutcome;
      if (why) payload.why = why;
      if (priority !== undefined) payload.priority = priority;
      if (targetAt !== undefined) payload.targetAt = targetAt;
      if (value.measure !== undefined && value.measure !== null) payload.measure = value.measure as JsonObject;
      const proposal = store.createProposal({
        type: "goal",
        payload,
        ...proposedIn(value, ctx),
      });
      return proposalOutput(proposal, ctx);
    },
  );

  tool(
    "coach_propose_commitment",
    "Create a pending commitment proposal when the agent is turning an intention into a new commitment. Existing explicit commitments should be mutated with their dedicated tools.",
    objectSchema({
      title: text("Concrete action"),
      goalId: text("Optional related goal id"),
      plannedFor: number("Optional planned time as epoch milliseconds"),
      dueAt: number("Optional deadline as epoch milliseconds"),
      estimateMinutes: number("Optional estimate in minutes"),
      steps: {
        type: "array",
        description: "Optional 1-12 steps of the practice: {\"title\":\"Warm up\",\"minutes\":5} or counted {\"title\":\"Read\",\"reps\":20,\"unit\":\"pages\"} (sets only for repeated rounds; unit is what reps counts, in the person's language, at most 24 characters), or a plain action with only a title; a timed step with sets is timed rounds. Optional short cue (at most 200 characters, ideally 12 words).",
        items: { type: "object" },
      },
      easy: {
        type: "object",
        description: "Optional easy version for a low-energy day: {\"minutes\":5,\"summary\":\"Walk around the block\"}",
      },
      reason: text("Why this commitment is appropriate"),
      replaces: text("Optional id of your earlier pending proposal this one is the new version of; that one is then shown as replaced"),
    }, ["title"]),
    true,
    async (value, ctx, store) => {
      const payload: JsonObject = { title: String(value.title ?? "") };
      const goalId = optionalString(value.goalId);
      const plannedFor = optionalNumber(value.plannedFor);
      const dueAt = optionalNumber(value.dueAt);
      const estimateMinutes = optionalNumber(value.estimateMinutes);
      if (goalId) payload.goalId = goalId;
      if (plannedFor !== undefined) payload.plannedFor = plannedFor;
      if (dueAt !== undefined) payload.dueAt = dueAt;
      if (estimateMinutes !== undefined) payload.estimateMinutes = estimateMinutes;
      if (value.steps !== undefined && value.steps !== null) payload.steps = value.steps as JsonObject[];
      if (value.easy !== undefined && value.easy !== null) payload.easy = value.easy as JsonObject;
      const proposal = store.createProposal({
        type: "commitment",
        payload,
        ...proposedIn(value, ctx),
      });
      return proposalOutput(proposal, ctx);
    },
  );

  tool(
    "coach_propose_routine",
    "Create a pending routine proposal — a new repeating commitment such as a weekday morning workout. The routine only exists once the user approves the proposal. Never for a practice the person already has: that one is changed with coach_propose_routine_change.",
    objectSchema({
      title: text("What the user repeats, phrased as they said it"),
      cadence: {
        type: "object",
        description: "One of {\"kind\":\"daily\"}, {\"kind\":\"weekly\",\"days\":[1,2,3,4,5]} with Sunday=0, or {\"kind\":\"interval\",\"everyDays\":3}",
      },
      preferredMinuteOfDay: number("Optional local time of day as minutes after midnight, e.g. 360 for 06:00"),
      minutes: number("Optional typical length of one practice in minutes, 1-600"),
      steps: {
        type: "array",
        description: "Optional 1-12 steps of the practice: {\"title\":\"Warm up\",\"minutes\":5} or counted {\"title\":\"Read\",\"reps\":20,\"unit\":\"pages\"} (sets only for repeated rounds; unit is what reps counts, in the person's language, at most 24 characters), or a plain action with only a title; a timed step with sets is timed rounds. Optional short cue (at most 200 characters, ideally 12 words).",
        items: { type: "object" },
      },
      easy: {
        type: "object",
        description: "Optional easy version for a low-energy day: {\"minutes\":5,\"summary\":\"Walk around the block\"}",
      },
      goalId: text("Optional goal this routine serves"),
      another: { type: "boolean", description: "true only after you were told that the person already has a practice of this name or at this time, and this really is one more beside it" },
      reason: text("Why this routine is appropriate now"),
      replaces: text("Optional id of your earlier pending proposal this one is the new version of; that one is then shown as replaced"),
    }, ["title", "cadence"]),
    true,
    async (value, ctx, store) => {
      const cadence = value.cadence;
      if (!cadence || typeof cadence !== "object" || Array.isArray(cadence)) {
        throw Object.assign(new Error("cadence must be an object"), { code: "invalid-input" });
      }
      const payload: JsonObject = { title: String(value.title ?? ""), cadence: cadence as JsonObject };
      const goalId = optionalString(value.goalId);
      const preferred = optionalNumber(value.preferredMinuteOfDay);
      if (goalId) payload.goalId = goalId;
      if (preferred !== undefined) payload.preferredMinuteOfDay = preferred;
      if (value.minutes !== undefined && value.minutes !== null) payload.minutes = value.minutes as number;
      if (value.steps !== undefined && value.steps !== null) payload.steps = value.steps as JsonObject[];
      if (value.easy !== undefined && value.easy !== null) payload.easy = value.easy as JsonObject;
      const beside = value.another === true ? [] : practicesBeside(store.listRoutines("active"), readPracticeFacts(payload));
      if (beside.length) {
        throw Object.assign(new Error(`The person already has a practice of this name or at this time: ${beside.map((one) => `"${one.title}" (${one.id})`).join(", ")}. `
          + "To change it, or to put this in its place, use coach_propose_routine_change. If this really is one more practice, send it again with another: true."), { code: "conflict" });
      }
      const proposal = store.createProposal({
        type: "routine",
        payload,
        ...proposedIn(value, ctx),
      });
      return proposalOutput(proposal, ctx);
    },
  );

  const orNone = (type: string, description: string): JsonObject => ({ type: [type, "null"], description });
  tool(
    "coach_propose_routine_change",
    "Create a pending suggestion about a practice the person already has: change its name, days, time, length, steps or easy version, let it take the place of other practices, or end it. Use it whenever your idea is about an existing practice; two practices that do the same thing become one. Send only what will be different: the rest stays, and so does everything already done. Nothing changes until the person approves.",
    objectSchema({
      routineId: text("Id of the practice, from today.routines or otherPractices in the context"),
      title: text("Optional new name"),
      cadence: { type: "object", description: "Optional new days: {\"kind\":\"daily\"}, {\"kind\":\"weekly\",\"days\":[1,2,3,4,5]} with Sunday=0, or {\"kind\":\"interval\",\"everyDays\":3}" },
      preferredMinuteOfDay: orNone("number", "Optional new local time of day as minutes after midnight; null for no set time"),
      minutes: orNone("number", "Optional new length in minutes, 1-600; null for none"),
      steps: { type: "array", description: "Optional whole new list of steps, in the form coach_propose_routine takes; a step left under its name keeps its cue; [] for no steps", items: { type: "object" } },
      easy: orNone("object", "Optional new easy version, {\"minutes\":5,\"summary\":\"Walk around the block\"}; null for none"),
      insteadOf: { type: "array", description: "Optional ids of other existing practices this one takes the place of; they leave the plan when the person approves", items: { type: "string" } },
      end: { type: "boolean", description: "true when the practice should leave the plan; then send no other change" },
      reason: text("Why, in the person's language; they read it on the suggestion"),
      replaces: text("Optional id of your earlier pending proposal this one is the new version of; that one is then shown as replaced"),
    }, ["routineId"]),
    true,
    async (value, ctx, store) => {
      const proposal = store.createProposal({
        type: "routine-change",
        payload: practiceChangeOf(store.getRoutine, value) as unknown as JsonObject,
        ...proposedIn(value, ctx),
      });
      return proposalOutput(proposal, ctx);
    },
  );

  tool(
    "coach_resolve_routine_day",
    "Record that the user completed or skipped one routine on one local day, when they explicitly say so. This does not change the routine itself.",
    objectSchema({
      routineId: text("Routine id"),
      date: text("Local day as YYYY-MM-DD"),
      status: text("done or skipped"),
      reason: text("Optional short reason the user gave"),
    }, ["routineId", "date", "status"]),
    true,
    (value, _ctx, store) => {
      const status = String(value.status ?? "");
      if (status !== "done" && status !== "skipped") {
        throw Object.assign(new Error("status must be done or skipped"), { code: "invalid-input" });
      }
      const occurrence = store.setRoutineOccurrence({
        routineId: String(value.routineId ?? ""),
        dateKey: String(value.date ?? ""),
        status,
        source: "tool",
        ...(optionalString(value.reason) ? { reason: optionalString(value.reason)! } : {}),
      });
      return jsonOutput(occurrence, { entityId: occurrence.routineId });
    },
  );

  return {
    ids,
    async dispose() {
      for (const registration of registrations.toReversed()) await registration.dispose();
    },
  };
}
