// Space-scoped service facades.
//
// The rule this file exists to enforce: NO request-serving code may hold the
// unscoped session or project service. The gateway resolves a SpaceContext
// first and then hands handlers a facade bound to it, so "load the resource,
// then check the tenant" is not an available mistake — the check happens
// before the underlying service is ever reached.
//
// Cross-tenant access answers `not-found`, never `forbidden`: a distinguishable
// denial would turn any id parameter into an existence oracle for other
// tenants.
import type {
  PersonMessageAdmission,
  ProjectService,
  SaidDaysQuery,
  SaidQuery,
  SaidSearchQuery,
  SessionActivateOptions,
  SessionProjection,
  SessionService,
  SpaceContext,
  WorkspaceMutationScope,
} from "@polyth/contracts";
import { keepFound } from "@polyth/contracts";
import { managesSpaceVault, runWithSecureSafeSpace, secretSavePartition } from "@polyth/credential-vault";
import { sessionsForActor } from "./accountGuardrails.ts";
import { limitedProjectsForActor, limitedSessionsForActor } from "./accountLimits.ts";
import { privateHarnessSessionsForActor, type HarnessAccess } from "./accountPermissions.ts";
import { personDefaultSessionsForActor, type PersonHarnessDefault } from "./personHarnessDefault.ts";
import type { ProjectRegistry } from "./projects.ts";
import { canonicalProjectService } from "./projectResourceAuthority.ts";
import { admittedAuthor, contextPerson, type SessionPeople } from "./sessionPeople.ts";
import { accessControlledSessionService } from "./sessionResourceAccess.ts";
import { sessionAccess, type SessionSharingService } from "./sessionSharing.ts";
import { canonicalSessionService } from "./sessionResourceAuthority.ts";
import { canonicalSecurity } from "./runtimeSecurity.ts";
import { runArchivesTogether } from "./sessions.ts";

const notFound = (): Error =>
  Object.assign(new Error("session not found"), { code: "not-found" });

/** The part of the sharing service a person message and a new chat's
 *  creation-time audience need. */
export type SessionPeopleOpener = Pick<SessionSharingService, "addPeople" | "leave" | "creationAudience" | "applyCreationAudience">;

/** Everything the guard needs from the durable store. */
interface SpaceOwnershipSource {
  /** Owning Space of a session id (undefined = unknown or pre-tenancy). */
  spaceOfSession(sessionId: string): string | undefined;
  /** Owning Space of a project id. */
  spaceOfProject(id: string): string | undefined;
}

/** Closing a project removes the chats inside it first. A canonical resource
 *  cannot enter `deleting` while a durable child still depends on it, and a
 *  chat is unreachable once its project row is gone anyway — so the cascade
 *  loses nothing the close could have kept. Only this Space's chats go: a
 *  project id never crosses a Space, and the store list is not Space-scoped.
 *
 *  The list is not the whole set: it hides chats that failed at startup, yet
 *  their resources still hang under the project and refuse its deletion
 *  ("Delete child resources before deleting their parent"). The canonical
 *  registry is what that check reads, so it also names what still has to go. */
function closeRemovesChats(
  ctx: SpaceContext,
  projects: ProjectService,
  sessions: SessionService,
): ProjectService {
  const drop = sessions.delete?.bind(sessions);
  if (!drop) return projects;
  const remove = projects.remove.bind(projects);
  const dropUnlessGone = async (sessionId: string): Promise<void> => {
    try {
      await drop(sessionId);
    } catch (cause) {
      // Already gone, e.g. a retry after a partial close.
      if ((cause as { code?: unknown } | null)?.code !== "not-found") throw cause;
    }
  };
  return {
    ...projects,
    async remove(id) {
      // Refused, and refused first: the people room is never deleted, so its
      // chats must not be gone by the time the registry says so.
      if ((await projects.get(id))?.people) return remove(id);
      for (const session of await sessions.list(id)) {
        if (session.spaceId && session.spaceId !== ctx.spaceId) continue;
        await dropUnlessGone(session.id);
      }
      const leftovers = canonicalSecurity()?.control.all<{ id: string }>(
        "SELECT id FROM resources WHERE parent_id=? AND kind='session' AND space_id=? AND lifecycle IN ('active','archived','deleting') ORDER BY id",
        id,
        ctx.spaceId,
      ) ?? [];
      for (const { id: sessionId } of leftovers) await dropUnlessGone(sessionId);
      await remove(id);
    },
  };
}

