import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type {
  MemoryApplicability,
  MemoryApproval,
  MemoryAuthor,
  MemoryCategory,
  MemoryContribution,
  MemoryCreateInput,
  MemoryCrossProjectRecall,
  MemoryCrossProjectScope,
  MemoryEvidence,
  MemoryExport,
  MemoryFreshness,
  MemoryHarvestJobDto,
  MemoryImportMode,
  MemoryImportPreview,
  MemoryLayer,
  MemoryLayerGrant,
  MemoryLifecycle,
  MemoryListItemDto,
  MemoryListPage,
  MemoryMode,
  MemoryPatchInput,
  MemoryPolicyDto,
  MemoryPolicyPatchInput,
  MemoryRecallInput,
  MemoryReceiptDto,
  MemoryRecordDto,
  MemorySourceRef,
  MemoryUpkeepAction,
  MemoryUpkeepReport,
  MemoryUpkeepSettings,
  MemoryUpkeepUsage,
} from "./contracts.ts";
import {
  MEMORY_CROSS_PROJECT_IDS_MAX, MEMORY_UPKEEP_CADENCES, MEMORY_UPKEEP_DEFAULTS, MEMORY_UPKEEP_MAX_MODEL_CALLS, MEMORY_UPKEEP_MODEL_KEYS,
  type MemoryUpkeepPatch,
} from "./contracts.ts";
import { nextScheduledRun, scheduleChanged, validTimeZone } from "./upkeepSchedule.ts";

export type { MemoryApplicability, MemoryApproval, MemoryAuthor, MemoryCategory, MemoryContribution, MemoryCreateInput,
  MemoryCrossProjectRecall, MemoryEvidence, MemoryExport, MemoryFreshness, MemoryHarvestJobDto, MemoryImportMode, MemoryImportPreview, MemoryLayer, MemoryLayerGrant, MemoryLifecycle,
  MemoryListItemDto, MemoryListPage, MemoryMode, MemoryPatchInput, MemoryPolicyDto,
  MemoryPolicyPatchInput, MemoryRecallInput, MemoryReceiptDto, MemoryRecordDto, MemorySourceRef } from "./contracts.ts";

/** Trusted identity minted by the Space gateway. Never construct this from a
 * request body; future route handlers must receive it from rc.space. */
export interface MemoryScope {
  spaceId: string;
  projectId: string;
  principalId: string;
  /** Layers this caller may read and write. Absent = the project layer only,
   * which is everything a store held before layers existed. */
  layers?: readonly MemoryLayerGrant[];
}

/** Upkeep state rows that are not a project's: a person's own notes and the
 * Space's rules. No project id starts with `@`. */
const PERSONAL_UPKEEP_KEY = "@person:";
const UPKEEP_DEFAULTS_KEY = "@defaults";

/** The scope personal upkeep runs in: every note of `userId`'s own layer in
 * this Space, whatever project it is bound to, and nothing else. `userId`
 * must come from the gateway (`rc.space.userId`) or the store's own list. */
export function personalUpkeepScope(spaceId: string, userId: string): MemoryScope {
  return { spaceId, projectId: `${PERSONAL_UPKEEP_KEY}${userId}`, principalId: userId, layers: [{ layer: "person", userId }] };
}

const AGENT_UPKEEP_KEY = "@agent:";

/** The scope an agent's upkeep runs in: its own layer and nothing else.
 * `agentId` must come from the store's own list. */
export function agentUpkeepScope(spaceId: string, agentId: string): MemoryScope {
  return { spaceId, projectId: `${AGENT_UPKEEP_KEY}${agentId}`, principalId: "system", layers: [{ layer: "agent", agentId }] };
}

/** A scope for the Space's upkeep rules; it reaches no notes. */
export function spaceUpkeepScope(spaceId: string, principalId: string): MemoryScope {
  return { spaceId, projectId: UPKEEP_DEFAULTS_KEY, principalId: principalId || "system", layers: [] };
}

/** Trusted write options. Kept out of MemoryCreateInput, which route handlers
 * build from request bodies, so a client can never pick a layer or an author. */
export interface MemoryWriteOptions {
  /** Target layer; must be one of the scope's grants. Absent = project. */
  placement?: MemoryLayerGrant;
  authoredBy?: MemoryAuthor;
  /** The person accepting the record; recorded only when it is created active. */
  approver?: { userId: string };
  /** The agent proposes this personal note for the shared memory. */
  shareProposed?: boolean;
}

interface MemoryForgetInput {
  projectId: string;
  id: string;
  expectedRevision: number;
  sourceKeys?: string[];
}

interface MemoryJobInput {
  jobKey: string;
  spaceId: string;
  projectId: string;
  sessionId: string;
  sourceStartSeq: number;
  sourceEndSeq: number;
  sourceDigest: string;
  policyGeneration: string;
  extractorVersion: string;
  nextAttemptAt?: number;
}

interface MemoryHarvestCursor {
  sessionId: string;
  nextSeq: number;
  policyGeneration: string;
  checkpointDigest?: string;
}

export interface MemoryHarvestRecordInput extends Omit<MemoryCreateInput, "projectId" | "idempotencyKey" | "requestFingerprint"> {
  idempotencyKey: string;
  requestFingerprint: string;
}

interface MemoryUtilityReservation {
  reservationId: string;
  generation: string;
  maxOutputTokens: number;
}

/** A project's or a person's upkeep: what runs, the schedule and last report. */
interface MemoryUpkeepState {
  /** What runs: the Space's rules unless the project has its own. */
  settings: MemoryUpkeepSettings;
  revision: string;
  /** A project only: its rules are its own. */
  ownRules?: boolean;
  /** A person only: their own notes are tidied. */
  included?: boolean;
  trackingSince: number;
  nextRunAt?: number;
  lastRun?: MemoryUpkeepReport;
  /** Who last turned a model pass on: scheduled runs use that person's quick model. */
  modelUser?: string;
}

/** One change an upkeep run asks for, on the revision it planned against. */
interface MemoryUpkeepChangeInput {
  id: string;
  revision: number;
  action: Exclude<MemoryUpkeepAction, "consolidated" | "rewritten" | "restructured">;
  /** For `unflagged`: the freshness to go back to. */
  freshness?: MemoryFreshness;
}

/** A note with how much agents used it, as upkeep plans with it. */
type MemoryUsageRecord = MemoryRecordDto & { uses: number; lastUsedAt?: number };

export interface MemoryStore {
  getPolicy(scope: MemoryScope): MemoryPolicyDto;
  updatePolicy(scope: MemoryScope, input: MemoryPolicyPatchInput): MemoryPolicyDto;
  list(scope: MemoryScope, query?: { lifecycle?: MemoryLifecycle; q?: string; limit?: number; offset?: number }): MemoryListPage;
  /** Agent-facing search with recall's semantics: active records only, any
   * query term may match, ranked like recall, policy exclusions applied.
   * `list` keeps the management page's substring filter over every lifecycle. */
  search(scope: MemoryScope, query: {
    q: string; limit?: number;
    /** Leave a match out before the list is cut, so records the caller already
     * has neither take a place nor count as used. */
    accept?: (record: MemoryRecordDto) => boolean;
    /** After the matches, the newest active records `take` picks, at most
     * `limit` more: they need no word in common with `q`. */
    fill?: { limit: number; take: (record: MemoryRecordDto) => boolean };
  }): MemoryListPage;
  /** `search` over the project layer of several projects of this Space, ranked
   * together. The caller has already checked that the person may open every
   * listed project; a project whose memory is off, or that never enabled it,
   * is skipped and its exclusions apply. */
  searchProjects(scope: MemoryScope, query: { q: string; projectIds: readonly string[]; limit?: number }): { items: MemoryListItemDto[]; total: number; searchedProjectIds: string[] };
  /** `id` is a record id or the short id agents are shown (see `shortId`). */
  get(scope: MemoryScope, id: string): MemoryRecordDto | undefined;
  /** The handle agents see for a record: the start of its id, as long as that
   * names one record among those this scope can reach. */
  shortId(scope: MemoryScope, id: string): string;
  /** In an agent's layer, words its owner made it forget are refused:
   * `denied`, message `forgotten`; so they are in the agent's own `update`. */
  create(scope: MemoryScope, input: MemoryCreateInput, options?: MemoryWriteOptions): MemoryReceiptDto;
  update(scope: MemoryScope, input: MemoryPatchInput, actor?: "user" | "agent" | "system"): MemoryReceiptDto;
  /** `approver` is recorded as `approvedBy` when the record becomes active. */
  review(scope: MemoryScope, id: string, expectedRevision: number, lifecycle: Extract<MemoryLifecycle, "active" | "candidate" | "archived" | "superseded">, approver?: { userId: string }): MemoryReceiptDto;
  restore(scope: MemoryScope, id: string, expectedRevision: number, sourceRevision: number): MemoryReceiptDto;
  /** An agent folding its own records, or bringing them back: `active` to
   * `superseded` or the other way, in its own layer only. Sets no lock, and
   * refuses a record that is locked, pinned or forgotten. */
  standing(scope: MemoryScope, id: string, expectedRevision: number, lifecycle: "active" | "superseded"): MemoryReceiptDto;
  forget(scope: MemoryScope, input: MemoryForgetInput): MemoryReceiptDto;
  clear(scope: MemoryScope, expectedGeneration: string): MemoryReceiptDto;
  recall(scope: MemoryScope, input: MemoryRecallInput): MemoryContribution;
  enqueueHarvest(scope: MemoryScope, input: MemoryJobInput): MemoryHarvestJobDto;
  harvestCursor(scope: MemoryScope, sessionId: string): MemoryHarvestCursor | undefined;
  resetHarvestCursor(scope: MemoryScope, sessionId: string, policyGeneration: string, nextSeq: number): MemoryHarvestCursor;
  claimHarvest(scope: MemoryScope, owner: string, leaseMs?: number, now?: number): MemoryHarvestJobDto | undefined;
  completeHarvest(scope: MemoryScope, jobKey: string, owner: string, receiptId: string, checkpointDigest: string): boolean;
  /** `placement` must be one of the scope's grants. Absent = project. */
  commitHarvest(scope: MemoryScope, jobKey: string, owner: string, policyGeneration: string, records: MemoryHarvestRecordInput[], receiptId: string, checkpointDigest: string, nextSeq: number, placement?: MemoryLayerGrant): { committed: number; duplicates: number };
  skipHarvest(scope: MemoryScope, jobKey: string, owner: string, policyGeneration: string, checkpointDigest: string, nextSeq: number): boolean;
  reserveUtilityCall(scope: MemoryScope, maxOutputTokens: number): MemoryUtilityReservation;
  reconcileUtilityCall(scope: MemoryScope, reservationId: string, outcome: "consumed" | "released"): void;
  failHarvest(scope: MemoryScope, jobKey: string, owner: string, errorCode: string, retryAt?: number, terminalStatus?: "pending" | "failed" | "denied"): boolean;
  exportProject(scope: MemoryScope, options?: { includeCandidates?: boolean; includeArchived?: boolean; includeHistory?: boolean }): MemoryExport;
  importPreview(scope: MemoryScope, input: MemoryExport): MemoryImportPreview;
  importRecords(scope: MemoryScope, input: MemoryExport, mode?: MemoryImportMode): MemoryReceiptDto;
  /** Move a record, with its history, into another granted layer. Used to make
   * an old shared note personal. Publishing never moves: it copies the exact
   * confirmed text, so a personal note's earlier revisions stay personal. */
  moveToLayer(scope: MemoryScope, id: string, expectedRevision: number, target: MemoryLayerGrant): MemoryReceiptDto;
  /** Personal notes the agent offered for the shared memory, newest first. They
   * are ordinary active notes; only the person can share one. */
  shareProposals(scope: MemoryScope): MemoryRecordDto[];
  /** Close an offer: `kept` leaves an ordinary active personal note, `published`
   * archives any personal note because its text now lives in the shared memory. */
  settleShareProposal(scope: MemoryScope, id: string, expectedRevision: number, outcome: "kept" | "published"): MemoryReceiptDto;
  /** Live project-layer records that came from a chat, newest first, for a
   * person to review which of their old notes should become personal. */
  sessionSourcedRecords(scope: MemoryScope, limit?: number): MemoryRecordDto[];
  /** Active shared records of this project, for an invitation notice. */
  sharedRecordCount(scope: MemoryScope): number;
  /** Byte volume of a person's notes in this Space. Never titles or counts. */
  personalBytes(scope: MemoryScope, userId: string): number;
  /** Delete a person's notes in this Space, with their history. */
  purgePerson(scope: MemoryScope, userId: string): number;
  /** Delete an agent's layer in this Space: its records with their words,
   * history, use counts, receipts and upkeep. Returns how many records.
   * Whatever the memory mode says: an erase is not a write. */
  purgeAgent(scope: MemoryScope, agentId: string): number;
  /** Count an agent's use of notes (recall, search, read). Buffered and
   * written a few seconds later; never a new revision. Best effort. */
  noteUse(ids: readonly string[]): void;
  /** Write buffered use counts now. */
  flushUse(): void;
  /** Upkeep state of the scope's project; created on first sight, which is
   * when its usage starts to count. Project layer only. */
  upkeepState(scope: MemoryScope): MemoryUpkeepState;
  /** The live notes upkeep looks after in this scope (a project, or a person's own). */
  upkeepUsage(scope: MemoryScope): MemoryUpkeepUsage;
  /** The Space's upkeep rules: what every project without its own follows,
   * and people's own notes they include. Never a model pass. */
  upkeepDefaults(scope: MemoryScope): { settings: MemoryUpkeepSettings; revision: string };
  /** A schedule change moves the next run of everything that follows the
   * rules, counted from `at`. */
  updateUpkeepDefaults(scope: MemoryScope, expectedRevision: string, patch: Partial<MemoryUpkeepSettings>, at: number): { settings: MemoryUpkeepSettings; revision: string };
  /** People in this Space who have personal upkeep state. */
  personalUpkeepOwners(): string[];
  /** Agents that own records in this Space. */
  agentUpkeepOwners(): string[];
  /** The project an agent last wrote from, whose upkeep rules and memory
   * mode govern its layer; undefined when not known. */
  agentUpkeepProject(agentId: string): string | undefined;
  /** `actor` is remembered as the model's owner while a model pass is on.
   * A project that follows the Space's rules takes only its model passes and
   * `ownRules` from the patch; a person, only `included`. */
  updateUpkeep(scope: MemoryScope, expectedRevision: string, patch: MemoryUpkeepPatch, actor?: string): MemoryUpkeepState;
  scheduleUpkeep(scope: MemoryScope, nextRunAt: number): void;
  finishUpkeep(scope: MemoryScope, report: MemoryUpkeepReport, nextRunAt: number): MemoryUpkeepState;
  /** Live (active and candidate) project-layer notes with their use, newest first. */
  upkeepRecords(scope: MemoryScope, limit?: number): MemoryUsageRecord[];
  /** Notes upkeep marked `needs-review` and nobody changed since, with the
   * freshness each had before. */
  upkeepFlags(scope: MemoryScope): Map<string, MemoryFreshness>;
  /** Apply planned changes; a note whose revision moved, or that a person
   * stands behind, is skipped. Returns what was applied. */
  applyUpkeep(scope: MemoryScope, runId: string, changes: readonly MemoryUpkeepChangeInput[]): Array<{ id: string; action: MemoryUpkeepAction }>;
  /** Rewrite `keeper` with merged text and supersede `retired`, all or nothing. */
  consolidate(scope: MemoryScope, runId: string, keeper: { id: string; revision: number }, content: { title: string; body: string; category?: MemoryCategory; tags?: string[] }, retired: ReadonlyArray<{ id: string; revision: number }>): boolean;
  /** Rewrite one note the model reviewed, on the revision it read; refused
   * for a note a person stands behind. */
  reviseUpkeep(scope: MemoryScope, runId: string, target: { id: string; revision: number }, content: { title: string; body: string; category?: MemoryCategory; tags?: string[] }, action: "rewritten" | "restructured"): boolean;
  /** Put back what a run changed, where nobody changed it since. Each note put
   * back is held: upkeep leaves it alone until someone changes it. */
  undoUpkeep(scope: MemoryScope, runId: string): { reverted: number; kept: number };
  upkeepVerdict(scope: MemoryScope, groupKey: string): string | undefined;
  saveUpkeepVerdict(scope: MemoryScope, groupKey: string, verdict: string): void;
  /** Every verdict key of the project that starts with `prefix`. */
  upkeepVerdictKeys(scope: MemoryScope, prefix: string): Set<string>;
  close(): void;
}

interface MemoryRow {
  n: number;
  /** bm25 score of a ranked row; lower is a better match. */
  score?: number;
  id: string;
  space_id: string;
  project_id: string;
  title: string;
  body: string;
  category: string;
  tags: string;
  aliases: string;
  applicability: string;
  sources: string;
  lifecycle: string;
  evidence: string;
  freshness: string;
  pinned: number;
  user_locked: number;
  revision: number;
  created_at: number;
  updated_at: number;
  layer: string;
  owner_id: string;
  authored_by: string | null;
  approved_by: string | null;
  about: string | null;
  share_proposed_at: number | null;
}

interface PolicyRow {
  space_id: string;
  project_id: string;
  mode: string;
  generation: string;
  settings_revision: number;
  max_records: number;
  max_bytes: number;
  max_tokens: number | null;
  harvesting: string;
  utility_model: string | null;
  utility_allowlist: string;
  utility_status: string;
  utility_max_calls: number;
  utility_used_calls: number;
  utility_reserved_calls: number;
  utility_model_allowed: number;
  consent_required: number;
  block_without_memory: number;
  review_policy: string;
  exclusions: string;
  cross_project: string;
  cross_project_scope: string;
  cross_project_ids: string;
  updated_at: number;
}

interface JobRow {
  job_key: string;
  space_id: string;
  project_id: string;
  session_id: string;
  source_start_seq: number;
  source_end_seq: number;
  source_digest: string;
  policy_generation: string;
  extractor_version: string;
  status: string;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  next_attempt_at: number | null;
  receipt_id: string | null;
  checkpoint_digest: string | null;
  error_code: string | null;
}

