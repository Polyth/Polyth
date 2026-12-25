import type { AutoAcceptStore, PermissionService, PermissionScopeCheck, ScopeCheckOutcome } from "@polyth/permissions";
import type { AutoAcceptLevel } from "@polyth/permissions";
import { assessPermissionRisk, autoApproveMayAnswer, explicitAutoAcceptSetting, isSessionPlanPermission, resolveAutoAcceptLevel, scopeCheckMayAnswer } from "@polyth/permissions";
import type { ApprovalDefaultsService } from "@polyth/permissions";
import { DEFAULT_SECURE_SAFE_APPROVAL, type AutoAcceptSetting, type JsonObject, type SecureSafeApproval, type SecureSafeService, type SessionPersistence, type SessionProjection, type SpaceContext } from "@polyth/contracts";
import { runWithSecureSafeSpace, VAULT_RUN_TOOL_ID } from "@polyth/credential-vault";
import { alwaysAsksPerson, personApprovedToolOf } from "./personApprovedTools.ts";
import { agentBetaBlocksPermission } from "@polyth/harness-runtime";
import { buildPermissionPreview } from "../permissionPreview.ts";
import { autoAcceptFlags, polythAgentToolName } from "./runtimeEvents.ts";

export type AutomaticPermissionResolution = {
  reply: "once" | "reject";
  auto: boolean;
};
export type PermissionDecisionInput = {
  permission: string;
  patterns: string[];
  tool?: string;
  metadata?: JsonObject;
  /** It leaves a matter: no rule, level or key answers it. */
  outgoing?: boolean;
};
/** One second opinion per request: callers that resolve twice (before
 *  persisting, then under the session lock) pass the first outcome back. */
export type PermissionScopeOptions = { outcome?: ScopeCheckOutcome; onOutcome?: (outcome: ScopeCheckOutcome) => void };

/** The service's own `deps` object, passed by reference so every optional
 *  member is read at call time exactly as before the extraction. */
export interface ApprovalPolicyHostDeps {
  autoAccept?: AutoAcceptStore;
  approvalDefaults?: Pick<ApprovalDefaultsService, "level" | "subscribe">;
  guardedSpace?: (spaceId: string | undefined) => boolean;
  packageAnswersHarness?: (toolName: string, session: SessionProjection) => Promise<boolean>;
  permissionScopeCheck?: () => PermissionScopeCheck | undefined;
  secureSafe?: SecureSafeService;
  vaultSpace?: (input: { spaceId: string | undefined; actorUserId?: string }) => SpaceContext;
}

export interface ApprovalPolicyDeps {
  deps: ApprovalPolicyHostDeps;
  store: Pick<SessionPersistence, "projection" | "projections">;
  permissions: PermissionService;
  updateProjectionQuietly: (sessionId: string, patch: Partial<SessionProjection>) => Promise<unknown>;
  reconcilePendingPermissions: (sessionId: string) => Promise<void>;
  permissionWorkspaceRoots: (projection: SessionProjection | undefined) => Promise<string[]>;
}

