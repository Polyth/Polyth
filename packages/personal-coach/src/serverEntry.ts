import { basename, dirname, resolve } from "node:path";
import type {
  AgentCapabilityContributionRegistry,
  AgentToolAuthorizationGrant,
  Project,
  RouteHandler,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import {
  localOnlyRemoteAccess,
  SERVER_APPLICATION_SURFACE,
  SERVER_CALENDAR_SOURCES,
  SERVER_TURN_STOPPED_BUS,
  SERVER_VOICE_NOTICES,
  serverServiceKey,
  SESSION_ATTENTION_SERVICE,
  TURN_CONTEXT,
  type ServerPackage,
  type ServerPackageHost,
  type ServerSessionAttention,
} from "@polyth/plugins";
import { coachToolSuffix, registerCoachCapabilities, type CoachCapabilitySet } from "./capabilities.ts";
import { createCoachCalendars, personalCoachCalendarRoutes } from "./calendars.ts";
import { createCoachStore, type CoachProposal, type CoachStore } from "./index.ts";
import {
  registerCoachInsightCapabilities,
  type CoachInsightCapabilitySet,
} from "./insights.ts";
import { personalCoachInsightRoutes } from "./insightRoutes.ts";
import { personalCoachResultRoutes } from "./resultRoutes.ts";
import {
  isCoachScheduleTitle,
  registerCoachOnboardingCapabilities,
  type CoachOnboardingCapabilitySet,
} from "./onboarding.ts";
import { listScheduledTasks, migrateCoachSchedule, type CoachScheduleCleanup } from "./scheduleMigration.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import { createCoachMatterReminders } from "./matterReminders.ts";
import { createCoachMatters } from "./matters.ts";
import { settingsPage } from "./settingsPage.ts";
import { ownTools } from "./ownTools.ts";
import { personalCoachAboutRoutes } from "./aboutRoutes.ts";
import { personalCoachStandingRoutes } from "./book.ts";
import { personalCoachHoldRoutes } from "./holdRoutes.ts";
import { personalCoachPlanStartRoute } from "./planStart.ts";
import { personalCoachTalkRoutes } from "./talkRoutes.ts";
import { personalCoachProposalRoutes } from "./proposalRoutes.ts";
import { personalCoachRematchRoutes } from "./rematchRoutes.ts";
import { registerRematchCapabilities } from "./rematchTools.ts";
import { personalCoachReminderRoutes } from "./reminderRoutes.ts";
import { personalCoachResetRoute } from "./resetRoute.ts";
import { createCoachActionHandler, parseNoticeKey } from "./outreachActions.ts";
import { personalCoachOutreachRoutes } from "./outreachRoutes.ts";
import { personActivity } from "./personMessages.ts";
import { personalCoachRoutes } from "./routes.ts";
import { createPersonalCoachService, type PersonalCoachService } from "./service.ts";
import { createCoachLaunch, personalCoachSessionRoute } from "./sessionRoute.ts";
import { COACH_COMPANION, createCoachCompanion } from "./companion.ts";
import { personalCoachWeekRoutes } from "./weekRoutes.ts";
import { personalCoachConversationRoutes } from "./conversations.ts";
import { personalCoachTaskReminderRoutes } from "./taskReminderRoutes.ts";
import { createTaskReminderScheduler, type ReminderNotices, type TaskReminderScheduler } from "./taskReminders.ts";
import { COACH_TEMPLATE_ID } from "./template.ts";

export type { PersonalCoachService } from "./service.ts";
export { COACH_TEMPLATE_ID } from "./template.ts";

interface CoachCapabilityBundle {
  ids: string[];
  dispose(): Promise<void>;
}

function proposalSummary(proposal: CoachProposal): string {
  const value = proposal.type === "plan-change" ? proposal.payload.summary : proposal.payload.title;
  return typeof value === "string" && value.trim() ? value.trim() : "Coach proposal";
}

/** The hidden package workspace of earlier versions: `<…>/packages/personal-coach/workspace`. */
const isLegacyWorkspace = (project: Project | undefined): boolean => {
  if (!project?.id.startsWith("__polyth_pkg_")) return false;
  const workspace = resolve(project.path);
  const packageDir = dirname(workspace);
  return basename(workspace) === "workspace"
    && basename(packageDir) === "personal-coach"
    && basename(dirname(packageDir)) === "packages";
};

const isCoachProjectRow = (project: Project | undefined): project is Project =>
  project?.composition?.template === COACH_TEMPLATE_ID;

export interface PersonalCoachRegisterOptions {
  /** Test seams for the task-reminder timer. */
  now?: () => number;
  setTimer?: (run: () => void | Promise<void>, ms: number) => () => void;
  /** Test seams for calendar reads. */
  calendarTimeoutMs?: { accounts?: number; events?: number };
}

export default function registerPackage(host: ServerPackageHost, seams: PersonalCoachRegisterOptions = {}): ServerPackage {
  // The `agents` service is read only by the one-time move of the earlier Schedule tasks (`scheduleMigration.ts`).
  const scheduleService = (): CoachScheduleCleanup | undefined =>
    host.services.get(serverServiceKey<CoachScheduleCleanup>("agents"));

  /** Move the person's Schedule tasks of these projects into the moments of `projectId`; never throws. */
  const migrateSchedule = async (person: SpaceContext, projectId: string, projectIds: readonly string[] = [projectId]): Promise<void> => {
    try {
      const store = await service.forProject(person, projectId);
      migrateCoachSchedule({ store, schedule: scheduleService(), userId: person.userId!, projectIds });
    } catch {
      // Tried again on the next start or reminder read; the earlier tasks are untouched until then.
    }
  };

  const service = createPersonalCoachService({
    projectsFor: (space) => host.forSpace(space).projects,
    people: () => host.people,
    now: seams.now ?? Date.now,
    // Moves this person's earlier reminders from the hidden workspace into the
    // adopting project. Runs before the legacy files are removed, so a crash
    // re-runs it.
    onLegacyAdopted: async (person, projectId, file) => {
      const tasks = listScheduledTasks(scheduleService()) ?? [];
      const legacyProjectIds: string[] = [];
      for (const id of new Set(tasks.filter((task) =>
        task.ownerUserId === person.userId && task.projectId.startsWith("__polyth_pkg_") && isCoachScheduleTitle(task.title)).map((task) => task.projectId))) {
        const legacy = await host.projects.get(id);
        if (legacy?.spaceId === person.spaceId && isLegacyWorkspace(legacy)) legacyProjectIds.push(id);
      }
      if (!legacyProjectIds.length) return;
      // The store is being adopted right now: a second connection, not `forProject`.
      const store = createCoachStore(file);
      try {
        const result = migrateCoachSchedule({ store, schedule: scheduleService(), userId: person.userId!, projectIds: [projectId, ...legacyProjectIds] });
        // A removal that failed leaves the legacy files in place, so the adoption finishes on a later open.
        if (result.state === "pending") throw new Error("Coach reminders were not moved yet");
      } finally {
        store.close();
      }
    },
  });
  host.services.provide(serverServiceKey<PersonalCoachService>("personal-coach"), service);

  // The one handler behind the buttons of every Coach notice. Registered once
  // per process on a host whose notice service takes buttons; an older host
  // gets notices without them.
  const actionHandler = createCoachActionHandler({
    storeFor: async (account, projectId) => {
      const person = host.personSpaceContext?.(account.userId, account.spaceId);
      if (!person) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return service.forProject(person, projectId);
    },
    now: seams.now ?? Date.now,
  });
  let actionDisposer: (() => void) | undefined;
  const ensureActionHandler = (notices: ReminderNotices | undefined): void => {
    if (actionDisposer || !notices?.onAction) return;
    try {
      actionDisposer = notices.onAction("personal-coach", async ({ account, notification, actionId }) => {
        const parsed = parseNoticeKey(notification.key);
        // A key that does not name this notice's own project is not ours to act on.
        if (!parsed || (notification.projectId !== undefined && notification.projectId !== parsed.projectId)) {
          return { status: "stale" };
        }
        if (parsed.target.type === "matters") return matterReminders.pressed(account, parsed.projectId, parsed.target.at, actionId);
        const outcome = await actionHandler.handle({ account, projectId: parsed.projectId, target: parsed.target, actionId });
        if (outcome.status !== "stale") {
          // A new easy-later row or a moved reminder changes what the timer waits for.
          reminders.learn(parsed.projectId, account);
          await reminders.refresh(parsed.projectId);
        }
        return outcome;
      });
    } catch {
      actionDisposer = undefined;
    }
  };

  // One timer for every Coach project; the index holds each project's earliest
  // pending task reminder (Task reminders in the README).
  const reminders: TaskReminderScheduler = createTaskReminderScheduler({
    now: seams.now ?? Date.now,
    setTimer: seams.setTimer ?? ((run, ms) => {
      // A rejection here has no caller: it must never become an unhandled one.
      const handle = setTimeout(() => { void Promise.resolve().then(run).catch(() => undefined); }, ms);
      handle.unref();
      return () => clearTimeout(handle);
    }),
    notices: () => {
      const notices = host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined;
      // A host that started the notice service after this package still gets the handler.
      ensureActionHandler(notices);
      return notices;
    },
    lastPersonMessageAt: async (owner, projectId, sinceMs) => {
      const person = host.personSpaceContext?.(owner.userId, owner.spaceId);
      if (!person) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return personActivity(host.forSpace(person).sessions, { projectId, spaceId: owner.spaceId, userId: owner.userId, ...(sinceMs !== undefined ? { sinceMs } : {}) });
    },
    storeFor: async (owner, projectId) => {
      const person = host.personSpaceContext?.(owner.userId, owner.spaceId);
      if (!person) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return service.forProject(person, projectId);
    },
    projectName: async (owner, projectId) => {
      const person = host.personSpaceContext?.(owner.userId, owner.spaceId);
      return person ? (await service.coachProject(person, projectId)).name : undefined;
    },
    listProjects: () => host.projectTemplates?.projects?.(COACH_TEMPLATE_ID),
    waitedForMorning: (owner, projectId) => matterReminders.withMorning(owner, projectId),
    log: (message) => console.warn(message),
  });

  // Resolved on every call: a calendar package may be enabled after this one, or never.
  const calendars = createCoachCalendars({
    registry: () => host.services.get(SERVER_CALENDAR_SOURCES),
    now: seams.now ?? Date.now,
    ...(seams.calendarTimeoutMs?.accounts !== undefined ? { accountsTimeoutMs: seams.calendarTimeoutMs.accounts } : {}),
    ...(seams.calendarTimeoutMs?.events !== undefined ? { eventsTimeoutMs: seams.calendarTimeoutMs.events } : {}),
  });

  let notificationClaim: ReturnType<NonNullable<ServerSessionAttention["claimTurnNotifications"]>> | null = null;
  let turnsStopped: { dispose(): void | Promise<void> } | null = null;
  let looks: ReturnType<typeof setInterval> | null = null;
  const matterReminders = createCoachMatterReminders({
    coach: service,
    personOf: (owner) => host.personSpaceContext?.(owner.userId, owner.spaceId),
    sessions: (space) => host.forSpace(space).sessions,
    log: host.store,
    readThrough: (sessionId, userId) => host.store.personStates?.([sessionId], userId)[sessionId]?.readSeq,
    notices: () => host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined,
    told: (sessionId) => { notificationClaim?.told?.(sessionId); },
    now: seams.now ?? Date.now,
  });
  const matters = createCoachMatters({
    coach: service, sessions: (space) => host.forSpace(space).sessions, log: host.store, ...(seams.now ? { now: seams.now } : {}),
    began: ({ userId, spaceId }, projectId, sessionId) => matterReminders.began({ userId, spaceId }, projectId, sessionId),
  });
  let openMatters: { dispose(): void | Promise<void> } | null = null;

  let routes: RouteHandler | null = null;
  let templateRegistration: (() => void) | undefined;
  const capabilities = new Map<string, CoachCapabilityBundle>();

  // Tools act for the person the turn answers, in the project the session
  // lives in, never for the Space: a turn with no acting person (scheduled
  // system work, an unowned session) or outside a Coach project is refused.
  const personOf = (ctx: ToolExecutionContext): SpaceContext => {
    const actor = ctx.actorUserId;
    if (!actor || !ctx.spaceId) {
      throw Object.assign(
        new Error("Personal Coach data belongs to a person; this turn has no acting person"),
        { code: "forbidden" },
      );
    }
    const person = host.personSpaceContext?.(actor, ctx.spaceId);
    if (!person) {
      throw Object.assign(new Error("Personal Coach: not a member of this Space"), { code: "forbidden" });
    }
    return person;
  };
  const storeFor = async (ctx: ToolExecutionContext): Promise<CoachStore> =>
    service.forProject(personOf(ctx), ctx.projectId);
  /** A call from the acting person's own conversation with this coach. */
  const inOwnTalk = async ({ spaceId, projectId, sessionId }: AgentToolAuthorizationGrant): Promise<boolean> => {
    const chat = sessionId ? await host.store.projection(sessionId) : undefined;
    const actor = chat?.actor?.userId;
    if (!chat || !actor || chat.projectId !== projectId || chat.spaceId !== spaceId) return false;
    const person = host.personSpaceContext?.(actor, spaceId);
    return !!person && await matters.isTalk(person, projectId, chat.id);
  };
  const registerFor = (spaceId: string, projectId: string): void => {
    const space = { spaceId };
    const registry = ownTools(host.services.require(
      serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
    ), inOwnTalk);
    const publishProposal = async (proposal: CoachProposal, ctx: ToolExecutionContext): Promise<void> => {
      if (!ctx.sessionId) return;
      await host.events.append(
        ctx.sessionId,
        "coach/proposal-created",
        {
          proposalId: proposal.id,
          proposalType: proposal.type,
          summary: proposalSummary(proposal),
        },
        { ignorable: true, producerPlugin: "personal-coach" },
      );
    };
    const main: CoachCapabilitySet = registerCoachCapabilities({
      registry,
      space,
      projectId,
      storeFor,
      calendarContext: (store, ctx) => {
        const person = personOf(ctx);
        return calendars.agentContext({ userId: person.userId, spaceId: person.spaceId }, projectId, store);
      },
      onProposalCreated: publishProposal,
      onMutated: async (ctx) => {
        if (!ctx.actorUserId || !ctx.spaceId) return;
        reminders.learn(projectId, { userId: ctx.actorUserId, spaceId: ctx.spaceId });
        await reminders.refresh(projectId);
      },
      now: seams.now ?? Date.now,
    });
    const onboarding: CoachOnboardingCapabilitySet = registerCoachOnboardingCapabilities({
      registry,
      space,
      projectId,
      storeFor,
      refresh: async (ctx) => {
        if (!ctx.actorUserId || !ctx.spaceId) return;
        reminders.learn(projectId, { userId: ctx.actorUserId, spaceId: ctx.spaceId });
        await reminders.refresh(projectId);
      },
    });
    const insights: CoachInsightCapabilitySet = registerCoachInsightCapabilities({
      registry,
      space,
      projectId,
      storeFor,
      onInsightCreated: async (insight, ctx) => {
        if (!ctx.sessionId) return;
        await host.events.append(
          ctx.sessionId,
          "coach/insight-created",
          {
            insightId: insight.id,
            statement: insight.statement,
            confidence: insight.confidence,
            evidenceCount: insight.evidence.length,
          },
          { ignorable: true, producerPlugin: "personal-coach" },
        );
      },
    });
    const rematch = registerRematchCapabilities({
      registry, spaceId, projectId, storeFor,
      rematchFor: (ctx) => service.rematchForProject(personOf(ctx), ctx.projectId),
      now: seams.now ?? Date.now,
    });
    const ofMatters = matters.tools({ spaceId, projectId, suffix: coachToolSuffix(projectId), personOf });
    const matterTools = ofMatters.map((tool) => registry.register("personal-coach", tool));
    capabilities.set(projectId, {
      ids: [...main.ids, ...onboarding.ids, ...insights.ids, ...rematch.ids, ...ofMatters.map(({ descriptor }) => descriptor.id)],
      async dispose() {
        for (const tool of matterTools) await tool.dispose();
        await rematch.dispose();
        await insights.dispose();
        await onboarding.dispose();
        await main.dispose();
      },
    });
  };

  /** Register the agent tools for a Coach project the caller can read, once.
   * Called on the first route call for a project created after startup. */
  const ensureCapabilities = async (space: SpaceContext, projectId: string): Promise<void> => {
    if (capabilities.has(projectId)) return;
    // Refuses (identical not-found) anything but the caller's Coach project.
    const project = await service.coachProject(space, projectId);
    if (capabilities.has(projectId)) return;
    registerFor(project.spaceId ?? space.spaceId, projectId);
  };

  // One flow for the session route, the week's "discuss" and the companion service.
  const launch = createCoachLaunch(host, { coach: service, ensureCapabilities });
  host.services.provide(COACH_COMPANION, createCoachCompanion({
    coach: service,
    projects: (space) => host.forSpace(space).projects.list(),
    isCoachProject: isCoachProjectRow,
    sessions: (space) => host.forSpace(space).sessions,
    launch,
    ensureCapabilities,
    changed: async (space, projectId) => {
      reminders.learn(projectId, { userId: space.userId!, spaceId: space.spaceId });
      await reminders.refresh(projectId);
    },
    notices: () => host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined,
    enabled: () => routes !== null,
    now: seams.now ?? Date.now,
  }));

  /** A Coach project that no longer exists: drop its tool registrations and timers. Its store is deliberately kept. */
  const forget = async (projectId: string): Promise<void> => {
    const bundle = capabilities.get(projectId);
    capabilities.delete(projectId);
    reminders.drop(projectId);
    matterReminders.drop(projectId);
    calendars.drop(projectId);
    await bundle?.dispose();
    await sweepSchedule();
  };

  /**
   * The one-time cleanup of the earlier Schedule tasks: the Coach tasks of a
   * project that is gone or that have no owner are removed; each person's own
   * move into their moments runs per project (`migrateSchedule`). Never throws.
   */
  const sweepSchedule = async (): Promise<void> => {
    const schedule = scheduleService();
    try {
      for (const task of listScheduledTasks(schedule) ?? []) {
        if (!isCoachScheduleTitle(task.title)) continue;
        const project = await host.projects.get(task.projectId);
        const gone = !project && !task.projectId.startsWith("__polyth_pkg_");
        // Never another package's tasks: Coach projects and the legacy workspace only.
        const ours = isCoachProjectRow(project) || isLegacyWorkspace(project);
        if (gone || (ours && !task.ownerUserId)) schedule!.remove(task.id);
      }
    } catch {
      // Retried on the next start.
    }
  };

  /** Every project carrying the template, in every Space. */
  const restoreCapabilities = async (): Promise<void> => {
    const candidates = new Map<string, Project>();
    for (const project of await host.projects.list()) {
      if (isCoachProjectRow(project) && project.spaceId) candidates.set(project.id, project);
    }
    for (const project of candidates.values()) {
      if (!capabilities.has(project.id)) registerFor(project.spaceId!, project.id);
    }
    // Registrations of a Coach project that is gone.
    for (const projectId of [...capabilities.keys()]) {
      if (!candidates.has(projectId) && !(await host.projects.get(projectId))) await forget(projectId);
    }
    await sweepSchedule();
    for (const project of host.projectTemplates?.projects?.(COACH_TEMPLATE_ID) ?? []) {
      const person = project.ownerUserId ? host.personSpaceContext?.(project.ownerUserId, project.spaceId) : undefined;
      if (person) await migrateSchedule(person, project.id);
    }
  };

  return {
    remoteAccess: localOnlyRemoteAccess(["personal-coach"]),
    routes: async (request) => routes ? routes(request) : false,
    settings: settingsPage,
    async onEnable() {
      const handlers = [
        personalCoachSessionRoute(host, { coach: service, ensureCapabilities }, launch),
        personalCoachWeekRoutes(service, launch, seams.now ?? Date.now),
        personalCoachAboutRoutes(service),
        personalCoachStandingRoutes({ coach: service, sessions: (space) => host.forSpace(space).sessions, matters: matters.mattersOf, ...(seams.now ? { now: seams.now } : {}) }),
        personalCoachHoldRoutes(service),
        personalCoachPlanStartRoute({ coach: service, ensureCapabilities, now: seams.now ?? Date.now }),
        personalCoachTalkRoutes(service, launch, seams.now ?? Date.now),
        personalCoachOutreachRoutes(service, seams.now ?? Date.now, () => host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined),
        personalCoachReminderRoutes({ coach: service, ensureCapabilities, migrate: (space, projectId) => migrateSchedule(space, projectId) }),
        personalCoachResetRoute({
          coach: service,
          matterChats: matters.chatsOf,
          archive: (space, sessionId) => host.forSpace(space).sessions.archive(sessionId),
        }),
        personalCoachProposalRoutes(service),
        personalCoachInsightRoutes(service),
        personalCoachResultRoutes(service),
        personalCoachTaskReminderRoutes(service),
        personalCoachConversationRoutes(service, host),
        personalCoachCalendarRoutes(service, calendars),
        personalCoachRematchRoutes({
          coach: service,
          personOf: (userId, spaceId) => host.personSpaceContext?.(userId, spaceId),
          projects: () => host.projectTemplates?.projects?.(COACH_TEMPLATE_ID) ?? [],
          publicOrigin: () => host.services.get(SERVER_APPLICATION_SURFACE)?.publicOrigin?.() ?? null,
          now: seams.now ?? Date.now,
        }),
        personalCoachRoutes(service, seams.now ?? Date.now),
      ];
      routes = async (request) => {
        let scopedProject: string | undefined;
        if (request.path.startsWith("/api/personal-coach")) {
          // Every route acts in one Coach project; one created before this
          // process saw it gets its agent tools on its first call.
          try {
            scopedProject = await coachProjectIdOf(request, service);
            await ensureCapabilities(request.space, scopedProject);
          } catch (cause) {
            // A project that is gone for everyone loses its registrations and reminders.
            const raw = request.method === "GET" || request.method === "DELETE"
              ? request.url.searchParams.get("projectId")
              : ((await request.body().catch(() => ({}))) as Record<string, unknown>).projectId;
            if (
              (cause as { code?: string }).code === "not-found"
              && typeof raw === "string" && capabilities.has(raw)
              && !(await host.projects.get(raw))
            ) await forget(raw);
            throw cause;
          }
        }
        for (const handler of handlers) {
          if (await handler(request)) {
            // A change (set/clear, complete, reschedule, reset) may move the earliest reminder.
            if (scopedProject && request.method !== "GET" && request.space.userId) {
              reminders.learn(scopedProject, { userId: request.space.userId, spaceId: request.space.spaceId });
              await reminders.refresh(scopedProject);
            }
            return true;
          }
        }
        return false;
      };
      templateRegistration = host.projectTemplates?.register({
        id: COACH_TEMPLATE_ID,
        visibility: "private",
        // A chat may start in a new Coach project before any Coach route is
        // called (New chat, another device, an agent run): its tools exist first.
        onProjectCreated: ({ id, spaceId, ownerUserId }) => {
          reminders.learn(id, { userId: ownerUserId, spaceId });
          if (!capabilities.has(id)) registerFor(spaceId, id);
        },
      });
      openMatters ??= host.services.get(TURN_CONTEXT)?.register(async (turn) => {
        // Every chat of the server asks: a project that is no coach's, or a turn nobody wrote, ends here.
        if (!turn.userId || !capabilities.has(turn.projectId)) return "";
        const person = host.personSpaceContext?.(turn.userId, turn.space.spaceId);
        return person ? matters.context(turn, person) : "";
      }) ?? null;
      await restoreCapabilities();
      // Off the registration path: opens each store once to read its reminder.
      ensureActionHandler(host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined);
      void reminders.start().catch(() => undefined);
      // A matter's title may speak of health: its chat is known as the coach's before the host tells of any turn.
      await matterReminders.load((host.projectTemplates?.projects?.(COACH_TEMPLATE_ID) ?? [])
        .flatMap(({ id, spaceId, ownerUserId }) => (ownerUserId ? [{ projectId: id, spaceId, userId: ownerUserId }] : [])));
      notificationClaim ??= host.services.get(SESSION_ATTENTION_SERVICE)
        ?.claimTurnNotifications?.(matterReminders.tellsItself, { attention: ({ sessionId }) => matterReminders.asks(sessionId) }) ?? null;
      turnsStopped ??= host.services.get(SERVER_TURN_STOPPED_BUS)?.subscribe(({ sessionId }) => matterReminders.turnEnded(sessionId)) ?? null;
      looks ??= setInterval(() => { void matterReminders.remind(); }, 60_000);
      looks.unref?.();
    },
    async onDisable() {
      routes = null;
      if (looks) clearInterval(looks);
      looks = null;
      await turnsStopped?.dispose();
      turnsStopped = null;
      notificationClaim?.dispose();
      notificationClaim = null;
      await openMatters?.dispose();
      openMatters = null;
      actionDisposer?.();
      actionDisposer = undefined;
      reminders.dispose();
      templateRegistration?.();
      templateRegistration = undefined;
      for (const capability of [...capabilities.values()].toReversed()) {
        await capability.dispose();
      }
      capabilities.clear();
      calendars.clear();
      service.close();
    },
  };
}