const MAX = { title: 160, bodyBytes: 8 * 1024, array: 12, sources: 8, tag: 80, path: 512 } as const;
const MAX_RECALL_RECORDS = 8;
/** Records `search` may add to its matches for a caller that asks for the newest. */
const MAX_FILL_RECORDS = 200;
const MAX_RECALL_BYTES = 6 * 1024;
const categories = new Set<MemoryCategory>(["decision", "convention", "gotcha", "procedure", "observation"]);
const lifecycles = new Set<MemoryLifecycle>(["candidate", "active", "archived", "superseded", "forgotten"]);
const evidence = new Set<MemoryEvidence>(["user-stated", "source-observed", "test-observed", "inferred"]);
const freshness = new Set<MemoryFreshness>(["current", "needs-review", "unknown"]);
const crossProjectValues = new Set<MemoryCrossProjectRecall>(["off", "ask", "allow"]);
const crossProjectScopes = new Set<MemoryCrossProjectScope>(["all", "selected"]);
const MAX_SEARCH_PROJECTS = 200;
const RANKED_ROWS = 64;
const SUBSTRING_SCAN = 5_000;
/** Characters of an id that agents are shown and may pass back. */
const SHORT_ID = 8;

const fail = (message: string, code = "invalid-input"): never => {
  throw Object.assign(new Error(message), { code });
};
const json = <T>(value: T): string => JSON.stringify(value);
const parse = <T>(value: string, fallback: T): T => {
  try { return JSON.parse(value) as T; } catch { return fallback; }
};
const digest = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
const bytes = (value: string): number => Buffer.byteLength(value, "utf8");
const nowDefault = () => Date.now();

