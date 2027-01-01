import { randomUUID } from "node:crypto";
import {
  roleAtLeast,
  sessionAccessAtLeast,
  type CreateConversationInput,
  type ForkResult,
  type Project,
  type ProjectService,
  type SessionMoveHooks,
  type SessionMoveInput,
  type SessionMovePreview,
  type SessionMoveResult,
  type SessionPerson,
  type SessionProjection,
  type SessionRef,
  type SessionService,
  type StartSessionFromConversationInput,
  type StartSessionFromConversationResult,
  type StartSessionResult,
  type SpaceContext,
  type TurnAdmission,
} from "@polyth/contracts";
import type { CanonicalResource } from "@polyth/control-plane/resources";
import type { SessionCreationAudience, SessionSharingService as SessionServiceSharing } from "./sessionSharing.ts";
import { canonicalSecurity } from "./runtimeSecurity.ts";
import { directConversationKey } from "./directConversation.ts";
import { defaultSessionVisibility, projectAudience, sessionAudience, spaceMemberMayWiden } from "./sessionSharing.ts";

const recovery = (): Error => Object.assign(
  new Error("Session domain state does not match the canonical resource authority"),
  { code: "recovery-required" },
);
const notFound = (): Error => Object.assign(new Error("session not found"), { code: "not-found" });
const forbidden = (): Error => Object.assign(
  new Error("Space member access is required to modify sessions"),
  { code: "forbidden" },
);
const archived = (): Error => Object.assign(
  new Error("Archived sessions are read-only until restored"),
  { code: "conflict" },
);

const receipt = (projection: SessionProjection): string => JSON.stringify({
  id: projection.id,
  projectId: projection.projectId,
  spaceId: projection.spaceId ?? null,
  parentId: projection.parentId ?? null,
});

type CanonicalLifecycle = CanonicalResource["lifecycle"];

/** Canonical rows a list reads ahead in one batch. */
const LIST_READ_AHEAD = 1000;
/** After a row was repaired, read ahead little and grow again, so a list of
 *  rows that all need repair does not re-read the remainder each time. */
const LIST_READ_AFTER_REPAIR = 16;

/** Archives this process is running, by canonical authority and session id.
 *  Module-wide because every request builds its own session service. */
const archivesInFlight = new WeakMap<object, Map<string, Promise<void>>>();
/** Restores this process is running, keyed the same way. */
const restoresInFlight = new WeakMap<object, Map<string, Promise<void>>>();

/** Rows a list left out because the authority could not admit them, logged
 *  once per process: lists run constantly. Bounded so it cannot grow forever. */
const unadmittedWarned = new Set<string>();
const UNADMITTED_WARN_LIMIT = 1000;
const warnUnadmitted = (spaceId: string, sessionId: string, cause: unknown): void => {
  const key = `${spaceId}\u0000${sessionId}`;
  if (unadmittedWarned.has(key) || unadmittedWarned.size >= UNADMITTED_WARN_LIMIT) return;
  unadmittedWarned.add(key);
  console.warn(
    `[polyth] session ${sessionId} left out of the list: it needs recovery`,
    cause instanceof Error ? cause.message : cause,
  );
};