export function createApprovalPolicy(input: ApprovalPolicyDeps) {
  const { deps, store, permissions, updateProjectionQuietly, reconcilePendingPermissions, permissionWorkspaceRoots } = input;
  /** A session's own explicit choice, from its projection or the legacy file. */
  const ownAutoAcceptSetting = (id: string, proj: SessionProjection | undefined): AutoAcceptSetting =>
    explicitAutoAcceptSetting(proj?.autoAcceptSetting) ?? deps.autoAccept?.get(id) ?? "inherit";

  /** The level a chain with no explicit choice resolves to: the approval
   *  default of the session's project, else of its Space. A guarded Space
   *  never auto-answers, so it never reports an automatic level either. */
  const rootAutoAcceptLevel = (spaceId: string | undefined, projectId: string | undefined): AutoAcceptLevel =>
    deps.guardedSpace?.(spaceId) ? "off" : deps.approvalDefaults?.level(spaceId, projectId) ?? "off";

  // The level of a chain starting at `startId` — the session itself, or
  // the parent of one resolved without its own choice: the nearest explicit
  // choice within the Space (subagents/forks carry parentId), else the
  // approval default of the session being resolved, which follows its own
  // project even when an ancestor lives in another. The chain is prefetched
  // from projections; resolveAutoAcceptLevel is the pure, cycle-guarded core.
  async function chainAutoAcceptLevel(
    startId: string | undefined,
    spaceId: string | undefined,
    projectId: string | undefined,
    start?: SessionProjection,
  ): Promise<AutoAcceptLevel> {
    // A guarded Space never auto-answers (`automaticPermissionResolution`),
    // so no chat there may report Auto-Approve or Full access as on: the
    // switch would show a level that every request then ignores.
    if (deps.guardedSpace?.(spaceId)) return "off";
    const parents = new Map<string, string | undefined>();
    const settings = new Map<string, AutoAcceptSetting>();
    let id = startId;
    while (id && !parents.has(id) && parents.size < 64) {
      const proj: SessionProjection | undefined = id === start?.id ? start : await store.projection(id);
      if (!proj || proj.spaceId !== spaceId) break;
      parents.set(id, proj.parentId);
      settings.set(id, ownAutoAcceptSetting(id, proj));
      id = proj.parentId;
    }
    return resolveAutoAcceptLevel(startId, (x) => settings.get(x) ?? "inherit", (x) => parents.get(x), rootAutoAcceptLevel(spaceId, projectId));
  }

  /** Effective auto-accept: own explicit setting, else the nearest
   *  ancestor's, else the approval default. */
  async function effectiveAutoAcceptLevel(sessionId: string): Promise<AutoAcceptLevel> {
    const root = await store.projection(sessionId);
    return chainAutoAcceptLevel(sessionId, root?.spaceId, root?.projectId, root);
  }

  /** The level this session would have if it cleared its own choice. */
  const inheritedAutoAcceptLevel = (proj: SessionProjection): Promise<AutoAcceptLevel> =>
    chainAutoAcceptLevel(proj.parentId, proj.spaceId, proj.projectId);

  /** Refresh the effective flags everywhere a policy change can be seen
   *  through a parent chain or an approval default, and reconcile every pending
   *  request the policy now approves. Status is deliberately not used as the
   *  queue: reconnects can leave a truthful open request under
   *  reconciling/unknown/idle. */
  async function refreshAutoAcceptFlags(spaceId?: string): Promise<void> {
    for (const p of await store.projections()) {
      if (spaceId !== undefined && p.spaceId !== spaceId) continue;
      await refreshAutoAcceptFlagsOf(p);
    }
  }

  /** One chat's own choice is seen only by that chat and the descendants that
   *  inherit through it; the Space-wide sweep is for approval defaults. That
   *  sweep waits on every chat's lock in turn, which took over a minute in a
   *  Space with ~1,800 chats, inside the request a new chat awaits before its
   *  first prompt is sent. */
  async function refreshAutoAcceptSubtree(sessionId: string, spaceId?: string): Promise<void> {
    let root: SessionProjection | undefined;
    const children = new Map<string, SessionProjection[]>();
    for (const p of await store.projections()) {
      if (spaceId !== undefined && p.spaceId !== spaceId) continue;
      if (p.id === sessionId) root = p;
      if (!p.parentId) continue;
      const siblings = children.get(p.parentId);
      if (siblings) siblings.push(p);
      else children.set(p.parentId, [p]);
    }
    if (!root) return;
    const seen = new Set<string>();
    const pending = [root];
    for (let next = pending.shift(); next; next = pending.shift()) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      // A descendant with its own choice, and everything under it, does not
      // see this change.
      if (next !== root && ownAutoAcceptSetting(next.id, next) !== "inherit") continue;
      await refreshAutoAcceptFlagsOf(next);
      pending.push(...(children.get(next.id) ?? []));
    }
  }

  async function refreshAutoAcceptFlagsOf(p: SessionProjection): Promise<void> {
    const flags = autoAcceptFlags(await effectiveAutoAcceptLevel(p.id));
    // Derived policy flags, not session activity: a Space-wide policy change
    // must not reorder every chat to the top of the recency list.
    if ((p.autoAccept ?? false) !== flags.autoAccept || (p.autoAcceptAll ?? false) !== flags.autoAcceptAll) {
      await updateProjectionQuietly(p.id, flags);
    }
    if (!flags.autoAccept) return;
    // One session that cannot be reconciled now must not stop the sweep, nor
    // fail the policy change that started it: the change is already saved.
    await reconcilePendingPermissions(p.id).catch((error: unknown) => {
      console.warn(`[polyth] auto-accept pending permissions remain unresolved for ${p.id}`, error);
    });
  }


  async function effectiveListSettings(rows: readonly SessionProjection[]): Promise<SessionProjection[]> {
    const known = new Map(rows.map((row) => [row.id, row]));
    const settings = new Map<string, AutoAcceptSetting>();
    for (const row of rows) {
      let id: string | undefined = row.id;
      for (let depth = 0; id && depth < 64 && !settings.has(id); depth++) {
        const p: SessionProjection | undefined = known.get(id) ?? await store.projection(id);
        if (!p || p.spaceId !== row.spaceId) break;
        if (p) known.set(id, p);
        settings.set(id, ownAutoAcceptSetting(id, p));
        id = p?.parentId;
      }
    }
    // Both answers are database reads, and thousands of rows share a handful of
    // Spaces and projects: ask once for each within this pass.
    const policies = new Map<string, { guarded: boolean; root: AutoAcceptLevel }>();
    const policyOf = ({ spaceId, projectId }: SessionProjection) => {
      const key = `${spaceId}\0${projectId}`;
      let policy = policies.get(key);
      if (!policy) {
        policy = { guarded: deps.guardedSpace?.(spaceId) ?? false, root: rootAutoAcceptLevel(spaceId, projectId) };
        policies.set(key, policy);
      }
      return policy;
    };
    return rows.map((row) => {
      const { guarded, root } = policyOf(row);
      return {
        ...row,
        ...autoAcceptFlags(guarded ? "off" : resolveAutoAcceptLevel(
          row.id,
          (id) => known.get(id)?.spaceId === row.spaceId ? settings.get(id) ?? "inherit" : "off",
          (id) => known.get(id)?.spaceId === row.spaceId ? known.get(id)?.parentId : undefined,
          root,
        )),
      };
    });
  }

  /** The Vault run executes a command with stored secrets. Each key carries
   *  the person's own approval level (set in the Vault); the command takes
   *  the strictest of its keys. A delegated (subagent) approval fails closed. */
  const vaultRunPermission = (request: PermissionDecisionInput): boolean =>
    request.permission === "package-tool" && request.patterns.includes(VAULT_RUN_TOOL_ID);

  /** Vault reads made outside any request (a run's approval level, its card's
   *  key names): the session's own Space as its acting person, exactly as
   *  the run itself resolves. Without it the routed Vault sees only the
   *  host's legacy root store and every key reads as unknown. Throws when
   *  that Space does not admit the person; callers fail closed. */
  const readSessionVault = <T,>(projection: SessionProjection | null | undefined, read: () => T): T => {
    const actorUserId = projection?.actor?.userId;
    const space = deps.vaultSpace?.({
      spaceId: projection?.spaceId,
      ...(actorUserId ? { actorUserId } : {}),
    });
    return space ? runWithSecureSafeSpace(space, read) : read();
  };

  const VAULT_APPROVAL_RANK: Record<SecureSafeApproval, number> = { safe: 0, auto: 1, full: 2, always: 3 };
  /** The entry whose value a run of this session would use for `envRef`,
   *  chosen by the Vault's own resolver. Undefined when none would resolve or
   *  the lookup fails. */
  const vaultRunEntry = (projection: SessionProjection | null | undefined, envRef: string) => {
    if (!projection) return undefined;
    const actorUserId = projection.actor?.userId;
    try {
      return readSessionVault(projection, () => deps.secureSafe?.executionEntry?.({
        projectId: projection.projectId,
        envRef,
        ...(actorUserId ? { actorUserId } : {}),
      }));
    } catch {
      return undefined;
    }
  };

  /** The strictest level among the entries a run would use. No ref, or one
   *  without a certain entry or a known level, asks every time. */
  const vaultRunApproval = (request: PermissionDecisionInput, projection: SessionProjection | null | undefined): SecureSafeApproval => {
    const refs = request.metadata?.envRefs;
    if (!Array.isArray(refs) || refs.length === 0) return "always";
    let strictest: SecureSafeApproval = "safe";
    for (const ref of refs) {
      const found = typeof ref === "string" ? vaultRunEntry(projection, ref) : undefined;
      const stored = found?.entry.approval ?? DEFAULT_SECURE_SAFE_APPROVAL;
      const level: SecureSafeApproval = found?.certain && Object.hasOwn(VAULT_APPROVAL_RANK, stored) ? stored : "always";
      if (VAULT_APPROVAL_RANK[level] > VAULT_APPROVAL_RANK[strictest]) strictest = level;
    }
    return strictest;
  };

  /** The card names handles, not env refs, for the entries the run would use;
   *  a ref nothing resolves stays as its bounded name. `envRefs` keeps what is
   *  judged apart from what is shown, also when a waiting card is re-judged. */
  const vaultRunMetadata = (
    projection: SessionProjection,
    metadata: JsonObject,
  ): JsonObject => {
    const envRefs = Array.isArray(metadata.handles)
      ? metadata.handles.filter((ref): ref is string => typeof ref === "string")
      : [];
    return {
      ...metadata,
      envRefs,
      handles: envRefs.map((ref) => vaultRunEntry(projection, ref)?.entry.handle ?? ref),
    };
  };

  /** Every key a Vault run uses, whole: one may be named only in `refs`, or
   *  past the point where the card cuts a long command. */
  const vaultRunKeysLine = (request: PermissionDecisionInput): string[] =>
    vaultRunPermission(request) && Array.isArray(request.metadata?.handles) && request.metadata.handles.length > 0
      ? [`vault keys: ${request.metadata.handles.join(", ")}`]
      : [];

  /** The same assessment labels the preview and gates Auto-Approve, so a card
   *  always shows why Auto-Approve left it for a person. */
  const permissionRisk = async (sessionId: string, request: PermissionDecisionInput, projection?: SessionProjection) =>
    assessPermissionRisk(request, {
      workspaceRoots: await permissionWorkspaceRoots(projection ?? await store.projection(sessionId)),
    });

  /** One provider-neutral decision point for live events, pull reconciliation,
   *  and reconnect recovery. Harnesses always request through Polyth; they do
   *  not cache Auto-Approve or select a second native permission policy.
   *  Explicit deny rules win; explicit allow rules are the user's own choice;
   *  Auto-Approve ("on") answers only requests the risk assessment calls
   *  routine, while Full access ("all"), which only a person can set (by
   *  hand or through a judge acting with their access), answers every
   *  request the rules did not deny. A write to the session's
   *  own todo list is answered at every level: it has no outside effect. */
  const automaticPermissionResolution = async (
    sessionId: string,
    request: PermissionDecisionInput,
    scope: PermissionScopeOptions = {},
  ): Promise<AutomaticPermissionResolution | null> => {
    if (agentBetaBlocksPermission(request.permission)) {
      return { reply: "reject", auto: false };
    }
    const projection = await store.projection(sessionId);
    const verdict = permissions.evaluate(
      request.permission,
      request.patterns,
      projection?.projectId,
      sessionId,
    );
    if (verdict === "deny") return { reply: "reject", auto: false };
    if (request.outgoing) return null;
    // A global-instructions change is a person's decision at every level.
    const personOnly = request.permission === "package-tool" ? personApprovedToolOf(request.patterns) : undefined;
    if (personOnly && alwaysAsksPerson(personOnly)) return null;
    // A key marked "always ask" overrides allow rules and every level.
    const vaultApproval = vaultRunPermission(request) ? vaultRunApproval(request, projection) : undefined;
    if (vaultApproval === "always") return null;
    if (verdict === "allow") return { reply: "once", auto: false };
    // A Space with a guarded member never auto-answers, Full access included.
    if (deps.guardedSpace?.(projection?.spaceId)) return null;
    if (isSessionPlanPermission(request)) return { reply: "once", auto: true };
    // A package's own records in its own chat: the harness asks about the MCP
    // call, the package answers, and the bridge authorizes the call after it.
    // Only a name published by Polyth's own server counts, never a bare one.
    const toolName = polythAgentToolName(request.permission);
    if (projection && toolName !== request.permission && await deps.packageAnswersHarness?.(toolName, projection)) {
      return { reply: "once", auto: true };
    }
    // Keys the person marked fully safe need nobody, at any level.
    if (vaultApproval === "safe") return { reply: "once", auto: true };
    const level = await effectiveAutoAcceptLevel(sessionId);
    if (level === "off") return null;
    // "auto" keys follow Auto-Approve without its risk assessment (the person
    // judged the key); "full" keys wait for Full access.
    if (vaultApproval === "full" && level !== "all") return null;
    const automatic = level === "all" || vaultApproval === "auto"
      || autoApproveMayAnswer(await permissionRisk(sessionId, request, projection));
    if (!automatic) return null;
    // Judgment may only take this automatic answer away, never grant one.
    return scopeCheckMayAnswer(true, await permissionScopeOutcome(sessionId, request, level, projection, scope))
      ? { reply: "once", auto: true }
      : null;
  };
  const permissionScopeOutcome = async (
    sessionId: string,
    request: PermissionDecisionInput,
    level: "routine" | "all",
    projection: SessionProjection | null | undefined,
    scope: PermissionScopeOptions,
  ): Promise<ScopeCheckOutcome | undefined> => {
    if (scope.outcome) return scope.outcome;
    const check = deps.permissionScopeCheck?.();
    if (!check) return undefined;
    const preview = buildPermissionPreview({ ...request, always: vaultRunKeysLine(request), workspaceRoots: await permissionWorkspaceRoots(projection ?? undefined) });
    const outcome = await check.review({ sessionId, level, request: {
      permission: request.permission,
      ...(request.tool ? { tool: request.tool } : {}),
      preview: { ...(preview.title ? { title: preview.title } : {}), lines: preview.lines ?? [] },
    } }).catch((): ScopeCheckOutcome => ({ hold: false, reason: "failed" }));
    scope.onOutcome?.(outcome);
    return outcome;
  };

  return {
    ownAutoAcceptSetting,
    chainAutoAcceptLevel,
    effectiveAutoAcceptLevel,
    inheritedAutoAcceptLevel,
    refreshAutoAcceptFlags,
    refreshAutoAcceptSubtree,
    refreshAutoAcceptFlagsOf,
    effectiveListSettings,
    vaultRunPermission,
    vaultRunMetadata,
    vaultRunKeysLine,
    automaticPermissionResolution,
  };
}
