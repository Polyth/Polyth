// The Memory page's autosaved records: the project's policy, one saved memory
// and one of the person's own notes. None has a Save button: each change is sent whole with the
// revision it was made on, and the host rebases a stale one.
import type { SettingsDocumentSpec, SettingsSnapshot } from "../../../apps/web/src/components/settings/parts.tsx";
import {
  memoryApi, memoryError, personalMemoryApi, personalUpkeepApi, upkeepApi,
  type MemoryDto, type MemoryPolicy, type MemoryUpkeepDefaultsView, type MemoryUpkeepSettings, type MemoryUpkeepView,
} from "../src/client.ts";
import type { MemorySourceRef } from "../src/contracts.ts";
import type { Translate } from "./i18n.ts";
import { byteLength, LIMITS, type EditorDraft } from "./MemoryEditor.tsx";

/** A failed request in the page's own words; status and code stay for the host. */
const explained = <T,>(t: Translate, request: Promise<T>): Promise<T> => request.catch((cause: unknown) => {
  if (cause instanceof Error) cause.message = memoryError(cause, t).message;
  throw cause;
});

// ---- the project's policy -----------------------------------------------------

/** What a person sets. Readiness and used calls are the server's to say. */
export type PolicyValue = Pick<MemoryPolicy, "mode" | "contextBudget" | "crossProjectRecall" | "crossProjectScope" | "crossProjectIds" | "blockWithoutMemory" | "reviewPolicy" | "utilityModel" | "utilityAllowlist" | "utilityModelAllowed" | "consentRequired">
  & { utilityBudget: { maxCalls: number } };

export const policySnapshot = (policy: MemoryPolicy): SettingsSnapshot<PolicyValue> => ({
  value: {
    mode: policy.mode,
    contextBudget: policy.contextBudget,
    ...(policy.crossProjectRecall ? { crossProjectRecall: policy.crossProjectRecall } : {}),
    ...(policy.crossProjectScope ? { crossProjectScope: policy.crossProjectScope } : {}),
    ...(policy.crossProjectIds ? { crossProjectIds: policy.crossProjectIds } : {}),
    blockWithoutMemory: policy.blockWithoutMemory,
    reviewPolicy: policy.reviewPolicy,
    utilityAllowlist: policy.utilityAllowlist,
    utilityModelAllowed: policy.utilityModelAllowed,
    consentRequired: policy.consentRequired,
    utilityBudget: { maxCalls: policy.utilityBudget.maxCalls },
    // Last: the one key that may be added by a change.
    ...(policy.utilityModel ? { utilityModel: policy.utilityModel } : {}),
  },
  // A counter the server sends as text; as a number an older read never wins.
  revision: Number(policy.settingsRevision),
});

export function policySpec(projectId: string, onPolicy: (policy: MemoryPolicy) => void, t: Translate): SettingsDocumentSpec<PolicyValue> {
  const record = (policy: MemoryPolicy) => { onPolicy(policy); return policySnapshot(policy); };
  return {
    id: `memory.policy.${projectId}`,
    load: async () => record(await explained(t, memoryApi.policy(projectId))),
    save: async (value, revision) => record(await explained(t, memoryApi.updatePolicy(projectId, { ...value, expectedSettingsRevision: String(revision) }))),
    labels: () => ({
      mode: t("memory.policy.mode"), contextBudget: t("memory.policy.maxRecords"), crossProjectRecall: t("memory.policy.otherProjects"),
      crossProjectScope: t("memory.policy.crossWhich"), crossProjectIds: t("memory.policy.crossChosen"),
      blockWithoutMemory: t("memory.policy.blockWithoutMemory"), reviewPolicy: t("memory.policy.harvestReview"), utilityModel: t("memory.policy.utilityModel"),
      utilityModelAllowed: t("memory.policy.utilityConsent"), utilityBudget: t("memory.policy.utilityBudget"),
    }),
  };
}

// ---- upkeep -------------------------------------------------------------------

/** A project's upkeep as a person sets it: whether its rules are its own,
 * and what runs (the Space's rules while they are not). */
export type UpkeepValue = MemoryUpkeepSettings & { ownRules: boolean };

export const upkeepSnapshot = (view: MemoryUpkeepView): SettingsSnapshot<UpkeepValue> =>
  ({ value: { ...view.settings, ownRules: view.ownRules === true }, revision: Number(view.revision) });

/** The requests a project's upkeep answers. */
export function upkeepEndpoints(projectId: string) {
  return {
    id: `memory.upkeep.${projectId}`,
    view: () => upkeepApi.view(projectId),
    update: (revision: string, patch: Partial<UpkeepValue>) => upkeepApi.update(projectId, revision, patch),
    run: () => upkeepApi.run(projectId),
    undo: (runId: string) => upkeepApi.undo(projectId, runId),
  };
}