export function canonicalSessionService(
  ctx: SpaceContext,
  base: SessionService,
  projects: ProjectService,
  /** The Space's sharing service: checks a creation-time audience with the
   *  same rules a later widening obeys, before anything is created. */
  sharing?: Pick<SessionServiceSharing, "creationAudience" | "applyCreationAudience">,
): SessionService {
  const security = canonicalSecurity();
  if (!security) return base;
  const org = security.control.get<{ id: string }>(
    "SELECT org_id AS id FROM spaces WHERE id=?",
    ctx.spaceId,
  );
  if (!org) throw recovery();
  const scope = { orgId: org.id, spaceId: ctx.spaceId };
  const archives = archivesInFlight.get(security) ?? new Map<string, Promise<void>>();
  archivesInFlight.set(security, archives);
  const restores = restoresInFlight.get(security) ?? new Map<string, Promise<void>>();
  restoresInFlight.set(security, restores);

  const requireMutation = (): void => {
    if (!roleAtLeast(ctx.role, "member")) throw forbidden();
  };
  const resource = (id: string): CanonicalResource | undefined => security.resources.resource(id);
  const assertScope = (row: CanonicalResource, projection?: Pick<SessionProjection, "projectId" | "spaceId">): void => {
    if (row.kind !== "session" || row.orgId !== org.id || row.spaceId !== ctx.spaceId) throw recovery();
    if (projection && (projection.spaceId !== ctx.spaceId || row.parentId !== projection.projectId)) throw recovery();
  };
  const transition = (
    id: string,
    from: readonly CanonicalLifecycle[],
    to: CanonicalLifecycle,
    expectedRevision: number,
    action: string,
    bumpAccess: boolean,
    actor = ctx.userId,
  ): CanonicalResource => security.resourceLifecycle.transition({
    resourceId: id,
    kind: "session",
    orgId: org.id,
    spaceId: ctx.spaceId,
    from,
    to,
    expectedRevision,
    actor,
    action,
    bumpAccess,
  });

  const projectionIfPresent = async (id: string): Promise<SessionProjection | undefined> => {
    try { return await base.snapshot(id); }
    catch (cause) {
      if ((cause as { code?: unknown } | null)?.code === "not-found") return undefined;
      throw cause;
    }
  };

  const finalizeProvisioning = (projection: SessionProjection, row: CanonicalResource): CanonicalResource => {
    assertScope(row, projection);
    const saga = security.resources.pending().find((candidate) => candidate.resourceId === projection.id);
    if (!saga) throw recovery();
    security.resources.recordDomainReady(saga.operationId, receipt(projection));
    const current = resource(projection.id);
    if (!current) throw recovery();
    return security.resources.activate(saga.operationId, current.revision);
  };

  /** The domain commit of a move is the truth; the registry follows it. A crash
   *  between the two is finished here from the projection's own durable receipt,
   *  the only evidence that can change a row's project outside a move. */
  const followProjectMove = (row: CanonicalResource, projection: SessionProjection): CanonicalResource => {
    const move = projection.projectMove;
    if (row.parentId === projection.projectId || !row.parentId || !move
      || move.toProjectId !== projection.projectId || move.fromProjectId !== row.parentId) return row;
    return security.resources.moveSession({
      resourceId: row.id,
      orgId: org.id,
      spaceId: ctx.spaceId,
      fromProjectId: move.fromProjectId,
      toProjectId: move.toProjectId,
      actor: "system:resource-reconciler",
    });
  };

  const reconcileReadable = (projection: SessionProjection): CanonicalResource => {
    let row = resource(projection.id);
    if (!row) throw recovery();
    row = followProjectMove(row, projection);
    assertScope(row, projection);
    if (row.lifecycle === "provisioning" || row.lifecycle === "quarantined") {
      row = finalizeProvisioning(projection, row);
    }
    if (row.lifecycle === "archiving") {
      if (projection.status === "archived") {
        row = transition(row.id, ["archiving"], "archived", row.revision, "resource.archived", true);
      } else if (!archives.has(row.id)) {
        // While this process is still committing the archive, a read must not
        // undo it: the row keeps fencing mutations until the domain answers.
        row = transition(row.id, ["archiving"], "active", row.revision, "resource.archive-rolled-back", true);
      }
    } else if (row.lifecycle === "archived" && projection.status !== "archived" && !restores.has(row.id)) {
      // While this process is still restoring, the restore moves the row
      // itself; until then the row keeps fencing mutations.
      row = transition(row.id, ["archived"], "active", row.revision, "resource.restored", true);
    }
    // A delete removes the domain projection before it settles its runtime
    // tombstone. A concurrent list/read can therefore observe this row while
    // the original delete is still in flight. Do not roll it back merely
    // because the projection is still present: that turns a harmless
    // duplicate observation into "Resource lifecycle changed" after the
    // original delete has already removed its durable rows. Boot recovery
    // (when no in-process delete can still be running) handles interrupted
    // deletes explicitly.
    if (row.lifecycle === "deleted" || (row.lifecycle === "active" && projection.status === "archived")) throw recovery();
    return row;
  };

  /** Adopt a domain row that has no canonical resource yet. Rows that
   *  predate sharing keep following their project; a delegated child follows
   *  its parent chat; a new chat a person makes (a fork, an import) starts
   *  with the Space's default audience. */
  const adoptCreated = (
    projection: SessionProjection,
    actor = ctx.userId,
    sharing: { visibility?: "private" | "inherit"; accessParentId?: string } = {},
  ): CanonicalResource => {
    const project = security.resources.active(projection.projectId, scope);
    if (!project || project.kind !== "project") throw recovery();
    const existing = resource(projection.id);
    if (existing) return reconcileReadable(projection);
    const operationId = randomUUID();
    security.resources.begin({
      operationId,
      resourceId: projection.id,
      kind: "session",
      orgId: org.id,
      spaceId: ctx.spaceId,
      parentId: projection.projectId,
      ...(sharing.accessParentId ? { accessParentId: sharing.accessParentId } : {}),
      ownerPrincipalId: actor,
      createdBy: actor,
      visibility: sharing.accessParentId ? "inherit" : sharing.visibility ?? "inherit",
    });
    security.resources.recordDomainReady(operationId, receipt(projection));
    const current = resource(projection.id);
    if (!current) throw recovery();
    return security.resources.activate(operationId, current.revision);
  };

  const adoptDerivedImportedChild = async (projection: SessionProjection): Promise<void> => {
    if (resource(projection.id)) return;
    if (!projection.parentId) {
      // Top-level domain rows from before canonical resources, or leftovers
      // whose project left this Space, must not fail closed the whole list.
      const project = security.resources.active(projection.projectId, scope);
      if (!project || project.kind !== "project") throw notFound();
      adoptCreated(projection);
      return;
    }
    const parent = resource(projection.parentId);
    if (!parent || parent.kind !== "session" || parent.orgId !== org.id || parent.spaceId !== ctx.spaceId
      || (parent.lifecycle !== "active" && parent.lifecycle !== "archived")) throw recovery();
    const events = await base.events(projection.id);
    if (!events.some((event) => event.type === "session/imported")) throw recovery();
    adoptCreated(projection, parent.ownerPrincipalId, { accessParentId: parent.id });
  };

  const admitProjection = async (projection: SessionProjection): Promise<SessionProjection | undefined> => {
    if (projection.spaceId !== undefined && projection.spaceId !== ctx.spaceId) return undefined;
    try {
      await adoptDerivedImportedChild(projection);
      reconcileReadable(projection);
      return projection;
    } catch (cause) {
      if ((cause as { code?: unknown } | null)?.code === "not-found") return undefined;
      throw cause;
    }
  };

  const readProjection = async (id: string): Promise<SessionProjection> => {
    const projection = await base.snapshot(id);
    const admitted = await admitProjection(projection);
    if (!admitted) throw notFound();
    return admitted;
  };

  const reconcileMissingDeletes = async (): Promise<void> => {
    const rows = security.control.all<{ id: string; revision: number }>(
      "SELECT id,revision FROM resources WHERE kind='session' AND org_id=? AND space_id=? AND lifecycle='deleting' ORDER BY id",
      org.id, ctx.spaceId,
    );
    for (const row of rows) {
      if (await projectionIfPresent(row.id)) continue;
      const current = resource(row.id);
      if (current?.lifecycle === "deleting") {
        transition(
          row.id,
          ["deleting"],
          "deleted",
          current.revision,
          "resource.delete-reconciled",
          false,
          "system:resource-reconciler",
        );
      }
    }
  };

  const requireActive = async (id: string): Promise<SessionProjection> => {
    const projection = await readProjection(id);
    const row = reconcileReadable(projection);
    if (row.lifecycle !== "active" || projection.status === "archived") throw archived();
    return projection;
  };

  /** The people room is a folder nobody chose: an agent has nothing to work
   *  on there, and no native session is looked for or brought in. A session
   *  started from one of its chats names a project. */
  const refuseAgentIn = (project: Project | undefined): void => {
    if (project?.people) {
      throw Object.assign(new Error("a chat with an agent needs a project"), { code: "invalid-input", reason: "project-required" });
    }
  };

  const create: SessionService["create"] = async (input, admission): Promise<SessionRef> => {
    requireMutation();
    const project = await projects.get(input.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    refuseAgentIn(project);
    // Isolation allocates the session id before creating its managed worktree.
    // Preserve that internal identity so the resource row, projection, marker,
    // and branch all describe the same canonical session.
    // A chat the person chose to share before it existed: the audience is
    // checked before anything is created and applied before the chat is
    // readable, so its agent knows who reads it from the first turn (§14.3).
    const { sharing: creation, idAlias: _idAlias, ...rest } = input;
    const audience = creation
      ? sharing
        ? sharing.creationAudience(ctx, project.id, creation)
        : (() => { throw Object.assign(new Error("sharing unavailable"), { code: "unsupported" }); })()
      : undefined;
    // An ordinary new chat may be the chat of a process kept ready: it then
    // takes the id that process was started for, and its resource row,
    // projection and runtime all describe that one id.
    const reserved = await reservedSessionId(input, admission);
    const sessionId = reserved ?? (input.id?.trim() || randomUUID());
    return createdUnder(reserved, () => provisionResource(
      sessionId,
      project.id,
      input.parentId,
      () => admission ? base.create({ ...rest, id: sessionId }, admission) : base.create({ ...rest, id: sessionId }),
      audience,
    ));
  };

  /** The id reserved for a process kept ready that fits this chat, if any
   *  (`SessionService.reserveSessionId`). Never for a chat with an audience
   *  chosen at creation: what its runtime may load depends on that audience. */
  const reservedSessionId = async (
    input: Parameters<SessionService["create"]>[0],
    admission: Parameters<SessionService["create"]>[1],
  ): Promise<string | undefined> => {
    if (!base.reserveSessionId || input.sharing) return undefined;
    const { sharing: _sharing, ...rest } = input;
    return base.reserveSessionId(rest, admission).catch(() => undefined);
  };
  /** Runs a create under a reserved id; a create that fails gives the id back. */
  const createdUnder = async <T,>(reserved: string | undefined, run: () => Promise<T>): Promise<T> => {
    if (!reserved) return run();
    try {
      return await run();
    } catch (error) {
      await base.releaseReservedSessionId?.(reserved).catch(() => undefined);
      throw error;
    }
  };

  /** A start provisions its resource exactly as a create does. A resend
   *  reaches the row it made: only an active row this principal can read. */
  const start = async (
    input: Parameters<NonNullable<SessionService["start"]>>[0],
    admission?: Parameters<NonNullable<SessionService["start"]>>[1],
  ): Promise<StartSessionResult> => {
    requireMutation();
    if (input.sharing) {
      // Its first turn could be admitted before the audience is applied.
      throw Object.assign(
        new Error("A shared chat is created first; send its first message once it exists"),
        { code: "invalid-input" },
      );
    }
    const project = await projects.get(input.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    refuseAgentIn(project);
    const { idAlias: _idAlias, ...rest } = input;
    const requestedId = input.id?.trim();
    if (requestedId && await projectionIfPresent(requestedId)) {
      await requireActive(requestedId);
      return base.start!({ ...rest, id: requestedId }, admission);
    }
    const { start: _start, clientOperationId: _key, ...createInput } = input;
    const reserved = await reservedSessionId(createInput, admission);
    const sessionId = reserved ?? (requestedId || randomUUID());
    return createdUnder(reserved, () => provisionResource(sessionId, project.id, input.parentId, () => base.start!({ ...rest, id: sessionId }, admission)));
  };

  const provisionResource = async <T extends SessionRef>(
    sessionId: string,
    projectId: string,
    accessParentId: string | undefined,
    run: () => Promise<T>,
    audience?: SessionCreationAudience,
  ): Promise<T> => {
    const operationId = randomUUID();
    // A delegated subagent follows its parent chat's sharing; any other new
    // chat starts with the Space's default audience (Spaces §14.3).
    security.resources.begin({
      operationId,
      resourceId: sessionId,
      kind: "session",
      orgId: org.id,
      spaceId: ctx.spaceId,
      parentId: projectId,
      ...(accessParentId ? { accessParentId } : {}),
      ownerPrincipalId: ctx.userId,
      createdBy: ctx.userId,
      visibility: accessParentId ? "inherit" : (audience?.visibility ?? defaultSessionVisibility(ctx)),
    });
    try {
      const result = await run();
      const projection = await base.snapshot(result.id);
      if (result.id !== sessionId) throw recovery();
      security.resources.recordDomainReady(operationId, receipt(projection));
      const current = resource(sessionId);
      if (!current) throw recovery();
      security.resources.activate(operationId, current.revision);
      if (audience) {
        // The row started with the chosen audience; the people list and its
        // effects belong to the sharing service, which tells the readers this
        // chat just reached (its own projection went out with nobody on it).
        if (!sharing) throw Object.assign(new Error("sharing unavailable"), { code: "unsupported" });
        await sharing.applyCreationAudience(ctx, sessionId, audience);
      }
      return result;
    } catch (cause) {
      const projection = await projectionIfPresent(sessionId).catch(() => undefined);
      if (projection) {
        try {
          security.resources.recordDomainReady(operationId, receipt(projection));
          const current = resource(sessionId);
          if (current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
            security.resources.activate(operationId, current.revision);
          }
        } catch { /* fail closed on original error; next read enters recovery */ }
      } else {
        const current = resource(sessionId);
        if (current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
          try { security.resources.abortMissingDomain(operationId, current.revision); } catch { /* preserve original */ }
        }
      }
      throw cause;
    }
  };

  /** Who gains and who loses this chat with the move. Only a chat that follows
   *  its project changes audience; a private or restricted one names its people
   *  itself. A person who can't open the target loses it either way, through
   *  their own project list, which is theirs to manage. */
  const moveAudience = (
    projection: SessionProjection,
    row: CanonicalResource,
    targetId: string,
  ): { gains: SessionPerson[]; loses: SessionPerson[]; readers: Set<string> } => {
    const before = sessionAudience(ctx.spaceId, projection.id);
    const readers = new Set(before.map((reader) => reader.userId));
    if (row.visibility !== "inherit" || row.accessParentId) return { gains: [], loses: [], readers };
    const after = projectAudience(ctx.spaceId, targetId);
    const afterIds = new Set(after.map((reader) => reader.userId));
    afterIds.add(row.ownerPrincipalId);
    return {
      gains: after.filter((reader) => !readers.has(reader.userId)),
      loses: before.filter((reader) => !afterIds.has(reader.userId))
        .map(({ userId, name }) => ({ userId, ...(name ? { name } : {}) })),
      readers,
    };
  };

  /** The sharing rules a move must obey, whichever way it was asked for: moving
   *  a chat must not open it wider than sharing it could. */
  const moveTarget = async (sessionId: string, input: SessionMoveInput) => {
    requireMutation();
    const projection = await requireActive(sessionId);
    const row = reconcileReadable(projection);
    const projectId = typeof input?.projectId === "string" ? input.projectId : "";
    const target = projectId ? await projects.get(projectId) : undefined;
    const targetAccess = target && security.resources.active(target.id, scope)
      ? security.resourceAccess.access({ resourceId: target.id, principalId: ctx.userId, orgId: org.id, spaceId: ctx.spaceId })
      : undefined;
    // Unknown, another Space's and closed to this person all read the same.
    if (!target || !targetAccess) throw Object.assign(new Error("project not found"), { code: "not-found" });
    if (!sessionAccessAtLeast(targetAccess.level, "collaborate")) {
      throw Object.assign(new Error("You can view that project but not work in it"), { code: "forbidden" });
    }
    const audience = moveAudience(projection, row, target.id);
    if (audience.gains.length > 0) {
      // Moving a chat where more people can open it exposes what its agent
      // already saw, like sharing it there; the person may still do it as
      // their own confirmed choice (Spaces §14.6).
      if (projection.personalContext && input.acknowledgePersonalContext !== true) {
        return { projection, row, target, audience, block: {
          reason: "personal-context" as const,
          message: "The agent has read your personal notes in this chat. Moving it there shows them to people who cannot open it here; confirm that you mean to.",
        } };
      }
      if (!spaceMemberMayWiden(ctx)) {
        return { projection, row, target, audience, block: {
          reason: "widening" as const,
          message: "Only Space admins can move this chat where more people could open it",
        } };
      }
    }
    return { projection, row, target, audience };
  };

  const previewMoveToProject = async (sessionId: string, input: SessionMoveInput): Promise<SessionMovePreview> => {
    const { target, audience, block } = await moveTarget(sessionId, input);
    const preview = await base.previewMoveToProject!(sessionId, { ...input, projectId: target.id });
    return {
      ...preview,
      gains: audience.gains,
      loses: audience.loses,
      ...(!preview.blocked && block ? { blocked: block } : {}),
    };
  };

  const moveToProject = async (sessionId: string, input: SessionMoveInput): Promise<SessionMoveResult> => {
    const { target, audience, block } = await moveTarget(sessionId, input);
    if (block) throw Object.assign(new Error(block.message), { code: "conflict", reason: block.reason });
    const hooks: SessionMoveHooks = {
      formerReaders: new Map([[sessionId, audience.readers]]),
      afterCommit(move, sessionIds) {
        for (const id of sessionIds) {
          security.resources.moveSession({
            resourceId: id,
            orgId: org.id,
            spaceId: ctx.spaceId,
            fromProjectId: move.fromProjectId,
            toProjectId: move.toProjectId,
            actor: ctx.userId,
          });
        }
      },
    };
    return base.moveToProject!(sessionId, { ...input, projectId: target.id }, hooks);
  };

  const conversationBase = base as SessionService & {
    createConversation?(
      input: CreateConversationInput,
      admission?: TurnAdmission,
      options?: { id?: string; deferOpeningMessage?: boolean },
    ): Promise<SessionRef>;
    startSessionFromConversation?(
      conversationId: string,
      input: StartSessionFromConversationInput,
      admission?: TurnAdmission,
      options?: { id?: string; projectId?: string },
    ): Promise<StartSessionFromConversationResult>;
    conversationForClientOperation?(clientOperationId: string): Promise<string | undefined>;
    directConversationForKey?(directKey: string): Promise<string | undefined>;
    conversationSessionStart?(
      conversationId: string,
      clientOperationId: string,
    ): Promise<StartSessionFromConversationResult | undefined>;
  };

  /** A conversation is a canonical resource too, but its creation never
   *  acquires a runtime. The resource row is opened before the durable domain
   *  create so a crash leaves a reconcilable provisioning row, and sharing is
   *  applied only after activation (the sharing authority refuses provisioning
   *  rows). The opening message is posted last so mention resolution sees the
   *  participant grants. */
  const createConversation: NonNullable<SessionService["createConversation"]> = async (rawInput, admission) => {
    requireMutation();
    const direct = rawInput.direct === true;
    if (direct && rawInput.projectId !== undefined) {
      throw Object.assign(new Error("a direct chat belongs to no project"), { code: "invalid-input" });
    }
    // No project named: the chat lives in the Space's people room, which the
    // first such chat brings into being.
    let project: Project | undefined;
    if (rawInput.projectId === undefined) {
      if (!projects.ensurePeople) throw Object.assign(new Error("projectId is required"), { code: "invalid-input" });
      project = await projects.ensurePeople();
    } else {
      project = await projects.get(rawInput.projectId);
      // The people room is reached by leaving the project out, never by id.
      if (project?.people) project = undefined;
    }
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const input: CreateConversationInput = { ...rawInput, projectId: project.id };
    const clientOperationId = typeof input.clientOperationId === "string" && input.clientOperationId.trim()
      ? input.clientOperationId.trim()
      : undefined;
    if (clientOperationId) {
      const prior = await conversationBase.conversationForClientOperation?.(clientOperationId);
      if (prior) return { id: prior };
    }
    // This request's text joins the pair's chat that already exists. A retry of
    // the request that is creating that chat posts nothing: the creating call
    // sends the opening, with its mention, and posting here first would
    // replace it.
    const addToDirect = async (sessionId: string): Promise<void> => {
      if (clientOperationId
        && await conversationBase.conversationForClientOperation?.(clientOperationId) === sessionId) return;
      await base.postPersonMessage!(sessionId, {
        text: rawInput.text,
        ...(clientOperationId ? { clientOperationId } : {}),
      }, admission);
    };
    if (direct) {
      // The pair's chat already exists: this is one more message in it. The
      // key holds the caller's own id, so only one of its two people can ever
      // reach it here, and posting goes through the caller's access as usual.
      const others = (Array.isArray(input.participants) ? input.participants : [])
        .filter((id): id is string => typeof id === "string" && id !== "" && id !== ctx.userId);
      const other = new Set(others).size === 1 ? others[0] : undefined;
      // Someone who has left the Space falls through to the ordinary
      // membership refusal, even though the pair's chat is still there.
      const existing = other && projectAudience(ctx.spaceId, project.id).some((person) => person.userId === other)
        ? await conversationBase.directConversationForKey?.(directConversationKey(ctx.spaceId, ctx.userId, other))
        : undefined;
      if (existing) {
        await addToDirect(existing);
        return { id: existing };
      }
    }
    const sessionId = randomUUID();
    const operationId = randomUUID();
    security.resources.begin({
      operationId,
      resourceId: sessionId,
      kind: "session",
      orgId: org.id,
      spaceId: ctx.spaceId,
      parentId: project.id,
      ownerPrincipalId: ctx.userId,
      createdBy: ctx.userId,
      visibility: "restricted",
    });
    let activated = false;
    try {
      const result = await conversationBase.createConversation!(input, admission, { id: sessionId, deferOpeningMessage: true });
      if (result.id !== sessionId) {
        const raced = resource(sessionId);
        if (raced && (raced.lifecycle === "provisioning" || raced.lifecycle === "quarantined")) {
          try { security.resources.abortMissingDomain(operationId, raced.revision); } catch { /* prior row wins */ }
        }
        // Lost the race for the pair's chat to the other person's first
        // message: this text still belongs in the chat that won.
        if (direct) await addToDirect(result.id);
        return result;
      }
      const projection = await base.snapshot(sessionId);
      security.resources.recordDomainReady(operationId, receipt(projection));
      const current = resource(sessionId);
      if (!current) throw recovery();
      security.resources.activate(operationId, current.revision);
      activated = true;
      // The creator was dropped by the domain method; validate again here so
      // one person is never both owner and grantee.
      const participants: string[] = [];
      const seen = new Set<string>([ctx.userId]);
      for (const raw of Array.isArray(input.participants) ? input.participants : []) {
        if (typeof raw !== "string" || !raw || seen.has(raw)) continue;
        seen.add(raw);
        participants.push(raw);
      }
      security.sharing.share({
        resourceId: sessionId,
        orgId: org.id,
        spaceId: ctx.spaceId,
        actor: ctx.userId,
        visibility: "restricted",
        grants: participants.map((principalId) => ({ principalId, access: "collaborate" as const })),
      });
      await base.postPersonMessage!(sessionId, {
        text: input.text,
        mentions: participants,
        ...(clientOperationId ? { clientOperationId } : {}),
      }, admission);
      return { id: sessionId };
    } catch (cause) {
      if (!activated) {
        const projection = await projectionIfPresent(sessionId).catch(() => undefined);
        const current = resource(sessionId);
        if (projection && current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
          try {
            security.resources.recordDomainReady(operationId, receipt(projection));
            const latest = resource(sessionId);
            if (latest && (latest.lifecycle === "provisioning" || latest.lifecycle === "quarantined")) {
              security.resources.activate(operationId, latest.revision);
            }
          } catch { /* fail closed on the original error */ }
        } else if (current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
          try { security.resources.abortMissingDomain(operationId, current.revision); } catch { /* preserve original */ }
        }
      }
      throw cause;
    }
  };

  const startSessionFromConversation: NonNullable<SessionService["startSessionFromConversation"]> = async (
    conversationId,
    input,
    admission,
  ) => {
    requireMutation();
    const conversation = await requireActive(conversationId);
    if (conversation.purpose !== "conversation") {
      throw Object.assign(new Error("this session is not a conversation"), { code: "invalid-input" });
    }
    const clientOperationId = typeof input.clientOperationId === "string" && input.clientOperationId.trim()
      ? input.clientOperationId.trim()
      : undefined;
    if (clientOperationId) {
      const prior = await conversationBase.conversationSessionStart?.(conversationId, clientOperationId);
      if (prior) return prior;
    }
    // A conversation in the people room has no project to hand the agent:
    // the person names one they can open. Anywhere else the session stays in
    // the conversation's own project.
    const home = await projects.get(conversation.projectId);
    let targetProjectId = conversation.projectId;
    if (home?.people) {
      // A project closed to this person reads like an unknown one.
      const chosen = typeof input.projectId === "string" && input.projectId
        ? await projects.get(input.projectId).catch((cause: unknown) => {
          if ((cause as { code?: unknown } | null)?.code !== "not-found") throw cause;
          return undefined;
        })
        : undefined;
      if (typeof input.projectId !== "string" || !input.projectId) {
        throw Object.assign(new Error("choose a project for the session"), { code: "invalid-input", reason: "project-required" });
      }
      if (!chosen || chosen.people || chosen.parentProjectId) {
        throw Object.assign(new Error("project not found"), { code: "not-found" });
      }
      targetProjectId = chosen.id;
    } else if (input.projectId !== undefined && input.projectId !== conversation.projectId) {
      throw Object.assign(new Error("this conversation already belongs to a project"), { code: "invalid-input" });
    }
    const sessionId = randomUUID();
    const operationId = randomUUID();
    const grantById = new Map<string, "view" | "collaborate" | "manage">();
    for (const participant of Array.isArray(input.participants) ? input.participants : []) {
      if (!participant || typeof participant.userId !== "string" || participant.userId === ctx.userId) continue;
      if (participant.access !== "view" && participant.access !== "collaborate" && participant.access !== "manage") continue;
      if (!grantById.has(participant.userId)) grantById.set(participant.userId, participant.access);
    }
    const grants = [...grantById].map(([userId, access]) => ({ userId, access }));
    security.resources.begin({
      operationId,
      resourceId: sessionId,
      kind: "session",
      orgId: org.id,
      spaceId: ctx.spaceId,
      parentId: targetProjectId,
      ownerPrincipalId: ctx.userId,
      createdBy: ctx.userId,
      visibility: grants.length > 0 ? "restricted" : "private",
    });
    let activated = false;
    try {
      const result = await conversationBase.startSessionFromConversation!(conversationId, input, admission, { id: sessionId, projectId: targetProjectId });
      if (result.sessionId !== sessionId) {
        const raced = resource(sessionId);
        if (raced && (raced.lifecycle === "provisioning" || raced.lifecycle === "quarantined")) {
          try { security.resources.abortMissingDomain(operationId, raced.revision); } catch { /* prior row wins */ }
        }
        return result;
      }
      const projection = await base.snapshot(sessionId);
      security.resources.recordDomainReady(operationId, receipt(projection));
      const current = resource(sessionId);
      if (!current) throw recovery();
      security.resources.activate(operationId, current.revision);
      activated = true;
      security.sharing.share({
        resourceId: sessionId,
        orgId: org.id,
        spaceId: ctx.spaceId,
        actor: ctx.userId,
        visibility: grants.length > 0 ? "restricted" : "private",
        grants: grants.map((participant) => ({ principalId: participant.userId, access: participant.access })),
      });
      return result;
    } catch (cause) {
      if (!activated) {
        const projection = await projectionIfPresent(sessionId).catch(() => undefined);
        const current = resource(sessionId);
        if (projection && current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
          try {
            security.resources.recordDomainReady(operationId, receipt(projection));
            const latest = resource(sessionId);
            if (latest && (latest.lifecycle === "provisioning" || latest.lifecycle === "quarantined")) {
              security.resources.activate(operationId, latest.revision);
            }
          } catch { /* fail closed on the original error */ }
        } else if (current && (current.lifecycle === "provisioning" || current.lifecycle === "quarantined")) {
          try { security.resources.abortMissingDomain(operationId, current.revision); } catch { /* preserve original */ }
        }
      }
      throw cause;
    }
  };

  const fork: SessionService["fork"] = async (sessionId, atSeq): Promise<ForkResult> => {
    requireMutation();
    await requireActive(sessionId);
    const result = await base.fork(sessionId, atSeq);
    const child = await base.snapshot(result.id);
    // A fork is a new chat owned by whoever forked it.
    adoptCreated(child, ctx.userId, { visibility: defaultSessionVisibility(ctx) });
    return result;
  };

  const archive: SessionService["archive"] = async (sessionId): Promise<void> => {
    requireMutation();
    // A direct chat is where either person's next words go; set aside, it
    // would refuse them, and only its owner could bring it back.
    if ((await readProjection(sessionId)).directPeople) {
      throw Object.assign(new Error("A direct chat stays with its two people. Delete it to start over."), { code: "conflict", reason: "direct-chat" });
    }
    // Like the base archive this is idempotent: a subtree archive revisits
    // members that were archived earlier and must not fail on them.
    if ((await readProjection(sessionId)).status === "archived" && resource(sessionId)?.lifecycle === "archived") return;
    // A repeat that overlaps a running archive shares that run's outcome.
    const running = (): Promise<void> | undefined =>
      resource(sessionId)?.lifecycle === "archiving" ? archives.get(sessionId) : undefined;
    let projection: SessionProjection;
    try {
      projection = await requireActive(sessionId);
    } catch (cause) {
      if (resource(sessionId)?.lifecycle === "archived") return;
      const pending = running();
      if (pending) return pending;
      throw cause;
    }
    const pending = running();
    if (pending) return pending;
    let row = reconcileReadable(projection);
    row = transition(sessionId, ["active"], "archiving", row.revision, "resource.archiving", true);
    // Deferred one tick so the run is registered before the domain call starts.
    const run: Promise<void> = Promise.resolve()
      .then(() => commitArchive(sessionId, () => archives.get(sessionId) === run))
      .finally(() => { if (archives.get(sessionId) === run) archives.delete(sessionId); });
    archives.set(sessionId, run);
    return run;
  };

  /** `base.archive` commits the projection and then releases the runtime, which
   *  takes long enough for a read to finalize the row, and for a restore or a
   *  delete to move it on. Only a row still `archiving` for this run is this
   *  run's to finish. */
  const commitArchive = async (sessionId: string, owns: () => boolean): Promise<void> => {
    try {
      await base.archive(sessionId);
    } catch (cause) {
      const current = resource(sessionId);
      if (owns() && current?.lifecycle === "archiving") {
        try { transition(sessionId, ["archiving"], "active", current.revision, "resource.archive-rolled-back", true); } catch { /* fail closed */ }
      }
      throw cause;
    }
    const current = resource(sessionId);
    if (!current || current.lifecycle === "provisioning" || current.lifecycle === "quarantined") throw recovery();
    if (owns() && current.lifecycle === "archiving") {
      transition(sessionId, ["archiving"], "archived", current.revision, "resource.archived", true);
    }
  };

  const restore: SessionService["restore"] = async (sessionId): Promise<void> => {
    requireMutation();
    // A repeat that overlaps a running restore shares that run's outcome.
    const pending = restores.get(sessionId);
    if (pending) return pending;
    const before = await readProjection(sessionId);
    const again = restores.get(sessionId);
    if (again) return again;
    const row = reconcileReadable(before);
    if (row.lifecycle !== "archived" || before.status !== "archived") throw recovery();
    // Registered before the domain call starts, so a read that sees the
    // restored projection leaves the row to this run.
    const run: Promise<void> = Promise.resolve()
      .then(() => commitRestore(sessionId))
      .finally(() => { if (restores.get(sessionId) === run) restores.delete(sessionId); });
    restores.set(sessionId, run);
    return run;
  };

  const commitRestore = async (sessionId: string): Promise<void> => {
    await base.restore(sessionId);
    const current = resource(sessionId);
    if (!current) throw recovery();
    // Already moved by a reader that saw the restored chat first.
    if (current.lifecycle === "active") return;
    transition(sessionId, ["archived"], "active", current.revision, "resource.restored", true);
  };

  const remove: NonNullable<SessionService["delete"]> | undefined = base.delete
    ? async (sessionId): Promise<void> => {
        requireMutation();
        // Let an uncommitted archive or restore settle first; its failure is
        // its caller's.
        if (resource(sessionId)?.lifecycle === "archiving") await archives.get(sessionId)?.catch(() => {});
        await restores.get(sessionId)?.catch(() => {});
        const projection = await projectionIfPresent(sessionId);
        let row = resource(sessionId);
        if (!projection) {
          if (!row) throw Object.assign(new Error("session not found"), { code: "not-found" });
          assertScope(row);
          if (row.lifecycle === "deleted") return;
          if (row.lifecycle !== "deleting") throw recovery();
          transition(
            sessionId,
            ["deleting"],
            "deleted",
            row.revision,
            "resource.delete-reconciled",
            false,
            "system:resource-reconciler",
          );
          return;
        }
        await adoptDerivedImportedChild(projection);
        row = reconcileReadable(projection);
        const alreadyDeleting = row.lifecycle === "deleting";
        if (!alreadyDeleting && row.lifecycle !== "active" && row.lifecycle !== "archived") throw recovery();
        if (!alreadyDeleting) {
          row = transition(sessionId, [row.lifecycle], "deleting", row.revision, "resource.deleting", true);
        }
        try {
          await base.delete!(sessionId);
        } catch (cause) {
          // A concurrent retry may already have finalized the resource, which
          // is idempotent success.
          if (resource(sessionId)?.lifecycle === "deleted") return;
          // `base.delete` commits by purging the projection together with its
          // canonical deletion tombstone. If that projection survived, no
          // domain state was removed — for example an isolation-ownership
          // refusal runs before the purge. Releasing the fence here lets the
          // still-intact session become readable again; keeping it would hide
          // the session until the next boot reconciliation and block the user
          // from resolving whatever refused the delete.
          const survived = await projectionIfPresent(sessionId);
          const current = resource(sessionId);
          if (survived && current?.lifecycle === "deleting") {
            try {
              transition(
                sessionId,
                ["deleting"],
                survived.status === "archived" ? "archived" : "active",
                current.revision,
                "resource.delete-rolled-back",
                true,
                "system:resource-reconciler",
              );
            } catch {
              // Preserve the fence; boot reconciliation retries from current state.
            }
          }
          throw cause;
        }
        const current = resource(sessionId);
        if (!current) throw recovery();
        if (current.lifecycle === "deleted") return;
        if (current.lifecycle !== "deleting") throw recovery();
        transition(sessionId, ["deleting"], "deleted", current.revision, "resource.deleted", false);
      }
    : undefined;

  const activeMethodNames = new Set<PropertyKey>([
    "send", "abort", "pause", "continuePaused", "keepToolRunning", "replyPermission", "holdPermission", "permissionInput", "editPermissionInput", "revisePermission", "delegatePermission", "replyDelegatedPermission", "replyQuestion", "cancelResume", "cancelWait", "setResumeCompact", "resumeNow",
    "rewind", "clearRewind", "previewRewindFiles", "previewRewindRestore", "runShell", "compact", "replySecret", "rename", "requestAutomaticTitle", "organize",
    "queueList", "queueEditStart", "queueEdit", "queueSendNow", "queueEditCancel", "queueReorder", "queueRemove",
    "pinContext", "unpinContext", "autoAcceptGet", "autoAcceptSet", "confirmBorrowedRuntimeEpoch",
    "saveDraft", "markRead", "postPersonMessage", "decidePersonAccess", "decideChatRequest", "setPersonMute", "runtimeFeatures", "contextBreakdown", "memoryShortened", "renameWorktreeBranch", "patchIsolation", "rebindWorkspace",
    "switchHarness", "cancelHarnessSwitch", "restartRuntime", "updateWorkspace", "patchWorkspace", "withWorkspaceMutation",
  ]);
  // A person's own way out of a chat (archive it for themselves, restore it,
  // leave it) changes nothing anyone else reads, so it works on an archived
  // chat and for a Space viewer too.
  const readableMethodNames = new Set<PropertyKey>([
    "debug", "clientMutationStatus", "mentionCandidates", "chatMentionCandidates", "setPersonArchived", "leave",
  ]);

  /** Whether `admitProjection` would admit this row as it is: its canonical
   *  row exists in this Space and project, and its lifecycle already matches
   *  the projection, so there is nothing to adopt, move, finalize or repair. */
  const settled = (projection: SessionProjection, row: CanonicalResource | undefined): boolean =>
    row !== undefined
    && row.kind === "session" && row.orgId === org.id && row.spaceId === ctx.spaceId
    && projection.spaceId === ctx.spaceId && row.parentId === projection.projectId
    && (projection.status === "archived" ? row.lifecycle === "archived" : row.lifecycle === "active");

  /**
   * `admitProjection` over many rows. Canonical rows are read in batches just
   * before use, with no await in between, so each is as current as its own
   * read would be. A settled row is admitted without further reads; every
   * other row (adoption, move, provisioning, lifecycle repair, recovery,
   * another Space) takes the per-row path unchanged, and because that path
   * may write or await, the rows read ahead are dropped after it.
   */
  const admitAll = async (projections: readonly SessionProjection[]): Promise<SessionProjection[]> => {
    const visible: SessionProjection[] = [];
    let ahead = new Map<string, CanonicalResource>();
    let readUpTo = 0;
    let window = LIST_READ_AHEAD;
    for (let index = 0; index < projections.length; index += 1) {
      const projection = projections[index]!;
      // Exactly `admitProjection`'s first decision, which reads nothing.
      if (projection.spaceId !== undefined && projection.spaceId !== ctx.spaceId) continue;
      if (index >= readUpTo) {
        readUpTo = Math.min(projections.length, index + window);
        ahead = security.resources.resourcesByIds(projections.slice(index, readUpTo).map((row) => row.id));
        window = Math.min(LIST_READ_AHEAD, window * 2);
      }
      if (settled(projection, ahead.get(projection.id))) {
        visible.push(projection);
        continue;
      }
      const admitted = await admitProjection(projection).catch((cause: unknown) => {
        // One row the authority cannot admit (a delegated child that never got
        // its canonical row, say) stays unreadable on its own; it must not take
        // the whole list, and every caller of it, down with it.
        if ((cause as { code?: unknown } | null)?.code !== "recovery-required") throw cause;
        warnUnadmitted(ctx.spaceId, projection.id, cause);
        return undefined;
      });
      if (admitted) visible.push(admitted);
      // Re-read the rest: the per-row path may have written or yielded.
      readUpTo = index + 1;
      window = LIST_READ_AFTER_REPAIR;
    }
    return visible;
  };

  const reconciledList = async (projectId?: string): Promise<SessionProjection[]> => {
    await reconcileMissingDeletes();
    return admitAll(await base.list(projectId));
  };

  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === "create") return create;
      if (property === "start") return target.start ? start : undefined;
      if (property === "createConversation") return createConversation;
      if (property === "startSessionFromConversation") return startSessionFromConversation;
      if (property === "fork") return fork;
      if (property === "archive") return archive;
      if (property === "restore") return restore;
      if (property === "delete") return remove;
      if (property === "moveToProject") return target.moveToProject ? moveToProject : undefined;
      if (property === "previewMoveToProject") return target.previewMoveToProject ? previewMoveToProject : undefined;
      if (property === "snapshot") return readProjection;
      if (property === "events") {
        return async (sessionId: string, ...rest: unknown[]) => {
          await readProjection(sessionId);
          return (target.events as (...args: unknown[]) => unknown).call(target, sessionId, ...rest);
        };
      }
      if (property === "list") return reconciledList;
      if (property === "backendSessions" && target.backendSessions) {
        return async (projectId: string) => {
          refuseAgentIn(await projects.get(projectId));
          return target.backendSessions!(projectId);
        };
      }
      if (property === "sync") {
        return async (projectId: string) => {
          refuseAgentIn(await projects.get(projectId));
          await reconcileMissingDeletes();
          return admitAll(await target.sync(projectId));
        };
      }
      if (property === "importBackendSessions" && target.importBackendSessions) {
        return async (projectId: string, backendIds: string[]) => {
          requireMutation();
          refuseAgentIn(await projects.get(projectId));
          const rows = await target.importBackendSessions!(projectId, backendIds);
          for (const projection of rows) adoptCreated(projection, ctx.userId, { visibility: defaultSessionVisibility(ctx) });
          return rows;
        };
      }
      if (activeMethodNames.has(property)) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return async (sessionId: string, ...rest: unknown[]) => {
          requireMutation();
          // Isolation cleanup may move an archived descendant that never ran
          // out of the checkout it is releasing, or drop an archived session's
          // record of a checkout that is gone; the core decides whether that
          // session qualifies. Every other method stays active-only.
          if ((property === "rebindWorkspace"
            && (rest[0] as { relocateManagedCheckout?: unknown } | undefined)?.relocateManagedCheckout === true)
            || (property === "patchIsolation" && rest[0] === null)) {
            const projection = await readProjection(sessionId);
            const row = reconcileReadable(projection);
            if (row.lifecycle !== "active" && row.lifecycle !== "archived") throw archived();
            return value.call(target, sessionId, ...rest);
          }
          await requireActive(sessionId);
          return value.call(target, sessionId, ...rest);
        };
      }
      if (readableMethodNames.has(property)) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return async (sessionId: string, ...rest: unknown[]) => {
          await readProjection(sessionId);
          return value.call(target, sessionId, ...rest);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SessionService;
}
