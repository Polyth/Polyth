/** Browser-safe contracts for the project-memory feature.
 *
 * This file intentionally has no Node imports or runtime side effects. The
 * server-only MemoryScope and SQLite implementation live in memory.ts.
 */

export type MemoryMode = "auto" | "read-only" | "off";
export type MemoryLifecycle = "candidate" | "active" | "archived" | "superseded" | "forgotten";
export type MemoryEvidence = "user-stated" | "source-observed" | "test-observed" | "inferred";
export type MemoryFreshness = "current" | "needs-review" | "unknown";
export type MemoryCategory = "decision" | "convention" | "gotcha" | "procedure" | "observation";
export type MemoryHarvestStatus = "active" | "paused" | "unavailable" | "blocked";
/** Whether this project's agents may search the memory of the person's other
 * projects: never, after an approval prompt, or without one. */
export type MemoryCrossProjectRecall = "off" | "ask" | "allow";
export const MEMORY_CROSS_PROJECT_RECALL: readonly MemoryCrossProjectRecall[] = ["off", "ask", "allow"];
/** Which of the person's other projects cross-project recall may read: every
 * one they can open, or only the ones listed in `crossProjectIds`. */
export type MemoryCrossProjectScope = "all" | "selected";
export const MEMORY_CROSS_PROJECT_SCOPES: readonly MemoryCrossProjectScope[] = ["all", "selected"];
/** Most projects one project's settings may list for cross-project recall. */
export const MEMORY_CROSS_PROJECT_IDS_MAX = 200;

/** A project this project's memory settings can offer for cross-project
 * recall: one the person can open in this Space, other than this one. */
export interface MemoryOtherProjectDto {
  id: string;
  name: string;
}
/** Whose memory a record is. Only `project` records are bound to a project;
 * `space`, `agent` and `person` records are Space-wide and are reached only
 * through a server-minted layer grant (see MemoryLayerGrant). */
export type MemoryLayer = "space" | "project" | "agent" | "person";
export const MEMORY_LAYERS: readonly MemoryLayer[] = ["space", "project", "agent", "person"];

/** One layer a trusted caller may read or write. The server derives grants
 * from the session's audience and actor; never from a request body or a
 * model argument. */
export type MemoryLayerGrant =
  | { layer: "project" }
  | { layer: "space" }
  | { layer: "agent"; agentId: string }
  /** With `projectId`: this person's notes in one project ("only me here").
   * Without: their Space-wide notes about themselves ("about me"). */
  | { layer: "person"; userId: string; projectId?: string };

/** Who wrote a record. Absent on records saved before provenance existed. */
export type MemoryAuthor =
  | { kind: "person"; userId: string }
  | { kind: "agent"; sessionId?: string; agentId?: string }
  | { kind: "system"; via: "harvest" | "reflect" | "import" | "notebook" | "upkeep" };

/** The person who accepted a record into recall, and when. */
export interface MemoryApproval {
  userId: string;
  at: number;
}

export interface MemoryApplicability {
  modules?: string[];
  paths?: string[];
  workingContext?: string[];
}

export interface MemorySourceRef {
  sessionId?: string;
  startSeq?: number;
  endSeq?: number;
  document?: string;
  commit?: string;
  kind: "session" | "document" | "commit" | "manual";
}

export interface MemoryPolicyDto {
  mode: MemoryMode;
  generation: string;
  settingsRevision: string;
  contextBudget: { maxRecords: number; maxBytes: number; maxTokens?: number };
  harvesting: MemoryHarvestStatus;
  utilityModel?: { providerID: string; modelID: string; harnessId?: string };
  utilityAllowlist: Array<{ providerID: string; modelID: string }>;
  utilityStatus: "disabled" | "ready" | "unavailable" | "blocked";
  utilityBudget: { maxCalls: number; usedCalls: number; reservedCalls: number; remainingCalls: number };
  utilityModelAllowed: boolean;
  consentRequired: boolean;
  blockWithoutMemory: boolean;
  reviewPolicy: "manual" | "low-risk-auto-active";
  exclusions: { sessions: string[]; sources: string[]; paths: string[] };
  /** Absent on servers that predate cross-project recall (treat as `ask`). */
  crossProjectRecall?: MemoryCrossProjectRecall;
  /** Absent on servers that predate the project choice (treat as `all`). */
  crossProjectScope?: MemoryCrossProjectScope;
  /** The projects a `selected` scope allows. Kept while the scope is `all`,
   * so switching back restores the earlier choice. */
  crossProjectIds?: string[];
  updatedAt: number;
}

