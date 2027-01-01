import { useSyncExternalStore } from "react";
import type { ModelRef, ProjectDefaults } from "@polyth/contracts";

const SESSION_DEFAULTS_KEY = "polyth.sessionDefaults";

type StoredModelRef = ModelRef & { harnessId?: string };

export interface SessionDefaults {
  defaultModel?: StoredModelRef;
  defaultThinking?: string;
  defaultAgent?: string;
  smallModel?: StoredModelRef;
  walkthroughModel?: StoredModelRef;
  /** Which model writes a Polyth-owned compaction summary; unset = the
   *  session's own model. The server reads it from the synced record. */
  compactionModel?: "session" | "small";
  retentionDays?: number;
  retentionAction?: "archive" | "delete";
  /** Cleanup leaves isolated sessions alone unless this is `false`. The server
   *  reads the same field, and an older client that drops it only skips more. */
  retentionSkipIsolated?: boolean;
  archiveRetentionDays?: number;
  /** Per-project cleanup (Settings → Projects → Cleanup), keyed by project id.
   *  Absent until the person first edits one; until then every project follows
   *  the older global `retention*` fields above. See projectRetention.ts. */
  projectRetention?: Record<string, ProjectRetentionEntry>;
}

export interface ProjectRetentionEntry {
  autoCleanup?: boolean;
  days?: number;
  action?: "archive" | "delete";
  skipIsolated?: boolean;
  archiveDays?: number;
  /** Delete archives older than `archiveDays` on the server's schedule. */
  autoDeleteArchives?: boolean;
}

function retentionDaysOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(3650, Math.max(1, Math.round(value)))
    : undefined;
}

function projectRetentionOf(value: unknown): Record<string, ProjectRetentionEntry> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const map: Record<string, ProjectRetentionEntry> = {};
  for (const [projectId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!projectId || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const days = retentionDaysOf(entry.days);
    const archiveDays = retentionDaysOf(entry.archiveDays);
    map[projectId] = {
      ...(typeof entry.autoCleanup === "boolean" ? { autoCleanup: entry.autoCleanup } : {}),
      ...(days ? { days } : {}),
      ...(entry.action === "archive" || entry.action === "delete" ? { action: entry.action } : {}),
      ...(typeof entry.skipIsolated === "boolean" ? { skipIsolated: entry.skipIsolated } : {}),
      ...(archiveDays ? { archiveDays } : {}),
      ...(typeof entry.autoDeleteArchives === "boolean" ? { autoDeleteArchives: entry.autoDeleteArchives } : {}),
    };
  }
  return map;
}

function modelRef(value: unknown): StoredModelRef | undefined {
  const candidate = value as (Partial<ModelRef> & { harnessId?: unknown }) | undefined;
  return typeof candidate?.providerID === "string" && candidate.providerID
    && typeof candidate.modelID === "string" && candidate.modelID
    ? {
        providerID: candidate.providerID,
        modelID: candidate.modelID,
        ...(typeof candidate.harnessId === "string" && candidate.harnessId
          ? { harnessId: candidate.harnessId }
          : {}),
        ...(typeof candidate.variant === "string" && candidate.variant
          ? { variant: candidate.variant }
          : {}),
      }
    : undefined;
}

