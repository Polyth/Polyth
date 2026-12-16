import { basename, dirname, resolve } from "node:path";
import type {
  AgentCapabilityContributionRegistry,
  Project,
  RouteHandler,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import {
  localOnlyRemoteAccess,
  SERVER_CALENDAR_SOURCES,
  SERVER_VOICE_NOTICES,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { registerCoachCapabilities, type CoachCapabilitySet } from "./capabilities.ts";
import { createCoachCalendars, personalCoachCalendarRoutes } from "./calendars.ts";
import type { CoachProposal, CoachStore } from "./index.ts";
import {
  registerCoachInsightCapabilities,
  type CoachInsightCapabilitySet,
} from "./insights.ts";
import { personalCoachInsightRoutes } from "./insightRoutes.ts";
import { personalCoachResultRoutes } from "./resultRoutes.ts";
import {
  isCoachScheduleTitle,
  moveLegacyCoachReminders,
  pauseCoachSchedules,
  pauseUnownedCoachSchedules,
  readCoachReminders,
  registerCoachOnboardingCapabilities,
  type CoachOnboardingCapabilitySet,
  type CoachScheduleService,
} from "./onboarding.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import { personalCoachIntakeRoutes } from "./intakeRoutes.ts";
import { personalCoachPlanStartRoute } from "./planStart.ts";
import { personalCoachProposalRoutes } from "./proposalRoutes.ts";
import { personalCoachReminderRoutes } from "./reminderRoutes.ts";
import { personalCoachResetRoute } from "./resetRoute.ts";
import { createCoachActionHandler, parseNoticeKey } from "./outreachActions.ts";
import { personalCoachOutreachRoutes } from "./outreachRoutes.ts";
import { personActivity } from "./personMessages.ts";
import { personalCoachRoutes } from "./routes.ts";
import { createPersonalCoachService, type PersonalCoachService } from "./service.ts";
import { personalCoachSessionRoute } from "./sessionRoute.ts";
import { personalCoachSetupRoute } from "./setupRoute.ts";
import { personalCoachConversationRoutes } from "./conversations.ts";
import { personalCoachTaskReminderRoutes } from "./taskReminderRoutes.ts";
import { createTaskReminderScheduler, type ReminderNotices, type TaskReminderScheduler } from "./taskReminders.ts";
import { isCoachTimeZone, localDateAt, localMinuteOfDay } from "./home.ts";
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
  const scheduleService = (): CoachScheduleService | undefined =>
    host.services.get(serverServiceKey<CoachScheduleService>("agents"));
  // Schedule is provided at registration but only builds its task store when
  // it is enabled (and may never be); until then it answers `unavailable`.
  const scheduledTasks = (schedule: CoachScheduleService | undefined): ReturnType<CoachScheduleService["list"]> => {
    try {
      return schedule?.list() ?? [];
    } catch (cause) {
      if ((cause as { code?: string }).code !== "unavailable") throw cause;
      return [];
    }
  };

  const service = createPersonalCoachService({
    projectsFor: (space) => host.forSpace(space).projects,
    people: () => host.people,
    // Re-points this person's reminders from the hidden workspace to the
    // adopting project. Runs before the legacy files are removed, so a crash
    // re-runs it.
    onLegacyAdopted: async (person, projectId) => {
      const schedule = scheduleService();
      if (!schedule) return;
      const tasks = scheduledTasks(schedule).filter((task) =>
        task.ownerUserId === person.userId && task.projectId.startsWith("__polyth_pkg_") && isCoachScheduleTitle(task.title));
      const legacyProjectIds: string[] = [];
      for (const projectId of new Set(tasks.map((task) => task.projectId))) {
        const legacy = await host.projects.get(projectId);
        if (legacy?.spaceId === person.spaceId && isLegacyWorkspace(legacy)) legacyProjectIds.push(projectId);
      }
      if (!legacyProjectIds.length) return;
      const adopter = await host.forSpace(person).projects.get(projectId);
      moveLegacyCoachReminders(schedule, {
        userId: person.userId,
        projectId,
        ...(adopter?.name ? { projectName: adopter.name } : {}),
        legacyProjectIds,
      });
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
    reservedToday: (owner, projectId, store, nowMs) => {
      const schedule = scheduleService();
      if (!schedule) return 0;
      try {
        const zone = isCoachTimeZone(store.profile().timeZone) ? store.profile().timeZone : "UTC";
        const settings = readCoachReminders(schedule, projectId, owner.userId, zone, store.reminderPrefs().enabled);
        const minute = localMinuteOfDay(nowMs, zone);
        const weekDay = localDateAt(nowMs, zone).weekDay;
        // Scheduled chats still to come today count against the cap.
        return [
          settings.eveningWrapUp?.enabled && settings.eveningWrapUp.minuteOfDay > minute,
          settings.dailyCheckIn.enabled && settings.dailyCheckIn.minuteOfDay > minute,
          settings.weeklyReview.enabled && settings.weeklyReview.day === weekDay && settings.weeklyReview.minuteOfDay > minute,
        ].filter(Boolean).length;
      } catch {
        return 0;
      }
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
    log: (message) => console.warn(message),
  });

  // Resolved on every call: a calendar package may be enabled after this one, or never.
  const calendars = createCoachCalendars({
    registry: () => host.services.get(SERVER_CALENDAR_SOURCES),
    now: seams.now ?? Date.now,
    ...(seams.calendarTimeoutMs?.accounts !== undefined ? { accountsTimeoutMs: seams.calendarTimeoutMs.accounts } : {}),
    ...(seams.calendarTimeoutMs?.events !== undefined ? { eventsTimeoutMs: seams.calendarTimeoutMs.events } : {}),
  });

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
  const projectName = async (ctx: ToolExecutionContext): Promise<string | undefined> =>
    (await service.coachProject(personOf(ctx), ctx.projectId)).name;

  const registerFor = (spaceId: string, projectId: string): void => {
    const space = { spaceId };
    const registry = host.services.require(
      serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
    );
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
    });
    const onboarding: CoachOnboardingCapabilitySet = registerCoachOnboardingCapabilities({
      registry,
      space,
      projectId,
      storeFor,
      projectName,
      schedule: scheduleService,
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
    capabilities.set(projectId, {
      ids: [...main.ids, ...onboarding.ids, ...insights.ids],
      async dispose() {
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

  /** A Coach project that no longer exists: drop its tool registrations and its
   * reminder tasks. Its store is deliberately kept. */
  const forget = async (projectId: string): Promise<void> => {
    const bundle = capabilities.get(projectId);
    capabilities.delete(projectId);
    reminders.drop(projectId);
    calendars.drop(projectId);
    await bundle?.dispose();
    const schedule = scheduleService();
    if (!schedule) return;
    for (const task of scheduledTasks(schedule)) {
      if (task.projectId === projectId && isCoachScheduleTitle(task.title)) schedule.remove(task.id);
    }
  };

  const pauseUnowned = (schedule: CoachScheduleService, projectId: string): void => {
    try {
      pauseUnownedCoachSchedules(schedule, projectId);
    } catch (cause) {
      if ((cause as { code?: string }).code !== "unavailable") throw cause;
    }
  };

  /** Every project carrying the template, in every Space, plus the projects the
   * schedule's durable inventory points at. */
  const restoreCapabilities = async (): Promise<void> => {
    const schedule = scheduleService();
    const candidates = new Map<string, Project>();
    for (const project of await host.projects.list()) {
      if (isCoachProjectRow(project) && project.spaceId) candidates.set(project.id, project);
    }
    for (const task of scheduledTasks(schedule)) {
      if (candidates.has(task.projectId) || !isCoachScheduleTitle(task.title)) continue;
      const project = await host.projects.get(task.projectId);
      if (isCoachProjectRow(project) && project.spaceId) candidates.set(project.id, project);
    }
    for (const project of candidates.values()) {
      if (!capabilities.has(project.id)) registerFor(project.spaceId!, project.id);
      if (schedule) pauseUnowned(schedule, project.id);
    }
    // Registrations and reminder tasks of a Coach project that is gone.
    for (const projectId of [...capabilities.keys()]) {
      if (!candidates.has(projectId) && !(await host.projects.get(projectId))) await forget(projectId);
    }
    for (const task of scheduledTasks(schedule)) {
      if (!isCoachScheduleTitle(task.title) || task.projectId.startsWith("__polyth_pkg_") || candidates.has(task.projectId)) continue;
      if (!(await host.projects.get(task.projectId))) await forget(task.projectId);
    }
  };

  const pauseOwnedSchedules = async (): Promise<void> => {
    const schedule = scheduleService();
    if (!schedule) return;
    let tasks: ReturnType<CoachScheduleService["list"]>;
    try {
      tasks = schedule.list();
    } catch (cause) {
      // A schedule that was never enabled has nothing running to pause.
      if ((cause as { code?: string }).code === "unavailable") return;
      throw cause;
    }
    const projectIds = new Set<string>(capabilities.keys());
    for (const task of tasks) {
      if (isCoachScheduleTitle(task.title)) projectIds.add(task.projectId);
    }
    for (const projectId of projectIds) {
      // Ownership check: never touch another package's tasks that happen to
      // share the schedule titles. Coach projects and the legacy workspace only.
      const project = await host.projects.get(projectId);
      if (isCoachProjectRow(project) || isLegacyWorkspace(project)) pauseCoachSchedules(schedule, projectId);
    }
  };

  return {
    remoteAccess: localOnlyRemoteAccess(["personal-coach"]),
    routes: async (request) => routes ? routes(request) : false,
    async onEnable() {
      const handlers = [
        personalCoachSessionRoute(host, { coach: service, ensureCapabilities }),
        personalCoachIntakeRoutes(service),
        personalCoachPlanStartRoute({ coach: service, ensureCapabilities, schedule: scheduleService }),
        personalCoachSetupRoute({ coach: service, ensureCapabilities, schedule: scheduleService }),
        personalCoachOutreachRoutes(service, seams.now ?? Date.now, () => host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined),
        personalCoachReminderRoutes({ coach: service, ensureCapabilities, schedule: scheduleService }),
        personalCoachResetRoute({ coach: service, schedule: scheduleService }),
        personalCoachProposalRoutes(service),
        personalCoachInsightRoutes(service),
        personalCoachResultRoutes(service),
        personalCoachTaskReminderRoutes(service),
        personalCoachConversationRoutes(service, host),
        personalCoachCalendarRoutes(service, calendars),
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
      await restoreCapabilities();
      // Off the registration path: opens each store once to read its reminder.
      ensureActionHandler(host.services.get(SERVER_VOICE_NOTICES) as ReminderNotices | undefined);
      void reminders.start().catch(() => undefined);
    },
    async onDisable() {
      routes = null;
      actionDisposer?.();
      actionDisposer = undefined;
      reminders.dispose();
      templateRegistration?.();
      templateRegistration = undefined;
      await pauseOwnedSchedules();
      for (const capability of [...capabilities.values()].toReversed()) {
        await capability.dispose();
      }
      capabilities.clear();
      calendars.clear();
      service.close();
    },
  };
}