export interface MemoryRecordDto {
  id: string;
  projectId: string;
  title: string;
  body: string;
  category: MemoryCategory;
  tags: string[];
  aliases: string[];
  applicability: MemoryApplicability;
  sources: MemorySourceRef[];
  lifecycle: MemoryLifecycle;
  evidence: MemoryEvidence;
  freshness: MemoryFreshness;
  pinned: boolean;
  userLocked: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** Absent = `project` (records from before layers). */
  layer?: MemoryLayer;
  /** The agent id or person id of an `agent`/`person` record. */
  ownerId?: string;
  authoredBy?: MemoryAuthor;
  approvedBy?: MemoryApproval;
  /** Who the note is about, as a name; a family project mixes several people. */
  about?: string;
  /** Set while the agent proposes this personal note for the shared memory.
   * Only the person it belongs to can publish it. */
  shareProposedAt?: number;
}

export interface MemoryListItemDto extends Omit<MemoryRecordDto, "body" | "sources" | "applicability"> {
  snippet: string;
  bodyBytes: number;
  sourceCount: number;
}

export interface MemoryListPage {
  items: MemoryListItemDto[];
  total: number;
  cursor?: string;
  policy: MemoryPolicyDto;
}

export interface MemoryCreateInput {
  projectId: string;
  title: string;
  body: string;
  category?: MemoryCategory;
  tags?: string[];
  aliases?: string[];
  applicability?: MemoryApplicability;
  sources?: MemorySourceRef[];
  lifecycle?: MemoryLifecycle;
  evidence?: MemoryEvidence;
  freshness?: MemoryFreshness;
  pinned?: boolean;
  userLocked?: boolean;
  about?: string;
  idempotencyKey?: string;
  requestFingerprint?: string;
}

export interface MemoryPatchInput {
  id: string;
  projectId: string;
  expectedRevision: number;
  patch: Partial<Pick<MemoryRecordDto, "title" | "body" | "category" | "tags" | "aliases" | "applicability" | "sources" | "freshness" | "lifecycle" | "pinned" | "userLocked" | "about">>;
  idempotencyKey?: string;
  requestFingerprint?: string;
}

export interface MemoryPolicyPatchInput {
  projectId: string;
  expectedSettingsRevision: string;
  patch: Partial<Pick<MemoryPolicyDto, "mode" | "contextBudget" | "utilityModel" | "utilityAllowlist" | "utilityStatus" | "utilityModelAllowed" | "consentRequired" | "blockWithoutMemory" | "reviewPolicy" | "exclusions" | "crossProjectRecall" | "crossProjectScope" | "crossProjectIds">> & { utilityBudget?: { maxCalls: number } };
}

export interface MemoryRecallInput {
  projectId: string;
  intent: string;
  modules?: string[];
  paths?: string[];
  error?: string;
  workingContext?: string[];
  maxRecords?: number;
  maxBytes?: number;
  maxTokens?: number;
  /** Start the block with what it is, for a chat without the memory policy. */
  explain?: boolean;
}

export interface MemorySelectedItem {
  memoryId: string;
  revision: number;
  digest: string;
  reason: string;
  text: string;
  truncated?: boolean;
  /** Absent = `project`. A `person` record makes the chat personal context. */
  layer?: MemoryLayer;
  about?: string;
  /** The note is marked `needs-review` (upkeep found its files gone). */
  stale?: true;
}

export interface MemoryContribution {
  status: "selected" | "empty" | "degraded" | "unavailable" | "blocked";
  requiresMemory?: boolean;
  modelVisibleText?: string;
  selected: MemorySelectedItem[];
  omittedCount: number;
  estimate: { bytes: number; tokens?: number; estimated: boolean };
  dataRevision: string;
  settingsRevision: string;
  generation: string;
  digest: string;
  reasons: string[];
}

export interface MemoryReceiptDto {
  operationId: string;
  status: "committed" | "duplicate" | "conflict" | "denied" | "skipped";
  memoryId?: string;
  revision?: number;
  generation: string;
  digest?: string;
  message?: string;
}

export interface MemoryHarvestJobDto {
  jobKey: string;
  spaceId: string;
  projectId: string;
  sessionId: string;
  sourceStartSeq: number;
  sourceEndSeq: number;
  sourceDigest: string;
  policyGeneration: string;
  extractorVersion: string;
  status: "pending" | "leased" | "processed" | "skipped" | "failed" | "denied" | "stale";
  attempts: number;
  leaseExpiresAt?: number;
  nextAttemptAt?: number;
  receiptId?: string;
  checkpointDigest?: string;
  errorCode?: string;
}

export interface MemoryExport {
  format: "memory-json-v1";
  projectId: string;
  generation: string;
  exportedAt: number;
  records: MemoryRecordDto[];
}

