import { useEffect, useSyncExternalStore } from "react";
import { sessionFetch } from "@polyth/session/web-api";
import { confirmAlert } from "../../../apps/web/src/components/ui/index.ts";
import type { Project } from "@polyth/contracts";
import {
  defineSettingsDocument, useSettingsDocument,
  type SettingsDocumentBinding, type SettingsRevision, type SettingsSnapshot,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { getState } from "../../../apps/web/src/store.ts";

/** Off asks for everything, routine is Auto-Approve, all is Full access. */
export type ApprovalLevel = "off" | "routine" | "all";

export interface ApprovalDefault {
  level: ApprovalLevel;
  changedAt?: number;
  changedBy?: string;
}

/** The Space's approval defaults: the level a chat gets when neither it nor a
 *  chat above it picked one — its project's own level, else the Space's. */
export interface ApprovalDefaultsState extends ApprovalDefault {
  projects: Record<string, ApprovalDefault>;
  /** Only the instance owner changes them. */
  canEdit: boolean;
  /** The stored record's revision (absent from an older server). */
  revision?: number;
}

export const APPROVAL_DEFAULTS_PATH = "/api/permissions/defaults";

const isLevel = (value: unknown): value is ApprovalLevel =>
  value === "off" || value === "routine" || value === "all";

/** Anything unreadable reads as off, like the server. */
const normalize = (raw: unknown): ApprovalDefaultsState => {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const entry = (item: unknown): ApprovalDefault => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
    return {
      level: isLevel(record.level) ? record.level : "off",
      ...(typeof record.changedAt === "number" ? { changedAt: record.changedAt } : {}),
      ...(typeof record.changedBy === "string" ? { changedBy: record.changedBy } : {}),
    };
  };
  const projects = value.projects && typeof value.projects === "object" && !Array.isArray(value.projects)
    ? Object.fromEntries(Object.entries(value.projects as Record<string, unknown>).map(([id, item]) => [id, entry(item)]))
    : {};
  return {
    ...entry(value),
    projects,
    canEdit: value.canEdit === true,
    ...(Number.isSafeInteger(value.revision) && Number(value.revision) >= 0 ? { revision: Number(value.revision) } : {}),
  };
};

/** The level a chat in `projectId` starts with when nothing above it chose. */
export const defaultApprovalLevel = (state: ApprovalDefaultsState | undefined, projectId?: string | null): ApprovalLevel =>
  (projectId ? state?.projects[projectId]?.level : undefined) ?? state?.level ?? "off";

/** Full access as a default takes two separate warnings: what it does, then
 *  that it applies to every chat it covers without asking again. */
export async function confirmFullAccessDefault(project?: string): Promise<boolean> {
  if (!(await confirmAlert(
    project
      ? tr("permissionbanner.projectFullAccessWarning1", { project })
      : tr("permissionbanner.fullAccessAlwaysWarning1"),
    {
      title: project
        ? tr("permissionbanner.projectFullAccessWarning1Title", { project })
        : tr("permissionbanner.fullAccessAlwaysWarning1Title"),
      confirmLabel: tr("permissionbanner.fullAccessAlwaysWarning1Label"),
      destructive: true,
    },
  ))) return false;
  return confirmAlert(
    project
      ? tr("permissionbanner.projectFullAccessWarning2", { project })
      : tr("permissionbanner.fullAccessAlwaysWarning2"),
    {
      title: project
        ? tr("permissionbanner.projectFullAccessWarning2Title", { project })
        : tr("permissionbanner.fullAccessAlwaysWarning2Title"),
      confirmLabel: project
        ? tr("permissionbanner.projectFullAccessWarning2Label")
        : tr("permissionbanner.fullAccessAlwaysWarning2Label"),
      destructive: true,
    },
  );
}

// Undefined until the first read finishes; reads as off meanwhile. Only
// records the server returned land here, so it is the confirmed state.
let current: ApprovalDefaultsState | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
const publish = (next: ApprovalDefaultsState) => {
  current = next;
  for (const listener of listeners) listener();
};