const upkeepLabels = (t: Translate): Partial<Record<keyof UpkeepValue, string>> => ({
  ownRules: t("memory.upkeep.ownRules"),
  enabled: t("memory.upkeep.cadence"), mergeDuplicates: t("memory.upkeep.merge"), archiveUnusedDays: t("memory.upkeep.archiveUnused"),
  expireCandidatesDays: t("memory.upkeep.expireCandidates"), archiveLogsDays: t("memory.upkeep.archiveLogs"), checkFileReferences: t("memory.upkeep.checkFiles"),
  modelConsolidation: t("memory.upkeep.model"), modelReview: t("memory.upkeep.review"), modelCallsPerRun: t("memory.upkeep.modelCalls"),
  cadence: t("memory.upkeep.cadence"), everyHours: t("memory.upkeep.cadence"), hour: t("memory.upkeep.hour"), weekday: t("memory.upkeep.weekday"),
  timeZone: t("memory.upkeep.hour"), maxNotes: t("memory.upkeep.maxNotes"), maxKib: t("memory.upkeep.maxKib"),
});

/** A project's upkeep. The report and readiness come with every read and
 * write and go to `onView`. */
export function upkeepSpec(projectId: string, onView: (view: MemoryUpkeepView) => void, t: Translate): SettingsDocumentSpec<UpkeepValue> {
  const endpoints = upkeepEndpoints(projectId);
  const record = (view: MemoryUpkeepView) => { onView(view); return upkeepSnapshot(view); };
  return {
    id: endpoints.id,
    load: async () => record(await explained(t, endpoints.view())),
    save: async (value, revision) => record(await explained(t, endpoints.update(String(revision), value))),
    labels: () => upkeepLabels(t),
  };
}

/** Whether the signed-in person's own notes are tidied by the Space's rules. */
export type PersonalUpkeepValue = { included: boolean };

export const personalUpkeepSnapshot = (view: MemoryUpkeepView): SettingsSnapshot<PersonalUpkeepValue> =>
  ({ value: { included: view.included === true }, revision: Number(view.revision) });

export function personalUpkeepSpec(onView: (view: MemoryUpkeepView) => void, t: Translate): SettingsDocumentSpec<PersonalUpkeepValue> {
  const record = (view: MemoryUpkeepView) => { onView(view); return personalUpkeepSnapshot(view); };
  return {
    id: "memory.upkeep.personal",
    load: async () => record(await explained(t, personalUpkeepApi.view())),
    save: async (value, revision) => record(await explained(t, personalUpkeepApi.update(String(revision), value))),
    labels: () => ({ included: t("memory.upkeep.personalInclude") }),
  };
}

/** The Space's upkeep rules: what every project without its own follows. */
export function upkeepRulesSpec(t: Translate): SettingsDocumentSpec<MemoryUpkeepSettings> {
  const record = (view: MemoryUpkeepDefaultsView): SettingsSnapshot<MemoryUpkeepSettings> => ({ value: { ...view.settings }, revision: Number(view.revision) });
  return {
    id: "memory.upkeep.rules",
    load: async () => record(await explained(t, upkeepApi.defaults())),
    save: async (value, revision) => record(await explained(t, upkeepApi.updateDefaults(String(revision), value))),
    labels: () => upkeepLabels(t),
  };
}

// ---- one saved memory ---------------------------------------------------------

type RecordText = Omit<EditorDraft, "id" | "revision">;

export const sourceLabel = (source: MemorySourceRef): string => source.document ?? source.commit ?? source.sessionId ?? source.kind;

export const textOf = (memory: MemoryDto): RecordText => ({
  title: memory.title,
  body: memory.body,
  category: memory.category,
  tags: [...memory.tags],
  aliases: [...memory.aliases],
  applicability: [
    ...(memory.applicability.paths ?? []),
    ...(memory.applicability.modules ?? []),
    ...(memory.applicability.workingContext ?? []),
  ],
  sources: memory.sources.map(sourceLabel),
});

type Origin = Pick<MemoryDto, "sources" | "applicability" | "lifecycle">;
/** What each record has carried, so a value that comes back (Undo) keeps its form. */
const origins = new Map<string, Origin>();

export function recordSnapshot(memory: MemoryDto): SettingsSnapshot<RecordText> {
  const key = `${memory.projectId}\u0000${memory.id}`;
  const seen = origins.get(key);
  const both = (now: readonly string[] = [], before: readonly string[] = []) => [...new Set([...now, ...before])];
  origins.set(key, {
    lifecycle: memory.lifecycle,
    sources: [...memory.sources, ...(seen?.sources ?? []).filter((old) => !memory.sources.some((source) => sourceLabel(source) === sourceLabel(old)))],
    applicability: {
      paths: memory.applicability.paths ?? [],
      modules: both(memory.applicability.modules, seen?.applicability.modules),
      workingContext: both(memory.applicability.workingContext, seen?.applicability.workingContext),
    },
  });
  return { value: textOf(memory), revision: memory.revision };
}

