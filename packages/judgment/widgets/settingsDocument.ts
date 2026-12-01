// The autosave documents behind Settings → Judgment: one for all projects and
// one per project. Both are views of one server record with one `revision`, so
// a save at either level moves the other's base; the engine merges that.
import { createApiTransport } from "@polyth/web-sdk";
import type { SettingsDocumentSpec, SettingsSnapshot } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { JudgmentConfig } from "../src/types.ts";
import type { JudgmentSettingsSnapshot } from "../src/settings.ts";

export type JudgmentLevel = "global" | "project";
export type JudgmentDraft = Partial<JudgmentConfig>;

const api = createApiTransport();
export const projectQuery = (projectId: string) => `?projectId=${encodeURIComponent(projectId)}`;

const reading = new Map<string, Promise<JudgmentSettingsSnapshot>>();
/** One GET for everything that asks at the same moment (the page and both documents). */
export function readJudgmentSettings(projectId: string): Promise<JudgmentSettingsSnapshot> {
  let request = reading.get(projectId);
  if (!request) {
    request = api.get<JudgmentSettingsSnapshot>(`/api/judgment/settings${projectQuery(projectId)}`)
      .finally(() => reading.delete(projectId));
    reading.set(projectId, request);
  }
  return request;
}

// The engine addresses a nested value by a dotted path, and use and scope ids
// contain dots. A draft therefore stores those ids with "~", which no id may contain.
const rekey = <V,>(map: Record<string, V> | undefined, from: string, to: string): Record<string, V> =>
  Object.fromEntries(Object.entries(map ?? {}).map(([key, value]) => [key.replaceAll(from, to), value]));

const translate = (config: JudgmentDraft, from: string, to: string) => ({
  uses: Object.fromEntries(Object.entries(rekey(config.uses, from, to))
    .map(([id, use]) => [id, use.params ? { ...use, params: rekey(use.params, from, to) } : use])),
  scopes: rekey(config.scopes, from, to),
});

/** Stored config → draft. `uses` and `scopes` always exist, so two devices
 *  adding different features merge instead of colliding on the whole map. */
export function toDraft(config: JudgmentDraft): JudgmentDraft {
  return { ...config, ...translate(config, ".", "~") };
}

/** Draft → stored config; an empty map is left out, so a project that inherits
 *  everything is exactly `{}`. */
export function fromDraft(draft: JudgmentDraft | undefined): JudgmentDraft {
  const { uses, scopes, ...rest } = draft ?? {};
  const real = translate({ ...(uses ? { uses } : {}), ...(scopes ? { scopes } : {}) }, "~", ".");
  return { ...rest, ...(Object.keys(real.uses).length ? { uses: real.uses } : {}), ...(Object.keys(real.scopes).length ? { scopes: real.scopes } : {}) };
}

export const levelSnapshot = (snapshot: JudgmentSettingsSnapshot, level: JudgmentLevel): SettingsSnapshot<JudgmentDraft> =>
  ({ value: toDraft(level === "global" ? snapshot.global : snapshot.project ?? {}), revision: snapshot.revision });

/** The project whose route the all-projects document reads through: the one on
 *  screen. The record is the Space's, but the server authorizes every read
 *  against a project. */
let shownProject = "";
async function readThroughShownProject(): Promise<JudgmentSettingsSnapshot> {
  for (;;) {
    const projectId = shownProject;
    try {
      const snapshot = await readJudgmentSettings(projectId);
      if (projectId === shownProject) return snapshot;
    } catch (failure) {
      if (projectId === shownProject) throw failure;
    }
  }
}

export function judgmentSpec(projectId: string, level: JudgmentLevel, onSnapshot: (snapshot: JudgmentSettingsSnapshot) => void): SettingsDocumentSpec<JudgmentDraft> {
  const record = (snapshot: JudgmentSettingsSnapshot) => { onSnapshot(snapshot); return levelSnapshot(snapshot, level); };
  if (level === "global") shownProject = projectId;
  return {
    id: level === "global" ? "judgment.settings" : `judgment.settings.project.${projectId}`,
    load: async () => record(level === "global" ? await readThroughShownProject() : await readJudgmentSettings(projectId)),
    save: async (value, expectedRevision) => record(await api.put<JudgmentSettingsSnapshot>(`/api/judgment/settings${projectQuery(projectId)}`,
      { level, revision: expectedRevision, config: fromDraft(value) })),
    // Feature instructions are read by the judging model: sent when the person
    // leaves the field, and never merged over another device's edit unasked.
    textCommit: "blur",
    longText: ["uses"],
    labels: () => ({
      enabled: tr("judgment.settings.useJudgment"), engineId: tr("judgment.settings.engineTitle"),
      providerId: tr("judgment.settings.routeTitle"), modelId: tr("judgment.settings.modelTitle"),
      uses: tr("judgment.uses.title"), scopes: tr("judgment.uses.model"),
    }),
  };
}