export function loadApprovalDefaults(force = false): Promise<void> {
  if (loading && !force) return loading;
  loading = sessionFetch<unknown>(APPROVAL_DEFAULTS_PATH)
    .then((state) => publish(normalize(state)))
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The defaults, or undefined while they have not loaded. Pass
 *  `active: false` where they are not needed to skip the request. */
export function useApprovalDefaults(active = true): ApprovalDefaultsState | undefined {
  useEffect(() => {
    if (active) void loadApprovalDefaults().catch(() => {});
  }, [active]);
  return useSyncExternalStore(subscribe, () => current, () => current);
}

// ---- Settings autosave --------------------------------------------------------

/** What Settings → Permissions and Project settings → Approvals edit: the
 *  Space level and the projects with a level of their own (a project left out
 *  follows the Space). */
export interface ApprovalDefaultsDraft {
  level: ApprovalLevel;
  projects: Record<string, ApprovalLevel>;
}

const draftOf = (state: ApprovalDefaultsState): ApprovalDefaultsDraft => ({
  level: state.level,
  projects: Object.fromEntries(Object.entries(state.projects).map(([id, entry]) => [id, entry.level])),
});

const snapshotOf = (state: ApprovalDefaultsState): SettingsSnapshot<ApprovalDefaultsDraft> => {
  publish(state);
  return { value: draftOf(state), revision: state.revision ?? null };
};

const fetchDefaults = async (): Promise<SettingsSnapshot<ApprovalDefaultsDraft>> =>
  snapshotOf(normalize(await sessionFetch<unknown>(APPROVAL_DEFAULTS_PATH)));

/** Full access the person agreed to on this page load, by target ("space" or
 *  "project:<id>"). A change replayed after a reload finds nothing here and
 *  asks again before it is sent. */
const agreedFullAccess = new Set<string>();

/** Ask (twice) before a choice makes Full access a default; remembered for
 *  the send, so the person is asked once per choice. */
export async function agreeToFullAccess(project?: { id: string; name: string }): Promise<boolean> {
  if (!(await confirmFullAccessDefault(project?.name))) return false;
  agreedFullAccess.add(project ? `project:${project.id}` : "space");
  return true;
}

/** Every target this draft would newly give Full access, compared with what
 *  the server holds. A project that only inherits a Space raise is covered
 *  by the Space's own consent. */
const fullAccessRaises = (before: ApprovalDefaultsDraft, next: ApprovalDefaultsDraft): string[] => {
  const raises: string[] = [];
  const spaceRaised = next.level === "all" && before.level !== "all";
  if (spaceRaised) raises.push("space");
  for (const id of new Set([...Object.keys(before.projects), ...Object.keys(next.projects)])) {
    const was = before.projects[id] ?? before.level;
    const own = next.projects[id];
    if ((own ?? next.level) !== "all" || was === "all") continue;
    if (own === undefined && spaceRaised) continue;
    raises.push(`project:${id}`);
  }
  return raises;
};

const projectName = (id: string): string => {
  const registry = getState().projectRegistry;
  return (registry.status === "ready" ? registry.projects.find((project) => project.id === id)?.name : undefined) ?? id;
};

/** Consent happens at send time, so no path (a replay after a reload
 *  included) makes Full access a default without the person agreeing. */
async function consentToFullAccess(next: ApprovalDefaultsDraft): Promise<string[]> {
  // Nothing confirmed yet reads as the strictest record: every raise asks.
  const before = current ? draftOf(current) : { level: "off" as const, projects: {} };
  const raises = fullAccessRaises(before, next);
  for (const target of raises) {
    if (agreedFullAccess.has(target)) continue;
    const id = target.startsWith("project:") ? target.slice("project:".length) : undefined;
    if (!(await confirmFullAccessDefault(id ? projectName(id) : undefined))) {
      throw Object.assign(new Error(tr("permissionbanner.fullAccessNotConfirmed")), { status: 400 });
    }
    agreedFullAccess.add(target);
  }
  return raises;
}

/** The Space's approval defaults as one settings document. Each save sends
 *  the whole record against the revision it was read at. */
const approvalDefaultsDocument = defineSettingsDocument<ApprovalDefaultsDraft>({
  id: "permissions.approval-defaults",
  load: fetchDefaults,
  save: async (value, expectedRevision: SettingsRevision) => {
    const raises = await consentToFullAccess(value);
    const stored = snapshotOf(normalize(await sessionFetch<unknown>(APPROVAL_DEFAULTS_PATH, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        level: value.level,
        projects: value.projects,
        ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
      }),
    })));
    for (const target of raises) agreedFullAccess.delete(target);
    return stored;
  },
  rereadOnOpen: true,
  labels: () => ({
    level: tr("permissionbanner.defaultLevelTitle"),
    projects: tr("permissionbanner.projectsTitle"),
  }),
});

export type ApprovalDocument = SettingsDocumentBinding<ApprovalDefaultsDraft>;

/** The approval defaults document; editors re-read it whenever they open,
 *  since another device may have changed it since this one last looked. */
export function useApprovalDefaultsDocument(): ApprovalDocument {
  return useSettingsDocument(approvalDefaultsDocument);
}

/** Set (or with "inherit", drop) a project's own level in the document,
 *  asking first when the choice gives its chats Full access. */
export async function chooseProjectLevel(doc: ApprovalDocument, project: Project, next: ApprovalLevel | "inherit"): Promise<void> {
  const draft = doc.value;
  if (!draft) return;
  const own = draft.projects[project.id];
  if (next === (own ?? "inherit")) return;
  const after = next === "inherit" ? draft.level : next;
  if (after === "all" && (own ?? draft.level) !== "all" && !(await agreeToFullAccess(project))) return;
  doc.set((current) => {
    const projects = { ...current.projects };
    if (next === "inherit") delete projects[project.id];
    else projects[project.id] = next;
    return { ...current, projects };
  });
}

export function resetApprovalConsentForTest(): void {
  agreedFullAccess.clear();
  current = undefined;
  loading = undefined;
}