const tx = <T>(db: DatabaseSync, work: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { try { db.exec("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
};

const boundedStrings = (value: unknown, field: string, max: number = MAX.array, itemMax: number = MAX.tag): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${field} must be an array of strings`);
  const values = value as unknown[];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string") fail(`${field} must contain strings`);
    const normalized = (item as string).trim().slice(0, itemMax);
    if (normalized && !seen.has(normalized)) { seen.add(normalized); out.push(normalized); }
  }
  if (out.length > max) fail(`${field} exceeds ${max} items`);
  return out;
};
/** A stored JSON string list; anything else reads as empty. */
const storedStrings = (value: string | null | undefined): string[] => {
  const list = parse<unknown>(value ?? "[]", []);
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
};

const applicabilityOf = (value: unknown): MemoryApplicability => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("applicability must be an object");
  const input = value as Record<string, unknown>;
  return {
    ...(input.modules !== undefined ? { modules: boundedStrings(input.modules, "applicability.modules", MAX.array, MAX.path) } : {}),
    ...(input.paths !== undefined ? { paths: boundedStrings(input.paths, "applicability.paths", MAX.array, MAX.path) } : {}),
    ...(input.workingContext !== undefined ? { workingContext: boundedStrings(input.workingContext, "applicability.workingContext", MAX.array, MAX.path) } : {}),
  };
};

const sourcesOf = (value: unknown): MemorySourceRef[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail("sources must be an array");
  const values = value as unknown[];
  if (values.length > MAX.sources) fail(`sources exceeds ${MAX.sources} items`);
  return values.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail("source must be an object");
    const item = entry as Record<string, unknown>;
    const kind = item.kind as MemorySourceRef["kind"];
    if (kind !== "session" && kind !== "document" && kind !== "commit" && kind !== "manual") fail("source kind is invalid");
    if (item.sessionId !== undefined && (typeof item.sessionId !== "string" || !item.sessionId.trim())) fail("source sessionId is invalid");
    for (const key of ["startSeq", "endSeq"] as const) {
      if (item[key] !== undefined && (!Number.isSafeInteger(item[key]) || Number(item[key]) <= 0)) fail(`source ${key} is invalid`);
    }
    return {
      kind,
      ...(typeof item.sessionId === "string" ? { sessionId: item.sessionId.trim().slice(0, MAX.path) } : {}),
      ...(typeof item.document === "string" ? { document: item.document.trim().slice(0, MAX.path) } : {}),
      ...(typeof item.commit === "string" ? { commit: item.commit.trim().slice(0, MAX.path) } : {}),
      ...(item.startSeq !== undefined ? { startSeq: Number(item.startSeq) } : {}),
      ...(item.endSeq !== undefined ? { endSeq: Number(item.endSeq) } : {}),
    };
  });
};

const scopeCheck = (scope: MemoryScope): void => {
  if (!scope || typeof scope !== "object" || !scope.spaceId?.trim() || !scope.projectId?.trim() || !scope.principalId?.trim()) fail("validated Space, project, and principal are required", "forbidden");
};

const MAX_GRANTS = 8;
const PROJECT_GRANT: readonly MemoryLayerGrant[] = Object.freeze([{ layer: "project" } as const]);
const ownerOf = (grant: MemoryLayerGrant): string =>
  grant.layer === "agent" ? grant.agentId : grant.layer === "person" ? grant.userId : "";
/** The project a person grant is bound to; empty for their Space-wide notes. */
const personProject = (grant: MemoryLayerGrant): string =>
  grant.layer === "person" ? grant.projectId ?? "" : "";
const grantKey = (grant: MemoryLayerGrant): string => `${grant.layer}:${ownerOf(grant)}:${personProject(grant)}`;

/** The scope's grants, validated. A malformed grant refuses the whole call
 * rather than silently widening or narrowing what the caller sees. */
const grantsOf = (scope: MemoryScope): readonly MemoryLayerGrant[] => {
  if (scope.layers === undefined) return PROJECT_GRANT;
  if (!Array.isArray(scope.layers) || scope.layers.length > MAX_GRANTS) fail("memory layer grants are invalid", "forbidden");
  const seen = new Map<string, MemoryLayerGrant>();
  for (const grant of scope.layers) {
    const layer = (grant as { layer?: unknown })?.layer;
    if (layer !== "project" && layer !== "space" && layer !== "agent" && layer !== "person") fail("memory layer grant is invalid", "forbidden");
    if (layer === "agent" || layer === "person") {
      const owner = ownerOf(grant);
      if (typeof owner !== "string" || !owner.trim() || owner.length > 128) fail("memory layer grant owner is invalid", "forbidden");
    }
    if (layer === "person") {
      const bound = (grant as { projectId?: unknown }).projectId;
      if (bound !== undefined && (typeof bound !== "string" || !bound.trim() || bound.length > 200)) fail("memory layer grant project is invalid", "forbidden");
    }
    seen.set(grantKey(grant), grant);
  }
  return [...seen.values()];
};

/** Columns a new record gets for its layer. The project layer and a person's
 * notes in one project are bound to a project; the rest are Space-wide. */
const placementOf = (scope: MemoryScope, grant: MemoryLayerGrant): { layer: MemoryLayer; ownerId: string; projectId: string } => ({
  layer: grant.layer, ownerId: ownerOf(grant), projectId: grant.layer === "project" ? scope.projectId : personProject(grant),
});

/** SQL restricting rows to the granted layers. `alias` prefixes columns. */
const layerClause = (scope: MemoryScope, alias = ""): { sql: string; params: string[] } => {
  const grants = grantsOf(scope);
  if (!grants.length) return { sql: "(0)", params: [] };
  const params: string[] = [];
  const parts = grants.map((grant) => {
    if (grant.layer === "project") { params.push(scope.projectId); return `(${alias}layer='project' AND ${alias}project_id=?)`; }
    if (grant.layer === "space") return `(${alias}layer='space')`;
    if (grant.layer === "person") { params.push(ownerOf(grant), personProject(grant)); return `(${alias}layer='person' AND ${alias}owner_id=? AND ${alias}project_id=?)`; }
    params.push(ownerOf(grant)); return `(${alias}layer='${grant.layer}' AND ${alias}owner_id=?)`;
  });
  return { sql: `(${parts.join(" OR ")})`, params };
};

const authorOf = (value: unknown): MemoryAuthor | undefined => {
  if (value === undefined) return undefined;
  const item = value as Record<string, unknown> | null;
  const id = (key: string): string | undefined => {
    const raw = item?.[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || !raw.trim() || raw.length > 128) fail(`authoredBy.${key} is invalid`);
    return (raw as string).trim();
  };
  if (item?.kind === "person") { const userId = id("userId"); if (!userId) fail("authoredBy.userId is required"); return { kind: "person", userId: userId! }; }
  if (item?.kind === "agent") {
    const sessionId = id("sessionId"); const agentId = id("agentId");
    return { kind: "agent", ...(sessionId ? { sessionId } : {}), ...(agentId ? { agentId } : {}) };
  }
  if (item?.kind === "system" && (item.via === "harvest" || item.via === "reflect" || item.via === "import" || item.via === "notebook" || item.via === "upkeep")) return { kind: "system", via: item.via };
  return fail("authoredBy is invalid");
};

const MAX_ABOUT = 80;
/** A name shown beside a note. Data for the model, so it cannot carry markup,
 * line breaks or anything that reads as an instruction. */
const aboutOf = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return fail("about must be text");
  const clean = (value as string).replace(/[^\p{L}\p{M}\p{N} .'\u2019-]/gu, " ").replace(/\s+/g, " ").trim();
  if (clean.length > MAX_ABOUT) return fail(`about exceeds ${MAX_ABOUT} characters`);
  return clean || undefined;
};

const normalizeInput = (input: MemoryCreateInput) => {
  if (!input.projectId?.trim()) fail("projectId is required");
  if (typeof input.title !== "string" || !input.title.trim()) fail("title is required");
  if (input.title.trim().length > MAX.title) fail(`title exceeds ${MAX.title} characters`);
  if (typeof input.body !== "string" || !input.body.trim()) fail("body is required");
  if (bytes(input.body) > MAX.bodyBytes) fail(`body exceeds ${MAX.bodyBytes} bytes`);
  const category = input.category ?? "observation";
  if (!categories.has(category)) fail("category is invalid");
  const itemLifecycle = input.lifecycle ?? "candidate";
  if (!lifecycles.has(itemLifecycle)) fail("memory lifecycle is invalid");
  const itemEvidence = input.evidence ?? "inferred";
  if (!evidence.has(itemEvidence)) fail("evidence is invalid");
  const itemFreshness = input.freshness ?? "unknown";
  if (!freshness.has(itemFreshness)) fail("freshness is invalid");
  const about = aboutOf(input.about);
  return {
    title: input.title.trim(), body: input.body,
    category, tags: boundedStrings(input.tags, "tags"), aliases: boundedStrings(input.aliases, "aliases"),
    applicability: applicabilityOf(input.applicability), sources: sourcesOf(input.sources),
    lifecycle: itemLifecycle, evidence: itemEvidence, freshness: itemFreshness,
    pinned: input.pinned === true, userLocked: input.userLocked === true,
    ...(about ? { about } : {}),
  } as const;
};

/** A body as "the same words": case and spacing do not make a new fact. */
const sameWords = (body: string): string => body.trim().replace(/\s+/g, " ").toLowerCase();

const storedJson = <T>(raw: string | null | undefined): T | undefined => raw ? parse<T | undefined>(raw, undefined) : undefined;

const itemFrom = (row: MemoryRow): MemoryRecordDto => {
  const authoredBy = storedJson<MemoryAuthor>(row.authored_by);
  const approvedBy = storedJson<MemoryApproval>(row.approved_by);
  return {
  id: row.id, projectId: row.project_id, title: row.title, body: row.body,
  category: row.category as MemoryCategory,
  tags: parse<string[]>(row.tags, []), aliases: parse<string[]>(row.aliases, []),
  applicability: parse<MemoryApplicability>(row.applicability, {}),
  sources: parse<MemorySourceRef[]>(row.sources, []), lifecycle: row.lifecycle as MemoryLifecycle,
  evidence: row.evidence as MemoryEvidence, freshness: row.freshness as MemoryFreshness,
  pinned: row.pinned === 1, userLocked: row.user_locked === 1,
  revision: Number(row.revision), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  layer: (row.layer || "project") as MemoryLayer,
  ...(row.owner_id ? { ownerId: row.owner_id } : {}),
  ...(authoredBy ? { authoredBy } : {}),
  ...(approvedBy ? { approvedBy } : {}),
  ...(row.about ? { about: row.about } : {}),
  ...(row.share_proposed_at ? { shareProposedAt: Number(row.share_proposed_at) } : {}),
  };
};

const policyFrom = (row: PolicyRow): MemoryPolicyDto => ({
  mode: row.mode as MemoryMode, generation: row.generation, settingsRevision: String(row.settings_revision),
  contextBudget: { maxRecords: Number(row.max_records), maxBytes: Number(row.max_bytes), ...(row.max_tokens === null ? {} : { maxTokens: Number(row.max_tokens) }) },
  harvesting: row.harvesting as MemoryPolicyDto["harvesting"],
  ...(row.utility_model ? { utilityModel: parse<MemoryPolicyDto["utilityModel"]>(row.utility_model, undefined) } : {}),
  utilityAllowlist: parse<MemoryPolicyDto["utilityAllowlist"]>(row.utility_allowlist, []),
  utilityStatus: row.utility_status as MemoryPolicyDto["utilityStatus"],
  utilityBudget: {
    maxCalls: Number(row.utility_max_calls),
    usedCalls: Number(row.utility_used_calls),
    reservedCalls: Number(row.utility_reserved_calls),
    remainingCalls: Math.max(0, Number(row.utility_max_calls) - Number(row.utility_used_calls) - Number(row.utility_reserved_calls)),
  },
  utilityModelAllowed: row.utility_model_allowed === 1, consentRequired: row.consent_required === 1,
  blockWithoutMemory: row.block_without_memory === 1, reviewPolicy: row.review_policy as MemoryPolicyDto["reviewPolicy"],
  exclusions: parse<MemoryPolicyDto["exclusions"]>(row.exclusions, { sessions: [], sources: [], paths: [] }),
  crossProjectRecall: crossProjectValues.has(row.cross_project as MemoryCrossProjectRecall) ? row.cross_project as MemoryCrossProjectRecall : "ask",
  // An unreadable scope narrows to the listed projects rather than widening.
  crossProjectScope: row.cross_project_scope === "all" ? "all" : "selected",
  crossProjectIds: storedStrings(row.cross_project_ids),
  updatedAt: Number(row.updated_at),
});

const SNIPPET_CHARS = 220;
/** The part of a body a search hit is about: it starts a little before the
 * first query word instead of always at the top of the note. */
const snippetOf = (body: string, query?: string): string => {
  const flat = body.replace(/\s+/g, " ").trim();
  if (!query || flat.length <= SNIPPET_CHARS) return flat.slice(0, SNIPPET_CHARS);
  const low = flat.toLowerCase();
  let at = -1;
  for (const token of queryTokens(query)) {
    const found = low.indexOf(stemOf(token) ?? token);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 60) return flat.slice(0, SNIPPET_CHARS);
  const start = Math.max(0, flat.lastIndexOf(" ", at - 40) + 1);
  return `…${flat.slice(start, start + SNIPPET_CHARS - 1)}`;
};
const listItem = (item: MemoryRecordDto, query?: string): MemoryListItemDto => ({
  ...(({ body: _body, sources: _sources, applicability: _applicability, ...rest }) => rest)(item),
  snippet: snippetOf(item.body, query),
  bodyBytes: bytes(item.body), sourceCount: item.sources.length,
});

/** Text as the word index sees it. One Ukrainian word is written with any of
 * several apostrophes (пам'ять, пам’ять, памʼять); dropping them inside a word
 * makes every spelling one token, on the indexed and on the query side. */
export const searchText = (value: string): string => value.normalize("NFKC").replace(/(?<=\p{L})['’ʼ`ʹ](?=\p{L})/gu, "");
/** The page search's comparison form: the word index's spelling, any case. */
const foldText = (value: string): string => searchText(value).toLocaleLowerCase("und");
/** The words of a page search, folded; each must match (at most 8). */
const listWords = (query: string | undefined): string[] =>
  [...new Set(foldText(query ?? "").split(/\s+/).filter(Boolean))].slice(0, 8);
// Grammatical words should not outrank the task's subject in an OR query.
const recallStopWords = new Set("a an and are as at be been being but by can could do does for from had has have how i if in into is it its me my of on or our please should than that the their them there these they this those to was we were what when where which who will with would you your а але без був була були в від він вона вони для до з за і із й на не по про та у це цей ця чи що як".split(" "));
const queryTokens = (query: string): string[] => [...new Set(
  (searchText(query).toLowerCase().match(/[\p{L}\p{N}_./:-]+/gu) ?? [])
    .filter((token) => !recallStopWords.has(token)),
)].slice(0, 24);
/** Prefix stem of an inflected word, so "symptoms" also finds "symptom" and
 * "гастриту" finds "гастрит". Ukrainian and English endings are 1-3 letters;
 * keeping at least four (five for longer words) letters keeps a stem from
 * matching unrelated words. Numbers, paths and short words stay exact. */
export const stemOf = (token: string): string | undefined => {
  if (!/^\p{L}+$/u.test(token)) return undefined;
  const letters = [...token];
  if (letters.length < 4) return undefined;
  const keep = letters.length >= 6 ? Math.max(5, letters.length - 3) : 4;
  return letters.slice(0, keep).join("");
};
const quoted = (token: string): string => `"${token.replaceAll('"', '""')}"`;
/** Every term matches exactly or by its stem; an exact hit scores both. */
const ftsExpression = (query: string, tokens: readonly string[] = queryTokens(query)): string => tokens.flatMap((token) => {
  const stem = stemOf(token);
  return stem ? [quoted(token), `${quoted(stem)}*`] : [quoted(token)];
}).join(" OR ").slice(0, 2_000);
// A title or tag hit says more about a record than a passing word in its body.
const FTS_RANK = "bm25(memory_fts, 4.0, 1.0, 2.0)";
/** Text to look for a query word in. Cheaper than `searchText`: it runs over
 * whole notes, and only has to agree with it on apostrophes and case. */
const haystack = (...parts: string[]): string => parts.join("\n").replace(/['’ʼ`ʹ]/g, "").toLowerCase();
/** Per-term LIKE fallback used when FTS is unavailable: any term may match,
 * like the FTS `OR` query, instead of requiring the whole phrase. */
const lexicalClause = (query: string, alias = ""): { sql: string; params: string[] } | undefined => {
  const tokens = queryTokens(query).slice(0, 12);
  if (!tokens.length) return undefined;
  const params: string[] = [];
  const parts = tokens.map((token) => {
    const needle = `%${(stemOf(token) ?? token).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    params.push(needle, needle, needle, needle);
    return `(${alias}title LIKE ? ESCAPE '\\' OR ${alias}body LIKE ? ESCAPE '\\' OR ${alias}tags LIKE ? ESCAPE '\\' OR ${alias}aliases LIKE ? ESCAPE '\\')`;
  });
  return { sql: `(${parts.join(" OR ")})`, params };
};

const sourceKeys = (sources: readonly MemorySourceRef[]): string[] => sources.map((source) => JSON.stringify(source));
/** Whether a project's recall exclusions hide this record from agents. */
export const excludedByPolicy = (item: MemoryRecordDto, exclusions: MemoryPolicyDto["exclusions"]): boolean =>
  exclusions.sessions.some((x) => item.sources.some((s) => s.sessionId === x))
  || exclusions.sources.some((x) => sourceKeys(item.sources).includes(x))
  || exclusions.paths.some((x) => item.applicability.paths?.includes(x));

/** What the model should know about a record before reading it: a personal
 * note must not be repeated to others, a note may be about someone else, and
 * one whose files are gone may no longer hold. */
const recordLabel = (item: Pick<MemoryContribution["selected"][number], "layer" | "about" | "stale">): string =>
  `${item.layer === "person" ? " · personal" : ""}${item.about ? ` · about ${item.about}` : ""}${item.stale ? " · may be outdated" : ""}`;

/** A note somebody stands behind: a person wrote, approved or pinned it.
 * Upkeep never retires or rewrites one; an agent cannot supersede one either.
 * A record from before provenance counts as a person's when it was saved
 * locked from outside any chat (the management page). */
export const personOwned = (item: Pick<MemoryRecordDto, "pinned" | "authoredBy" | "approvedBy" | "userLocked" | "sources" | "evidence">): boolean =>
  item.pinned || item.authoredBy?.kind === "person" || Boolean(item.approvedBy)
  // The management page saves locked, user-stated and outside any chat; old
  // imports and tools wrote source-observed notes, which no person typed.
  || (!item.authoredBy && item.userLocked && item.evidence === "user-stated" && !item.sources.some((source) => source.kind === "session"));

/** One recalled note as the model reads it: a short handle, then its title and
 * either the whole note or its opening lines. */
type RecalledNote = MemoryContribution["selected"][number] & { handle: string };
/** What the memory policy says about the block, for a chat that starts without it. */
const RECALL_EXPLAINED = "Project notes that may bear on this turn; ignore one that does not apply. A shortened note gives its full size: read it with memory_get and its [id]. Never copy a note labelled personal anywhere others can read.";
const memoryEnvelope = (items: readonly RecalledNote[], explain = false): string => {
  if (!items.length) return "";
  return [
    "<polyth-project-memory>",
    ...(explain ? [RECALL_EXPLAINED] : []),
    ...items.map((item) => `[${item.handle}${recordLabel(item)}] ${item.text}`),
    "</polyth-project-memory>",
  ].join("\n");
};

/** A note this small is delivered whole; a longer one by its opening, which
 * names the full size so the agent can decide to read it with memory_get. */
const RECALL_INLINE_BYTES = 480;
const RECALL_GIST_CHARS = 200;
const sizeLabel = (size: number): string => size < 1000 ? `${size}B` : `${(size / 1024).toFixed(1)}K`;
/** Opening of a note, cut at a sentence or word boundary. */
const gistOf = (body: string, chars = RECALL_GIST_CHARS): string => {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= chars) return flat;
  const head = flat.slice(0, chars);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "), head.lastIndexOf(": "));
  const end = sentence >= chars * 0.4 ? sentence + 1 : Math.max(head.lastIndexOf(" "), 1);
  return head.slice(0, end).trimEnd();
};
/** A recalled note has to be about the request, not share one passing word
 * with it: a query word in its title or tags, two different ones in its body,
 * or a single one that few notes contain at all. */
const relevant = (row: MemoryRow, tokens: readonly string[], rare: (needle: string) => boolean): boolean => {
  if (!tokens.length) return true;
  const needles = tokens.map((token) => stemOf(token) ?? token);
  const head = haystack(row.title, row.tags, row.aliases);
  if (needles.some((needle) => head.includes(needle))) return true;
  const body = haystack(row.body);
  const hits = needles.filter((needle) => body.includes(needle));
  return hits.length >= 2 || (hits.length === 1 && rare(hits[0]!));
};
/** A word found in no more notes than this says something about each of them. */
const RARE_WORD_NOTES = 3;
/** A word found in more than this share of all notes tells none of them apart.
 * In a small memory every word still counts, so the share starts to apply only
 * above a floor. */
const COMMON_WORD_SHARE = 0.1;
const COMMON_WORD_FLOOR = 20;
/** Ranked rows much weaker than the best one are noise for an automatic recall. */
const RECALL_SCORE_FLOOR = 0.5;

/** Record columns, in the order `insertRecord` binds them. The legacy import
 * writes the same rows, so the list lives in one place. */
const MEMORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS memory_meta (
    space_id TEXT PRIMARY KEY,
    data_revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS memory_policy (
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('auto','read-only','off')),
    generation TEXT NOT NULL,
    settings_revision INTEGER NOT NULL DEFAULT 1,
    max_records INTEGER NOT NULL DEFAULT 6,
    max_bytes INTEGER NOT NULL DEFAULT 6144,
    max_tokens INTEGER,
    harvesting TEXT NOT NULL DEFAULT 'paused',
    utility_model TEXT,
    utility_allowlist TEXT NOT NULL DEFAULT '[]',
    utility_status TEXT NOT NULL DEFAULT 'disabled',
    utility_max_calls INTEGER NOT NULL DEFAULT 0,
    utility_used_calls INTEGER NOT NULL DEFAULT 0,
    utility_reserved_calls INTEGER NOT NULL DEFAULT 0,
    utility_model_allowed INTEGER NOT NULL DEFAULT 0,
    consent_required INTEGER NOT NULL DEFAULT 1,
    block_without_memory INTEGER NOT NULL DEFAULT 0,
    review_policy TEXT NOT NULL DEFAULT 'manual',
    exclusions TEXT NOT NULL DEFAULT '{"sessions":[],"sources":[],"paths":[]}',
    cross_project TEXT NOT NULL DEFAULT 'ask',
    cross_project_scope TEXT NOT NULL DEFAULT 'all',
    cross_project_ids TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(space_id, project_id)
  );
  -- n is the word index's rowid. AUTOINCREMENT: a deleted note's number is
  -- never handed to another one.
  CREATE TABLE IF NOT EXISTS memory_records (
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    category TEXT NOT NULL,
    tags TEXT NOT NULL,
    aliases TEXT NOT NULL,
    applicability TEXT NOT NULL,
    sources TEXT NOT NULL,
    lifecycle TEXT NOT NULL,
    evidence TEXT NOT NULL,
    freshness TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    user_locked INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    layer TEXT NOT NULL DEFAULT 'project',
    owner_id TEXT NOT NULL DEFAULT '',
    authored_by TEXT,
    approved_by TEXT,
    about TEXT,
    share_proposed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_memory_project ON memory_records(space_id, project_id, lifecycle, updated_at);
  CREATE INDEX IF NOT EXISTS idx_memory_layer ON memory_records(space_id, layer, owner_id, lifecycle, updated_at);
  -- Earlier states of a record only: the current one is the record itself.
  CREATE TABLE IF NOT EXISTS memory_revisions (
    record_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(record_id, revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS memory_idempotency (
    project_id TEXT NOT NULL,
    operation_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    receipt TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(project_id, operation_key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS memory_tombstones (
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    generation TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(space_id, project_id, source_key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS memory_harvest_jobs (
    job_key TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    source_start_seq INTEGER NOT NULL,
    source_end_seq INTEGER NOT NULL,
    source_digest TEXT NOT NULL,
    policy_generation TEXT NOT NULL,
    extractor_version TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    next_attempt_at INTEGER,
    receipt_id TEXT,
    checkpoint_digest TEXT,
    error_code TEXT
  ) WITHOUT ROWID;
  -- Claim scans only live work, never the rows a run has already settled.
  CREATE INDEX IF NOT EXISTS idx_memory_jobs_claimable ON memory_harvest_jobs(space_id, project_id, source_end_seq) WHERE status IN ('pending','leased');
  CREATE TABLE IF NOT EXISTS memory_harvest_cursors (
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    next_seq INTEGER NOT NULL,
    policy_generation TEXT NOT NULL,
    checkpoint_digest TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(space_id, project_id, session_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS memory_utility_reservations (
    reservation_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    max_output_tokens INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','consumed','released')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  -- How often agents recalled, searched or read a note. Kept apart from the
  -- record, so counting a use never makes a new revision.
  CREATE TABLE IF NOT EXISTS memory_usage (
    record_id TEXT PRIMARY KEY,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  -- Upkeep settings, schedule and last report, per project.
  CREATE TABLE IF NOT EXISTS memory_upkeep (
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    settings TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    tracking_since INTEGER NOT NULL,
    next_run_at INTEGER,
    last_run TEXT,
    model_user TEXT,
    own_rules INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(space_id, project_id)
  ) WITHOUT ROWID;
  -- What an upkeep run changed, so the run can be undone.
  CREATE TABLE IF NOT EXISTS memory_upkeep_changes (
    run_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    record_id TEXT NOT NULL,
    action TEXT NOT NULL,
    before_lifecycle TEXT NOT NULL,
    before_freshness TEXT NOT NULL,
    before_revision INTEGER NOT NULL,
    after_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(run_id, record_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_memory_upkeep_changes ON memory_upkeep_changes(space_id, project_id, record_id, created_at);
  -- Look-alike groups the utility model already judged, so none is sent twice.
  CREATE TABLE IF NOT EXISTS memory_upkeep_verdicts (
    space_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    group_key TEXT NOT NULL,
    verdict TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(space_id, project_id, group_key)
  ) WITHOUT ROWID;
  -- Word index of active records only, keyed by memory_records.n. Contentless:
  -- it holds the index and no second copy of the text.
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    title, body, tags, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
  );
`;

/** Puts a record in the word index, or takes it out when it is not active. */
export const indexRecord = (db: DatabaseSync, n: number, item: Pick<MemoryRecordDto, "title" | "body" | "tags" | "aliases" | "lifecycle">): void => {
  db.prepare("DELETE FROM memory_fts WHERE rowid = ?").run(n);
  if (item.lifecycle !== "active") return;
  db.prepare("INSERT INTO memory_fts(rowid, title, body, tags) VALUES(?,?,?,?)").run(n, searchText(item.title), searchText(item.body), searchText([...item.tags, ...item.aliases].join(" ")));
};

/** Policy columns added after `memory.db` first shipped, with their DDL.
 * `CREATE TABLE IF NOT EXISTS` leaves an older table as it was. */
const LATER_POLICY_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["cross_project_scope", "TEXT NOT NULL DEFAULT 'all'"],
  ["cross_project_ids", "TEXT NOT NULL DEFAULT '[]'"],
];

/** Memory is on by default. Policy rows were once created `off`; a row still
 * `off` at its first settings revision is that old default, never a choice
 * somebody made (every change bumps the revision), so it takes the new
 * default. A project someone turned off stays off. Safe to run on every open
 * and after the legacy import, which copies old rows in as they were. */
export function adoptMemoryOnByDefault(db: DatabaseSync, now = nowDefault): number {
  return Number(db.prepare("UPDATE memory_policy SET mode='auto', settings_revision=settings_revision+1, updated_at=? WHERE mode='off' AND settings_revision=1").run(now()).changes);
}

/** The settings a project's own rules hold; the rest (model passes) are always its own. */
const upkeepRulesOf = (settings: MemoryUpkeepSettings): Omit<MemoryUpkeepSettings, typeof MEMORY_UPKEEP_MODEL_KEYS[number]> => {
  const rules: Partial<MemoryUpkeepSettings> = { ...settings };
  for (const key of MEMORY_UPKEEP_MODEL_KEYS) delete rules[key];
  return rules as Omit<MemoryUpkeepSettings, typeof MEMORY_UPKEEP_MODEL_KEYS[number]>;
};

/** Projects follow the Space's upkeep rules unless they have their own. Each
 * project once held a full copy of the defaults; one whose schedule, limits
 * or rules someone changed keeps them as its own, every other follows the
 * Space. Runs once, when the column arrives. */
function adoptSpaceUpkeepRules(db: DatabaseSync): void {
  const columns = new Set((db.prepare("PRAGMA table_info(memory_upkeep)").all() as Array<{ name: string }>).map((column) => column.name));
  if (columns.has("own_rules")) return;
  db.exec("ALTER TABLE memory_upkeep ADD COLUMN own_rules INTEGER NOT NULL DEFAULT 0");
  const defaults = Object.entries(upkeepRulesOf(MEMORY_UPKEEP_DEFAULTS));
  const rows = db.prepare("SELECT space_id, project_id, settings FROM memory_upkeep WHERE revision > 1 AND substr(project_id, 1, 1) <> '@'").all() as Array<{ space_id: string; project_id: string; settings: string }>;
  const own = db.prepare("UPDATE memory_upkeep SET own_rules=1 WHERE space_id=? AND project_id=?");
  for (const row of rows) {
    const stored = parse<Record<string, unknown>>(row.settings, {});
    if (defaults.some(([key, value]) => (stored[key] ?? value) !== value)) own.run(row.space_id, row.project_id);
  }
}

export function createMemoryStore(db: DatabaseSync, expectedSpaceId?: string, now = nowDefault): MemoryStore {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    ${MEMORY_SCHEMA}
  `);
  const policyColumns = new Set((db.prepare("PRAGMA table_info(memory_policy)").all() as Array<{ name: string }>).map((column) => column.name));
  for (const [name, ddl] of LATER_POLICY_COLUMNS) {
    if (!policyColumns.has(name)) db.exec(`ALTER TABLE memory_policy ADD COLUMN ${name} ${ddl}`);
  }
  adoptSpaceUpkeepRules(db);
  adoptMemoryOnByDefault(db, now);
  db.function("memory_fold", { deterministic: true }, (value: unknown) => typeof value === "string" ? foldText(value) : "");
  // A settled harvest job is only a record of work already done: the session
  // cursor has moved past it, or its policy generation is gone.
  db.exec("DELETE FROM memory_harvest_jobs WHERE status IN ('processed','skipped','stale')");
  if (expectedSpaceId && !db.prepare("SELECT 1 FROM memory_meta WHERE space_id = ?").get(expectedSpaceId)) {
    db.prepare("INSERT INTO memory_meta(space_id, data_revision) VALUES(?, 0)").run(expectedSpaceId);
  }
  let closed = false;
  const assertOpen = () => { if (closed) fail("memory store is closed", "unavailable"); };
  const assertScope = (scope: MemoryScope): void => {
    assertOpen(); scopeCheck(scope);
    if (expectedSpaceId && scope.spaceId !== expectedSpaceId) fail("memory Space scope is invalid", "forbidden");
  };
  const bump = (scope: MemoryScope): string => {
    db.prepare("INSERT INTO memory_meta(space_id, data_revision) VALUES(?, 1) ON CONFLICT(space_id) DO UPDATE SET data_revision = data_revision + 1").run(scope.spaceId);
    const row = db.prepare("SELECT data_revision FROM memory_meta WHERE space_id = ?").get(scope.spaceId) as { data_revision: number };
    return String(row.data_revision);
  };
  const policyRow = (scope: MemoryScope): PolicyRow => {
    let row = db.prepare("SELECT * FROM memory_policy WHERE space_id = ? AND project_id = ?").get(scope.spaceId, scope.projectId) as unknown as PolicyRow | undefined;
    if (!row) {
      const t = now();
      // On by default: recall and agent-saved notes work in every project
      // until someone turns memory off in the project's Memory settings.
      // Automatic harvesting still waits for an explicitly allowed model.
      db.prepare(`INSERT INTO memory_policy(space_id, project_id, mode, generation, review_policy, updated_at) VALUES(?, ?, 'auto', ?, 'low-risk-auto-active', ?)`).run(scope.spaceId, scope.projectId, randomUUID(), t);
      row = db.prepare("SELECT * FROM memory_policy WHERE space_id = ? AND project_id = ?").get(scope.spaceId, scope.projectId) as unknown as PolicyRow;
    }
    return row;
  };
  const ensureIdempotency = (scope: MemoryScope, key: string | undefined, fingerprint: string | undefined): MemoryReceiptDto | undefined => {
    if (!key) return undefined;
    if (!fingerprint) fail("requestFingerprint is required with idempotencyKey");
    const row = db.prepare("SELECT fingerprint, receipt FROM memory_idempotency WHERE project_id = ? AND operation_key = ?").get(scope.projectId, key) as { fingerprint: string; receipt: string } | undefined;
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) fail("idempotency key is already bound to another payload", "conflict");
    return { ...parse<MemoryReceiptDto>(row.receipt, { operationId: key, status: "conflict", generation: policyRow(scope).generation }), status: "duplicate" };
  };
  const saveIdempotency = (scope: MemoryScope, key: string | undefined, fingerprint: string | undefined, receipt: MemoryReceiptDto): void => {
    if (!key) return;
    db.prepare("INSERT INTO memory_idempotency(project_id, operation_key, fingerprint, receipt, created_at) VALUES(?,?,?,?,?)").run(scope.projectId, key, fingerprint!, json(receipt), now());
  };
  /** Re-index a record after a write. `item.id` names the row. */
  const updateFts = (item: MemoryRecordDto): void => {
    const row = db.prepare("SELECT n FROM memory_records WHERE id = ?").get(item.id) as { n: number } | undefined;
    if (row) indexRecord(db, Number(row.n), item);
  };
  /** Active records of `where` (columns prefixed `m.`) matching any query
   * term: pinned first, then by weighted FTS rank. Recall, agent search and
   * cross-project search share it so they never disagree. `substring` adds
   * records that only contain a term inside a longer word ("palace" in
   * "MemPalace"), for explicit agent searches that found fewer than `want`. */
  const rankedRows = (spaceId: string, where: { sql: string; params: string[] }, queryText: string, substring = 0, tokens?: readonly string[]): { rows: MemoryRow[]; degraded: boolean } => {
    const fts = ftsExpression(queryText, tokens);
    let rows: MemoryRow[] | undefined;
    if (fts) {
      try {
        rows = db.prepare(`SELECT m.*, ${FTS_RANK} AS score FROM memory_fts f JOIN memory_records m ON m.n=f.rowid WHERE m.space_id=? AND ${where.sql} AND memory_fts MATCH ? AND m.lifecycle='active' ORDER BY m.pinned DESC, score LIMIT ${RANKED_ROWS}`).all(spaceId, ...where.params, fts) as unknown as MemoryRow[];
      } catch { rows = undefined; }
    }
    if (!rows) {
      const lexical = lexicalClause(queryText, "m.");
      if (!lexical) return { rows: [], degraded: Boolean(fts) };
      return { rows: db.prepare(`SELECT m.* FROM memory_records m WHERE m.space_id=? AND ${where.sql} AND m.lifecycle='active' AND ${lexical.sql} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ${RANKED_ROWS}`).all(spaceId, ...where.params, ...lexical.params) as unknown as MemoryRow[], degraded: true };
    }
    const needles = rows.length < substring ? queryTokens(queryText).filter((token) => [...token].length >= 4).slice(0, 12) : [];
    if (needles.length) {
      // ponytail: scans the newest SUBSTRING_SCAN active notes in scope, and only
      // when the word index came up short. A trigram index made this O(1) at
      // six times the size of the text; bring it back if scopes outgrow the scan.
      const seen = new Set(rows.map((row) => row.id));
      for (const row of db.prepare(`SELECT m.* FROM memory_records m WHERE m.space_id=? AND ${where.sql} AND m.lifecycle='active' ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ${SUBSTRING_SCAN}`).iterate(spaceId, ...where.params) as unknown as Iterable<MemoryRow>) {
        if (seen.has(row.id)) continue;
        const text = haystack(row.title, row.body, row.tags, row.aliases);
        if (!needles.some((needle) => text.includes(needle))) continue;
        rows.push(row);
        if (rows.length >= RANKED_ROWS) break;
      }
    }
    return { rows, degraded: false };
  };
  const rankedActiveRows = (scope: MemoryScope, queryText: string, substring = 0, tokens?: readonly string[]) => rankedRows(scope.spaceId, layerClause(scope, "m."), queryText, substring, tokens);
  /** In how many indexed notes a word, or a word starting with it, occurs. */
  const noteFrequency = (needle: string): number => {
    try { return Number((db.prepare("SELECT count(*) AS count FROM memory_fts WHERE memory_fts MATCH ?").get(`${quoted(needle)}*`) as { count: number }).count); }
    catch { return 0; }
  };
  /** One record by id, only when it lies in a granted layer of this Space.
   * A short id (the start of an id) names a record when it names exactly one. */
  const grantedRow = (scope: MemoryScope, id: string): MemoryRow | undefined => {
    const layers = layerClause(scope);
    const exact = db.prepare(`SELECT * FROM memory_records WHERE id=? AND space_id=? AND ${layers.sql}`).get(id, scope.spaceId, ...layers.params) as unknown as MemoryRow | undefined;
    if (exact || id.length < SHORT_ID || id.length >= 36) return exact;
    const matches = db.prepare(`SELECT * FROM memory_records WHERE id>=? AND id<? AND space_id=? AND ${layers.sql} LIMIT 2`).all(id, `${id}\u{10ffff}`, scope.spaceId, ...layers.params) as unknown as MemoryRow[];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const shortId = (scope: MemoryScope, id: string): string => {
    if (id.length <= SHORT_ID) return id;
    const prefix = id.slice(0, SHORT_ID);
    return grantedRow(scope, prefix)?.id === id ? prefix : id;
  };
  const insertRecord = (spaceId: string, item: MemoryRecordDto, placement: { layer: MemoryLayer; ownerId: string }, authoredBy: MemoryAuthor | undefined): void => {
    const result = db.prepare(`INSERT INTO memory_records(id,space_id,project_id,title,body,category,tags,aliases,applicability,sources,lifecycle,evidence,freshness,pinned,user_locked,revision,created_at,updated_at,layer,owner_id,authored_by,approved_by,about,share_proposed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      item.id, spaceId, item.projectId, item.title, item.body, item.category, json(item.tags), json(item.aliases), json(item.applicability), json(item.sources), item.lifecycle, item.evidence, item.freshness, item.pinned ? 1 : 0, item.userLocked ? 1 : 0, item.revision, item.createdAt, item.updatedAt,
      placement.layer, placement.ownerId, authoredBy ? json(authoredBy) : null, item.approvedBy ? json(item.approvedBy) : null,
      item.about ?? null, item.shareProposedAt ?? null,
    );
    indexRecord(db, Number(result.lastInsertRowid), item);
  };
  /** Keep the state a record is about to leave, so it can be restored. */
  const keep = (row: MemoryRow, at: number): void => {
    const item = itemFrom(row);
    db.prepare("INSERT OR IGNORE INTO memory_revisions(record_id, project_id, revision, payload, created_at) VALUES(?,?,?,?,?)").run(item.id, item.projectId, item.revision, json(item), at);
  };

  // Uses are counted in memory and written in one transaction a few seconds
  // later: recall runs on every turn and must not wait for a disk sync.
  const pendingUse = new Map<string, { uses: number; at: number }>();
  let useTimer: ReturnType<typeof setTimeout> | undefined;
  const flushUse = (): void => {
    if (useTimer) { clearTimeout(useTimer); useTimer = undefined; }
    if (!pendingUse.size) return;
    const batch = [...pendingUse]; pendingUse.clear();
    if (closed) return;
    try {
      tx(db, () => {
        const write = db.prepare("INSERT INTO memory_usage(record_id, uses, last_used_at) VALUES(?,?,?) ON CONFLICT(record_id) DO UPDATE SET uses=uses+excluded.uses, last_used_at=max(last_used_at, excluded.last_used_at)");
        for (const [id, use] of batch) write.run(id, use.uses, use.at);
      });
    } catch { /* a lost use only delays an archive; never fail a turn for it */ }
  };
  const noteUse = (ids: readonly string[]): void => {
    if (closed || !ids.length) return;
    const t = now();
    for (const id of ids) pendingUse.set(id, { uses: (pendingUse.get(id)?.uses ?? 0) + 1, at: t });
    if (pendingUse.size >= 500) { flushUse(); return; }
    if (!useTimer) { useTimer = setTimeout(flushUse, 5_000); useTimer.unref?.(); }
  };

  /** Upkeep settings: what is stored over today's defaults, so a setting added
   * later starts at its default. */
  const upkeepSettingsOf = (value: unknown, base: MemoryUpkeepSettings): MemoryUpkeepSettings => {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("upkeep settings must be an object");
    const input = value as Record<string, unknown>;
    const flag = (key: "enabled" | "mergeDuplicates" | "checkFileReferences" | "modelConsolidation" | "modelReview"): boolean => {
      const next = input[key] ?? base[key];
      if (typeof next !== "boolean") fail(`${key} must be true or false`);
      return next as boolean;
    };
    const whole = (key: "archiveUnusedDays" | "expireCandidatesDays" | "archiveLogsDays" | "modelCallsPerRun" | "everyHours" | "hour" | "weekday" | "maxNotes" | "maxKib", min: number, max: number): number => {
      const next = input[key] ?? base[key];
      if (!Number.isSafeInteger(next) || (next as number) < min || (next as number) > max) fail(`${key} must be between ${min} and ${max}`);
      return next as number;
    };
    const cadence = input.cadence ?? base.cadence;
    if (!MEMORY_UPKEEP_CADENCES.includes(cadence as MemoryUpkeepSettings["cadence"])) fail(`cadence must be one of ${MEMORY_UPKEEP_CADENCES.join(", ")}`);
    const timeZone = input.timeZone ?? base.timeZone;
    if (typeof timeZone !== "string" || !validTimeZone(timeZone)) fail("timeZone must be an IANA time zone");
    return {
      enabled: flag("enabled"), mergeDuplicates: flag("mergeDuplicates"), checkFileReferences: flag("checkFileReferences"), modelConsolidation: flag("modelConsolidation"), modelReview: flag("modelReview"),
      archiveUnusedDays: whole("archiveUnusedDays", 0, 3650), expireCandidatesDays: whole("expireCandidatesDays", 0, 3650), archiveLogsDays: whole("archiveLogsDays", 0, 3650),
      modelCallsPerRun: whole("modelCallsPerRun", 1, MEMORY_UPKEEP_MAX_MODEL_CALLS),
      cadence: cadence as MemoryUpkeepSettings["cadence"], everyHours: whole("everyHours", 1, 24 * 7), hour: whole("hour", 0, 23), weekday: whole("weekday", 0, 6),
      timeZone: timeZone as string, maxNotes: whole("maxNotes", 0, 100_000), maxKib: whole("maxKib", 0, 1024 * 1024),
    };
  };
  /** The person whose own notes this upkeep scope covers, or undefined for a
   * project. A scope that names a person must be exactly the one
   * `personalUpkeepScope` builds, so no other caller reaches their notes. */
  const upkeepPerson = (scope: MemoryScope): string | undefined => {
    if (!scope.projectId.startsWith("@") || scope.projectId.startsWith(AGENT_UPKEEP_KEY)) return undefined;
    const userId = scope.projectId.startsWith(PERSONAL_UPKEEP_KEY) ? scope.projectId.slice(PERSONAL_UPKEEP_KEY.length) : "";
    const grant = scope.layers?.length === 1 ? scope.layers[0] : undefined;
    if (!userId || userId !== scope.principalId || grant?.layer !== "person" || grant.userId !== userId || grant.projectId !== undefined) {
      fail("upkeep scope is invalid", "forbidden");
    }
    return userId;
  };
  /** Model passes need a project folder and runtime; a person's notes have none. */
  const upkeepAgent = (scope: MemoryScope): string | undefined => {
    if (!scope.projectId.startsWith(AGENT_UPKEEP_KEY)) return undefined;
    const agentId = scope.projectId.slice(AGENT_UPKEEP_KEY.length);
    const grant = scope.layers?.length === 1 ? scope.layers[0] : undefined;
    if (!agentId || grant?.layer !== "agent" || grant.agentId !== agentId) fail("upkeep scope is invalid", "forbidden");
    return agentId;
  };
  const personalSettings = (settings: MemoryUpkeepSettings): MemoryUpkeepSettings =>
    ({ ...settings, modelReview: false, modelConsolidation: false, checkFileReferences: false });
  /** The Space's rules never hold a model pass: those are each project's own. */
  const withoutModel = (settings: MemoryUpkeepSettings): MemoryUpkeepSettings =>
    ({ ...settings, modelReview: false, modelConsolidation: false, modelCallsPerRun: MEMORY_UPKEEP_DEFAULTS.modelCallsPerRun });
  /** The first run waits a little: not every project at server start. */
  const FIRST_UPKEEP_DELAY = 60 * 60 * 1000;
  type UpkeepRow = { settings: string; revision: number; tracking_since: number; next_run_at: number | null; last_run: string | null; model_user: string | null; own_rules: number };
  const readUpkeepRow = (spaceId: string, key: string): UpkeepRow | undefined =>
    db.prepare("SELECT settings, revision, tracking_since, next_run_at, last_run, model_user, own_rules FROM memory_upkeep WHERE space_id=? AND project_id=?").get(spaceId, key) as UpkeepRow | undefined;
  const settingsOfRow = (row: UpkeepRow | undefined, base: MemoryUpkeepSettings): MemoryUpkeepSettings => {
    if (!row) return { ...base };
    try { return upkeepSettingsOf(parse<unknown>(row.settings, {}), base); } catch { return { ...base }; }
  };
  /** The Space's upkeep rules: the built-in ones until someone changes them. */
  const spaceRules = (spaceId: string): MemoryUpkeepSettings => withoutModel(settingsOfRow(readUpkeepRow(spaceId, UPKEEP_DEFAULTS_KEY), MEMORY_UPKEEP_DEFAULTS));
  /** A person's row holds one thing: whether their own notes are tidied. */
  const includedOf = (row: Pick<UpkeepRow, "settings">): boolean => parse<{ included?: unknown }>(row.settings, {}).included === true;
  /** The Space's rules row, created on first sight; it never runs. */
  const defaultsRow = (spaceId: string): UpkeepRow => {
    const existing = readUpkeepRow(spaceId, UPKEEP_DEFAULTS_KEY);
    if (existing) return existing;
    db.prepare("INSERT OR IGNORE INTO memory_upkeep(space_id, project_id, settings, revision, tracking_since, next_run_at) VALUES(?,?,?,1,?,NULL)").run(spaceId, UPKEEP_DEFAULTS_KEY, json(withoutModel(MEMORY_UPKEEP_DEFAULTS)), now());
    return readUpkeepRow(spaceId, UPKEEP_DEFAULTS_KEY)!;
  };
  const upkeepRow = (scope: MemoryScope): UpkeepRow => {
    const person = upkeepPerson(scope);
    const existing = readUpkeepRow(scope.spaceId, scope.projectId);
    if (existing) return existing;
    const t = now();
    if (person) {
      // Not included until the person turns it on, so nothing is scheduled yet.
      db.prepare("INSERT OR IGNORE INTO memory_upkeep(space_id, project_id, settings, revision, tracking_since, next_run_at) VALUES(?,?,?,1,?,NULL)").run(scope.spaceId, scope.projectId, json({ included: false }), t);
    } else {
      // A new project follows the Space's rules, its model passes off. An
      // interval's first run waits a little; a fixed time keeps its time.
      const rules = spaceRules(scope.spaceId);
      const first = !rules.enabled ? null : rules.cadence === "interval" ? t + FIRST_UPKEEP_DELAY : nextScheduledRun(rules, t);
      db.prepare("INSERT OR IGNORE INTO memory_upkeep(space_id, project_id, settings, revision, tracking_since, next_run_at, own_rules) VALUES(?,?,?,1,?,?,0)")
        .run(scope.spaceId, scope.projectId, json(MEMORY_UPKEEP_DEFAULTS), t, first);
    }
    return readUpkeepRow(scope.spaceId, scope.projectId)!;
  };
  /** What runs: a project's own rules or the Space's with its own model
   * passes; a person's notes by the Space's rules, without model or file
   * checks, and nothing at all while not included. */
  const upkeepStateOf = (row: UpkeepRow, scope: MemoryScope): MemoryUpkeepState => {
    const rules = spaceRules(scope.spaceId);
    const lastRun = storedJson<MemoryUpkeepReport>(row.last_run);
    const base = {
      revision: String(row.revision), trackingSince: Number(row.tracking_since),
      ...(row.next_run_at === null ? {} : { nextRunAt: Number(row.next_run_at) }),
      ...(lastRun ? { lastRun } : {}),
    };
    if (upkeepPerson(scope) !== undefined) {
      const included = includedOf(row);
      return { settings: personalSettings(included ? rules : { ...rules, enabled: false, maxNotes: 0, maxKib: 0 }), included, ...base };
    }
    if (upkeepAgent(scope) !== undefined) {
      // The rules of the project it writes from, without model or file passes.
      // Dated titles are not aged: use decides what a fact is worth.
      const project = storedJson<{ projectId?: string }>(row.settings)?.projectId;
      const followed = project
        ? stateOf({ spaceId: scope.spaceId, projectId: project, principalId: scope.principalId }).settings
        : { ...rules, enabled: false, maxNotes: 0, maxKib: 0 };
      return { settings: { ...withoutModel(followed), checkFileReferences: false, archiveLogsDays: 0 }, ...base };
    }
    const own = settingsOfRow(row, MEMORY_UPKEEP_DEFAULTS);
    const ownRules = Number(row.own_rules) === 1;
    const settings = ownRules ? own : { ...rules, modelReview: own.modelReview, modelConsolidation: own.modelConsolidation, modelCallsPerRun: own.modelCallsPerRun };
    return { settings, ownRules, ...base, ...(row.model_user ? { modelUser: row.model_user } : {}) };
  };
  const stateOf = (scope: MemoryScope): MemoryUpkeepState => upkeepStateOf(upkeepRow(scope), scope);
  /** Which notes an upkeep scope covers: the project's layer, or every note
   * of the person's own layer, whatever project it is bound to. */
  const upkeepTarget = (scope: MemoryScope, alias = ""): { where: string; params: string[] } => {
    const person = upkeepPerson(scope);
    const agent = upkeepAgent(scope);
    if (agent) return { where: `${alias}space_id=? AND ${alias}layer='agent' AND ${alias}owner_id=?`, params: [scope.spaceId, agent] };
    return person
      ? { where: `${alias}space_id=? AND ${alias}layer='person' AND ${alias}owner_id=?`, params: [scope.spaceId, person] }
      : { where: `${alias}space_id=? AND ${alias}project_id=? AND ${alias}layer='project'`, params: [scope.spaceId, scope.projectId] };
  };
  /** A note upkeep may change in this scope, by exact id. */
  const projectRow = (scope: MemoryScope, id: string): MemoryRow | undefined => {
    const target = upkeepTarget(scope);
    return db.prepare(`SELECT * FROM memory_records WHERE id=? AND ${target.where}`).get(id, ...target.params) as unknown as MemoryRow | undefined;
  };
  const recordChange = (scope: MemoryScope, runId: string, item: MemoryRecordDto, action: MemoryUpkeepAction, at: number): void => {
    db.prepare("INSERT OR REPLACE INTO memory_upkeep_changes(run_id, space_id, project_id, record_id, action, before_lifecycle, before_freshness, before_revision, after_revision, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(runId, scope.spaceId, scope.projectId, item.id, action, item.lifecycle, item.freshness, item.revision, item.revision + 1, at);
  };
  /** Retire one note for upkeep, on the revision it was planned against. */
  const retire = (scope: MemoryScope, runId: string, row: MemoryRow, expected: number, action: "merged" | "archived" | "aged" | "expired" | "pruned", at: number): boolean => {
    const item = itemFrom(row);
    if (item.revision !== expected || personOwned(item) || (item.lifecycle !== "active" && item.lifecycle !== "candidate")) return false;
    const lifecycle: MemoryLifecycle = action === "merged" ? "superseded" : "archived";
    if (Number(db.prepare("UPDATE memory_records SET lifecycle=?, revision=revision+1, updated_at=? WHERE n=? AND revision=?").run(lifecycle, at, row.n, expected).changes) !== 1) return false;
    keep(row, at); indexRecord(db, Number(row.n), { ...item, lifecycle });
    recordChange(scope, runId, item, action, at);
    return true;
  };
  /** Rewrite one active note for upkeep, on the revision it was planned against. */
  const rewrite = (scope: MemoryScope, runId: string, row: MemoryRow, expected: number, content: { title: string; body: string; category?: MemoryCategory; tags?: string[] }, action: "consolidated" | "rewritten" | "restructured", at: number): boolean => {
    const current = itemFrom(row);
    if (current.revision !== expected || current.lifecycle !== "active" || personOwned(current)) return false;
    const next = normalizeInput({ ...current, title: content.title, body: content.body, category: content.category ?? current.category, tags: content.tags ?? current.tags, projectId: current.projectId });
    if (Number(db.prepare("UPDATE memory_records SET title=?, body=?, category=?, tags=?, revision=revision+1, updated_at=? WHERE n=? AND revision=?").run(next.title, next.body, next.category, json(next.tags), at, row.n, expected).changes) !== 1) return false;
    keep(row, at);
    indexRecord(db, Number(row.n), { ...current, title: next.title, body: next.body, tags: next.tags });
    recordChange(scope, runId, current, action, at);
    return true;
  };

  /** Keeps the project an agent writes from: its records name none. */
  const noteAgentProject = (scope: MemoryScope, agentId: string): void => {
    const own = agentUpkeepScope(scope.spaceId, agentId);
    if (storedJson<{ projectId?: string }>(upkeepRow(own).settings)?.projectId === scope.projectId) return;
    db.prepare("UPDATE memory_upkeep SET settings=? WHERE space_id=? AND project_id=?").run(json({ projectId: scope.projectId }), scope.spaceId, own.projectId);
  };

  /** The owner made this agent forget these words. */
  const agentForgot = (spaceId: string, agentId: string, body: string): boolean => {
    const words = sameWords(body);
    const forgotten = db.prepare("SELECT body FROM memory_records WHERE space_id=? AND layer='agent' AND owner_id=? AND lifecycle='forgotten'").all(spaceId, agentId) as { body: string }[];
    return forgotten.some((row) => sameWords(row.body) === words);
  };

  const updateRecord = (scope: MemoryScope, input: MemoryPatchInput, actor: "user" | "agent" | "system", approvedBy?: MemoryApproval): MemoryReceiptDto => {
    assertScope(scope);
    if (input.projectId !== scope.projectId) fail("project scope mismatch", "forbidden");
    const duplicate = ensureIdempotency(scope, input.idempotencyKey, input.requestFingerprint);
    if (duplicate) return duplicate;
    const row = grantedRow(scope, input.id);
    if (!row) fail("memory record not found", "not-found");
    const loaded = row as MemoryRow;
    if (Number(loaded.revision) !== input.expectedRevision) fail("memory record changed since it was loaded", "conflict");
    if (actor !== "user" && loaded.user_locked === 1) fail("memory record is locked by the user", "forbidden");
    const current = itemFrom(loaded); const patch = input.patch;
    if (current.lifecycle === "forgotten") fail("forgotten memory requires explicit restoration", "conflict");
    if (patch.lifecycle === "forgotten") fail("use forget to create a memory tombstone");
    const next = normalizeInput({ ...current, ...patch, projectId: scope.projectId, evidence: current.evidence, freshness: patch.freshness ?? current.freshness });
    return tx(db, () => {
      if (actor === "agent" && loaded.layer === "agent" && agentForgot(scope.spaceId, String(loaded.owner_id), next.body)) {
        return { operationId: input.idempotencyKey ?? randomUUID(), status: "denied", generation: policyRow(scope).generation, message: "forgotten" };
      }
      const t = now(); const nextItem: MemoryRecordDto = { ...current, ...next, projectId: current.projectId, revision: current.revision + 1, updatedAt: t, userLocked: actor === "user" ? true : current.userLocked, ...(approvedBy ? { approvedBy } : {}) };
      if (!("about" in next)) delete nextItem.about;
      const result = db.prepare(`UPDATE memory_records SET title=?,body=?,category=?,tags=?,aliases=?,applicability=?,sources=?,lifecycle=?,evidence=?,freshness=?,pinned=?,user_locked=?,revision=?,updated_at=?,approved_by=?,about=? WHERE id=? AND project_id=? AND space_id=? AND revision=?`).run(
        nextItem.title, nextItem.body, nextItem.category, json(nextItem.tags), json(nextItem.aliases), json(nextItem.applicability), json(nextItem.sources), nextItem.lifecycle, nextItem.evidence, nextItem.freshness, nextItem.pinned ? 1 : 0, nextItem.userLocked ? 1 : 0, nextItem.revision, t, nextItem.approvedBy ? json(nextItem.approvedBy) : null, nextItem.about ?? null, nextItem.id, current.projectId, scope.spaceId, current.revision,
      );
      if (Number(result.changes) !== 1) fail("memory record changed since it was loaded", "conflict");
      keep(loaded, t); updateFts(nextItem); const policy = policyRow(scope); bump(scope);
      const receipt: MemoryReceiptDto = { operationId: input.idempotencyKey ?? randomUUID(), status: "committed", memoryId: nextItem.id, revision: nextItem.revision, generation: policy.generation, digest: digest(json(nextItem)) };
      saveIdempotency(scope, input.idempotencyKey, input.requestFingerprint, receipt); return receipt;
    });
  };

  const api: MemoryStore = {
    getPolicy(scope) { assertScope(scope); return policyFrom(policyRow(scope)); },
    updatePolicy(scope, input) {
      assertScope(scope);
      const current = policyRow(scope);
      if (String(current.settings_revision) !== input.expectedSettingsRevision) fail("memory policy changed since it was loaded", "conflict");
      const patch = input.patch;
      if (patch.mode !== undefined && !["auto", "read-only", "off"].includes(patch.mode)) fail("memory mode is invalid");
      if (patch.reviewPolicy !== undefined && !["manual", "low-risk-auto-active"].includes(patch.reviewPolicy)) fail("review policy is invalid");
      if (patch.utilityStatus !== undefined && !["disabled", "ready", "unavailable", "blocked"].includes(patch.utilityStatus)) fail("utility status is invalid");
      if (patch.crossProjectRecall !== undefined && !crossProjectValues.has(patch.crossProjectRecall)) fail("cross-project recall is invalid");
      if (patch.crossProjectScope !== undefined && !crossProjectScopes.has(patch.crossProjectScope)) fail("cross-project scope is invalid");
      // Ids are only ever intersected with the projects the person can open
      // when an agent searches, so a stale or foreign id grants nothing.
      const crossProjectIds = patch.crossProjectIds === undefined ? undefined
        : boundedStrings(patch.crossProjectIds, "crossProjectIds", MEMORY_CROSS_PROJECT_IDS_MAX, 128).filter((id) => id !== scope.projectId);
      if (patch.utilityAllowlist !== undefined) {
        if (!Array.isArray(patch.utilityAllowlist) || patch.utilityAllowlist.length > MAX.array) fail("utility allowlist is invalid");
        for (const entry of patch.utilityAllowlist) {
          if (!entry || typeof entry.providerID !== "string" || typeof entry.modelID !== "string" || !entry.providerID.trim() || !entry.modelID.trim()) fail("utility allowlist entry is invalid");
        }
      }
      const budget = patch.contextBudget ?? { maxRecords: current.max_records, maxBytes: current.max_bytes, maxTokens: current.max_tokens ?? undefined };
      if (!Number.isSafeInteger(budget.maxRecords) || budget.maxRecords < 0 || budget.maxRecords > MAX_RECALL_RECORDS) fail("maxRecords must be between 0 and 8");
      if (!Number.isSafeInteger(budget.maxBytes) || budget.maxBytes < 0 || budget.maxBytes > MAX_RECALL_BYTES) fail("maxBytes must be between 0 and 6144");
      if (budget.maxTokens !== undefined && (!Number.isSafeInteger(budget.maxTokens) || budget.maxTokens < 0 || budget.maxTokens > 4096)) fail("maxTokens must be between 0 and 4096");
      const utilityBudget = patch.utilityBudget ?? { maxCalls: Number(current.utility_max_calls) };
      if (!Number.isSafeInteger(utilityBudget.maxCalls) || utilityBudget.maxCalls < 0 || utilityBudget.maxCalls > 10_000) fail("utility maxCalls must be between 0 and 10000");
      const configuredModel = patch.utilityModel === undefined
        ? (current.utility_model ? parse<MemoryPolicyDto["utilityModel"]>(current.utility_model, undefined) : undefined)
        : patch.utilityModel;
      const allowlist = patch.utilityAllowlist ?? parse<MemoryPolicyDto["utilityAllowlist"]>(current.utility_allowlist, []);
      const modelReady = Boolean(
        configuredModel?.providerID?.trim()
        && configuredModel.modelID?.trim()
        && allowlist.some((entry) => entry.providerID === configuredModel?.providerID && entry.modelID === configuredModel?.modelID),
      );
      const consentReady = (patch.utilityModelAllowed ?? (current.utility_model_allowed === 1))
        && !(patch.consentRequired ?? (current.consent_required === 1));
      const budgetReady = utilityBudget.maxCalls > 0;
      const readinessTouched = patch.utilityModel !== undefined
        || patch.utilityAllowlist !== undefined
        || patch.utilityModelAllowed !== undefined
        || patch.consentRequired !== undefined
        || patch.contextBudget !== undefined
        || patch.utilityBudget !== undefined;
      if (patch.utilityStatus === "ready" && !(modelReady && consentReady && budgetReady)) fail("utility readiness requires explicit consent, an allowlisted model, and a positive budget", "blocked");
      const utilityStatus = readinessTouched
        ? (modelReady && consentReady && budgetReady ? "ready" : ((patch.utilityModelAllowed ?? (current.utility_model_allowed === 1)) ? "blocked" : "disabled"))
        : (patch.utilityStatus ?? current.utility_status);
      const t = now();
      const generation = patch.mode === "off" && current.mode !== "off" ? randomUUID() : current.generation;
      return tx(db, () => {
        const result = db.prepare(`UPDATE memory_policy SET mode=?, generation=?, settings_revision=settings_revision+1,
          max_records=?, max_bytes=?, max_tokens=?, utility_model=?, utility_allowlist=?, utility_status=?, utility_max_calls=?, utility_model_allowed=?, consent_required=?, block_without_memory=?,
          review_policy=?, exclusions=?, cross_project=?, cross_project_scope=?, cross_project_ids=?, updated_at=? WHERE space_id=? AND project_id=? AND settings_revision=?`).run(
          patch.mode ?? current.mode, generation, budget.maxRecords, budget.maxBytes, budget.maxTokens ?? null,
          patch.utilityModel === undefined ? current.utility_model : (patch.utilityModel ? json(patch.utilityModel) : null),
          patch.utilityAllowlist === undefined ? current.utility_allowlist : json(patch.utilityAllowlist),
          utilityStatus,
          utilityBudget.maxCalls,
          patch.utilityModelAllowed === undefined ? current.utility_model_allowed : (patch.utilityModelAllowed ? 1 : 0),
          patch.consentRequired === undefined ? current.consent_required : (patch.consentRequired ? 1 : 0),
          patch.blockWithoutMemory === undefined ? current.block_without_memory : (patch.blockWithoutMemory ? 1 : 0),
          patch.reviewPolicy ?? current.review_policy,
          patch.exclusions ? json({ sessions: boundedStrings(patch.exclusions.sessions, "exclusions.sessions", 100, MAX.path), sources: boundedStrings(patch.exclusions.sources, "exclusions.sources", 100, MAX.path), paths: boundedStrings(patch.exclusions.paths, "exclusions.paths", 100, MAX.path) }) : current.exclusions,
          patch.crossProjectRecall ?? current.cross_project,
          patch.crossProjectScope ?? current.cross_project_scope,
          crossProjectIds === undefined ? current.cross_project_ids : json(crossProjectIds),
          t, scope.spaceId, scope.projectId, Number(input.expectedSettingsRevision),
        );
        if (Number(result.changes) !== 1) fail("memory policy changed since it was loaded", "conflict");
        if (patch.mode === "off") db.prepare("UPDATE memory_harvest_jobs SET status='stale', lease_owner=NULL, lease_expires_at=NULL WHERE space_id=? AND project_id=? AND status IN ('pending','leased')").run(scope.spaceId, scope.projectId);
        if (utilityStatus === "ready") db.prepare("UPDATE memory_harvest_jobs SET status='pending', next_attempt_at=?, error_code=NULL WHERE space_id=? AND project_id=? AND status='denied' AND error_code IN ('utility-unavailable','utility-budget-exhausted')").run(t, scope.spaceId, scope.projectId);
        return policyFrom(db.prepare("SELECT * FROM memory_policy WHERE space_id=? AND project_id=?").get(scope.spaceId, scope.projectId) as unknown as PolicyRow);
      });
    },
    list(scope, query = {}) {
      assertScope(scope);
      const policy = policyFrom(policyRow(scope));
      const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
      const offset = Math.max(0, query.offset ?? 0);
      const lifecycle = query.lifecycle;
      const q = query.q?.trim();
      const layers = layerClause(scope);
      const clauses = ["space_id = ?", layers.sql];
      const params: Array<string | number> = [scope.spaceId, ...layers.params];
      if (lifecycle) { clauses.push("lifecycle = ?"); params.push(lifecycle); }
      // Every typed word must appear somewhere, in any order and any case.
      // SQLite's LIKE folds ASCII only, so "деплой" would miss "Деплой":
      // both sides go through the same Unicode fold instead.
      for (const word of listWords(q)) {
        clauses.push("(memory_fold(title) LIKE ? ESCAPE '\\' OR memory_fold(body) LIKE ? ESCAPE '\\' OR memory_fold(tags) LIKE ? ESCAPE '\\' OR memory_fold(aliases) LIKE ? ESCAPE '\\')");
        const needle = `%${word.replace(/[\\%_]/g, "\\$&")}%`;
        params.push(needle, needle, needle, needle);
      }
      const rows = db.prepare(`SELECT * FROM memory_records WHERE ${clauses.join(" AND ")} ORDER BY pinned DESC, updated_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as MemoryRow[];
      const total = Number((db.prepare(`SELECT count(*) AS count FROM memory_records WHERE ${clauses.join(" AND ")}`).get(...params) as { count: number }).count);
      return { items: rows.map((row) => listItem(itemFrom(row), q)), total, policy };
    },
    search(scope, query) {
      assertScope(scope);
      const policy = policyFrom(policyRow(scope));
      const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 8) || 8, MAX_RECALL_RECORDS));
      // Delivery off means no agent may read memory, whatever the caller checked.
      if (policy.mode === "off") return { items: [], total: 0, policy };
      const q = query.q.trim();
      const wanted = (item: MemoryRecordDto): boolean => !excludedByPolicy(item, policy.exclusions) && (query.accept?.(item) ?? true);
      const matches = rankedActiveRows(scope, q, limit).rows.map(itemFrom).filter(wanted);
      const chosen = matches.slice(0, limit);
      if (query.fill) {
        const have = new Set(chosen.map((item) => item.id));
        const places = limit + Math.max(0, Math.min(Math.trunc(query.fill.limit) || 0, MAX_FILL_RECORDS));
        const layers = layerClause(scope);
        const newest = db.prepare(`SELECT * FROM memory_records WHERE space_id=? AND ${layers.sql} AND lifecycle='active' ORDER BY pinned DESC, updated_at DESC LIMIT ${SUBSTRING_SCAN}`)
          .iterate(scope.spaceId, ...layers.params) as unknown as Iterable<MemoryRow>;
        for (const row of newest) {
          if (chosen.length >= places) break;
          const item = itemFrom(row);
          if (!have.has(item.id) && query.fill.take(item) && wanted(item)) chosen.push(item);
        }
      }
      const items = chosen.map((item) => listItem(item, q));
      noteUse(items.map((item) => item.id));
      return { items, total: Math.max(matches.length, items.length), policy };
    },
    searchProjects(scope, query) {
      assertScope(scope);
      if (!Array.isArray(query.projectIds) || query.projectIds.length > MAX_SEARCH_PROJECTS) fail("project list is invalid");
      const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 8) || 8, MAX_RECALL_RECORDS));
      const requested = [...new Set(query.projectIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
      if (!requested.length) return { items: [], total: 0, searchedProjectIds: [] };
      // Read policies without creating rows. Memory is on by default, so a
      // project without a row is searched (it has no exclusions); only a
      // project whose memory was turned off is left out.
      const off = new Set<string>();
      const exclusions = new Map<string, MemoryPolicyDto["exclusions"]>();
      for (const row of db.prepare(`SELECT * FROM memory_policy WHERE space_id=? AND project_id IN (${requested.map(() => "?").join(",")})`).all(scope.spaceId, ...requested) as unknown as PolicyRow[]) {
        const policy = policyFrom(row);
        if (policy.mode === "off") off.add(row.project_id);
        else exclusions.set(row.project_id, policy.exclusions);
      }
      const searched = requested.filter((id) => !off.has(id));
      if (!searched.length) return { items: [], total: 0, searchedProjectIds: [] };
      const where = { sql: `(m.layer='project' AND m.project_id IN (${searched.map(() => "?").join(",")}))`, params: searched };
      const q = query.q.trim();
      const matches = rankedRows(scope.spaceId, where, q, limit).rows
        .map(itemFrom)
        .filter((item) => { const excluded = exclusions.get(item.projectId); return !excluded || !excludedByPolicy(item, excluded); });
      const items = matches.slice(0, limit).map((item) => listItem(item, q));
      noteUse(items.map((item) => item.id));
      return { items, total: matches.length, searchedProjectIds: searched };
    },
    get(scope, id) {
      assertScope(scope);
      const row = grantedRow(scope, id);
      return row ? itemFrom(row) : undefined;
    },
    shortId(scope, id) { assertScope(scope); return shortId(scope, id); },
    create(scope, input, options = {}) {
      assertScope(scope);
      if (input.projectId !== scope.projectId) fail("project scope mismatch", "forbidden");
      const target = options.placement ?? { layer: "project" };
      if (!grantsOf(scope).some((grant) => grantKey(grant) === grantKey(target))) fail("memory layer is not granted", "forbidden");
      if (options.shareProposed && target.layer !== "person") fail("only a personal note can be proposed for the shared memory");
      const placement = placementOf(scope, target);
      const authoredBy = authorOf(options.authoredBy);
      const approver = options.approver?.userId;
      if (approver !== undefined && (typeof approver !== "string" || !approver.trim() || approver.length > 128)) fail("approver is invalid");
      if (placement.layer === "agent") noteAgentProject(scope, placement.ownerId);
      const duplicate = ensureIdempotency(scope, input.idempotencyKey, input.requestFingerprint);
      if (duplicate) return duplicate;
      const normalized = normalizeInput(input);
      if (normalized.lifecycle !== "candidate" && normalized.lifecycle !== "active") fail("new memory lifecycle is invalid");
      const existing = db.prepare("SELECT * FROM memory_records WHERE space_id=? AND project_id=? AND layer=? AND owner_id=? AND title=? AND body=? AND category=? AND lifecycle != 'forgotten' ORDER BY lifecycle='active' DESC").get(scope.spaceId, placement.projectId, placement.layer, placement.ownerId, normalized.title, normalized.body, normalized.category) as MemoryRow | undefined;
      // An agent told to remember what it only guessed, or had put away, knows it
      // now: "duplicate" would leave a record nothing recalls. What a person put
      // away is locked and stays there.
      if (existing && placement.layer === "agent" && normalized.lifecycle === "active" && existing.lifecycle !== "active" && existing.user_locked !== 1) {
        return updateRecord(scope, {
          id: existing.id, projectId: scope.projectId, expectedRevision: Number(existing.revision), patch: { lifecycle: "active" },
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey, requestFingerprint: input.requestFingerprint } : {}),
        }, "agent");
      }
      return tx(db, () => {
        const policy = policyRow(scope);
        if (existing) {
          const receipt: MemoryReceiptDto = { operationId: input.idempotencyKey ?? randomUUID(), status: "duplicate", memoryId: existing.id, revision: existing.revision, generation: policy.generation, digest: digest(existing.body) };
          saveIdempotency(scope, input.idempotencyKey, input.requestFingerprint, receipt); return receipt;
        }
        // An agent writes on its own, so what its owner made it forget would
        // come back with the next run. Not bound to the idempotency key: once
        // the owner restores or purges the record, the same call may succeed.
        if (placement.layer === "agent" && agentForgot(scope.spaceId, placement.ownerId, normalized.body)) {
          return { operationId: input.idempotencyKey ?? randomUUID(), status: "denied", generation: policy.generation, message: "forgotten" };
        }
        const id = randomUUID(); const t = now();
        const item: MemoryRecordDto = {
          id, projectId: placement.projectId, ...normalized, revision: 1, createdAt: t, updatedAt: t,
          layer: placement.layer, ...(placement.ownerId ? { ownerId: placement.ownerId } : {}), ...(authoredBy ? { authoredBy } : {}),
          ...(approver && normalized.lifecycle === "active" ? { approvedBy: { userId: approver.trim(), at: t } } : {}),
          ...(options.shareProposed ? { shareProposedAt: t } : {}),
        };
        insertRecord(scope.spaceId, item, placement, authoredBy);
        const dataRevision = bump(scope);
        const receipt: MemoryReceiptDto = { operationId: input.idempotencyKey ?? randomUUID(), status: "committed", memoryId: id, revision: 1, generation: policy.generation, digest: digest(json(item)) };
        saveIdempotency(scope, input.idempotencyKey, input.requestFingerprint, receipt); void dataRevision; return receipt;
      });
    },
    update(scope, input, actor = "user") {
      return updateRecord(scope, input, actor);
    },
    review(scope, id, expectedRevision, lifecycle, approver) {
      const approvedBy = approver && lifecycle === "active" ? { userId: approver.userId, at: now() } : undefined;
      if (approvedBy && (typeof approvedBy.userId !== "string" || !approvedBy.userId.trim() || approvedBy.userId.length > 128)) fail("approver is invalid");
      return updateRecord(scope, { id, projectId: scope.projectId, expectedRevision, patch: { lifecycle } } as MemoryPatchInput, "user", approvedBy);
    },
    standing(scope, id, expectedRevision, lifecycle) {
      assertScope(scope);
      const row = grantedRow(scope, id) as MemoryRow | undefined;
      if (!row) fail("memory record not found", "not-found");
      const loaded = row as MemoryRow;
      if (loaded.layer !== "agent" || scope.principalId !== `agent:${loaded.owner_id}`) fail("only an agent's own records", "forbidden");
      if (loaded.pinned === 1) fail("memory record is pinned", "forbidden");
      const from = lifecycle === "active" ? "superseded" : "active";
      if (loaded.lifecycle !== from) fail(`memory record is not ${from}`, "conflict");
      return updateRecord(scope, { id: loaded.id, projectId: scope.projectId, expectedRevision, patch: { lifecycle } } as MemoryPatchInput, "agent");
    },
    restore(scope, id, expectedRevision, sourceRevision) {
      assertScope(scope);
      const row = grantedRow(scope, id);
      if (!row) fail("memory record not found", "not-found");
      const loaded = row as MemoryRow; id = loaded.id;
      if (Number(loaded.revision) !== expectedRevision) fail("memory record changed since it was loaded", "conflict");
      const source = db.prepare("SELECT payload FROM memory_revisions WHERE record_id=? AND project_id=? AND revision=?").get(loaded.id, loaded.project_id, sourceRevision) as unknown as { payload: string } | undefined;
      if (!source) fail("memory revision not found", "not-found");
      const sourceRow = source as { payload: string };
      const restored = parse<MemoryRecordDto | undefined>(sourceRow.payload, undefined);
      if (!restored || restored.id !== id) fail("memory revision is invalid", "invalid-data");
      const restoredItem = restored as MemoryRecordDto;
      return tx(db, () => {
        const t = now();
        // A revision restores content only; the record never changes layer,
        // owner or provenance.
        const current = itemFrom(loaded);
        const { layer: _layer, ownerId: _ownerId, authoredBy: _authoredBy, approvedBy: _approvedBy, ...content } = restoredItem;
        const next: MemoryRecordDto = { ...content, projectId: current.projectId, revision: expectedRevision + 1, updatedAt: t, userLocked: true,
          layer: current.layer ?? "project", ...(current.ownerId ? { ownerId: current.ownerId } : {}), ...(current.authoredBy ? { authoredBy: current.authoredBy } : {}), ...(current.approvedBy ? { approvedBy: current.approvedBy } : {}) };
        const result = db.prepare(`UPDATE memory_records SET title=?,body=?,category=?,tags=?,aliases=?,applicability=?,sources=?,lifecycle=?,evidence=?,freshness=?,pinned=?,user_locked=?,revision=?,updated_at=?,about=? WHERE id=? AND project_id=? AND space_id=? AND revision=?`).run(
          next.title, next.body, next.category, json(next.tags), json(next.aliases), json(next.applicability), json(next.sources), next.lifecycle, next.evidence, next.freshness, next.pinned ? 1 : 0, 1, next.revision, t, next.about ?? null, id, current.projectId, scope.spaceId, expectedRevision,
        );
        if (Number(result.changes) !== 1) fail("memory record changed since it was loaded", "conflict");
        keep(loaded, t); updateFts(next); const policy = policyRow(scope); bump(scope);
        return { operationId: randomUUID(), status: "committed", memoryId: id, revision: next.revision, generation: policy.generation, digest: digest(json(next)) };
      });
    },
    forget(scope, input) {
      assertScope(scope); const row = grantedRow(scope, input.id);
      if (!row) fail("memory record not found", "not-found");
      const loaded = row as MemoryRow;
      if (loaded.revision !== input.expectedRevision) fail("memory record changed since it was loaded", "conflict");
      return tx(db, () => {
        const policy = policyRow(scope); const t = now(); const generation = randomUUID();
        const result = db.prepare("UPDATE memory_records SET lifecycle='forgotten', revision=revision+1, updated_at=? WHERE id=? AND project_id=? AND space_id=? AND revision=?").run(t, loaded.id, loaded.project_id, scope.spaceId, input.expectedRevision);
        if (Number(result.changes) !== 1) fail("memory record changed since it was loaded", "conflict");
        keep(loaded, t); db.prepare("DELETE FROM memory_fts WHERE rowid=?").run(loaded.n);
        for (const key of input.sourceKeys ?? sourceKeys(parse<MemorySourceRef[]>(loaded.sources, []))) db.prepare("INSERT OR REPLACE INTO memory_tombstones(space_id,project_id,source_key,generation,reason,created_at) VALUES(?,?,?,?,?,?)").run(scope.spaceId, scope.projectId, key, generation, "forgotten", t);
        db.prepare("UPDATE memory_policy SET generation=?, settings_revision=settings_revision+1, updated_at=? WHERE space_id=? AND project_id=? AND generation=?").run(generation, t, scope.spaceId, scope.projectId, policy.generation);
        db.prepare("UPDATE memory_harvest_jobs SET status='stale', lease_owner=NULL, lease_expires_at=NULL WHERE space_id=? AND project_id=? AND status IN ('pending','leased')").run(scope.spaceId, scope.projectId);
        bump(scope); return { operationId: randomUUID(), status: "committed", memoryId: loaded.id, revision: input.expectedRevision + 1, generation };
      });
    },
    clear(scope, expectedGeneration) {
      assertScope(scope);
      return tx(db, () => {
        const policy = policyRow(scope); if (policy.generation !== expectedGeneration) fail("memory generation changed", "conflict");
        const generation = randomUUID(); const t = now();
        // Clear resets the project's own memory; Space, agent and personal
        // records are not the project's to erase.
        const rows = db.prepare("SELECT * FROM memory_records WHERE space_id=? AND project_id=? AND layer='project' AND lifecycle != 'forgotten'").all(scope.spaceId, scope.projectId) as unknown as MemoryRow[];
        for (const row of rows) {
          const current = itemFrom(row);
          const next: MemoryRecordDto = { ...current, lifecycle: "forgotten", revision: current.revision + 1, updatedAt: t };
          db.prepare("UPDATE memory_records SET lifecycle='forgotten', revision=?, updated_at=? WHERE id=? AND space_id=? AND project_id=? AND revision=?").run(next.revision, t, next.id, scope.spaceId, scope.projectId, current.revision);
          keep(row, t); db.prepare("DELETE FROM memory_fts WHERE rowid=?").run(row.n);
        }
        db.prepare("INSERT OR REPLACE INTO memory_tombstones(space_id,project_id,source_key,generation,reason,created_at) VALUES(?,?,?,?,?,?)").run(scope.spaceId, scope.projectId, "project-clear", generation, "clear", t);
        db.prepare("UPDATE memory_policy SET generation=?, settings_revision=settings_revision+1, harvesting='paused', updated_at=? WHERE space_id=? AND project_id=? AND generation=?").run(generation, t, scope.spaceId, scope.projectId, expectedGeneration);
        db.prepare("UPDATE memory_harvest_jobs SET status='stale', lease_owner=NULL, lease_expires_at=NULL WHERE space_id=? AND project_id=? AND status IN ('pending','leased')").run(scope.spaceId, scope.projectId);
        bump(scope); return { operationId: randomUUID(), status: "committed", generation };
      });
    },
    recall(scope, input) {
      assertScope(scope); const policy = policyFrom(policyRow(scope));
      const empty = (status: MemoryContribution["status"], reasons: string[]): MemoryContribution => ({ status, selected: [], omittedCount: 0, estimate: { bytes: 0, estimated: true }, dataRevision: String((db.prepare("SELECT data_revision FROM memory_meta WHERE space_id=?").get(scope.spaceId) as { data_revision?: number } | undefined)?.data_revision ?? 0), settingsRevision: policy.settingsRevision, generation: policy.generation, digest: digest(`${status}:${policy.generation}`), reasons });
      if (policy.mode === "off") return empty("blocked", ["memory-off"]);
      const maxRecords = Math.max(0, Math.min(input.maxRecords ?? policy.contextBudget.maxRecords, MAX_RECALL_RECORDS));
      const maxBytes = Math.max(0, Math.min(input.maxBytes ?? policy.contextBudget.maxBytes, MAX_RECALL_BYTES));
      if (!maxRecords || !maxBytes) return empty("empty", ["budget-zero"]);
      const queryText = [input.intent, ...(input.modules ?? []), ...(input.paths ?? []), input.error ?? "", ...(input.workingContext ?? [])].filter(Boolean).join(" ");
      // A prompt is mostly words every note uses. The query keeps the ones that
      // tell notes apart, so a long request is not answered with whatever
      // shares its filler.
      const frequency = new Map<string, number>();
      const frequencyOf = (needle: string): number => {
        let known = frequency.get(needle);
        if (known === undefined) { known = noteFrequency(needle); frequency.set(needle, known); }
        return known;
      };
      const indexed = Number((db.prepare("SELECT count(*) AS count FROM memory_fts").get() as { count: number }).count);
      const common = Math.max(COMMON_WORD_FLOOR, indexed * COMMON_WORD_SHARE);
      const tokens = queryTokens(queryText).filter((token) => {
        const notes = frequencyOf(stemOf(token) ?? token);
        return notes > 0 && notes <= common;
      });
      const rare = (needle: string): boolean => frequencyOf(needle) <= RARE_WORD_NOTES;
      const ranked = tokens.length ? rankedActiveRows(scope, queryText, 0, tokens) : { rows: [] as MemoryRow[], degraded: false };
      const degraded = ranked.degraded;
      let rows = ranked.rows;
      if (!tokens.length) {
        const layers = layerClause(scope);
        rows = db.prepare(`SELECT * FROM memory_records WHERE space_id=? AND ${layers.sql} AND lifecycle='active' AND pinned=1 ORDER BY updated_at DESC LIMIT 64`).all(scope.spaceId, ...layers.params) as unknown as MemoryRow[];
      }
      const exclusions = policy.exclusions;
      const earnedRows = new Map<number, boolean>();
      // Pinned notes are the person's own choice; the rest must earn a place.
      const earned = (row: MemoryRow): boolean => {
        if (row.pinned === 1 || degraded || !tokens.length) return true;
        let known = earnedRows.get(row.n);
        if (known === undefined) { known = relevant(row, tokens, rare); earnedRows.set(row.n, known); }
        return known;
      };
      const best = rows.find((row) => row.pinned !== 1 && row.score !== undefined && earned(row))?.score;
      const selected: RecalledNote[] = [];
      let considered = 0;
      for (const row of rows) {
        if (!earned(row)) continue;
        if (row.pinned !== 1 && best !== undefined && row.score !== undefined && row.score > best * RECALL_SCORE_FLOOR) continue;
        const item = itemFrom(row);
        if (excludedByPolicy(item, exclusions)) continue;
        considered++;
        if (selected.length >= maxRecords) continue;
        const reason = item.pinned ? "pinned" : (degraded ? "bounded-lexical-fallback" : "fts");
        const note = (text: string, truncated: boolean): RecalledNote => ({ memoryId: item.id, revision: item.revision, digest: digest(json(item)), reason, text, handle: shortId(scope, item.id), ...(truncated ? { truncated: true } : {}), ...(item.layer === "person" ? { layer: item.layer } : {}), ...(item.about ? { about: item.about } : {}), ...(item.freshness === "needs-review" ? { stale: true as const } : {}) });
        const fits = (candidate: RecalledNote): boolean => bytes(memoryEnvelope([...selected, candidate], input.explain)) <= maxBytes;
        const whole = note(`${item.title}\n${item.body.trim()}`, false);
        if (bytes(item.title) + bytes(item.body) <= RECALL_INLINE_BYTES && fits(whole)) { selected.push(whole); continue; }
        // The opening, shortened until it fits what is left of the budget.
        for (let chars = RECALL_GIST_CHARS; chars >= 24; chars = Math.floor(chars / 2)) {
          const opening = note(`${item.title}\n${gistOf(item.body, chars)}… (${sizeLabel(bytes(item.body))} in all)`, true);
          if (fits(opening)) { selected.push(opening); break; }
        }
      }
      const modelVisibleText = selected.length ? memoryEnvelope(selected, input.explain) : undefined;
      noteUse(selected.map((note) => note.memoryId));
      const status = selected.length ? (degraded ? "degraded" : "selected") : (degraded ? "degraded" : "empty");
      return { status, ...(modelVisibleText ? { modelVisibleText } : {}), selected: selected.map(({ handle: _handle, ...note }) => note), omittedCount: Math.max(0, considered - selected.length), estimate: { bytes: bytes(modelVisibleText ?? ""), estimated: true }, dataRevision: String((db.prepare("SELECT data_revision FROM memory_meta WHERE space_id=?").get(scope.spaceId) as { data_revision?: number } | undefined)?.data_revision ?? 0), settingsRevision: policy.settingsRevision, generation: policy.generation, digest: digest(modelVisibleText ?? `${status}:${policy.generation}`), reasons: [degraded ? "fts-unavailable" : "fts"] };
    },
    enqueueHarvest(scope, input) {
      assertScope(scope); if (input.spaceId !== scope.spaceId || input.projectId !== scope.projectId) fail("harvest scope mismatch", "forbidden");
      if (!input.jobKey || !Number.isSafeInteger(input.sourceStartSeq) || !Number.isSafeInteger(input.sourceEndSeq) || input.sourceEndSeq < input.sourceStartSeq) fail("harvest source range is invalid");
      const policy = policyRow(scope); const t = now();
      tx(db, () => db.prepare(`INSERT OR IGNORE INTO memory_harvest_jobs(job_key,space_id,project_id,session_id,source_start_seq,source_end_seq,source_digest,policy_generation,extractor_version,status,next_attempt_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?)`).run(input.jobKey, scope.spaceId, scope.projectId, input.sessionId, input.sourceStartSeq, input.sourceEndSeq, input.sourceDigest, input.policyGeneration || policy.generation, input.extractorVersion, input.nextAttemptAt ?? t));
      return apiJob(db.prepare("SELECT * FROM memory_harvest_jobs WHERE job_key=?").get(input.jobKey) as unknown as JobRow);
    },
    harvestCursor(scope, sessionId) {
      assertScope(scope);
      if (!sessionId.trim()) fail("harvest session is required");
      const row = db.prepare("SELECT session_id, next_seq, policy_generation, checkpoint_digest FROM memory_harvest_cursors WHERE space_id=? AND project_id=? AND session_id=?").get(scope.spaceId, scope.projectId, sessionId) as { session_id: string; next_seq: number; policy_generation: string; checkpoint_digest: string | null } | undefined;
      if (!row) return undefined;
      return { sessionId: row.session_id, nextSeq: Number(row.next_seq), policyGeneration: row.policy_generation, ...(row.checkpoint_digest ? { checkpointDigest: row.checkpoint_digest } : {}) };
    },
    resetHarvestCursor(scope, sessionId, policyGeneration, nextSeq) {
      assertScope(scope);
      if (!sessionId.trim() || !policyGeneration.trim() || !Number.isSafeInteger(nextSeq) || nextSeq < 1) fail("harvest cursor is invalid");
      tx(db, () => db.prepare(`INSERT INTO memory_harvest_cursors(space_id,project_id,session_id,next_seq,policy_generation,checkpoint_digest,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(space_id,project_id,session_id) DO UPDATE SET next_seq=excluded.next_seq, policy_generation=excluded.policy_generation, checkpoint_digest=excluded.checkpoint_digest, updated_at=excluded.updated_at`).run(scope.spaceId, scope.projectId, sessionId, nextSeq, policyGeneration, null, now()));
      return { sessionId, nextSeq, policyGeneration };
    },
    claimHarvest(scope, owner, leaseMs = 30_000, at = now()) {
      assertScope(scope); if (!owner.trim()) fail("harvest lease owner is required");
      return tx(db, () => {
        db.prepare("UPDATE memory_harvest_jobs SET status='failed', error_code='attempt-limit', lease_owner=NULL, lease_expires_at=NULL WHERE space_id=? AND project_id=? AND status='pending' AND attempts>=3").run(scope.spaceId, scope.projectId);
        const row = db.prepare(`SELECT * FROM memory_harvest_jobs WHERE space_id=? AND project_id=? AND status IN ('pending','leased') AND (status='pending' OR (status='leased' AND lease_expires_at <= ?)) AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY source_end_seq LIMIT 1`).get(scope.spaceId, scope.projectId, at, at) as JobRow | undefined;
        if (!row) return undefined;
        const updated = db.prepare("UPDATE memory_harvest_jobs SET status='leased', lease_owner=?, lease_expires_at=?, attempts=attempts+1 WHERE job_key=? AND (lease_owner IS NULL OR lease_expires_at <= ?)").run(owner, at + leaseMs, row.job_key, at);
        if (Number(updated.changes) !== 1) return undefined;
        return apiJob(db.prepare("SELECT * FROM memory_harvest_jobs WHERE job_key=?").get(row.job_key) as unknown as JobRow);
      });
    },
    commitHarvest(scope, jobKey, owner, policyGeneration, records, receiptId, checkpointDigest, nextSeq, target = { layer: "project" }) {
      assertScope(scope);
      if (!grantsOf(scope).some((grant) => grantKey(grant) === grantKey(target))) fail("memory layer is not granted", "forbidden");
      const placement = placementOf(scope, target);
      if (!jobKey.trim() || !owner.trim() || !policyGeneration.trim() || !receiptId.trim() || !checkpointDigest.trim() || !Number.isSafeInteger(nextSeq) || nextSeq < 1) fail("harvest commit is invalid");
      const normalized = records.map((record) => ({ ...normalizeInput({ ...record, projectId: scope.projectId }), idempotencyKey: record.idempotencyKey, requestFingerprint: record.requestFingerprint }));
      return tx(db, () => {
        const policy = policyRow(scope);
        if (policy.generation !== policyGeneration) fail("harvest generation changed", "stale-generation");
        const job = db.prepare("SELECT session_id, source_end_seq FROM memory_harvest_jobs WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=? AND policy_generation=?").get(jobKey, scope.spaceId, scope.projectId, owner, policyGeneration) as { session_id: string; source_end_seq: number } | undefined;
        if (!job) fail("harvest lease is no longer active", "stale-lease");
        let committed = 0; let duplicates = 0; const t = now();
        for (const item of normalized) {
          const idem = db.prepare("SELECT fingerprint, receipt FROM memory_idempotency WHERE project_id=? AND operation_key=?").get(scope.projectId, item.idempotencyKey) as { fingerprint: string; receipt: string } | undefined;
          if (idem) {
            if (idem.fingerprint !== item.requestFingerprint) fail("idempotency key is already bound to another payload", "conflict");
            duplicates++; continue;
          }
          const existing = db.prepare("SELECT id FROM memory_records WHERE space_id=? AND project_id=? AND layer=? AND owner_id=? AND title=? AND body=? AND category=? AND lifecycle != 'forgotten'").get(scope.spaceId, placement.projectId, placement.layer, placement.ownerId, item.title, item.body, item.category) as { id: string } | undefined;
          const operationId = `${jobKey}:${item.idempotencyKey}`;
          if (existing) {
            const receipt: MemoryReceiptDto = { operationId, status: "duplicate", memoryId: existing.id, generation: policy.generation };
            db.prepare("INSERT INTO memory_idempotency(project_id,operation_key,fingerprint,receipt,created_at) VALUES(?,?,?,?,?)").run(scope.projectId, item.idempotencyKey, item.requestFingerprint, json(receipt), t);
            duplicates++; continue;
          }
          const id = randomUUID();
          const { idempotencyKey: _idempotencyKey, requestFingerprint: _requestFingerprint, ...normalizedItem } = item;
          const authoredBy: MemoryAuthor = { kind: "system", via: "harvest" };
          const record: MemoryRecordDto = { id, projectId: placement.projectId, ...normalizedItem, userLocked: false, revision: 1, createdAt: t, updatedAt: t, layer: placement.layer, ...(placement.ownerId ? { ownerId: placement.ownerId } : {}), authoredBy };
          insertRecord(scope.spaceId, record, placement, authoredBy);
          const receipt: MemoryReceiptDto = { operationId, status: "committed", memoryId: id, revision: 1, generation: policy.generation, digest: digest(json(record)) };
          db.prepare("INSERT INTO memory_idempotency(project_id,operation_key,fingerprint,receipt,created_at) VALUES(?,?,?,?,?)").run(scope.projectId, item.idempotencyKey, item.requestFingerprint, json(receipt), t);
          committed++;
        }
        db.prepare("UPDATE memory_harvest_jobs SET status='processed', lease_owner=NULL, lease_expires_at=NULL, receipt_id=?, checkpoint_digest=?, error_code=NULL WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=? AND policy_generation=?").run(receiptId, checkpointDigest, jobKey, scope.spaceId, scope.projectId, owner, policyGeneration);
        db.prepare(`INSERT INTO memory_harvest_cursors(space_id,project_id,session_id,next_seq,policy_generation,checkpoint_digest,updated_at) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(space_id,project_id,session_id) DO UPDATE SET next_seq=MAX(next_seq, excluded.next_seq), policy_generation=excluded.policy_generation, checkpoint_digest=excluded.checkpoint_digest, updated_at=excluded.updated_at`).run(scope.spaceId, scope.projectId, job!.session_id, nextSeq, policyGeneration, checkpointDigest, t);
        if (committed) bump(scope);
        return { committed, duplicates };
      });
    },
    skipHarvest(scope, jobKey, owner, policyGeneration, checkpointDigest, nextSeq) {
      assertScope(scope);
      if (!jobKey.trim() || !owner.trim() || !policyGeneration.trim() || !checkpointDigest.trim() || !Number.isSafeInteger(nextSeq) || nextSeq < 1) fail("harvest skip is invalid");
      return tx(db, () => {
        const policy = policyRow(scope);
        if (policy.generation !== policyGeneration) fail("harvest generation changed", "stale-generation");
        const job = db.prepare("SELECT session_id FROM memory_harvest_jobs WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=? AND policy_generation=?").get(jobKey, scope.spaceId, scope.projectId, owner, policyGeneration) as { session_id: string } | undefined;
        if (!job) fail("harvest lease is no longer active", "stale-lease");
        const t = now();
        db.prepare("UPDATE memory_harvest_jobs SET status='skipped', lease_owner=NULL, lease_expires_at=NULL, receipt_id=NULL, checkpoint_digest=?, error_code='remember-off' WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=? AND policy_generation=?").run(checkpointDigest, jobKey, scope.spaceId, scope.projectId, owner, policyGeneration);
        db.prepare(`INSERT INTO memory_harvest_cursors(space_id,project_id,session_id,next_seq,policy_generation,checkpoint_digest,updated_at) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(space_id,project_id,session_id) DO UPDATE SET next_seq=MAX(next_seq, excluded.next_seq), policy_generation=excluded.policy_generation, checkpoint_digest=excluded.checkpoint_digest, updated_at=excluded.updated_at`).run(scope.spaceId, scope.projectId, job!.session_id, nextSeq, policyGeneration, checkpointDigest, t);
        return true;
      });
    },
    reserveUtilityCall(scope, maxOutputTokens) {
      assertScope(scope);
      if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0 || maxOutputTokens > 4_096) fail("utility output budget is invalid");
      return tx(db, () => {
        const policy = policyRow(scope);
        if (Number(policy.utility_max_calls) <= Number(policy.utility_used_calls) + Number(policy.utility_reserved_calls)) fail("utility call budget exhausted", "utility-budget-exhausted");
        const reservationId = randomUUID(); const t = now();
        const result = db.prepare("UPDATE memory_policy SET utility_reserved_calls=utility_reserved_calls+1, updated_at=? WHERE space_id=? AND project_id=? AND utility_max_calls > utility_used_calls + utility_reserved_calls").run(t, scope.spaceId, scope.projectId);
        if (Number(result.changes) !== 1) fail("utility call budget exhausted", "utility-budget-exhausted");
        db.prepare("INSERT INTO memory_utility_reservations(reservation_id,space_id,project_id,generation,max_output_tokens,state,created_at,updated_at) VALUES(?,?,?,?,?,'reserved',?,?)").run(reservationId, scope.spaceId, scope.projectId, policy.generation, maxOutputTokens, t, t);
        return { reservationId, generation: policy.generation, maxOutputTokens };
      });
    },
    reconcileUtilityCall(scope, reservationId, outcome) {
      assertScope(scope);
      if (!reservationId.trim() || !["consumed", "released"].includes(outcome)) fail("utility reservation is invalid");
      tx(db, () => {
        const row = db.prepare("SELECT state FROM memory_utility_reservations WHERE reservation_id=? AND space_id=? AND project_id=?").get(reservationId, scope.spaceId, scope.projectId) as { state: string } | undefined;
        if (!row) fail("utility reservation not found", "not-found");
        if (row!.state !== "reserved") return;
        const t = now();
        const consumed = outcome === "consumed";
        const result = db.prepare("UPDATE memory_policy SET utility_reserved_calls=MAX(0, utility_reserved_calls-1), utility_used_calls=utility_used_calls+?, updated_at=? WHERE space_id=? AND project_id=?").run(consumed ? 1 : 0, t, scope.spaceId, scope.projectId);
        if (Number(result.changes) !== 1) fail("utility policy is unavailable", "unavailable");
        db.prepare("UPDATE memory_utility_reservations SET state=?, updated_at=? WHERE reservation_id=? AND state='reserved'").run(outcome, t, reservationId);
      });
    },
    completeHarvest(scope, jobKey, owner, receiptId, checkpointDigest) {
      assertScope(scope); const policy = policyRow(scope);
      return tx(db, () => Number(db.prepare("UPDATE memory_harvest_jobs SET status='processed', lease_owner=NULL, lease_expires_at=NULL, receipt_id=?, checkpoint_digest=?, error_code=NULL WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=? AND policy_generation=?").run(receiptId, checkpointDigest, jobKey, scope.spaceId, scope.projectId, owner, policy.generation).changes) === 1);
    },
    failHarvest(scope, jobKey, owner, errorCode, retryAt = now() + 5_000, terminalStatus = "pending") {
      assertScope(scope); return tx(db, () => Number(db.prepare("UPDATE memory_harvest_jobs SET status=?, lease_owner=NULL, lease_expires_at=NULL, next_attempt_at=?, error_code=? WHERE job_key=? AND space_id=? AND project_id=? AND status='leased' AND lease_owner=?").run(terminalStatus, terminalStatus === "pending" ? retryAt : null, errorCode.slice(0, 120), jobKey, scope.spaceId, scope.projectId, owner).changes) === 1);
    },
    exportProject(scope, options = {}) {
      assertScope(scope); const lifecycle = options.includeArchived ? "lifecycle != 'forgotten'" : (options.includeCandidates ? "lifecycle IN ('active','candidate')" : "lifecycle='active'");
      // The recovery export covers the project's own memory, as clear does.
      const rows = db.prepare(`SELECT * FROM memory_records WHERE space_id=? AND project_id=? AND layer='project' AND ${lifecycle} ORDER BY updated_at`).all(scope.spaceId, scope.projectId) as unknown as MemoryRow[];
      return { format: "memory-json-v1", projectId: scope.projectId, generation: policyRow(scope).generation, exportedAt: now(), records: rows.map(itemFrom) };
    },
    importPreview(scope, input) {
      assertScope(scope); if (input.projectId !== scope.projectId || input.format !== "memory-json-v1" || !Array.isArray(input.records) || input.records.length > 1_000) fail("invalid memory import");
      let duplicates = 0; let conflicts = 0; let invalid = 0;
      for (const record of input.records) {
        try { normalizeInput({ ...record, projectId: scope.projectId }); } catch { invalid++; continue; }
        const row = db.prepare("SELECT body, title, category FROM memory_records WHERE space_id=? AND project_id=? AND layer='project' AND id=?").get(scope.spaceId, scope.projectId, record.id) as { body: string; title: string; category: string } | undefined;
        if (!row) continue; if (row.body === record.body && row.title === record.title && row.category === record.category) duplicates++; else conflicts++;
      }
      return { duplicates, conflicts, invalid };
    },
    importRecords(scope, input, mode = "merge") {
      assertScope(scope);
      if (mode !== "merge" && mode !== "replace") fail("invalid memory import mode");
      const preview = api.importPreview(scope, input);
      if (preview.invalid) fail("memory import contains invalid records");
      return tx(db, () => {
        const t = now(); const policy = policyRow(scope); let imported = 0;
        for (const record of input.records) {
          const normalized = normalizeInput({ ...record, projectId: scope.projectId });
          const existing = db.prepare("SELECT * FROM memory_records WHERE id=? AND space_id=? AND project_id=? AND layer='project'").get(record.id, scope.spaceId, scope.projectId) as MemoryRow | undefined;
          if (existing && mode === "merge") continue;
          // An id held by a record outside this project's layer is never
          // overwritten or shadowed by an import.
          if (!existing && db.prepare("SELECT 1 FROM memory_records WHERE id=?").get(record.id)) fail("memory import id is already in use", "conflict");
          if (existing) {
            const nextRevision = Number(existing.revision) + 1;
            db.prepare(`UPDATE memory_records SET title=?,body=?,category=?,tags=?,aliases=?,applicability=?,sources=?,lifecycle=?,evidence=?,freshness=?,pinned=?,user_locked=1,revision=?,updated_at=? WHERE id=? AND space_id=? AND project_id=?`).run(
              normalized.title, normalized.body, normalized.category, json(normalized.tags), json(normalized.aliases), json(normalized.applicability), json(normalized.sources), normalized.lifecycle, normalized.evidence, normalized.freshness, normalized.pinned ? 1 : 0, nextRevision, t, record.id, scope.spaceId, scope.projectId,
            );
            const next: MemoryRecordDto = { ...itemFrom(existing), ...normalized, id: record.id, projectId: scope.projectId, revision: nextRevision, createdAt: Number(existing.created_at), updatedAt: t, userLocked: true };
            keep(existing, t); updateFts(next); imported++; continue;
          }
          const authoredBy: MemoryAuthor = { kind: "system", via: "import" };
          const next: MemoryRecordDto = { ...normalized, id: record.id, projectId: scope.projectId, revision: 1, createdAt: t, updatedAt: t, userLocked: true, layer: "project", authoredBy };
          insertRecord(scope.spaceId, next, { layer: "project", ownerId: "" }, authoredBy); imported++;
        }
        if (imported) bump(scope);
        return { operationId: randomUUID(), status: "committed", generation: policy.generation, message: `imported ${imported} record(s)` };
      });
    },
    moveToLayer(scope, id, expectedRevision, target) {
      assertScope(scope);
      if (!grantsOf(scope).some((grant) => grantKey(grant) === grantKey(target))) fail("memory layer is not granted", "forbidden");
      const row = grantedRow(scope, id);
      if (!row) fail("memory record not found", "not-found");
      const loaded = row as MemoryRow; id = loaded.id;
      if (Number(loaded.revision) !== expectedRevision) fail("memory record changed since it was loaded", "conflict");
      if (loaded.lifecycle === "forgotten") fail("forgotten memory requires explicit restoration", "conflict");
      const placement = placementOf(scope, target);
      return tx(db, () => {
        const t = now();
        const result = db.prepare("UPDATE memory_records SET layer=?, owner_id=?, project_id=?, revision=revision+1, updated_at=? WHERE id=? AND space_id=? AND revision=?").run(placement.layer, placement.ownerId, placement.projectId, t, id, scope.spaceId, expectedRevision);
        if (Number(result.changes) !== 1) fail("memory record changed since it was loaded", "conflict");
        db.prepare("UPDATE memory_revisions SET project_id=? WHERE record_id=?").run(placement.projectId, id);
        const next = itemFrom({ ...loaded, layer: placement.layer, owner_id: placement.ownerId, project_id: placement.projectId, revision: expectedRevision + 1, updated_at: t });
        keep(loaded, t); bump(scope);
        return { operationId: randomUUID(), status: "committed", memoryId: loaded.id, revision: next.revision, generation: policyRow(scope).generation, digest: digest(json(next)) };
      });
    },
    shareProposals(scope) {
      assertScope(scope);
      const layers = layerClause(scope);
      const rows = db.prepare(`SELECT * FROM memory_records WHERE space_id=? AND ${layers.sql} AND layer='person' AND lifecycle='active' AND share_proposed_at IS NOT NULL ORDER BY share_proposed_at DESC LIMIT 50`).all(scope.spaceId, ...layers.params) as unknown as MemoryRow[];
      return rows.map(itemFrom);
    },
    settleShareProposal(scope, id, expectedRevision, outcome) {
      assertScope(scope);
      const row = grantedRow(scope, id);
      if (!row) fail("memory record not found", "not-found");
      const loaded = row as MemoryRow; id = loaded.id;
      if (loaded.layer !== "person" || (outcome === "kept" && loaded.share_proposed_at === null)) fail("this note is not waiting for a decision", "conflict");
      if (Number(loaded.revision) !== expectedRevision) fail("memory record changed since it was loaded", "conflict");
      return tx(db, () => {
        const t = now(); const lifecycle = outcome === "kept" ? "active" : "archived";
        const result = db.prepare("UPDATE memory_records SET lifecycle=?, share_proposed_at=NULL, revision=revision+1, updated_at=? WHERE id=? AND space_id=? AND revision=?").run(lifecycle, t, id, scope.spaceId, expectedRevision);
        if (Number(result.changes) !== 1) fail("memory record changed since it was loaded", "conflict");
        const next = itemFrom({ ...loaded, lifecycle, share_proposed_at: null, revision: expectedRevision + 1, updated_at: t });
        keep(loaded, t); updateFts(next); bump(scope);
        return { operationId: randomUUID(), status: "committed", memoryId: loaded.id, revision: next.revision, generation: policyRow(scope).generation };
      });
    },
    sessionSourcedRecords(scope, limit = 200) {
      assertScope(scope);
      const rows = db.prepare(`SELECT * FROM memory_records WHERE space_id=? AND project_id=? AND layer='project' AND lifecycle IN ('active','candidate') AND sources LIKE '%"sessionId"%' ORDER BY updated_at DESC LIMIT ?`).all(scope.spaceId, scope.projectId, Math.max(1, Math.min(limit, 500))) as unknown as MemoryRow[];
      return rows.map(itemFrom);
    },
    sharedRecordCount(scope) {
      assertScope(scope);
      return Number((db.prepare("SELECT count(*) AS count FROM memory_records WHERE space_id=? AND project_id=? AND layer='project' AND lifecycle='active'").get(scope.spaceId, scope.projectId) as { count: number }).count);
    },
    personalBytes(scope, userId) {
      assertScope(scope);
      return Number((db.prepare("SELECT coalesce(sum(length(CAST(title AS BLOB))+length(CAST(body AS BLOB))),0) AS size FROM memory_records WHERE space_id=? AND layer='person' AND owner_id=? AND lifecycle!='forgotten'").get(scope.spaceId, userId) as { size: number }).size);
    },
    purgePerson(scope, userId) {
      assertScope(scope);
      return tx(db, () => {
        const rows = db.prepare("SELECT n, id FROM memory_records WHERE space_id=? AND layer='person' AND owner_id=?").all(scope.spaceId, userId) as Array<{ n: number; id: string }>;
        for (const row of rows) {
          db.prepare("DELETE FROM memory_fts WHERE rowid=?").run(row.n);
          db.prepare("DELETE FROM memory_revisions WHERE record_id=?").run(row.id);
          db.prepare("DELETE FROM memory_usage WHERE record_id=?").run(row.id);
          db.prepare("DELETE FROM memory_records WHERE n=?").run(row.n);
        }
        if (rows.length) bump(scope);
        return rows.length;
      });
    },
    purgeAgent(scope, agentId) {
      assertScope(scope); flushUse();
      return tx(db, () => {
        const mine = "FROM memory_records WHERE space_id=? AND layer='agent' AND owner_id=?";
        const rows = db.prepare(`SELECT n, id ${mine}`).all(scope.spaceId, agentId) as Array<{ n: number; id: string }>;
        // Receipts have no record column; theirs is inside the receipt.
        db.prepare(`DELETE FROM memory_idempotency WHERE json_extract(receipt, '$.memoryId') IN (SELECT id ${mine})`).run(scope.spaceId, agentId);
        for (const row of rows) {
          db.prepare("DELETE FROM memory_fts WHERE rowid=?").run(row.n);
          db.prepare("DELETE FROM memory_revisions WHERE record_id=?").run(row.id);
          db.prepare("DELETE FROM memory_usage WHERE record_id=?").run(row.id);
          db.prepare("DELETE FROM memory_records WHERE n=?").run(row.n);
        }
        const upkeep = agentUpkeepScope(scope.spaceId, agentId).projectId;
        for (const table of ["memory_upkeep", "memory_upkeep_changes", "memory_upkeep_verdicts"]) {
          db.prepare(`DELETE FROM ${table} WHERE space_id=? AND project_id=?`).run(scope.spaceId, upkeep);
        }
        if (rows.length) bump(scope);
        return rows.length;
      });
    },
    noteUse(ids) { noteUse(ids); },
    flushUse() { flushUse(); },
    upkeepState(scope) {
      assertScope(scope);
      return stateOf(scope);
    },
    upkeepUsage(scope) {
      assertScope(scope);
      const target = upkeepTarget(scope);
      const row = db.prepare(`SELECT count(*) AS notes, coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(body AS BLOB))), 0) AS bytes
        FROM memory_records WHERE ${target.where} AND lifecycle IN ('active','candidate')`).get(...target.params) as { notes: number; bytes: number };
      return { notes: Number(row.notes), bytes: Number(row.bytes) };
    },
    upkeepDefaults(scope) {
      assertScope(scope);
      const row = defaultsRow(scope.spaceId);
      return { settings: spaceRules(scope.spaceId), revision: String(row.revision) };
    },
    updateUpkeepDefaults(scope, expectedRevision, patch, at) {
      assertScope(scope);
      const current = defaultsRow(scope.spaceId);
      if (String(current.revision) !== expectedRevision) fail("upkeep rules changed since they were loaded", "conflict");
      const before = spaceRules(scope.spaceId);
      const settings = withoutModel(upkeepSettingsOf(patch, before));
      return tx(db, () => {
        const result = db.prepare("UPDATE memory_upkeep SET settings=?, model_user=NULL, revision=revision+1 WHERE space_id=? AND project_id=? AND revision=?")
          .run(json(settings), scope.spaceId, UPKEEP_DEFAULTS_KEY, current.revision);
        if (Number(result.changes) !== 1) fail("upkeep rules changed since they were loaded", "conflict");
        if (scheduleChanged(before, settings)) {
          // Whatever follows the rules moves to their new schedule at once.
          const rows = db.prepare("SELECT project_id, settings, last_run, own_rules FROM memory_upkeep WHERE space_id=? AND project_id <> ?")
            .all(scope.spaceId, UPKEEP_DEFAULTS_KEY) as Array<Pick<UpkeepRow, "settings" | "last_run" | "own_rules"> & { project_id: string }>;
          const move = db.prepare("UPDATE memory_upkeep SET next_run_at=? WHERE space_id=? AND project_id=?");
          for (const row of rows) {
            const follows = row.project_id.startsWith(PERSONAL_UPKEEP_KEY) ? includedOf(row) : !row.project_id.startsWith("@") && Number(row.own_rules) !== 1;
            if (follows) move.run(nextScheduledRun(settings, at, storedJson<MemoryUpkeepReport>(row.last_run)?.finishedAt), scope.spaceId, row.project_id);
          }
        }
        return { settings: spaceRules(scope.spaceId), revision: String(defaultsRow(scope.spaceId).revision) };
      });
    },
    agentUpkeepOwners() {
      assertOpen();
      const rows = db.prepare("SELECT DISTINCT space_id, owner_id FROM memory_records WHERE layer='agent' AND owner_id != ''").all() as Array<{ space_id: string; owner_id: string }>;
      return rows.filter((row) => !expectedSpaceId || row.space_id === expectedSpaceId).map((row) => row.owner_id);
    },
    agentUpkeepProject(agentId) {
      assertOpen();
      const row = db.prepare("SELECT settings FROM memory_upkeep WHERE project_id=?").get(`${AGENT_UPKEEP_KEY}${agentId}`) as { settings: string } | undefined;
      return row ? storedJson<{ projectId?: string }>(row.settings)?.projectId : undefined;
    },
    personalUpkeepOwners() {
      assertOpen();
      // A range scan, not LIKE: user ids may hold `%` or `_`.
      const rows = db.prepare("SELECT space_id, project_id FROM memory_upkeep WHERE project_id >= ? AND project_id < ?")
        .all(PERSONAL_UPKEEP_KEY, `${PERSONAL_UPKEEP_KEY}￿`) as Array<{ space_id: string; project_id: string }>;
      return rows.filter((row) => !expectedSpaceId || row.space_id === expectedSpaceId).map((row) => row.project_id.slice(PERSONAL_UPKEEP_KEY.length)).filter(Boolean);
    },
    updateUpkeep(scope, expectedRevision, patch, actor) {
      assertScope(scope);
      const person = upkeepPerson(scope) !== undefined;
      const current = upkeepRow(scope);
      if (String(current.revision) !== expectedRevision) fail("upkeep settings changed since they were loaded", "conflict");
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail("upkeep settings must be an object");
      let stored: string;
      let ownRules = Number(current.own_rules) === 1;
      let modelUser = current.model_user;
      if (person) {
        const included = patch.included ?? includedOf(current);
        if (typeof included !== "boolean") fail("included must be true or false");
        stored = json({ included });
      } else {
        const nextOwn = patch.ownRules ?? ownRules;
        if (typeof nextOwn !== "boolean") fail("ownRules must be true or false");
        const own = settingsOfRow(current, MEMORY_UPKEEP_DEFAULTS);
        // Own rules start from the Space's as they stand; while it follows
        // them, a project changes only its model passes.
        const base = nextOwn && !ownRules ? { ...spaceRules(scope.spaceId), modelReview: own.modelReview, modelConsolidation: own.modelConsolidation, modelCallsPerRun: own.modelCallsPerRun } : own;
        const changes = nextOwn ? patch : Object.fromEntries(MEMORY_UPKEEP_MODEL_KEYS.filter((key) => key in patch).map((key) => [key, patch[key]]));
        const settings = upkeepSettingsOf(changes, base);
        stored = json(settings);
        ownRules = nextOwn;
        if ((settings.modelReview || settings.modelConsolidation) && actor) modelUser = actor;
      }
      return tx(db, () => {
        const result = db.prepare("UPDATE memory_upkeep SET settings=?, model_user=?, own_rules=?, revision=revision+1 WHERE space_id=? AND project_id=? AND revision=?")
          .run(stored, modelUser, ownRules ? 1 : 0, scope.spaceId, scope.projectId, current.revision);
        if (Number(result.changes) !== 1) fail("upkeep settings changed since they were loaded", "conflict");
        return stateOf(scope);
      });
    },
    scheduleUpkeep(scope, nextRunAt) {
      assertScope(scope); upkeepRow(scope);
      db.prepare("UPDATE memory_upkeep SET next_run_at=? WHERE space_id=? AND project_id=?").run(nextRunAt, scope.spaceId, scope.projectId);
    },
    finishUpkeep(scope, report, nextRunAt) {
      assertScope(scope); upkeepRow(scope);
      return tx(db, () => {
        db.prepare("UPDATE memory_upkeep SET last_run=?, next_run_at=? WHERE space_id=? AND project_id=?").run(json(report), nextRunAt, scope.spaceId, scope.projectId);
        // Only the last run can be undone. Flags stay: they say which
        // `needs-review` marks upkeep may lift again.
        db.prepare("DELETE FROM memory_upkeep_changes WHERE space_id=? AND project_id=? AND run_id != ? AND action != 'flagged'").run(scope.spaceId, scope.projectId, report.runId);
        return stateOf(scope);
      });
    },
    upkeepRecords(scope, limit = 3_000) {
      assertScope(scope); flushUse();
      const target = upkeepTarget(scope, "m.");
      const rows = db.prepare(`SELECT m.*, coalesce(u.uses, 0) AS uses, u.last_used_at AS last_used_at FROM memory_records m LEFT JOIN memory_usage u ON u.record_id=m.id
        WHERE ${target.where} AND m.lifecycle IN ('active','candidate') ORDER BY m.updated_at DESC LIMIT ?`)
        .all(...target.params, Math.max(1, Math.min(limit, 20_000))) as unknown as Array<MemoryRow & { uses: number; last_used_at: number | null }>;
      return rows.map((row) => ({ ...itemFrom(row), uses: Number(row.uses), ...(row.last_used_at === null ? {} : { lastUsedAt: Number(row.last_used_at) }) }));
    },
    upkeepFlags(scope) {
      assertScope(scope);
      const rows = db.prepare(`SELECT c.record_id, c.before_freshness FROM memory_upkeep_changes c JOIN memory_records m ON m.id=c.record_id
        WHERE c.space_id=? AND c.project_id=? AND c.action='flagged' AND m.revision=c.after_revision AND m.freshness='needs-review'`).all(scope.spaceId, scope.projectId) as Array<{ record_id: string; before_freshness: string }>;
      return new Map(rows.map((row) => [row.record_id, (freshness.has(row.before_freshness as MemoryFreshness) ? row.before_freshness : "unknown") as MemoryFreshness]));
    },
    applyUpkeep(scope, runId, changes) {
      assertScope(scope);
      if (!runId.trim()) fail("upkeep run id is required");
      const applied: Array<{ id: string; action: MemoryUpkeepAction }> = [];
      if (!changes.length) return applied;
      tx(db, () => {
        const t = now();
        for (const change of changes) {
          const row = projectRow(scope, change.id);
          if (!row) continue;
          if (change.action === "merged" || change.action === "archived" || change.action === "aged" || change.action === "expired" || change.action === "pruned") {
            if (retire(scope, runId, row, change.revision, change.action, t)) applied.push({ id: row.id, action: change.action });
            continue;
          }
          const item = itemFrom(row);
          if (item.revision !== change.revision || (item.lifecycle !== "active" && item.lifecycle !== "candidate")) continue;
          if (change.action === "doubted" && personOwned(item)) continue;
          const next: MemoryFreshness = change.action === "flagged" || change.action === "doubted" ? "needs-review" : (change.freshness && freshness.has(change.freshness) ? change.freshness : "unknown");
          if (next === item.freshness) continue;
          if (Number(db.prepare("UPDATE memory_records SET freshness=?, revision=revision+1, updated_at=? WHERE n=? AND revision=?").run(next, t, row.n, change.revision).changes) !== 1) continue;
          keep(row, t);
          // Lifting a flag forgets it; a later flag starts from what is there.
          if (change.action === "unflagged") db.prepare("DELETE FROM memory_upkeep_changes WHERE space_id=? AND project_id=? AND record_id=? AND action='flagged'").run(scope.spaceId, scope.projectId, item.id);
          recordChange(scope, runId, item, change.action, t);
          applied.push({ id: item.id, action: change.action });
        }
        if (applied.length) bump(scope);
      });
      return applied;
    },
    consolidate(scope, runId, keeper, content, retired) {
      assertScope(scope);
      const abort = Symbol("abort");
      try {
        return tx(db, () => {
          const t = now();
          const row = projectRow(scope, keeper.id);
          if (!row || !rewrite(scope, runId, row, keeper.revision, content, "consolidated", t)) throw abort;
          for (const loser of retired) {
            const loserRow = projectRow(scope, loser.id);
            if (!loserRow || loserRow.id === row.id || !retire(scope, runId, loserRow, loser.revision, "merged", t)) throw abort;
          }
          bump(scope);
          return true;
        });
      } catch (cause) {
        if (cause === abort) return false;
        throw cause;
      }
    },
    reviseUpkeep(scope, runId, target, content, action) {
      assertScope(scope);
      if (!runId.trim()) fail("upkeep run id is required");
      return tx(db, () => {
        const row = projectRow(scope, target.id);
        if (!row || !rewrite(scope, runId, row, target.revision, content, action, now())) return false;
        bump(scope);
        return true;
      });
    },
    undoUpkeep(scope, runId) {
      assertScope(scope);
      const changes = db.prepare("SELECT * FROM memory_upkeep_changes WHERE run_id=? AND space_id=? AND project_id=? ORDER BY created_at DESC, record_id").all(runId, scope.spaceId, scope.projectId) as Array<{ record_id: string; action: string; before_lifecycle: string; before_freshness: string; before_revision: number; after_revision: number }>;
      return tx(db, () => {
        const t = now();
        let reverted = 0; let kept = 0;
        for (const change of changes) {
          const row = projectRow(scope, change.record_id);
          if (!row || Number(row.revision) !== Number(change.after_revision)) { kept++; continue; }
          const current = itemFrom(row);
          let back: MemoryRecordDto = { ...current, lifecycle: change.before_lifecycle as MemoryLifecycle, freshness: change.before_freshness as MemoryFreshness };
          if (change.action === "consolidated" || change.action === "rewritten" || change.action === "restructured") {
            const payload = db.prepare("SELECT payload FROM memory_revisions WHERE record_id=? AND revision=?").get(current.id, change.before_revision) as { payload: string } | undefined;
            const before = payload ? parse<MemoryRecordDto | undefined>(payload.payload, undefined) : undefined;
            if (!before || before.id !== current.id) { kept++; continue; }
            back = { ...back, title: before.title, body: before.body, category: before.category, tags: before.tags, aliases: before.aliases };
          }
          if (!lifecycles.has(back.lifecycle) || back.lifecycle === "forgotten" || !freshness.has(back.freshness)) { kept++; continue; }
          db.prepare("UPDATE memory_records SET title=?, body=?, category=?, tags=?, aliases=?, lifecycle=?, freshness=?, revision=revision+1, updated_at=? WHERE n=? AND revision=?")
            .run(back.title, back.body, back.category, json(back.tags), json(back.aliases), back.lifecycle, back.freshness, t, row.n, current.revision);
          keep(row, t); indexRecord(db, Number(row.n), back);
          // The person said no to this change: the next run must not redo it.
          db.prepare("INSERT OR REPLACE INTO memory_upkeep_verdicts(space_id, project_id, group_key, verdict, created_at) VALUES(?,?,?,?,?)").run(scope.spaceId, scope.projectId, `hold:${current.id}:${current.revision + 1}`, "undone", t);
          reverted++;
        }
        db.prepare("DELETE FROM memory_upkeep_changes WHERE run_id=? AND space_id=? AND project_id=?").run(runId, scope.spaceId, scope.projectId);
        const state = stateOf(scope);
        if (state.lastRun?.runId === runId) {
          db.prepare("UPDATE memory_upkeep SET last_run=? WHERE space_id=? AND project_id=?").run(json({ ...state.lastRun, undone: { at: t, reverted, kept } }), scope.spaceId, scope.projectId);
        }
        if (reverted) bump(scope);
        return { reverted, kept };
      });
    },
    upkeepVerdict(scope, groupKey) {
      assertScope(scope);
      return (db.prepare("SELECT verdict FROM memory_upkeep_verdicts WHERE space_id=? AND project_id=? AND group_key=?").get(scope.spaceId, scope.projectId, groupKey) as { verdict: string } | undefined)?.verdict;
    },
    saveUpkeepVerdict(scope, groupKey, verdict) {
      assertScope(scope);
      db.prepare("INSERT OR REPLACE INTO memory_upkeep_verdicts(space_id, project_id, group_key, verdict, created_at) VALUES(?,?,?,?,?)").run(scope.spaceId, scope.projectId, groupKey, verdict.slice(0, 32), now());
    },
    upkeepVerdictKeys(scope, prefix) {
      assertScope(scope);
      // A range scan, not LIKE: ids may hold `%` or `_`.
      const rows = db.prepare("SELECT group_key FROM memory_upkeep_verdicts WHERE space_id=? AND project_id=? AND group_key >= ? AND group_key < ?").all(scope.spaceId, scope.projectId, prefix, `${prefix}\uffff`) as Array<{ group_key: string }>;
      return new Set(rows.map((row) => row.group_key));
    },
    close() { if (!closed) { flushUse(); closed = true; } },
  };
  return api;
}

const apiJob = (row: JobRow): MemoryHarvestJobDto => ({
  jobKey: row.job_key, spaceId: row.space_id, projectId: row.project_id, sessionId: row.session_id,
  sourceStartSeq: Number(row.source_start_seq), sourceEndSeq: Number(row.source_end_seq), sourceDigest: row.source_digest,
  policyGeneration: row.policy_generation, extractorVersion: row.extractor_version, status: row.status as MemoryHarvestJobDto["status"],
  attempts: Number(row.attempts), ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: Number(row.lease_expires_at) }),
  ...(row.next_attempt_at === null ? {} : { nextAttemptAt: Number(row.next_attempt_at) }), ...(row.receipt_id ? { receiptId: row.receipt_id } : {}),
  ...(row.checkpoint_digest ? { checkpointDigest: row.checkpoint_digest } : {}), ...(row.error_code ? { errorCode: row.error_code } : {}),
});