export function parseSessionDefaults(raw: string | null): SessionDefaults {
  try {
    const data = JSON.parse(raw ?? "") as Record<string, unknown>;
    const defaultModel = modelRef(data?.defaultModel);
    const smallModel = modelRef(data?.smallModel);
    const walkthroughModel = modelRef(data?.walkthroughModel);
    const defaultThinking = typeof data?.defaultThinking === "string" && data.defaultThinking
      ? data.defaultThinking
      : undefined;
    const defaultAgent = typeof data?.defaultAgent === "string" && data.defaultAgent
      ? data.defaultAgent
      : undefined;
    const retentionDays = retentionDaysOf(data?.retentionDays);
    const archiveRetentionDays = retentionDaysOf(data?.archiveRetentionDays);
    const projectRetention = projectRetentionOf(data?.projectRetention);
    const compactionModel = data?.compactionModel === "session" || data?.compactionModel === "small"
      ? data.compactionModel
      : undefined;
    const retentionAction = data?.retentionAction === "archive" || data?.retentionAction === "delete"
      ? data.retentionAction
      : undefined;
    const retentionSkipIsolated = typeof data?.retentionSkipIsolated === "boolean"
      ? data.retentionSkipIsolated
      : undefined;
    return {
      ...(defaultModel ? { defaultModel } : {}),
      ...(defaultThinking ? { defaultThinking } : {}),
      ...(defaultAgent ? { defaultAgent } : {}),
      ...(smallModel ? { smallModel } : {}),
      ...(walkthroughModel ? { walkthroughModel } : {}),
      ...(compactionModel ? { compactionModel } : {}),
      ...(retentionDays ? { retentionDays } : {}),
      ...(retentionAction ? { retentionAction } : {}),
      ...(retentionSkipIsolated !== undefined ? { retentionSkipIsolated } : {}),
      ...(archiveRetentionDays ? { archiveRetentionDays } : {}),
      ...(projectRetention ? { projectRetention } : {}),
    };
  } catch {
    return {};
  }
}

export function resolveSessionDefaultModel(
  projectDefault?: StoredModelRef | null,
  globalDefault?: StoredModelRef,
  availableFallback?: StoredModelRef,
): StoredModelRef | undefined {
  return projectDefault || globalDefault || availableFallback;
}

/** Existing project defaults predate the toggle, so a stored model implies
 * enabled memory until the user explicitly turns it off. */
export function projectRemembersModelSelection(defaults?: ProjectDefaults): boolean {
  return defaults?.rememberModelSelection ?? defaults?.model != null;
}

export function resolveProjectModelDefault(
  defaults?: ProjectDefaults,
  globalDefault?: StoredModelRef,
  availableFallback?: StoredModelRef,
): StoredModelRef | undefined {
  // The stored model belongs to the project's pinned harness. A bare ref
  // would match any harness exposing the same provider/model ids (Pi also
  // lists OpenCode Zen), surfacing another harness's model there.
  const pinned = defaults?.harness?.mode === "pinned" ? defaults.harness.harnessId : undefined;
  return resolveSessionDefaultModel(
    projectRemembersModelSelection(defaults) && defaults?.model
      ? { ...defaults.model, ...(pinned ? { harnessId: pinned } : {}) }
      : null,
    globalDefault,
    availableFallback,
  );
}

function read(): SessionDefaults {
  try {
    const stored = localStorage.getItem(SESSION_DEFAULTS_KEY);
    if (stored !== null) return parseSessionDefaults(stored);
    // One-way compatibility with the older global string setting.
    const legacy = JSON.parse(localStorage.getItem("polyth.settings") ?? "{}") as { defaultModel?: unknown };
    if (typeof legacy.defaultModel === "string") {
      const slash = legacy.defaultModel.indexOf("/");
      if (slash > 0 && slash < legacy.defaultModel.length - 1) {
        return {
          defaultModel: {
            providerID: legacy.defaultModel.slice(0, slash),
            modelID: legacy.defaultModel.slice(slash + 1),
          },
        };
      }
    }
  } catch {
    // storage unavailable
  }
  return {};
}

let state = read();
const listeners = new Set<() => void>();

export function getSessionDefaults(): SessionDefaults {
  return state;
}

export function setGlobalDefaultModel(defaultModel?: StoredModelRef): void {
  setSessionDefaults({ defaultModel });
}

export const setSessionDefaults = (patch: Partial<SessionDefaults>): void => replaceSessionDefaults({ ...state, ...patch });

/** The whole record, as the account has it: a default cleared elsewhere is cleared here. */
export function replaceSessionDefaults(next: SessionDefaults): void {
  state = next;
  try { localStorage.setItem(SESSION_DEFAULTS_KEY, JSON.stringify(state)); } catch { /* private mode */ }
  for (const listener of [...listeners]) listener();
}

/** Subscribe to any change in the local session-defaults record. Returns an
 *  unsubscribe fn. Used by settings sync to mirror the record to the server. */
export function subscribeSessionDefaults(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSessionDefaults(): SessionDefaults {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSessionDefaults,
  );
}
