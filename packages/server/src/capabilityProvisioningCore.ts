// Canonical capability desired-state + per-target application state.
// Packages contribute through the registry; harness providers project.
import { createHash as createDigest } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteSync, redactSecrets, type ContextSourceReport, type ContextSourceScope } from "@polyth/plugins";
import type {
  AgentCapabilityContributionRegistry,
  AgentCapabilityDescriptor,
  CapabilitySecretResolver,
  HarnessCapabilityApplicationReceipt,
  HarnessCapabilityEvidenceStage,
  HarnessCapabilityRecord,
  HarnessCapabilityStatusDto,
  HarnessCapabilityTargetLifetime,
  HarnessContext,
  HarnessLaunchEnv,
  HarnessProvider,
  HarnessProvisioningTarget,
  HarnessRegistry,
  JsonObject,
} from "@polyth/contracts";
import { harnessRuleAllows } from "@polyth/contracts";
import {
  capabilityRevision,
  desiredBundleRevision,
  harnessProviderById,
  planHarnessCapabilities,
  provisioningTarget,
  provisioningTargetKey,
  semanticCapabilityRevision,
  setCapabilityLaunchSink,
  setCapabilityReceiptSink,
} from "@polyth/harness-runtime";
import type { BehaviorAudience, BehaviorSection, BehaviorService } from "./behavior.ts";
import {
  contextSourceReport,
  MORE_TOOLS_ID,
  READ_SKILL_ID,
  readSkillDescriptor,
  type GrantedSkill,
  moreToolsDescriptor,
  type ContextSourceStates,
} from "./contextSources.ts";
import type { McpConfigService, McpProjectionState } from "./mcp.ts";
import { AGENT_TOOLS_MCP_NAME, AGENT_TOOLS_MCP_PATH, agentToolsShellLaunchers, type AgentToolBridge } from "./agentTools.ts";

export interface InstructionProvisionState {
  provisioned: boolean;
  contributions: string[];
  verification?: "applied" | "unverifiable";
  /** Identity of the behavior text this target actually receives, present
   *  only when a context-source policy left sections out of the global text. */
  effective?: { revision: string; digest: string };
}

/** Physical-runtime create paths must reconcile through an exact registry
 * lookup (`HarnessRegistry.get` / `harnessProviderById`), never
 * `registry.resolve()` — resolve() probes every candidate harness, and a
 * probe that reads through the same physical-acquire key it is being called
 * from deadlocks. */
export async function reconcilePinnedHarness(
  controller: CapabilityProvisioningController,
  harnesses: HarnessRegistry,
  harnessId: string,
  context: HarnessContext,
): Promise<HarnessCapabilityStatusDto> {
  const provider = harnessProviderById(harnesses, harnessId);
  return controller.reconcile(provider, context);
}

export interface CapabilityProvisioningController {
  reconcile(provider: HarnessProvider, context: HarnessContext): Promise<HarnessCapabilityStatusDto>;
  reconcileAll(context: HarnessContext): Promise<HarnessCapabilityStatusDto[]>;
  reconcileSpace(space: { spaceId: string }): Promise<HarnessCapabilityStatusDto[]>;
  reconcileAllActiveTargets(): Promise<HarnessCapabilityStatusDto[]>;
  status(context: HarnessContext, harnessId?: string): HarnessCapabilityStatusDto[];
  /** Whether the harness was given this tool: in its own list, or behind
   *  `polyth_more_tools`. False while its delivery waits or has failed. */
  toolReachable(context: HarnessContext, harnessId: string, toolId: string): Promise<boolean>;
  /** What a target receives after the context-source policy; name the
   *  harness when the policy may differ by harness. */
  desired(context: HarnessContext, harnessId?: string): Promise<AgentCapabilityDescriptor[]>;
  contextReport(context: HarnessContext, harnessId?: string): Promise<ContextSourceReport[]>;
  /** Whether the harness provisions each chat apart, so a policy answer for
   *  one chat reaches only that chat. False for a runtime shared by chats. */
  perChat(context: HarnessContext, harnessId: string): Promise<boolean>;
  acknowledge(receipt: HarnessCapabilityApplicationReceipt): void;
  captureLaunch(input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId: string;
    sessionId?: string;
    desiredRevision: string;
  }): void;
  releaseLaunch(input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId: string;
    sessionId?: string;
    desiredRevision: string;
  }): void;
  release(context: HarnessContext, harnessId?: string): void;
  /** Could this chat's live session-lifetime runtime carry its owner's
   *  personal MCP servers (§14.6)? Set when a reconcile hands them to a
   *  harness; cleared only when that chat's runtime is released. */
  personalMcpLoaded(spaceId: string, sessionId: string): boolean;
  /** The chat's runtime that could carry personal MCP servers is gone. */
  forgetPersonalMcp(spaceId: string, sessionId: string): void;
  instructionState(context: HarnessContext, harnessId?: string): Promise<InstructionProvisionState>;
  /** What a local process of `harnessId` launched for this chat adds to its
   *  environment so its shell runs `polyth-tools` under the grant that harness
   *  was given for the chat; undefined without a shell-tools directory, a
   *  session, tools, or for a remote leg. Read after `reconcile` of the same
   *  harness, which writes the grant file. */
  launchEnv(context: HarnessContext, harnessId: string): HarnessLaunchEnv | undefined;
  /** Whether this chat's runtime starts without the connectors `harnessId`
   *  loads from the person's account (`HarnessContext.withoutAccountConnectors`).
   *  The chat's text says the same. */
  withoutAccountConnectors(context: HarnessContext, harnessId: string): Promise<boolean>;
  dispose(): void;
}

/** Environment variable naming a chat's grant file. No KEY/TOKEN/SECRET in
 *  the name: some harnesses strip such variables from their shell. */
const AGENT_TOOLS_GRANT_FILE_ENV = "POLYTH_TOOLS_GRANT_FILE";

interface StoredStatus {
  target: HarnessProvisioningTarget;
  desiredRevision: string;
  records: HarnessCapabilityRecord[];
  durable: boolean;
}

interface CapabilityGenerationLease {
  targetKey: string;
  authorityId?: string;
  generation?: number;
  revision: string;
  captured?: boolean;
  toolToken?: string;
  resourceRoot?: string;
}

const PENDING_RESTART_REASON = "Harness runtime restart required to apply this capability revision";
const PENDING_RESTART_REMOVAL_REASON = "Harness runtime restart required to drop this capability";

const logicalTargetKey = (
  context: HarnessContext,
  harnessId: string,
  lifetime: HarnessCapabilityTargetLifetime,
): string => {
  const sessionId = lifetime === "physical-runtime" ? "" : (context.sessionId ?? "");
  return JSON.stringify([context.spaceId, context.projectId, context.cwd, harnessId, sessionId]);
};

const RETIRED_TRANSPORT = { kind: "stdio" as const, command: "_", args: [] as string[], envKeys: [] as string[] };
const instructionId = "polyth.behavior";
const mcpId = (id: string) => `polyth.mcp.${id}`;
const projectScopeId = (context: HarnessContext): string | undefined =>
  context.projectId && context.projectId !== "__default__" ? context.projectId : undefined;
const restartSensitive = (record: Pick<HarnessCapabilityRecord, "mutability">): boolean =>
  record.mutability === "requires-restart";