/**
 * The patch a person's edit sends. A value that was already on the record keeps
 * its original form: a session source stays a session source and a module
 * stays a module; only what was typed in is new (a manual source, a path).
 */
export function patchOf(text: RecordText, original?: Pick<Origin, "sources" | "applicability">) {
  const before = original?.applicability ?? {};
  const modules = text.applicability.filter((value) => before.modules?.includes(value) && !before.paths?.includes(value));
  const workingContext = text.applicability.filter((value) => before.workingContext?.includes(value) && !before.paths?.includes(value) && !modules.includes(value));
  const paths = text.applicability.filter((value) => !modules.includes(value) && !workingContext.includes(value));
  return {
    title: text.title.trim(),
    body: text.body,
    category: text.category,
    tags: text.tags,
    aliases: text.aliases,
    applicability: { paths, ...(modules.length ? { modules } : {}), ...(workingContext.length ? { workingContext } : {}) },
    sources: text.sources.map((label): MemorySourceRef => original?.sources.find((source) => sourceLabel(source) === label) ?? { kind: "manual", document: label }),
    // Every manual edit becomes user-locked, as required by the memory policy.
    userLocked: true,
  } satisfies Partial<MemoryDto>;
}

/** Why a record cannot be stored yet, or null. */
function recordProblem(text: Pick<RecordText, "title" | "body">, t: Translate): string | null {
  if (!text.title.trim()) return `${t("memory.field.title")}: ${t("memory.editor.titlePlaceholder")}`;
  if (!text.body.trim()) return `${t("memory.field.body")}: ${t("memory.editor.bodyPlaceholder")}`;
  const bytes = byteLength(text.body);
  return bytes > LIMITS.bodyBytes ? t("memory.editor.size", { used: Math.ceil(bytes / 102.4) / 10, max: LIMITS.bodyBytes / 1024 }) : null;
}

export function recordSpec({ projectId, id, read, onRecord, t }: {
  projectId: string;
  id: string;
  /** The whole record, from a read already on its way when there is one. */
  read(): Promise<MemoryDto>;
  /** Every record this document reads goes back to the page. */
  onRecord(memory: MemoryDto): void;
  t: Translate;
}): SettingsDocumentSpec<RecordText> {
  const record = (memory: MemoryDto) => { onRecord(memory); return recordSnapshot(memory); };
  return {
    id: `memory.record.${projectId}.${id}`,
    load: async () => record(await explained(t, read())),
    save: async (value, revision) => {
      const original = origins.get(`${projectId}\u0000${id}`);
      // The server refuses a forgotten record as a conflict, which would be retried for ever.
      if (original?.lifecycle === "forgotten") throw Object.assign(new Error(t("memory.lifecycle.forgotten")), { status: 410 });
      await explained(t, memoryApi.update(projectId, id, Number(revision), patchOf(value, original)));
      // The receipt names only the revision: read what the server stored.
      return record(await explained(t, memoryApi.get(projectId, id)));
    },
    validate: (value) => recordProblem(value, t),
    longText: ["title", "body"],
    textCommit: "blur",
    labels: () => ({
      title: t("memory.field.title"), body: t("memory.field.body"), category: t("memory.field.category"), tags: t("memory.field.tags"),
      aliases: t("memory.field.aliases"), applicability: t("memory.field.appliesTo"), sources: t("memory.field.sources"),
    }),
  };
}

// ---- one of the person's own notes --------------------------------------------

type NoteText = Pick<MemoryDto, "title" | "body">;

export const noteSnapshot = (note: MemoryDto): SettingsSnapshot<NoteText> => ({ value: { title: note.title, body: note.body }, revision: note.revision });

export function noteSpec({ projectId, id, onStored, t }: { projectId: string; id: string; onStored(): void; t: Translate }): SettingsDocumentSpec<NoteText> {
  const read = async () => noteSnapshot(await explained(t, personalMemoryApi.get(projectId, id)));
  return {
    id: `memory.note.${projectId}.${id}`,
    load: read,
    save: async (value, revision) => {
      await explained(t, personalMemoryApi.update(projectId, id, Number(revision), { title: value.title.trim(), body: value.body }));
      const stored = await read();
      onStored();
      return stored;
    },
    validate: (value) => recordProblem(value, t),
    longText: ["title", "body"],
    textCommit: "blur",
    labels: () => ({ title: t("memory.field.title"), body: t("memory.field.body") }),
  };
}