export interface SpaceGuard {
  /** Throws `not-found` unless the session belongs to `ctx`. */
  assertSession(ctx: Pick<SpaceContext, "spaceId">, sessionId: string): void;
  assertProject(ctx: Pick<SpaceContext, "spaceId">, projectId: string): void;
  /** Filter a projection list down to one Space. */
  owns(ctx: Pick<SpaceContext, "spaceId">, projection: SessionProjection): boolean;
}

export function createSpaceGuard(source: SpaceOwnershipSource): SpaceGuard {
  const check = (owner: string | undefined, spaceId: string): void => {
    if (owner !== spaceId) throw notFound();
  };
  const assertSession = (ctx: Pick<SpaceContext, "spaceId">, sessionId: string): void => {
    const owner = source.spaceOfSession(sessionId);
    if (owner === ctx.spaceId) return;
    // A committed hard delete can remove the projection before the resource
    // tombstone advances deleting -> deleted. Admit only that exact canonical
    // lifecycle in the same Space so retry/reconciliation can finish; every
    // other missing row remains indistinguishable from a foreign id.
    const row = canonicalSecurity()?.resources.resource(sessionId);
    if (row?.kind === "session" && row.spaceId === ctx.spaceId
      && (row.lifecycle === "deleting" || row.lifecycle === "deleted")) return;
    throw notFound();
  };
  return {
    assertSession,
    assertProject: (ctx, projectId) => check(source.spaceOfProject(projectId), ctx.spaceId),
    owns: (ctx, projection) => projection.spaceId === ctx.spaceId,
  };
}

/**
 * Return one session subtree in deepest-first lifecycle order.
 *
 * The input intentionally includes archived projections. A delegated child can
 * itself be archived while still owning live descendants, so pruning archived
 * intermediates would strand grandchildren during parent archive/delete.
 * `visited` also makes corrupted/cyclic ancestry fail closed instead of looping.
 */
export function sessionTreePostOrder(
  rootId: string,
  projections: readonly SessionProjection[],
): string[] {
  const children = new Map<string, string[]>();
  for (const projection of projections) {
    if (!projection.parentId) continue;
    const siblings = children.get(projection.parentId);
    if (siblings) siblings.push(projection.id);
    else children.set(projection.parentId, [projection.id]);
  }

  const order: string[] = [];
  const visited = new Set<string>();
  const stack: Array<{ id: string; expanded: boolean }> = [
    { id: rootId, expanded: false },
  ];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.expanded) {
      order.push(current.id);
      continue;
    }
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    stack.push({ id: current.id, expanded: true });
    const descendants = children.get(current.id) ?? [];
    for (let index = descendants.length - 1; index >= 0; index -= 1) {
      stack.push({ id: descendants[index]!, expanded: false });
    }
  }

  return order;
}

/**
 * A SessionService that can only see one Space.
 *
 * Every method that names a session asserts ownership before delegating, and
 * every listing is filtered at the store's indexed `space_id` column. Optional
 * methods stay optional: a facade must never make an unsupported operation
 * look supported, so an absent underlying method stays absent here.
 */