const sanitize = (record: HarnessCapabilityRecord): HarnessCapabilityRecord => {
  const reason = record.reason
    ? redactSecrets(record.reason.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")).slice(0, 280)
    : undefined;
  const evidence = record.evidence && evidenceStage(record.evidence.stage)
    && typeof record.evidence.source === "string" && record.evidence.source.trim().length > 0
    ? {
      stage: record.evidence.stage,
      source: redactSecrets(record.evidence.source.trim().replace(/Bearer\s+\S+/gi, "Bearer [redacted]")).slice(0, 280),
    }
    : undefined;
  const { evidence: _evidence, ...withoutEvidence } = record;
  return {
    ...withoutEvidence,
    ...(reason ? { reason } : {}),
    ...(evidence ? { evidence } : {}),
  };
};

const evidenceStage = (value: unknown): value is HarnessCapabilityEvidenceStage =>
  value === "staged" || value === "discovered" || value === "connected" || value === "invocable";

const positiveEvidenceRequired = (record: Pick<HarnessCapabilityRecord, "capabilityId" | "kind" | "mode">): boolean =>
  !record.capabilityId.startsWith("polyth.mcp.retired.")
  && record.mode !== "prompt"
  && record.mode !== "unsupported"
  && (record.kind === "mcp-server" || record.kind === "skill" || record.kind === "tool");

const promptEvidenceRequired = (record: Pick<HarnessCapabilityRecord, "mode">): boolean =>
  record.mode === "prompt";

const evidenceRank = (stage: HarnessCapabilityEvidenceStage): number =>
  ({ staged: 0, discovered: 1, connected: 2, invocable: 3 }[stage]);

const minimumEvidenceStage = (record: Pick<HarnessCapabilityRecord, "kind">): HarnessCapabilityEvidenceStage =>
  record.kind === "tool" ? "invocable" : record.kind === "mcp-server" ? "connected" : "discovered";

const sufficientEvidence = (
  record: Pick<HarnessCapabilityRecord, "capabilityId" | "kind" | "mode">,
  evidence: { stage: HarnessCapabilityEvidenceStage } | undefined,
): boolean => Boolean(evidence && positiveEvidenceRequired(record)
  && evidenceRank(evidence.stage) >= evidenceRank(minimumEvidenceStage(record)));

const honestRecord = (record: HarnessCapabilityRecord): HarnessCapabilityRecord => {
  const clean = sanitize(record);
  if (clean.status !== "applied" || sufficientEvidence(clean, clean.evidence)) return clean;
  if (promptEvidenceRequired(clean)) {
    return { ...clean, status: "unverifiable", reason: clean.reason ?? "Prompt projection was staged; native model consumption is not observable" };
  }
  if (positiveEvidenceRequired(clean)) {
    return { ...clean, status: "unverifiable", reason: clean.reason ?? "Capability application lacks sufficient authoritative evidence" };
  }
  return clean;
};

const stagePendingRecord = (record: HarnessCapabilityRecord): HarnessCapabilityRecord =>
  (record.status === "pending" || record.status === "pending-restart")
    && record.mode !== "unsupported" && !record.evidence
    ? { ...record, evidence: { stage: "staged", source: "polyth:provisioning" } }
    : record;

const rankId = (id: string): string => {
  if (id === instructionId) return "0";
  if (id.startsWith("polyth.")) return `1:${id}`;
  return `2:${id}`;
};

const targetsHarness = (descriptor: AgentCapabilityDescriptor, harness: HarnessProvider["descriptor"]): boolean => {
  if (descriptor.excludedHarnessIds?.includes(harness.id)) return false;
  if (!harnessRuleAllows(descriptor.harnessRule, harness)) return false;
  const target = (descriptor as AgentCapabilityDescriptor & { targetHarnessId?: unknown }).targetHarnessId;
  return target === undefined || target === harness.id;
};

const isDurableApplicationState = (
  _lifetime: HarnessCapabilityTargetLifetime,
  _context: HarnessContext,
): boolean => false;

const targetOf = (
  context: HarnessContext,
  harnessId: string,
  lifetime: HarnessCapabilityTargetLifetime,
): HarnessProvisioningTarget => {
  if (lifetime === "physical-runtime") {
    const { sessionId: _sessionId, ...rest } = context;
    return provisioningTarget(rest, harnessId);
  }
  return provisioningTarget(context, harnessId);
};

const sameLogicalTarget = (
  left: HarnessProvisioningTarget,
  right: HarnessProvisioningTarget,
): boolean =>
  left.spaceId === right.spaceId
  && left.projectId === right.projectId
  && left.cwd === right.cwd
  && left.harnessId === right.harnessId
  && (left.sessionId ?? "") === (right.sessionId ?? "");

const promoteRestartIfLive = (
  previous: HarnessCapabilityRecord[] | undefined,
  next: HarnessCapabilityRecord[],
  liveGeneration: boolean,
): HarnessCapabilityRecord[] => {
  const mapped = next.map((record) => {
    const prior = previous?.find((row) => row.capabilityId === record.capabilityId);
    if (
      record.status === "pending"
      && restartSensitive(record)
      && liveGeneration
      && prior
      && (prior.status === "applied" || prior.status === "unverifiable")
      && prior.appliedRevision === record.desiredRevision
    ) {
      return {
        ...record,
        status: prior.status,
        ...(prior.appliedRevision ? { appliedRevision: prior.appliedRevision } : {}),
        ...(prior.reason ? { reason: prior.reason } : {}),
        ...(prior.evidence ? { evidence: prior.evidence } : {}),
      };
    }
    if (record.capabilityId.startsWith("polyth.mcp.retired.") && liveGeneration) {
      if (prior?.status === "applied" || prior?.status === "unverifiable") {
        return {
          ...record,
          status: prior.status,
          ...(prior.appliedRevision ? { appliedRevision: prior.appliedRevision } : {}),
          ...(prior.reason ? { reason: prior.reason } : { reason: record.reason }),
        };
      }
      return { ...record, status: "pending-restart" as const, reason: PENDING_RESTART_REASON };
    }
    if (record.status !== "pending" || !restartSensitive(record) || !liveGeneration) return record;
    if (prior?.appliedRevision === record.desiredRevision && prior.status !== "pending-restart") return record;
    return { ...record, status: "pending-restart" as const, reason: PENDING_RESTART_REASON };
  });
  if (!liveGeneration || !previous) return mapped;
  const nextIds = new Set(mapped.map((row) => row.capabilityId));
  const removals = previous.flatMap((prior) => {
    if (!restartSensitive(prior) || nextIds.has(prior.capabilityId)) return [];
    if (prior.status === "unsupported" || prior.status === "failed") return [];
    return [{ ...prior, status: "pending-restart" as const, reason: PENDING_RESTART_REMOVAL_REASON }];
  });
  return [...mapped, ...removals];
};

const mergePendingRevision = (
  previous: HarnessCapabilityRecord[] | undefined,
  next: HarnessCapabilityRecord[],
): HarnessCapabilityRecord[] =>
  next.map((record) => {
    if (record.status !== "pending" && record.status !== "pending-restart") return record;
    const prior = previous?.find((row) => row.capabilityId === record.capabilityId);
    const appliedRevision = prior?.appliedRevision;
    const copy = { ...record };
    delete copy.appliedRevision;
    // A newer capability revision must not inherit positive evidence from the
    // prior revision. Evidence supplied for this fresh record remains valid.
    if (prior && prior.desiredRevision !== record.desiredRevision) delete copy.evidence;
    return appliedRevision ? { ...copy, appliedRevision } : copy;
  });

export function createCapabilityProvisioningController(opts: {
  contributions: AgentCapabilityContributionRegistry;
  harnesses: HarnessRegistry;
  behavior: BehaviorService;
  mcp: McpConfigService;
  file: string;
  tools?: AgentToolBridge;
  toolsEndpoint?: () => string;
  /** Owner-only directory for the `polyth-tools` launchers (`bin/`) and one
   *  grant file per local chat (`grants/`). Without it the shell has no tools. */
  shellToolsDir?: string;
  contributionAllowed?: (owner: string, context: HarnessContext) => boolean;
  /** The context-source policy (`CONTEXT_SOURCES`). Absent or without an
   *  installed policy, every source is delivered. */
  contextSources?: Pick<ContextSourceStates, "section" | "capability" | "accountConnectors" | "active">;
  /** Whether the server recorded this chat as a delegated worker. Asked on
   *  every projection, so a restart or a new runtime gets the same answer. */
  delegatedWorker?: (sessionId: string) => Promise<boolean>;
  /** The packages of a stopping server are leaving, one by one, and each says
   *  that its instructions changed: nobody is left to read a chat's next set. */
  packagesLeaving?: () => boolean;
  /** Generic physical-runtime restart hook. Shared code never chooses a harness. */
  onCapabilityRestartRequired?: (input: {
    context: HarnessContext;
    harnessId: string;
    desiredRevision: string;
  }) => void;
  /** Generic settlement hook for an admitted physical-runtime revision. */
  onCapabilityRevisionSettled?: (input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId: string;
    desiredRevision: string;
  }) => void;
  /** @deprecated Composition compatibility; use onCapabilityRestartRequired. */
  onOpenCodeCapabilityRestart?: (context: HarnessContext, desiredRevision: string) => void;
  /** @deprecated Composition compatibility; use onCapabilityRevisionSettled. */
  onOpenCodeCapabilitySettled?: (input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    desiredRevision: string;
  }) => void;
}): CapabilityProvisioningController {
  mkdirSync(dirname(opts.file), { recursive: true });
  let statuses: StoredStatus[] = [];
  try {
    const raw = JSON.parse(readFileSync(opts.file, "utf8")) as unknown;
    if (Array.isArray(raw)) {
      statuses = (raw as Array<StoredStatus & {
        spaceId?: string;
        harnessId?: string;
        projectId?: string;
        sessionId?: string;
      }>).flatMap((row) => {
        if (row && typeof row === "object" && "records" in row) {
          if (row.target?.harnessId) {
            const explicitDurable = typeof row.durable === "boolean";
            const durable = explicitDurable ? row.durable === true : false;
            if (!durable) return [];
            return [{ ...row, durable: true, records: row.records }];
          }
          if (row.spaceId && row.harnessId) {
            return [{
              target: { spaceId: row.spaceId, projectId: row.projectId ?? "", cwd: "", harnessId: row.harnessId },
              desiredRevision: row.desiredRevision,
              records: row.records,
              durable: true,
            }];
          }
        }
        return [];
      });
    }
  } catch {
    statuses = [];
  }

  const persist = () => {
    try {
      const durable = statuses.filter((row) => row.durable);
      atomicWriteSync(opts.file, `${JSON.stringify(durable, null, 2)}\n`);
    } catch {
      // Status is diagnostic. A persist failure must not fail session create.
    }
  };

  const remembered = new Map<string, {
    context: HarnessContext;
    harnessId: string;
    lifetime: HarnessCapabilityTargetLifetime;
    cleanup?: (context: HarnessContext, keepRevisions: readonly string[]) => void;
  }>();
  const leasesByTarget = new Map<string, CapabilityGenerationLease[]>();
  const activeTokens = new Map<string, { revision: string; targetKey: string }>();
  const reconcileSlots = new Map<string, { dirty: boolean; promise: Promise<HarnessCapabilityStatusDto> }>();
  const leasesFor = (targetKey: string): CapabilityGenerationLease[] => leasesByTarget.get(targetKey) ?? [];
  /** `space:session` keys whose runtime may have been handed personal MCP servers. */
  const personalMcpSessions = new Set<string>();

  // Shell tools (`polyth-tools`): one grant file per local chat and harness,
  // holding the same session-scoped grant that harness's MCP tools use,
  // rewritten when that grant is re-minted and removed when it is revoked.
  // Per harness because a chat can keep several harness targets remembered
  // (one it switched away from, or one whose start failed, is not always
  // released), and a live reconcile re-provisions every one of them: a
  // shared file would end up naming whichever harness reconciled last, and
  // the running harness's shell would call with a grant for another harness,
  // which the bridge refuses as no live session owning the call.
  const shellBin = opts.shellToolsDir ? join(opts.shellToolsDir, "bin") : undefined;
  const grantDir = opts.shellToolsDir ? join(opts.shellToolsDir, "grants") : undefined;
  /** Grant file path → the token written in it. */
  const grantFiles = new Map<string, string>();
  // Grants live only in this process, so files left by an earlier one name
  // dead tokens; the next reconcile of each chat writes a fresh one.
  if (grantDir) {
    try { rmSync(grantDir, { recursive: true, force: true }); } catch { /* nothing to clear */ }
  }
  let launchersWritten = false;
  const grantFileFor = (spaceId: string, sessionId: string, harnessId: string): string | undefined => grantDir
    // A folder of its own: a sandboxed chat (people separation) is shown this
    // folder and nothing else of `grants`, and still sees each swap of the file.
    ? join(grantDir, createDigest("sha256").update(`${spaceId}\0${sessionId}\0${harnessId}`).digest("hex").slice(0, 32), "grant.json")
    : undefined;
  const ensureLaunchers = (): boolean => {
    if (launchersWritten || !shellBin) return launchersWritten;
    try {
      mkdirSync(shellBin, { recursive: true, mode: 0o700 });
      for (const launcher of agentToolsShellLaunchers()) {
        const file = join(shellBin, launcher.name);
        writeFileSync(file, launcher.content, { mode: launcher.mode });
        chmodSync(file, launcher.mode);
      }
      launchersWritten = true;
    } catch (error) {
      console.warn("[capabilities] polyth-tools launchers could not be written", error instanceof Error ? error.message : error);
    }
    return launchersWritten;
  };
  const writeGrantFile = (file: string, url: string, token: string): void => {
    if (grantFiles.get(file) === token) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      // Whole-file swap: a shell reading it never sees half a grant.
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ url, token }), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      grantFiles.set(file, token);
    } catch (error) {
      grantFiles.delete(file);
      console.warn("[capabilities] polyth-tools grant file could not be written", error instanceof Error ? error.message : error);
    }
  };
  const removeGrantFile = (file: string): void => {
    grantFiles.delete(file);
    try { rmSync(dirname(file), { recursive: true, force: true }); } catch { /* already gone */ }
  };
  function dropGrantFiles(token: string): void {
    for (const [file, written] of [...grantFiles]) if (written === token) removeGrantFile(file);
  }

  const referencedTokens = (): Set<string> => {
    const out = new Set<string>();
    for (const leases of leasesByTarget.values()) for (const lease of leases) if (lease.toolToken) out.add(lease.toolToken);
    return out;
  };
  const keepRevisionsFor = (targetKey: string): string[] =>
    [...new Set(leasesFor(targetKey).map((lease) => lease.revision).filter(Boolean))];
  const revokeUnreferencedTokens = (): void => {
    const keep = referencedTokens();
    for (const [token] of [...activeTokens.entries()]) {
      if (keep.has(token)) continue;
      opts.tools?.revoke(token);
      activeTokens.delete(token);
      dropGrantFiles(token);
    }
  };

  const retiredAuthorities = new Map<string, Set<string>>();
  const retireAuthority = (targetKey: string, authorityId: string): void => {
    const retired = retiredAuthorities.get(targetKey) ?? new Set<string>();
    retired.add(authorityId);
    retiredAuthorities.set(targetKey, retired);
  };

  const upsertStagedLease = (targetKey: string, revision: string): CapabilityGenerationLease => {
    const leases = leasesFor(targetKey);
    const exact = leases.find((lease) => lease.generation === undefined && lease.revision === revision);
    if (exact) return exact;
    for (let i = leases.length - 1; i >= 0; i--) {
      const row = leases[i]!;
      if (row.generation === undefined && !row.captured && row.revision !== revision) leases.splice(i, 1);
    }
    const lease: CapabilityGenerationLease = { targetKey, revision };
    leases.push(lease);
    leasesByTarget.set(targetKey, leases);
    revokeUnreferencedTokens();
    return lease;
  };

  const launchContext = (input: {
    spaceId: string; projectId: string; cwd: string; harnessId: string; sessionId?: string; desiredRevision: string;
  }): { targetKey: string; revision: string } => ({
    targetKey: logicalTargetKey({
      spaceId: input.spaceId,
      projectId: input.projectId,
      cwd: input.cwd,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    }, input.harnessId, input.sessionId ? "session" : "physical-runtime"),
    revision: input.desiredRevision,
  });

  const captureLaunch = (input: {
    spaceId: string; projectId: string; cwd: string; harnessId: string; sessionId?: string; desiredRevision: string;
  }): void => {
    if (!input.desiredRevision) return;
    const { targetKey, revision } = launchContext(input);
    const leases = leasesFor(targetKey);
    let lease = leases.find((row) => row.generation === undefined && row.revision === revision)
      ?? leases.find((row) => row.revision === revision);
    if (!lease) {
      lease = { targetKey, revision };
      leases.push(lease);
      leasesByTarget.set(targetKey, leases);
    }
    lease.captured = true;
  };

  const releaseLaunch = (input: {
    spaceId: string; projectId: string; cwd: string; harnessId: string; sessionId?: string; desiredRevision: string;
  }): void => {
    if (!input.desiredRevision) return;
    const { targetKey, revision } = launchContext(input);
    const leases = leasesFor(targetKey);
    const lease = leases.find((row) => row.revision === revision && row.captured && row.generation === undefined);
    if (!lease) return;
    const hasOtherUnbound = leases.some((row) => row !== lease && row.generation === undefined);
    if (hasOtherUnbound) {
      const index = leases.indexOf(lease);
      if (index >= 0) leases.splice(index, 1);
      if (!leases.length) leasesByTarget.delete(targetKey);
    } else {
      lease.captured = false;
    }
    revokeUnreferencedTokens();
  };

  const bindLeaseGeneration = (
    targetKey: string,
    revision: string,
    authorityId?: string,
    generation?: number,
    currentDesired?: string,
  ): void => {
    const leases = leasesFor(targetKey);
    let lease = generation !== undefined
      ? leases.find((row) => row.generation === generation && (!authorityId || row.authorityId === authorityId))
      : undefined;
    if (!lease) lease = leases.find((row) => row.generation === undefined && row.revision === revision);
    if (!lease) {
      lease = { targetKey, revision };
      leases.push(lease);
      leasesByTarget.set(targetKey, leases);
    }
    const previousAuthority = lease.authorityId;
    // A bound generation keeps the revision it launched with: a later receipt
    // for it (a prompt projecting a newer staged overlay) does not move the
    // files that process reads, so they must stay out of pruning.
    if (generation === undefined || lease.generation !== generation) lease.revision = revision;
    if (authorityId) lease.authorityId = authorityId;
    if (generation !== undefined) {
      lease.generation = generation;
      lease.captured = true;
      for (let i = leases.length - 1; i >= 0; i--) {
        const row = leases[i]!;
        if (row !== lease && row.generation !== undefined) {
          if (row.authorityId && row.authorityId !== (authorityId ?? lease.authorityId)) retireAuthority(targetKey, row.authorityId);
          leases.splice(i, 1);
        }
      }
      if (previousAuthority && authorityId && previousAuthority !== authorityId) retireAuthority(targetKey, previousAuthority);
      if (!currentDesired || lease.revision === currentDesired) {
        for (let i = leases.length - 1; i >= 0; i--) {
          const row = leases[i]!;
          if (row !== lease && row.generation === undefined && !row.captured) leases.splice(i, 1);
        }
      }
    }
    revokeUnreferencedTokens();
  };

  const releaseLeases = (targetKey: string, dropStaged = true): void => {
    if (dropStaged) {
      leasesByTarget.delete(targetKey);
      retiredAuthorities.delete(targetKey);
    } else {
      const staged = leasesFor(targetKey).filter((lease) => lease.generation === undefined);
      if (staged.length) leasesByTarget.set(targetKey, staged);
      else leasesByTarget.delete(targetKey);
    }
    revokeUnreferencedTokens();
  };

  const remember = (
    context: HarnessContext,
    harnessId: string,
    lifetime: HarnessCapabilityTargetLifetime,
    cleanup?: (context: HarnessContext, keepRevisions: readonly string[]) => void,
  ): void => {
    const entry = { context, harnessId, lifetime, ...(cleanup ? { cleanup } : {}) };
    if (lifetime === "physical-runtime") {
      const durable = { ...context };
      delete durable.sessionId;
      remembered.set(`runtime:${context.spaceId}:${context.projectId}:${context.cwd}:${harnessId}`, { ...entry, context: durable });
      return;
    }
    if (context.sessionId) {
      remembered.set(`session:${context.spaceId}:${context.sessionId}:${harnessId}`, entry);
      return;
    }
    remembered.set(`sessionless:${context.spaceId}:${context.projectId}:${context.cwd}:${harnessId}`, entry);
  };

  const replaceRecords = (
    target: HarnessProvisioningTarget,
    desiredRevision: string,
    next: HarnessCapabilityRecord[],
    durable: boolean,
  ): HarnessCapabilityRecord[] => {
    const previousRow = statuses.find((row) => provisioningTargetKey(row.target) === provisioningTargetKey(target))
      ?? statuses.find((row) => sameLogicalTarget(row.target, target));
    const storedTarget = target.authorityId || target.generation !== undefined ? target : previousRow?.target ?? target;
    const previousRecords = previousRow?.records.map(honestRecord);
    const records = promoteRestartIfLive(
      previousRecords,
      mergePendingRevision(previousRecords, next),
      storedTarget.generation !== undefined,
    ).map(honestRecord).map(stagePendingRecord);
    statuses = [
      ...statuses.filter((row) => row !== previousRow && !sameLogicalTarget(row.target, storedTarget)
        && provisioningTargetKey(row.target) !== provisioningTargetKey(storedTarget)),
      { target: storedTarget, desiredRevision, records, durable },
    ];
    persist();
    return records;
  };

  type ToolDescriptor = Extract<AgentCapabilityDescriptor, { kind: "tool" }>;
  const sortDescriptors = <T extends AgentCapabilityDescriptor>(descriptors: T[]): T[] =>
    descriptors.sort((a, b) => rankId(a.id).localeCompare(rankId(b.id)) || a.id.localeCompare(b.id));
  /** A runtime several chats share delivers one text to all of them, so a
   *  worker there gets what every chat gets. */
  const isWorker = async (context: HarnessContext, harnessId?: string): Promise<boolean> => {
    if (!context.sessionId || !await opts.delegatedWorker?.(context.sessionId)) return false;
    const provider = opts.harnesses.providers().find((item) => item.descriptor.id === harnessId);
    try {
      return (await provider?.provisioner?.support(context))?.targetLifetime !== "physical-runtime";
    } catch {
      return true;
    }
  };
  const sourceScope = async (context: HarnessContext, harnessId?: string): Promise<ContextSourceScope> => ({
    spaceId: context.spaceId,
    projectId: context.projectId,
    ...(harnessId ? { harnessId } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    ...(await isWorker(context, harnessId) ? { worker: true as const } : {}),
  });
  /** The account connectors this target starts without, by the harness's own
   *  name for them. */
  const missingConnectors = (scope: ContextSourceScope): string | undefined => {
    if (!scope.worker || opts.contextSources?.accountConnectors(scope) !== false) return undefined;
    return opts.harnesses.providers().find((item) => item.descriptor.id === scope.harnessId)?.descriptor.accountConnectors;
  };
  const audienceOf = (scope: ContextSourceScope): BehaviorAudience => {
    const connectors = missingConnectors(scope);
    return { spaceId: scope.spaceId, ...(scope.worker ? { worker: true } : {}), ...(connectors ? { missingConnectors: connectors } : {}) };
  };
  /** Which behavior sections a target keeps; undefined while nothing filters
   *  it, so the unfiltered path stays exactly the global text. */
  const keepSection = (scope: ContextSourceScope): ((section: BehaviorSection) => boolean) | undefined => {
    const sources = opts.contextSources;
    if (!sources || (!sources.active() && !scope.worker)) return undefined;
    return (section) => sources.section(section, scope) !== "off";
  };
  /** Lazy tools reach the model through one stand-in tool. */
  const withMoreTools = (items: AgentCapabilityDescriptor[], lazy: readonly ToolDescriptor[]): AgentCapabilityDescriptor[] => {
    if (!lazy.length) return items;
    const standIn = moreToolsDescriptor(lazy);
    return sortDescriptors([...items, { ...standIn, revision: semanticCapabilityRevision(standIn) }]);
  };

  /** A prompt-delivered skill without a folder is read through one stand-in tool. */
  const withReadSkill = (items: AgentCapabilityDescriptor[]): AgentCapabilityDescriptor[] => {
    const tool = readSkillDescriptor();
    return sortDescriptors([...items, { ...tool, revision: semanticCapabilityRevision(tool) }]);
  };
  const promptSkills = (plan: ReturnType<typeof planHarnessCapabilities>["items"]): GrantedSkill[] =>
    plan.flatMap((item) => item.mode === "prompt" && item.capability.kind === "skill" && !item.capability.bundleDir
      ? [{ name: item.capability.name, title: item.capability.title, instructions: item.capability.instructions }]
      : []);

  /** One target's capability set. `all` is before the context-source policy
   *  (what a report sizes); `items` is what the policy keeps in the prompt;
   *  `lazy` are the agent tools it keeps callable but unlisted. */
  const desiredParts = async (
    context: HarnessContext,
    mcpSnapshot?: McpProjectionState,
    harnessId?: string,
  ): Promise<{ all: AgentCapabilityDescriptor[]; items: AgentCapabilityDescriptor[]; lazy: ToolDescriptor[] }> => {
    const descriptors: AgentCapabilityDescriptor[] = [];
    const scope = await sourceScope(context, harnessId);
    const text = await opts.behavior.effectiveText(keepSection(scope), audienceOf(scope));
    descriptors.push({
      id: instructionId,
      kind: "instruction",
      owner: "polyth",
      scope: "deployment",
      revision: capabilityRevision(text),
      title: "Global behavior",
      text,
    });
    if (context.space) {
      const projection = mcpSnapshot ?? opts.mcp.projection(context.space, projectScopeId(context));
      for (const server of projection.servers) {
        const descriptor: Extract<AgentCapabilityDescriptor, { kind: "mcp-server" }> = {
          id: mcpId(server.id),
          kind: "mcp-server",
          owner: "polyth",
          // A person's server exists only in a snapshot taken for their own
          // private chat; `session` scope also keeps any project-wide
          // runtime (narrower than its config scope) from carrying it.
          scope: server.ownerUserId ? "session" : server.projectId ? "project" : "space",
          spaceId: context.spaceId,
          ...(server.projectId ? { projectId: server.projectId } : {}),
          revision: String(server.revision),
          name: server.name,
          enabled: server.enabled,
          transport: server.transport,
          ...(server.raw ? { raw: server.raw as JsonObject } : {}),
        };
        descriptors.push({ ...descriptor, revision: semanticCapabilityRevision(descriptor) });
      }
      for (const tomb of projection.tombstones) {
        const descriptor: Extract<AgentCapabilityDescriptor, { kind: "mcp-server" }> = {
          id: `polyth.mcp.retired.${tomb.name}`,
          kind: "mcp-server",
          owner: "polyth",
          scope: tomb.projectId ? "project" : "space",
          spaceId: context.spaceId,
          ...(tomb.projectId ? { projectId: tomb.projectId } : {}),
          revision: `retired:${tomb.revision}`,
          name: tomb.name,
          enabled: false,
          transport: RETIRED_TRANSPORT,
        };
        descriptors.push({ ...descriptor, revision: semanticCapabilityRevision(descriptor) });
      }
    }
    descriptors.push(...opts.contributions.resolve(context).filter((descriptor) =>
      descriptor.owner === "polyth" || opts.contributionAllowed?.(descriptor.owner, context) !== false));
    const all = sortDescriptors(descriptors);
    const sources = opts.contextSources;
    if (!sources || (!sources.active() && !scope.worker)) return { all, items: all, lazy: [] };
    const items: AgentCapabilityDescriptor[] = [];
    const lazy: ToolDescriptor[] = [];
    for (const descriptor of all) {
      // The behavior text is filtered section by section above.
      const state = descriptor.id === instructionId ? "on" : sources.capability(descriptor, scope);
      if (state === "on") items.push(descriptor);
      else if (state === "lazy" && descriptor.kind === "tool") lazy.push(descriptor);
    }
    return { all, items, lazy };
  };

  const desired = async (
    context: HarnessContext,
    mcpSnapshot?: McpProjectionState,
    harnessId?: string,
  ): Promise<AgentCapabilityDescriptor[]> => {
    const parts = await desiredParts(context, mcpSnapshot, harnessId);
    return withMoreTools(parts.items, parts.lazy);
  };

  const unsupportedResult = (items: AgentCapabilityDescriptor[], reason: string): HarnessCapabilityRecord[] =>
    items.map((capability) => ({
      capabilityId: capability.id,
      kind: capability.kind,
      owner: capability.owner,
      desiredRevision: capability.revision,
      mode: "unsupported" as const,
      status: "unsupported" as const,
      mutability: "immutable" as const,
      reason,
    }));

  const failedResult = (
    items: Array<{ capability: AgentCapabilityDescriptor; mode: HarnessCapabilityRecord["mode"]; mutability: HarnessCapabilityRecord["mutability"] }>,
    reason: string,
  ): HarnessCapabilityRecord[] => items.map((item) => ({
    capabilityId: item.capability.id,
    kind: item.capability.kind,
    owner: item.capability.owner,
    desiredRevision: item.capability.revision,
    mode: item.mode,
    status: item.mode === "unsupported" ? "unsupported" as const : "failed" as const,
    mutability: item.mutability,
    reason: item.mode === "unsupported" ? "Harness does not support this capability" : reason,
  }));

  const revokeTools = (targetKey: string) => {
    for (const lease of leasesFor(targetKey)) {
      if (!lease.toolToken || lease.generation !== undefined || lease.captured) continue;
      opts.tools?.revoke(lease.toolToken);
      activeTokens.delete(lease.toolToken);
      dropGrantFiles(lease.toolToken);
      delete lease.toolToken;
    }
    revokeUnreferencedTokens();
  };

  const runReconcile = async (provider: HarnessProvider, context: HarnessContext): Promise<HarnessCapabilityStatusDto> => {
    let lifetime: HarnessCapabilityTargetLifetime = "session";
    let target = targetOf(context, provider.descriptor.id, lifetime);
    let items: AgentCapabilityDescriptor[] = [];
    let lazyTools: ToolDescriptor[] = [];
    let planned: ReturnType<typeof planHarnessCapabilities>["items"] = [];
    try {
      const support = provider.provisioner ? await provider.provisioner.support(context) : undefined;
      lifetime = support?.targetLifetime ?? "session";
      remember(context, provider.descriptor.id, lifetime, provider.provisioner?.release
        ? (ctx, keepRevisions) => provider.provisioner!.release!(ctx, { keepRevisions }) : undefined);
      target = targetOf(context, provider.descriptor.id, lifetime);
      const durable = isDurableApplicationState(lifetime, context);
      const applyContext = lifetime === "physical-runtime" ? { ...context, sessionId: undefined } : context;
      // Personal MCP servers (§14.6) attach only to a runtime serving exactly
      // one chat, and only while that chat is private to their owner: native
      // MCP tools live in the process and cannot be gated per turn. A runtime
      // shared by several chats (OpenCode's physical runtime) gets none.
      const mcpSnapshot = applyContext.space
        ? opts.mcp.projection(
          applyContext.space,
          projectScopeId(applyContext),
          lifetime === "session" ? applyContext.sessionId : undefined,
        )
        : undefined;
      const parts = await desiredParts(applyContext, mcpSnapshot, provider.descriptor.id);
      lazyTools = parts.lazy.filter((item) => targetsHarness(item, provider.descriptor));
      items = withMoreTools(parts.items.filter((item) => targetsHarness(item, provider.descriptor)), lazyTools);
      // Only a prompt-mode skill needs the reader; native modes never get it.
      if (provider.provisioner && support?.kinds.skill?.modes.includes("prompt")
        && promptSkills(planHarnessCapabilities(provider.descriptor.id, items, support, applyContext).items).length) {
        items = withReadSkill(items);
      }
      const desiredRevision = desiredBundleRevision(items);
      if (!provider.provisioner || !support) {
        const next = unsupportedResult(items, "Harness has no capability provisioner");
        replaceRecords(target, desiredRevision, next, durable);
        return { harnessId: provider.descriptor.id, desiredRevision, records: next.map(sanitize), target };
      }
      const plan = planHarnessCapabilities(provider.descriptor.id, items, support, applyContext);
      const grantedSkills = promptSkills(plan.items);
      planned = plan.items;
      // Remembered before apply, which can stage the config a launch reads.
      // Never cleared here: a reconcile does not reload a running process.
      const personalIds = new Set(mcpSnapshot?.servers.filter((server) => server.ownerUserId).map((server) => mcpId(server.id)));
      if (applyContext.sessionId && personalIds.size && plan.items.some((item) =>
        item.capability.kind === "mcp-server" && item.mode !== "unsupported" && personalIds.has(item.capability.id))) {
        personalMcpSessions.add(`${applyContext.spaceId}:${applyContext.sessionId}`);
      }
      const targetKey = logicalTargetKey(applyContext, provider.descriptor.id, lifetime);
      upsertStagedLease(targetKey, desiredRevision);
      let toolEnv: Record<string, string> = {};
      const mcpSupport = support.kinds["mcp-server"];
      const toolItems = plan.items.filter((item) => item.capability.kind === "tool" && item.mode === "mcp");
      if (!toolItems.length) revokeTools(targetKey);
      if (toolItems.length && mcpSupport && (!context.remote || mcpSupport.remote === true) && opts.tools && opts.toolsEndpoint) {
        const tools = toolItems.map((item) => item.capability)
          .filter((item): item is Extract<AgentCapabilityDescriptor, { kind: "tool" }> => item.kind === "tool");
        // Lazy tools are callable only where their stand-in was delivered.
        const granted = tools.some((tool) => tool.id === MORE_TOOLS_ID) ? lazyTools : [];
        const readsSkills = tools.some((tool) => tool.id === READ_SKILL_ID);
        const skillItems = readsSkills
          ? plan.items.flatMap((item) => item.mode === "prompt" && item.capability.kind === "skill" && !item.capability.bundleDir ? [item.capability] : [])
          : [];
        const revision = desiredBundleRevision([...tools, ...granted, ...skillItems]);
        const stagedLease = upsertStagedLease(targetKey, desiredRevision);
        let token = stagedLease.toolToken;
        const existing = token ? activeTokens.get(token) : undefined;
        if (!token || existing?.revision !== revision) {
          const toolScope = mcpSupport.configScope === "session"
            ? "session" : mcpSupport.configScope === "deployment" ? "deployment" : "project";
          token = opts.tools.mint({
            spaceId: context.spaceId,
            projectId: context.projectId,
            cwd: context.cwd,
            harnessId: provider.descriptor.id,
            ...(toolScope === "session" && applyContext.sessionId ? { sessionId: applyContext.sessionId } : {}),
            tools,
            ...(granted.length ? { lazyTools: granted } : {}),
            ...(readsSkills && grantedSkills.length ? { skills: grantedSkills } : {}),
          }).token;
          stagedLease.toolToken = token;
          activeTokens.set(token, { revision, targetKey });
          revokeUnreferencedTokens();
        }
        const endpoint = opts.toolsEndpoint();
        // A remote leg cannot start the local bridge; a local harness may ask
        // for the loopback endpoint itself (see agentToolsTransport).
        const overHttp = Boolean(context.remote) || support.kinds.tool?.agentToolsTransport === "http";
        const stdio = overHttp ? undefined : opts.tools.stdioCommand(endpoint, token);
        const remoteUrl = overHttp ? new URL(endpoint) : undefined;
        if (remoteUrl) {
          remoteUrl.pathname = AGENT_TOOLS_MCP_PATH;
          remoteUrl.search = "";
          remoteUrl.hash = "";
        }
        toolEnv = overHttp
          ? { Authorization: `Bearer ${token}` }
          : stdio!.env;
        const grantFile = lifetime === "session" && applyContext.sessionId && !context.remote
          ? grantFileFor(applyContext.spaceId, applyContext.sessionId, provider.descriptor.id)
          : undefined;
        if (grantFile && ensureLaunchers()) writeGrantFile(grantFile, endpoint, token);
        const mcpMode = mcpSupport.modes.find((mode) => mode !== "unsupported") ?? "unsupported";
        plan.items.push({
          capability: {
            id: "polyth.agent-tools",
            kind: "mcp-server",
            owner: "polyth",
            scope: mcpSupport.configScope === "session"
              ? (applyContext.sessionId ? "session" : "project")
              : mcpSupport.configScope === "deployment" ? "deployment" : "project",
            revision,
            name: AGENT_TOOLS_MCP_NAME,
            enabled: true,
            transport: remoteUrl
              ? { kind: "http", url: remoteUrl.toString(), headersSecretRefs: Object.keys(toolEnv) }
              : { kind: "stdio", command: stdio!.command, args: stdio!.args, envKeys: Object.keys(stdio!.env) },
          },
          mode: mcpMode,
          mutability: mcpSupport.mutability,
        });
        planned = plan.items;
      }
      plan.keepRevisions = keepRevisionsFor(targetKey);
      const canonicalIds = new Set(mcpSnapshot?.servers.map((server) => mcpId(server.id)) ?? []);
      const secrets: CapabilitySecretResolver = {
        mcpSecrets(serverId) {
          if (serverId === "polyth.agent-tools") return { ...toolEnv };
          if (!mcpSnapshot || !canonicalIds.has(serverId)) return {};
          return mcpSnapshot.secretsFor(serverId.slice("polyth.mcp.".length));
        },
      };
      const result = await provider.provisioner.apply(applyContext, plan, secrets);
      const records = replaceRecords(target, desiredRevision, result.records, durable);
      const storedTarget = statuses.find((row) =>
        provisioningTargetKey(row.target) === provisioningTargetKey(target) || sameLogicalTarget(row.target, target))?.target ?? target;
      if (
        lifetime === "physical-runtime"
        && records.some((row) => row.status === "pending-restart")
        && storedTarget.generation !== undefined
      ) {
        if (opts.onCapabilityRestartRequired) {
          opts.onCapabilityRestartRequired({ context: applyContext, harnessId: provider.descriptor.id, desiredRevision });
        } else {
          opts.onOpenCodeCapabilityRestart?.(applyContext, desiredRevision);
        }
      }
      return { harnessId: provider.descriptor.id, desiredRevision, records, target: storedTarget };
    } catch (error) {
      remember(context, provider.descriptor.id, lifetime, provider.provisioner?.release
        ? (ctx, keepRevisions) => provider.provisioner!.release!(ctx, { keepRevisions }) : undefined);
      target = targetOf(context, provider.descriptor.id, lifetime);
      if (!items.length) {
        try { items = (await desired(context, undefined, provider.descriptor.id)).filter((item) => targetsHarness(item, provider.descriptor)); } catch { items = []; }
      }
      const desiredRevision = desiredBundleRevision(items);
      const reason = sanitize({
        capabilityId: instructionId,
        kind: "instruction",
        owner: "polyth",
        desiredRevision: desiredRevision || "unknown",
        mode: "unsupported",
        status: "failed",
        mutability: "immutable",
        reason: (error as Error).message,
      }).reason ?? "Harness capability probe failed";
      const next = planned.length ? failedResult(planned, reason)
        : unsupportedResult(items, reason.length ? reason : "Harness capability probe failed");
      if (!planned.length && next.length === 0) {
        next.push({
          capabilityId: instructionId,
          kind: "instruction",
          owner: "polyth",
          desiredRevision: desiredRevision || "unknown",
          mode: "unsupported",
          status: "failed",
          mutability: "immutable",
          reason,
        });
      }
      replaceRecords(target, desiredRevision, next, isDurableApplicationState(lifetime, context));
      return { harnessId: provider.descriptor.id, desiredRevision, records: next.map(sanitize), target };
    }
  };

  const reconcile = async (provider: HarnessProvider, context: HarnessContext): Promise<HarnessCapabilityStatusDto> => {
    let lifetime: HarnessCapabilityTargetLifetime = "session";
    try {
      const support = provider.provisioner ? await provider.provisioner.support(context) : undefined;
      lifetime = support?.targetLifetime ?? "session";
    } catch {
      lifetime = "session";
    }
    const key = logicalTargetKey(context, provider.descriptor.id, lifetime);
    const existing = reconcileSlots.get(key);
    if (existing) {
      existing.dirty = true;
      return existing.promise;
    }
    const slot: { dirty: boolean; promise: Promise<HarnessCapabilityStatusDto> } = {
      dirty: false,
      promise: Promise.resolve(undefined as unknown as HarnessCapabilityStatusDto),
    };
    slot.promise = (async () => {
      try {
        let result: HarnessCapabilityStatusDto;
        for (;;) {
          slot.dirty = false;
          result = await runReconcile(provider, context);
          if (slot.dirty) continue;
          if (reconcileSlots.get(key) === slot) reconcileSlots.delete(key);
          if (!slot.dirty) return result;
          reconcileSlots.set(key, slot);
        }
      } finally {
        if (reconcileSlots.get(key) === slot) reconcileSlots.delete(key);
      }
    })();
    reconcileSlots.set(key, slot);
    return slot.promise;
  };

  const acknowledge = (receipt: HarnessCapabilityApplicationReceipt): void => {
    if (!receipt.target.spaceId || !receipt.target.harnessId) return;
    const exact = statuses.find((item) => provisioningTargetKey(item.target) === provisioningTargetKey(receipt.target));
    const logical = statuses.find((item) => sameLogicalTarget(item.target, receipt.target));
    const row = exact ?? logical;
    if (!row) return;
    if (row.target.spaceId !== receipt.target.spaceId || row.target.harnessId !== receipt.target.harnessId) return;
    if (row.target.projectId !== receipt.target.projectId || row.target.cwd !== receipt.target.cwd) return;
    const lifetime = row.target.sessionId ? "session" : "physical-runtime";
    const targetKey = logicalTargetKey({
      spaceId: row.target.spaceId,
      projectId: row.target.projectId,
      cwd: row.target.cwd,
      ...(row.target.sessionId ? { sessionId: row.target.sessionId } : {}),
    }, row.target.harnessId, lifetime);
    const storedGen = row.target.generation;
    const receiptGen = receipt.target.generation;
    const storedAuth = row.target.authorityId;
    const receiptAuth = receipt.target.authorityId;
    if (receiptAuth && retiredAuthorities.get(targetKey)?.has(receiptAuth)) return;
    if (storedAuth && receiptAuth && storedAuth === receiptAuth) {
      if (storedGen !== undefined && (receiptGen === undefined || receiptGen < storedGen)) return;
    } else if (storedAuth && receiptAuth && storedAuth !== receiptAuth) {
      if (receiptGen === undefined) return;
    } else if (storedGen !== undefined && (receiptGen === undefined || receiptGen < storedGen)) return;
    const matchesCurrentBundle = !receipt.desiredRevision || receipt.desiredRevision === row.desiredRevision;
    const ids = new Set(receipt.capabilityIds);
    const generationChanged = receipt.outcome !== "failed"
      && receiptGen !== undefined
      && (storedGen === undefined || receiptGen !== storedGen || (receiptAuth !== undefined && receiptAuth !== storedAuth));
    const resetForGeneration = (record: HarnessCapabilityRecord): HarnessCapabilityRecord => {
      if (!generationChanged || record.capabilityId.startsWith("polyth.mcp.retired.")) return record;
      if (record.status === "pending-restart") {
        const { evidence: _evidence, ...withoutEvidence } = record;
        return stagePendingRecord(withoutEvidence);
      }
      if (record.status !== "applied" && record.status !== "unverifiable") return record;
      const { evidence: _evidence, ...withoutEvidence } = record;
      return stagePendingRecord({
        ...withoutEvidence,
        status: "pending",
        reason: "Awaiting evidence from the current runtime generation",
      });
    };
    const receiptEvidence = receipt.evidence && evidenceStage(receipt.evidence.stage)
      && typeof receipt.evidence.source === "string" && receipt.evidence.source.trim().length > 0
      ? {
        stage: receipt.evidence.stage,
        source: redactSecrets(receipt.evidence.source.trim().replace(/Bearer\s+\S+/gi, "Bearer [redacted]")).slice(0, 280),
      }
      : undefined;
    const outcomeFor = (record: HarnessCapabilityRecord): HarnessCapabilityApplicationReceipt["outcome"] => {
      if (receipt.outcome !== "applied") return receipt.outcome;
      // Prompt delivery only proves that text was staged. Native MCP/skill
      // admission needs an explicit observation before it can be green.
      if (promptEvidenceRequired(record)) return "unverifiable";
      if (positiveEvidenceRequired(record) && !sufficientEvidence(record, receiptEvidence)) return "unverifiable";
      return "applied";
    };
    const reasonFor = (record: HarnessCapabilityRecord, outcome: HarnessCapabilityApplicationReceipt["outcome"]): string | undefined => {
      if (receipt.reason) return receipt.reason;
      if (outcome !== "unverifiable" || receipt.outcome !== "applied") return record.reason;
      if (promptEvidenceRequired(record)) return "Prompt projection was staged; native model consumption is not observable";
      if (positiveEvidenceRequired(record)) return "Capability application lacks sufficient authoritative evidence";
      return record.reason;
    };
    const settleNegativeAdmission = (records: HarnessCapabilityRecord[]): HarnessCapabilityRecord[] => {
      const retiredIds = new Set(records
        .filter((record) => record.capabilityId.startsWith("polyth.mcp.retired."))
        .map((record) => record.capabilityId.slice("polyth.mcp.retired.".length)));
      return records.flatMap((record) => {
        if (record.capabilityId.startsWith("polyth.mcp.retired.")) {
          return [sanitize({
            ...record,
            status: receipt.outcome,
            appliedRevision: record.desiredRevision,
            reason: record.reason ?? "Retired from Polyth desired state",
          })];
        }
        if (
          record.status === "pending-restart"
          && record.capabilityId.startsWith("polyth.mcp.")
          && retiredIds.has(record.capabilityId.slice("polyth.mcp.".length))
        ) return [];
        if (
          record.status === "pending-restart"
          && restartSensitive(record)
          && record.reason === PENDING_RESTART_REMOVAL_REASON
        ) return [];
        return [record];
      });
    };
    if (receipt.outcome !== "failed") {
      if (!matchesCurrentBundle && generationChanged) row.records = row.records.map(resetForGeneration);
      bindLeaseGeneration(targetKey, receipt.desiredRevision || row.desiredRevision, receiptAuth, receiptGen, row.desiredRevision);
      if (storedAuth && receiptAuth && storedAuth !== receiptAuth) retireAuthority(targetKey, storedAuth);
      row.target = {
        ...row.target,
        ...receipt.target,
        spaceId: row.target.spaceId,
        projectId: row.target.projectId,
        cwd: row.target.cwd,
        harnessId: row.target.harnessId,
        ...(row.target.sessionId && !receipt.target.sessionId ? { sessionId: row.target.sessionId } : {}),
      };
      if (receipt.desiredRevision) {
        const settled = {
          spaceId: row.target.spaceId,
          projectId: row.target.projectId,
          cwd: row.target.cwd,
          harnessId: row.target.harnessId,
          desiredRevision: receipt.desiredRevision,
        };
        if (opts.onCapabilityRevisionSettled) {
          opts.onCapabilityRevisionSettled(settled);
        } else if (lifetime === "physical-runtime") {
          const { harnessId: _harnessId, ...legacy } = settled;
          opts.onOpenCodeCapabilitySettled?.(legacy);
        }
      }
    }
    if (receipt.outcome !== "failed" && !matchesCurrentBundle) {
      persist();
      return;
    }
    if (receipt.outcome !== "failed" && ids.size === 0) {
      if (matchesCurrentBundle) row.records = settleNegativeAdmission(row.records);
      if (generationChanged) row.records = row.records.map(resetForGeneration);
      persist();
      return;
    }
    const materializedKey = provisioningTargetKey(row.target);
    statuses = statuses.filter((item) => item === row || provisioningTargetKey(item.target) !== materializedKey);
    if (receipt.outcome !== "failed" && matchesCurrentBundle) row.records = settleNegativeAdmission(row.records);
    row.records = row.records.flatMap((record) => {
      if (ids.size && !ids.has(record.capabilityId)) {
        return [resetForGeneration(record)];
      }
      if (record.status === "unsupported" || record.status === "failed") return [record];
      if (receipt.outcome === "failed") {
        if (!matchesCurrentBundle) return [record];
        const { evidence: _evidence, ...withoutEvidence } = record;
        return [sanitize({ ...withoutEvidence, status: "failed", reason: receipt.reason ?? record.reason })];
      }
      const outcome = outcomeFor(record);
      const { evidence: _previousEvidence, ...withoutEvidence } = record;
      return [sanitize({
        ...withoutEvidence,
        status: outcome,
        appliedRevision: record.desiredRevision,
        reason: reasonFor(record, outcome),
        ...(receiptEvidence ? { evidence: receiptEvidence } : {}),
      })];
    });
    persist();
  };

  const disposeReceiptSink = setCapabilityReceiptSink(acknowledge);
  const disposeLaunchSink = setCapabilityLaunchSink((event) => {
    if (event.outcome === "failed") releaseLaunch({ ...event.target, desiredRevision: event.desiredRevision });
    else captureLaunch({ ...event.target, desiredRevision: event.desiredRevision });
  });

  const matchesSessionRelease = (
    row: { spaceId: string; projectId: string; cwd: string; sessionId?: string; harnessId?: string },
    context: HarnessContext,
    harnessId?: string,
  ): boolean => {
    if (harnessId && row.harnessId && row.harnessId !== harnessId) return false;
    return Boolean(context.sessionId && row.spaceId === context.spaceId && row.sessionId === context.sessionId);
  };

  const matchesPhysicalRelease = (
    row: { spaceId: string; projectId: string; cwd: string; sessionId?: string; harnessId?: string },
    context: HarnessContext,
    harnessId?: string,
  ): boolean => {
    if (harnessId && row.harnessId && row.harnessId !== harnessId) return false;
    return row.spaceId === context.spaceId && row.projectId === context.projectId && row.cwd === context.cwd && !row.sessionId;
  };

  const release = (context: HarnessContext, harnessId?: string): void => {
    const sessionRelease = Boolean(context.sessionId);
    if (context.sessionId) personalMcpSessions.delete(`${context.spaceId}:${context.sessionId}`);
    const dropped: Array<{
      harnessId: string;
      lifetime: HarnessCapabilityTargetLifetime;
      cleanup?: (context: HarnessContext, keepRevisions: readonly string[]) => void;
    }> = [];
    for (const [key, entry] of [...remembered.entries()]) {
      if (harnessId && entry.harnessId !== harnessId) continue;
      if (sessionRelease) {
        if (entry.lifetime === "physical-runtime") continue;
        if (!matchesSessionRelease({ ...entry.context, harnessId: entry.harnessId }, context, harnessId)) continue;
      } else if (!matchesPhysicalRelease({ ...entry.context, harnessId: entry.harnessId }, context, harnessId)) continue;
      dropped.push({ harnessId: entry.harnessId, lifetime: entry.lifetime, cleanup: entry.cleanup });
      remembered.delete(key);
    }
    const providersById = new Map(opts.harnesses.providers().map((provider) => [provider.descriptor.id, provider]));
    for (const droppedEntry of dropped) {
      const releaseContext = droppedEntry.lifetime === "physical-runtime" ? { ...context, sessionId: undefined } : context;
      const targetKey = logicalTargetKey(releaseContext, droppedEntry.harnessId, droppedEntry.lifetime);
      releaseLeases(targetKey);
      const keepRevisions = keepRevisionsFor(targetKey);
      try {
        if (droppedEntry.cleanup) droppedEntry.cleanup(releaseContext, keepRevisions);
        else providersById.get(droppedEntry.harnessId)?.provisioner?.release?.(releaseContext, { keepRevisions });
      } catch {
        // Overlay cleanup must not fail session delete.
      }
    }
    statuses = statuses.filter((row) => {
      if (harnessId && row.target.harnessId !== harnessId) return true;
      const lifetime = dropped.find((item) => item.harnessId === row.target.harnessId)?.lifetime
        ?? (row.target.sessionId ? "session" : "physical-runtime");
      if (sessionRelease) {
        if (lifetime === "physical-runtime") return true;
        return !(row.target.spaceId === context.spaceId && row.target.sessionId === context.sessionId);
      }
      return !matchesPhysicalRelease(row.target, context, harnessId);
    });
    persist();
  };

  const instructionState = async (context: HarnessContext, harnessId?: string): Promise<InstructionProvisionState> => {
    const scope = await sourceScope(context, harnessId);
    const keep = keepSection(scope);
    const text = await opts.behavior.effectiveText(keep, audienceOf(scope));
    const desiredRevision = capabilityRevision(text);
    // Only a text that differs (shortened by the policy, or stating this
    // Space's own silence limit) gets its own identity; the global one is the
    // behavior service's.
    const effective = text !== await opts.behavior.effectiveText()
      ? (() => {
        const digest = createDigest("sha256").update(text, "utf8").digest("hex");
        return { revision: digest.slice(0, 12), digest };
      })()
      : undefined;
    const rows = statuses.filter((row) => {
      if (row.target.spaceId !== context.spaceId || row.target.projectId !== context.projectId) return false;
      if (harnessId && row.target.harnessId !== harnessId) return false;
      const lifetime = [...remembered.values()].find((entry) => entry.harnessId === row.target.harnessId)?.lifetime
        ?? (row.target.sessionId ? "session" : "physical-runtime");
      if (lifetime === "physical-runtime") return !row.target.sessionId && row.target.cwd === context.cwd;
      if (context.sessionId) return row.target.sessionId === context.sessionId;
      return !row.target.sessionId;
    });
    const records = rows[0]?.records ?? [];
    const record = records.find((row) => row.capabilityId === instructionId);
    const live = record
      && (record.status === "applied" || record.status === "unverifiable")
      && record.appliedRevision === desiredRevision
      && record.desiredRevision === desiredRevision;
    return {
      provisioned: Boolean(live),
      contributions: records.filter((row) =>
        row.kind === "instruction"
        && (row.status === "applied" || row.status === "unverifiable")
        && row.appliedRevision === desiredRevision).map((row) => row.capabilityId),
      ...(live && (record.status === "applied" || record.status === "unverifiable") ? { verification: record.status } : {}),
      ...(effective ? { effective } : {}),
    };
  };

  /** Sizes and policy states of everything Polyth adds for one target. Skills
   *  count as inline only for a harness that carries them in its prompt text. */
  const contextReport = async (context: HarnessContext, harnessId?: string): Promise<ContextSourceReport[]> => {
    const provider = harnessId
      ? opts.harnesses.providers().find((item) => item.descriptor.id === harnessId)
      : undefined;
    const parts = await desiredParts(context, undefined, harnessId);
    let skills: "listed" | "inline" = "listed";
    if (provider?.provisioner) {
      try {
        const mode = (await provider.provisioner.support(context)).kinds.skill?.modes
          .find((item) => item !== "unsupported");
        if (mode === "prompt") skills = "inline";
      } catch {
        // An unreachable harness still gets a report; skills count as listed.
      }
    }
    const states = opts.contextSources;
    const scope = await sourceScope(context, harnessId);
    return contextSourceReport({
      sections: await opts.behavior.sections(audienceOf(scope)),
      descriptors: parts.all.filter((item) =>
        item.id !== instructionId && (!provider || targetsHarness(item, provider.descriptor))),
      scope,
      states: {
        section: (section, scope) => states?.section(section, scope) ?? "on",
        capability: (descriptor, scope) => states?.capability(descriptor, scope) ?? "on",
      },
      skills,
    });
  };

  const reconcileRemembered = async (
    filter: (entry: { context: HarnessContext; harnessId: string }) => boolean,
  ): Promise<HarnessCapabilityStatusDto[]> => {
    const live = new Map(opts.harnesses.providers().map((provider) => [provider.descriptor.id, provider]));
    const out: HarnessCapabilityStatusDto[] = [];
    for (const [key, entry] of [...remembered.entries()]) {
      if (opts.packagesLeaving?.()) return out;
      if (!filter(entry)) continue;
      const provider = live.get(entry.harnessId);
      if (!provider) {
        const releaseContext = entry.lifetime === "physical-runtime" ? { ...entry.context, sessionId: undefined } : entry.context;
        const targetKey = logicalTargetKey(releaseContext, entry.harnessId, entry.lifetime);
        releaseLeases(targetKey);
        try { entry.cleanup?.(releaseContext, keepRevisionsFor(targetKey)); } catch { /* provider is already gone */ }
        remembered.delete(key);
        statuses = statuses.filter((row) => row.target.harnessId !== entry.harnessId
          || row.target.spaceId !== entry.context.spaceId
          || row.target.projectId !== entry.context.projectId
          || row.target.cwd !== entry.context.cwd
          || (row.target.sessionId ?? "") !== (entry.context.sessionId ?? ""));
        continue;
      }
      out.push(await reconcile(provider, entry.context));
    }
    persist();
    return out;
  };

  const status: CapabilityProvisioningController["status"] = (context, harnessId) => {
    return opts.harnesses.providers()
      .filter((provider) => !harnessId || provider.descriptor.id === harnessId)
      .map((provider) => {
        const row = statuses.find((item) => {
          if (item.target.spaceId !== context.spaceId || item.target.harnessId !== provider.descriptor.id
            || item.target.projectId !== context.projectId || item.target.cwd !== context.cwd) return false;
          const lifetime = [...remembered.values()].find((entry) => entry.harnessId === provider.descriptor.id)?.lifetime
            ?? (item.target.sessionId ? "session" : "physical-runtime");
          if (lifetime === "physical-runtime") return !item.target.sessionId;
          if (context.sessionId) return item.target.sessionId === context.sessionId;
          return !item.target.sessionId;
        });
        return {
          harnessId: provider.descriptor.id,
          desiredRevision: row?.desiredRevision ?? "",
          records: (row?.records ?? []).map(honestRecord),
          ...(row?.target ? { target: row.target } : {}),
        };
      });
  };

  return {
    reconcile,
    async reconcileAll(context) {
      const out: HarnessCapabilityStatusDto[] = [];
      for (const provider of opts.harnesses.providers()) out.push(await reconcile(provider, context));
      const seen = new Set(out.map((row) => `${row.harnessId}:${row.target?.spaceId}:${row.target?.projectId}:${row.target?.cwd}:${row.target?.sessionId ?? ""}`));
      const extra = await reconcileRemembered((entry) => {
        if (entry.context.spaceId !== context.spaceId) return false;
        const id = `${entry.harnessId}:${entry.context.spaceId}:${entry.context.projectId}:${entry.context.cwd}:${entry.context.sessionId ?? ""}`;
        return !seen.has(id);
      });
      return [...out, ...extra];
    },
    reconcileSpace(space) {
      return reconcileRemembered((entry) => entry.context.spaceId === space.spaceId);
    },
    reconcileAllActiveTargets() {
      return reconcileRemembered(() => true);
    },
    status,
    async toolReachable(context, harnessId, toolId) {
      const records = status(context, harnessId)[0]?.records ?? [];
      const given = (id: string) => records.some((row) => row.capabilityId === id && row.kind === "tool"
        && (row.status === "applied" || row.status === "unverifiable"));
      if (given(toolId)) return true;
      return given(MORE_TOOLS_ID)
        && (await desiredParts(context, undefined, harnessId)).lazy.some((tool) => tool.id === toolId);
    },
    desired: (context, harnessId) => desired(context, undefined, harnessId),
    contextReport,
    async perChat(context, harnessId) {
      const provider = opts.harnesses.providers().find((item) => item.descriptor.id === harnessId);
      if (!provider?.provisioner) return true;
      try {
        return (await provider.provisioner.support(context)).targetLifetime !== "physical-runtime";
      } catch {
        // An unreachable harness is not known to share; its next launch is per chat.
        return true;
      }
    },
    acknowledge,
    captureLaunch,
    releaseLaunch,
    release,
    personalMcpLoaded: (spaceId, sessionId) => personalMcpSessions.has(`${spaceId}:${sessionId}`),
    forgetPersonalMcp(spaceId, sessionId) {
      personalMcpSessions.delete(`${spaceId}:${sessionId}`);
    },
    instructionState,
    withoutAccountConnectors: async (context, harnessId) =>
      missingConnectors(await sourceScope(context, harnessId)) !== undefined,
    launchEnv(context, harnessId) {
      if (!shellBin || !context.sessionId || context.remote) return undefined;
      const file = grantFileFor(context.spaceId, context.sessionId, harnessId);
      if (!file || !grantFiles.has(file)) return undefined;
      return { env: { [AGENT_TOOLS_GRANT_FILE_ENV]: file }, pathPrepend: [shellBin] };
    },
    dispose() {
      disposeLaunchSink();
      disposeReceiptSink();
      for (const file of [...grantFiles.keys()]) removeGrantFile(file);
    },
  };
}