export type MemoryImportMode = "merge" | "replace";

export interface MemoryImportPreview {
  duplicates: number;
  conflicts: number;
  invalid: number;
}

/** Upkeep: the project's memory kept tidy on the server. The free pass calls
 * no model; only `modelReview` and `modelConsolidation` call one, at most
 * `modelCallsPerRun` times a run. Notes a person wrote, approved or pinned are
 * never merged, archived or rewritten. */
export interface MemoryUpkeepSettings {
  /** Runs on the schedule below. Off, only the limits and Run now start one. */
  enabled: boolean;
  /** Retire exact and near-exact duplicates of agent and harvest notes. */
  mergeDuplicates: boolean;
  /** Archive a note no agent recalled, searched or read for this many days; 0 = never. */
  archiveUnusedDays: number;
  /** Archive a harvest candidate nobody reviewed after this many days; 0 = never. */
  expireCandidatesDays: number;
  /** Archive a dated work log (a title that starts with a date: alerts, task
   * logs) after this many days; a recurring series keeps its newest few. 0 = never. */
  archiveLogsDays: number;
  /** Mark a note `needs-review` when a project file it names is gone. */
  checkFileReferences: boolean;
  /** Let the model merge look-alike notes the free pass could not decide. */
  modelConsolidation: boolean;
  /** Let the model read each new or changed note once: archive one-off logs,
   * rewrite wordy notes shorter, mark doubtful ones, give titles and tags. */
  modelReview: boolean;
  /** Most model calls one run may make, both passes together. */
  modelCallsPerRun: number;
  /** How scheduled runs repeat (when `enabled`): `interval` = `everyHours`
   * after the last run; `daily` = every day at `hour`; `weekly` = on
   * `weekday` at `hour`. Hours and days are read in `timeZone`. */
  cadence: MemoryUpkeepCadence;
  everyHours: number;
  /** 0-23, local to `timeZone`. */
  hour: number;
  /** 0 = Sunday … 6 = Saturday, local to `timeZone`. */
  weekday: number;
  /** IANA zone the hour and weekday are read in; "" = the server's zone. */
  timeZone: string;
  /** Also run when the live notes outgrow this many, schedule or not; 0 = never. */
  maxNotes: number;
  /** Also run when the live notes' text outgrows this many KiB; 0 = never. */
  maxKib: number;
}

export type MemoryUpkeepCadence = "interval" | "daily" | "weekly";
export const MEMORY_UPKEEP_CADENCES: readonly MemoryUpkeepCadence[] = ["interval", "daily", "weekly"];

/** The settings that stay a project's own even while it follows the Space's
 * rules: the model passes send notes to someone's model, so each project's
 * members turn them on for that project alone. */
export const MEMORY_UPKEEP_MODEL_KEYS = ["modelReview", "modelConsolidation", "modelCallsPerRun"] as const satisfies ReadonlyArray<keyof MemoryUpkeepSettings>;

/** A change to an upkeep: settings, plus for a project whether it keeps its
 * own rules and for a person whether their own notes are tidied. */
export type MemoryUpkeepPatch = Partial<MemoryUpkeepSettings> & { ownRules?: boolean; included?: boolean };

export const MEMORY_UPKEEP_DEFAULTS: Readonly<MemoryUpkeepSettings> = Object.freeze({
  enabled: true,
  mergeDuplicates: true,
  archiveUnusedDays: 90,
  expireCandidatesDays: 30,
  archiveLogsDays: 30,
  checkFileReferences: true,
  modelConsolidation: false,
  modelReview: false,
  modelCallsPerRun: 5,
  // Every 24 hours after the last run: what upkeep did before a schedule
  // could be chosen, so a project nobody configured keeps its rhythm.
  cadence: "interval",
  everyHours: 24,
  hour: 3,
  weekday: 1,
  timeZone: "",
  maxNotes: 0,
  maxKib: 0,
});
export const MEMORY_UPKEEP_UNUSED_DAYS: readonly number[] = [0, 30, 90, 180, 365];
export const MEMORY_UPKEEP_CANDIDATE_DAYS: readonly number[] = [0, 7, 30, 90];
export const MEMORY_UPKEEP_LOG_DAYS: readonly number[] = [0, 7, 14, 30, 90];
export const MEMORY_UPKEEP_MAX_MODEL_CALLS = 20;
export const MEMORY_UPKEEP_EVERY_HOURS: readonly number[] = [1, 3, 6, 12, 24, 48, 168];
export const MEMORY_UPKEEP_NOTE_LIMITS: readonly number[] = [0, 100, 250, 500, 1000, 2000];
export const MEMORY_UPKEEP_KIB_LIMITS: readonly number[] = [0, 64, 128, 256, 512, 1024];
/** A threshold run waits this long after any run, and only for notes that
 * grew since: notes upkeep may not touch never make it run again and again. */