function scopeSessions(
  base: SessionService,
  ctx: SpaceContext,
  guard: SpaceGuard,
  projects: ProjectService,
  people?: SessionPeople,
  sharing?: () => SessionPeopleOpener | undefined,
): SessionService {
  const g = (sessionId: string): string => {
    guard.assertSession(ctx, sessionId);
    return sessionId;
  };
  // The signed-in person behind this context. Messages are stamped with it
  // and per-person state (draft, read cursor, pin) is theirs; system work has
  // none and sees the shared projection.
  const person = contextPerson(ctx, people?.directory);
  const personScope = person ? { userId: person.userId } : undefined;
  const mine = (rows: SessionProjection[]): SessionProjection[] =>
    person && people ? people.personalize(rows, person.userId) : rows;
  const mineOne = (row: SessionProjection): SessionProjection => mine([row])[0]!;
  // Opening a chat runs under this context's own rights, whoever asks for it.
  const opener = (sessionId: string): Pick<PersonMessageAdmission, "openChatTo"> => {
    const service = sharing?.();
    return service ? { openChatTo: (entries) => service.addPeople(ctx, sessionId, entries) } : {};
  };
  const withoutPrivatePreset = <T extends { agentProfileId?: string | null }>(input: T): T => {
    if (input.agentProfileId === undefined) return input;
    const { agentProfileId: _privatePresetId, ...rest } = input;
    return rest as T;
  };
  const guarded = <T,>(run: () => Promise<T>): Promise<T> => {
    try {
      return runWithSecureSafeSpace(ctx, run);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const opt = <A extends unknown[], R>(
    fn: ((...args: A) => R) | undefined,
    wrap: (fn: (...args: A) => R) => (...args: A) => R,
  ): ((...args: A) => R) | undefined => (fn ? wrap(fn.bind(base)) : undefined);

  const bySession = <A extends unknown[], R>(
    fn: ((sessionId: string, ...rest: A) => R) | undefined,
  ) => opt<[string, ...A], R>(
    fn as ((...args: [string, ...A]) => R) | undefined,
    (inner) => (sessionId, ...rest) => guarded(() => inner(g(sessionId), ...rest) as Promise<unknown>) as R,
  );

  const byProject = <A extends unknown[], R>(
    fn: ((projectId: string, ...rest: A) => R) | undefined,
  ) => opt<[string, ...A], R>(
    fn as ((...args: [string, ...A]) => R) | undefined,
    (inner) => (projectId, ...rest) => guarded(async () => {
      guard.assertProject(ctx, projectId);
      if (!await projects.get(projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
      return inner(projectId, ...rest) as Promise<unknown>;
    }) as R,
  );

  const lifecycleOrder = async (sessionId: string): Promise<string[]> => {
    const root = await base.snapshot(g(sessionId));
    const rows = await base.list(root.projectId);
    return sessionTreePostOrder(
      sessionId,
      rows.filter((projection) => guard.owns(ctx, projection)),
    );
  };

  const saidVisible = (sessionId: string): string => {
    const id = g(sessionId);
    if (canonicalSecurity() && !sessionAccess(ctx.userId, ctx.spaceId, id, ["active", "archiving", "archived"])) {
      throw notFound();
    }
    return id;
  };
  const guardSaidIds = (sessionIds: readonly string[]): void => {
    if (!Array.isArray(sessionIds)) return;
    for (const id of sessionIds) {
      if (typeof id === "string" && id) saidVisible(id);
    }
  };

  const scoped: SessionService = {
    ...(base.said ? { said: (query: import("@polyth/contracts").SaidQuery) => guarded(async () => {
      guardSaidIds(query.sessionIds);
      return base.said!({ ...query, spaceId: ctx.spaceId } as SaidQuery & { spaceId: string });
    }) } : {}),
    ...(base.searchSaid ? { searchSaid: (query: import("@polyth/contracts").SaidSearchQuery) => guarded(async () => {
      guardSaidIds(query.sessionIds);
      return base.searchSaid!({ ...query, spaceId: ctx.spaceId } as SaidSearchQuery & { spaceId: string });
    }) } : {}),
    ...(base.saidDays ? { saidDays: (query: import("@polyth/contracts").SaidDaysQuery) => guarded(async () => {
      guardSaidIds(query.sessionIds);
      return base.saidDays!({ ...query, spaceId: ctx.spaceId } as SaidDaysQuery & { spaceId: string });
    }) } : {}),
    ...(base.summaries ? { summaries: (input: import("@polyth/contracts").SessionSummaryQuery) => guarded(async () => {
      if (input.projectId) guard.assertProject(ctx, input.projectId);
      const { personId: _callerPerson, ...query } = input;
      const page = await base.summaries!({ ...query, spaceId: ctx.spaceId, ...(personScope ? { personId: personScope.userId } : {}) });
      const sessions = mine(page.sessions);
      return { ...page, sessions, ...keepFound(page.found, sessions) };
    }) } : {}),
    async create(input, admission) {
      const project = await projects.get(input.projectId);
      if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      // The creator is the authenticated person, stamped server-side exactly
      // like a send's author, so a Relay can resolve their member accounts
      // before the chat's runtime exists.
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return runWithSecureSafeSpace(ctx, () => author ? base.create(input, { author }) : base.create(input));
    },
    switchHarness: base.switchHarness ? (sessionId, selection, timing, launch) => guarded(() => base.switchHarness!(g(sessionId), selection, timing, launch)) : undefined,
    cancelHarnessSwitch: base.cancelHarnessSwitch ? (sessionId) => guarded(() => base.cancelHarnessSwitch!(g(sessionId))) : undefined,
    restartRuntime: base.restartRuntime ? (sessionId) => guarded(() => base.restartRuntime!(g(sessionId))) : undefined,
    send: (sessionId, input, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      // The sending agent chat (session.send) passes through like abort's: it
      // only ever matches a watch whose target shares this chat's Space.
      const bySessionId = typeof admission?.bySessionId === "string" && admission.bySessionId
        ? admission.bySessionId
        : undefined;
      return base.send(g(sessionId), withoutPrivatePreset(input), {
        ...(author ? { author } : {}),
        ...(bySessionId ? { bySessionId } : {}),
      });
    }),
    abort: (sessionId, options) => guarded(() => base.abort(g(sessionId), options)),
    fork: (sessionId, atSeq) => guarded(() => base.fork(g(sessionId), atSeq)),
    archive: (sessionId) => guarded(async () => {
      const order = await lifecycleOrder(sessionId);
      await runArchivesTogether(async () => { for (const id of order) await base.archive(id); });
    }),
    restore: (sessionId) => guarded(async () => {
      await base.restore(g(sessionId));
      // Restoring a chat for everyone brings it back for the one who did it
      // too, even if they had archived it for themselves before.
      if (personScope && base.setPersonArchived) await base.setPersonArchived(g(sessionId), false, personScope);
    }),
    async list(projectId) {
      return runWithSecureSafeSpace(ctx, async () => {
        if (projectId !== undefined) {
          guard.assertProject(ctx, projectId);
          if (!await projects.get(projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
        }
        const rows = await base.list(projectId);
        return mine(rows.filter((p) => guard.owns(ctx, p)));
      });
    },
    async sync(projectId) {
      return runWithSecureSafeSpace(ctx, async () => {
        guard.assertProject(ctx, projectId);
        if (!await projects.get(projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const rows = await base.sync(projectId);
        return mine(rows.filter((p) => guard.owns(ctx, p)));
      });
    },
    snapshot: (sessionId) => guarded(async () => mineOne(await base.snapshot(g(sessionId)))),
    events: (sessionId, afterSeq, page) => guarded(() => base.events(g(sessionId), afterSeq, page)),
    ...(base.replayPage ? { replayPage: (sessionId: string, afterSeq: number, highWater?: number) => guarded(() => base.replayPage!(g(sessionId), afterSeq, highWater)) } : {}),
    ...(base.activate ? { activate: (sessionId: string, options?: SessionActivateOptions) => guarded(() => base.activate!(g(sessionId), options)) } : {}),
    // Who answers is this Space's own caller, whatever a handler passed.
    replyPermission: (sessionId, requestId, reply, scope, by) =>
      guarded(() => base.replyPermission(g(sessionId), requestId, reply, scope,
        personScope && { ...personScope, ...(by?.request ? { request: by.request } : {}) })),
    replyQuestion: (sessionId, requestId, answers) =>
      guarded(() => base.replyQuestion(g(sessionId), requestId, answers)),
  };

  const assign = <K extends keyof SessionService>(key: K, value: SessionService[K]): void => {
    if (value !== undefined) scoped[key] = value;
  };

  assign("pause", bySession(base.pause));
  assign("continuePaused", bySession(base.continuePaused));
  assign("keepToolRunning", bySession(base.keepToolRunning));
  // Runtime holds are synchronous and in memory: guard, then delegate as is.
  if (base.holdRuntime) {
    const hold = base.holdRuntime.bind(base);
    scoped.holdRuntime = (sessionId, holdId, untilMs) => hold(g(sessionId), holdId, untilMs);
  }
  if (base.releaseRuntimeHold) {
    const release = base.releaseRuntimeHold.bind(base);
    scoped.releaseRuntimeHold = (sessionId, holdId) => release(g(sessionId), holdId);
  }
  // A package's wait (polyth_wait) is shown on a chat of its own Space only.
  assign("recordWait", bySession(base.recordWait));
  assign("cancelWait", bySession(base.cancelWait));
  assign("cancelResume", bySession(base.cancelResume));
  assign("setResumeCompact", bySession(base.setResumeCompact));
  assign("resumeNow", bySession(base.resumeNow));
  assign("rewind", bySession(base.rewind));
  assign("clearRewind", bySession(base.clearRewind));
  assign("previewRewindFiles", bySession(base.previewRewindFiles));
  assign("previewRewindRestore", bySession(base.previewRewindRestore));
  if (base.runShell) {
    const runShell = base.runShell.bind(base);
    // The signed-in person runs it: their own Credential Vault entries
    // resolve first. System work passes nobody and sees Space entries only.
    scoped.runShell = (sessionId, command) => guarded(() => runShell(g(sessionId), command, personScope));
  }
  if (base.delete) {
    const remove = base.delete.bind(base);
    assign("delete", (sessionId) => guarded(async () => {
      let order: string[];
      try {
        order = await lifecycleOrder(sessionId);
      } catch (cause) {
        if ((cause as { code?: unknown } | null)?.code !== "not-found") throw cause;
        // The canonical delete facade can finish a deleting tombstone even
        // after its domain projection is already gone.
        await remove(g(sessionId));
        return;
      }
      for (const id of order) await remove(id);
    }));
  }
  assign("debug", bySession(base.debug));
  assign("runtimeFeatures", bySession(base.runtimeFeatures));
  assign("contextBreakdown", bySession(base.contextBreakdown));
  assign("memoryShortened", bySession(base.memoryShortened));
  assign("compact", bySession(base.compact));
  if (base.replySecret) {
    const replySecret = base.replySecret.bind(base);
    // Where a saved secret lands is decided here, from the trusted context:
    // the person's own partition unless an admin explicitly picks the Space
    // (secretSavePartition). The reply's `partition` is only a request.
    scoped.replySecret = (sessionId, requestId, reply) => guarded(async () => {
      g(sessionId);
      if (reply.action !== "save") return replySecret(sessionId, requestId, reply);
      const sharing = person ? mineOne(await base.snapshot(sessionId)).sharing : undefined;
      const partition = secretSavePartition({
        requested: reply.partition,
        person: person?.userId,
        spaceAdmin: managesSpaceVault(ctx),
        privateChat: Boolean(sharing && !sharing.shared && !sharing.owner),
      });
      return replySecret(sessionId, requestId, reply, partition === "personal" && person
        ? { partition: "personal", userId: person.userId }
        : { partition: "space" });
    });
  }
  assign("rename", bySession(base.rename));
  assign("requestAutomaticTitle", bySession(base.requestAutomaticTitle));
  if (base.organize) {
    const organize = base.organize.bind(base);
    scoped.organize = (sessionId, patch) => guarded(() => organize(g(sessionId), patch, personScope));
  }
  assign("queueList", bySession(base.queueList));
  assign("queueEditStart", bySession(base.queueEditStart));
  assign("queueEdit", bySession(base.queueEdit));
  assign("queueSendNow", bySession(base.queueSendNow));
  assign("queueEditCancel", bySession(base.queueEditCancel));
  assign("queueReorder", bySession(base.queueReorder));
  assign("queueRemove", bySession(base.queueRemove));
  assign("pinContext", bySession(base.pinContext));
  assign("unpinContext", bySession(base.unpinContext));
  assign("autoAcceptGet", bySession(base.autoAcceptGet));
  assign("autoAcceptSet", bySession(base.autoAcceptSet));
  if (base.holdPermission) {
    const hold = base.holdPermission.bind(base);
    scoped.holdPermission = (sessionId, requestId, action, _person, options) => guarded(() => hold(g(sessionId), requestId, action, personScope, options));
  }
  if (base.permissionInput) {
    const read = base.permissionInput.bind(base);
    scoped.permissionInput = (sessionId, requestId, _person, options) => guarded(() => read(g(sessionId), requestId, personScope, options));
  }
  if (base.editPermissionInput) {
    const edit = base.editPermissionInput.bind(base);
    scoped.editPermissionInput = (sessionId, requestId, change) => guarded(() => edit(g(sessionId), requestId, change, personScope));
  }
  if (base.revisePermission) {
    const revise = base.revisePermission.bind(base);
    scoped.revisePermission = (sessionId, requestId, words) => guarded(() => revise(g(sessionId), requestId, words, personScope));
  }
  assign("delegatePermission", bySession(base.delegatePermission));
  if (base.replyDelegatedPermission) {
    const replyDelegated = base.replyDelegatedPermission.bind(base);
    // Both the deciding parent and the subagent must belong to this Space.
    scoped.replyDelegatedPermission = (delegateSessionId, sessionId, requestId, reply) =>
      guarded(() => replyDelegated(g(delegateSessionId), g(sessionId), requestId, reply));
  }
  assign("confirmBorrowedRuntimeEpoch", bySession(base.confirmBorrowedRuntimeEpoch));
  if (base.saveDraft) {
    const saveDraft = base.saveDraft.bind(base);
    // The caller's own person scope always wins over one in the arguments.
    scoped.saveDraft = (sessionId, text, expected, _person, attachments) =>
      guarded(() => saveDraft(g(sessionId), text, expected, personScope, attachments));
  }
  if (base.markRead) {
    const markRead = base.markRead.bind(base);
    scoped.markRead = (sessionId, seq) => guarded(() => markRead(g(sessionId), seq, personScope));
  }
  if (base.postPersonMessage) {
    const postPersonMessage = base.postPersonMessage.bind(base);
    // The author is stamped from the authenticated context exactly like send;
    // HTTP body and admission never choose who speaks.
    scoped.postPersonMessage = (sessionId, message, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return postPersonMessage(g(sessionId), message, { ...(author ? { author } : {}), ...opener(sessionId) });
    });
  }
  if (base.decidePersonAccess) {
    const decidePersonAccess = base.decidePersonAccess.bind(base);
    // Answering is the acting person's own sharing decision; the access layer
    // (METHOD_ACCESS) and the sharing rules decide whether they may.
    scoped.decidePersonAccess = (sessionId, messageSeq, input, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return decidePersonAccess(g(sessionId), messageSeq, input, { ...(author ? { author } : {}), ...opener(sessionId) });
    });
  }
  if (base.createConversation) {
    const createConversation = base.createConversation.bind(base);
    // The conversation creator and every participant are resolved from the
    // authenticated Space context, never from the body.
    scoped.createConversation = (input, admission) => guarded(async () => {
      // No project named is a chat in the people room, which the authority
      // below resolves for this Space; a named one must be the caller's to open.
      if (input.projectId !== undefined) {
        const project = await projects.get(input.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      }
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return createConversation(input, author ? { author } : {});
    });
  }
  if (base.start) {
    const start = base.start.bind(base);
    // As `send`: the first turn is authored by the authenticated person, and
    // a private preset id stops here. The key arrives account-scoped.
    scoped.start = (input, admission) => guarded(async () => {
      const project = await projects.get(input.projectId);
      if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return start({ ...input, start: withoutPrivatePreset(input.start) }, {
        ...(author ? { author } : {}),
        ...(admission?.bySessionId ? { bySessionId: admission.bySessionId } : {}),
      });
    });
  }
  if (base.startSessionFromConversation) {
    const startSession = base.startSessionFromConversation.bind(base);
    // The caller becomes the owner of the new session; a view-only participant
    // is refused by the access layer (METHOD_ACCESS) before reaching here.
    scoped.startSessionFromConversation = (conversationId, input, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return startSession(g(conversationId), input, author ? { author } : {});
    });
  }
  if (base.mentionCandidates) {
    const mentionCandidates = base.mentionCandidates.bind(base);
    scoped.mentionCandidates = (sessionId) => guarded(() => mentionCandidates(g(sessionId), personScope));
  }
  if (base.chatMentionCandidates) {
    const chatMentionCandidates = base.chatMentionCandidates.bind(base);
    scoped.chatMentionCandidates = (sessionId) => guarded(() => chatMentionCandidates(g(sessionId), personScope));
  }
  if (base.setPersonMute) {
    const setPersonMute = base.setPersonMute.bind(base);
    scoped.setPersonMute = (sessionId, muted) => guarded(() => setPersonMute(g(sessionId), muted, personScope));
  }
  if (base.setPersonArchived) {
    const setPersonArchived = base.setPersonArchived.bind(base);
    scoped.setPersonArchived = (sessionId, archived) => guarded(() => setPersonArchived(g(sessionId), archived, personScope));
  }
  if (base.leave) {
    const leave = base.leave.bind(base);
    // Only the signed-in person leaves, and only themselves.
    scoped.leave = (sessionId, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      const service = sharing?.();
      return leave(g(sessionId), {
        ...(author ? { author } : {}),
        ...(service && person ? { leaveChat: () => service.leave(ctx, sessionId) } : {}),
      });
    });
  }
  if (base.decideChatRequest) {
    const decideChatRequest = base.decideChatRequest.bind(base);
    // The answer archives or deletes through this facade, so the chat's
    // subagents go with it, exactly as from the chat's own menu.
    scoped.decideChatRequest = (sessionId, messageSeq, input, admission) => guarded(async () => {
      const author = admittedAuthor(ctx, admission?.author, people?.directory);
      return decideChatRequest(g(sessionId), messageSeq, input, {
        ...(author ? { author } : {}),
        archiveChat: () => scoped.archive(sessionId),
        ...(scoped.delete ? { deleteChat: async () => { await scoped.delete!(sessionId); } } : {}),
      });
    });
  }
  assign("memoryPolicyGet", bySession(base.memoryPolicyGet));
  assign("memoryPolicySet", bySession(base.memoryPolicySet));
  assign("setCompactionPreference", bySession(base.setCompactionPreference));
  // Isolation and worktree lifecycle methods are required by the governed
  // package host (see packageHostAuthority SESSION_METHODS). Dropping them
  // here made every package-owned isolation merge fail closed as
  // "session method unavailable: patchIsolation" -> 503.
  assign("clientMutationStatus", bySession(base.clientMutationStatus));
  assign("renameWorktreeBranch", bySession(base.renameWorktreeBranch));
  assign("patchIsolation", bySession(base.patchIsolation));
  assign("rebindWorkspace", bySession(base.rebindWorkspace));
  assign("updateWorkspace", bySession(base.updateWorkspace));
  assign("patchWorkspace", bySession(base.patchWorkspace));
  if (base.withWorkspaceMutation) {
    const mutateWorkspace = base.withWorkspaceMutation.bind(base);
    scoped.withWorkspaceMutation = <T>(sessionId: string, expectedRevision: number, mutate: (scope: WorkspaceMutationScope) => Promise<T>): Promise<T> =>
      guarded(() => mutateWorkspace(g(sessionId), expectedRevision, mutate));
  }
  if (base.moveToProject) {
    const moveToProject = base.moveToProject.bind(base);
    // The session and its destination both have to be this Space's. Hooks are
    // the canonical layer's own and never come from a caller of this surface.
    scoped.moveToProject = (sessionId, input) => guarded(async () => {
      guard.assertProject(ctx, input.projectId);
      const result = await moveToProject(g(sessionId), input);
      return { ...result, session: mineOne(result.session) };
    });
  }
  if (base.previewMoveToProject) {
    const previewMoveToProject = base.previewMoveToProject.bind(base);
    scoped.previewMoveToProject = (sessionId, input) => guarded(async () => {
      guard.assertProject(ctx, input.projectId);
      return previewMoveToProject(g(sessionId), input);
    });
  }
  assign("markWorktreeMissing", byProject(base.markWorktreeMissing));
  assign("backendSessions", byProject(base.backendSessions));
  assign("importBackendSessions", byProject(base.importBackendSessions));

  return scoped;
}

export interface SpaceServices {
  ctx: SpaceContext;
  projects: ProjectService;
  sessions: SessionService;
  guard: SpaceGuard;
  /** Server-internal organizer seam for a folder route: refile every chat of
   *  one project from a removed folder into its parent (or none), including
   *  chats this caller cannot see. Never exposed to a package or a person. */
  refileFolder(projectId: string, fromFolderId: string, toFolderId?: string): Promise<number>;
}

/** Structural shape of the raw session service's organizer method. The gateway
 *  keeps the unscoped service private; only this seam reaches its projections. */
interface FolderRefileService {
  refileFolder(projectId: string, fromFolderId: string, toFolderId?: string): Promise<number>;
}

export function createSpaceServices(deps: {
  registry: ProjectRegistry;
  sessions: () => SessionService;
  guard: SpaceGuard;
  /** Who may use each restricted harness account; absent on legacy installs. */
  harnessAccess?: HarnessAccess;
  /** The acting person's own default harness for chats that pin none. */
  personHarnessDefault?: PersonHarnessDefault;
  /** Message authors and per-person session state; absent in test doubles. */
  people?: SessionPeople;
  /** Opens a chat to the people a message names; read per call. */
  sharing?: () => SessionPeopleOpener | undefined;
}): (ctx: SpaceContext) => SpaceServices {
  return (ctx) => {
    const projects = canonicalProjectService(ctx, deps.registry);
    const canonicalSessions = canonicalSessionService(ctx, deps.sessions(), projects, deps.sharing?.());
    const sessions = accessControlledSessionService(ctx, canonicalSessions);
    return {
      ctx,
      projects: limitedProjectsForActor(ctx, closeRemovesChats(ctx, projects, canonicalSessions)),
      // Account limits, then Protected mode, narrow last, above every
      // ownership/visibility check; Protected mode's choice is limit-checked,
      // and every resulting harness choice is checked against restricted
      // accounts. The person's own default pins a chat that names no harness
      // before the limits pick their first entry.
      sessions: sessionsForActor(ctx, personDefaultSessionsForActor(ctx, limitedSessionsForActor(ctx, privateHarnessSessionsForActor(
        ctx,
        scopeSessions(sessions, ctx, deps.guard, projects, deps.people, deps.sharing),
        deps.harnessAccess,
      ), undefined, deps.harnessAccess), deps.personHarnessDefault)),
      guard: deps.guard,
      async refileFolder(projectId, fromFolderId, toFolderId) {
        deps.guard.assertProject(ctx, projectId);
        const raw = deps.sessions() as SessionService & Partial<FolderRefileService>;
        if (!raw.refileFolder) throw Object.assign(new Error("folders unavailable"), { code: "unsupported" });
        return raw.refileFolder(projectId, fromFolderId, toFolderId);
      },
    };
  };
}

export type SpaceServicesFor = (ctx: SpaceContext) => SpaceServices;