export const MEMORY_UPKEEP_THRESHOLD_GAP_MS = 60 * 60 * 1000;

/** What upkeep tidies: notes alive now (active and candidate) and their text. */
export interface MemoryUpkeepUsage {
  notes: number;
  /** UTF-8 bytes of their titles and bodies. */
  bytes: number;
}

/** `rewritten`, `restructured`, `pruned` and `doubted` are the model review's. */
export type MemoryUpkeepAction = "merged" | "archived" | "aged" | "expired" | "flagged" | "unflagged" | "consolidated" | "rewritten" | "restructured" | "pruned" | "doubted";

export interface MemoryUpkeepReport {
  runId: string;
  /** `threshold`: the notes outgrew `maxNotes` or `maxKib`. */
  trigger: "schedule" | "manual" | "threshold";
  /** The live notes before and after the run; absent on older reports. */
  usage?: { before: MemoryUpkeepUsage; after: MemoryUpkeepUsage };
  startedAt: number;
  finishedAt: number;
  /** Notes looked at. */
  examined: number;
  merged: number;
  archived: number;
  /** Dated work logs archived for age. Absent on reports from before it existed. */
  aged?: number;
  expired: number;
  flagged: number;
  unflagged: number;
  /** Notes the model folded into another one. */
  consolidated: number;
  modelCalls: number;
  /** Rough tokens the model calls cost (prompt and answer, ~3.6 characters a token). */
  modelTokens?: number;
  /** Look-alike groups left for later: the model was off, out of budget or capped. */
  pendingGroups: number;
  /** Model review; absent on reports from before it existed. Notes read: */
  reviewed?: number;
  /** Rewritten shorter or clearer. */
  rewritten?: number;
  /** Given a clearer title, category or tags. */
  restructured?: number;
  /** Archived as a one-off log or a note with no lasting value. */
  pruned?: number;
  /** Marked as possibly outdated. */
  doubted?: number;
  /** Notes still waiting for their first review (or a review of their change). */
  pendingReview?: number;
  /** Why part of the run did not happen (`memory-off`, `utility-not-ready`, `utility-budget-exhausted`, `utility-failed`, `model-unsupported`). */
  notes?: string[];
  /** Set once the run was undone; how many changes came back. */
  undone?: { at: number; reverted: number; kept: number };
}

/** `settings` are what runs: for a project that follows the Space's rules,
 * those rules with its own model passes; for a person, the Space's rules
 * without model passes or file checks, and nothing while not `included`. */
export interface MemoryUpkeepView {
  settings: MemoryUpkeepSettings;
  revision: string;
  /** A project: its schedule, limits and rules are its own, not the Space's. Absent for a person. */
  ownRules?: boolean;
  /** A person: their own notes are tidied, by the Space's rules. Absent for a project. */
  included?: boolean;
  /** Usage is counted from here; nothing counts as unused before it. */
  trackingSince: number;
  nextRunAt?: number;
  lastRun?: MemoryUpkeepReport;
  /** A model pass has a model to run with. */
  modelReady: boolean;
  /** The model the passes use: the project's utility model (Harvesting) when
   * one is chosen, else the quick model of whoever turned a pass on. */
  model?: { providerID: string; modelID: string; source: "utility" | "account" };
  memoryOff: boolean;
  /** The notes upkeep looks after, now. */
  usage?: MemoryUpkeepUsage;
}

/** The Space's upkeep rules (Settings → Memory): every project follows them
 * unless it has its own, and so do people's own notes they include. The
 * model passes are never part of them (see `MEMORY_UPKEEP_MODEL_KEYS`). */
export interface MemoryUpkeepDefaultsView {
  settings: MemoryUpkeepSettings;
  revision: string;
}

/** One project in Settings → Memory. */
export interface MemoryUpkeepProjectSummary {
  projectId: string;
  name: string;
  memoryOff: boolean;
  usage: MemoryUpkeepUsage;
  /** The project's mark, as the navigator draws it. */
  icon?: string;
  color?: string;
  remote?: { kind: "ssh"; connectionId: string };
  /** What runs; see `MemoryUpkeepView.settings`. */
  settings: MemoryUpkeepSettings;
  ownRules: boolean;
  nextRunAt?: number;
  lastRun?: MemoryUpkeepReport;
}

/** Settings → Memory's list: every project the person can open. */
export interface MemoryUpkeepOverview {
  projects: MemoryUpkeepProjectSummary[];
}
