// The Harnesses page's persisted values, saved by the shared autosave engine.
import type { HarnessControlDescriptor, JsonValue } from "@polyth/contracts";
import { invalidateRuntimeCatalogs } from "@polyth/models/runtime-catalog";
import { createApiTransport } from "@polyth/web-sdk";
import { defineSettingsDocument, type SettingsDocumentSpec } from "../../../apps/web/src/components/settings/parts.tsx";

const api = createApiTransport();

export type HarnessList = {
  /** Which harnesses may run, by id. */
  enabled: Record<string, boolean>;
  /** Every harness id the account sees, in Auto and picker order. */
  order: string[];
};
type ListResponse = { revision: number; harnesses: Record<string, { enabled: boolean; priority: number }> };

const listRecord = ({ revision, harnesses }: ListResponse) => ({
  value: {
    enabled: Object.fromEntries(Object.entries(harnesses).map(([id, row]) => [id, row.enabled])),
    order: Object.entries(harnesses)
      .sort(([a, left], [b, right]) => left.priority - right.priority || a.localeCompare(b))
      .map(([id]) => id),
  },
  revision,
});

export const harnessListDocument = defineSettingsDocument<HarnessList>({
  id: "harness-runtime.preferences",
  load: async () => listRecord(await api.get<ListResponse>("/api/harnesses/preferences")),
  save: async ({ enabled, order }, expectedRevision) => {
    const preferences = Object.fromEntries(order.flatMap((id, index) =>
      enabled[id] === undefined ? [] : [[id, { enabled: enabled[id], priority: index * 10 }]]));
    const stored = listRecord(await api.put<ListResponse>("/api/harnesses/preferences", { preferences, expectedRevision }));
    // Harness rows and picker tabs come from the catalog.
    invalidateRuntimeCatalogs();
    return stored;
  },
});

export type ControlValues = Record<string, JsonValue>;
export type ControlGroup = "harness" | "project";

export const controlGroup = (control: HarnessControlDescriptor): ControlGroup =>
  control.scope === "project" ? "project" : "harness";
/** A control holding a persisted value, as opposed to an action or a fact. */
export const isValueControl = (control: HarnessControlDescriptor): boolean =>
  control.kind !== "action" && control.applySemantics !== "read-only";

/** One harness's generic control values: those shared by every project, or
 *  those of one project. */
export function harnessControlsDocument(
  harnessId: string,
  group: ControlGroup,
  projectId: string | undefined,
  labels: () => Record<string, string>,
): SettingsDocumentSpec<ControlValues> {
  const query = new URLSearchParams({ scope: group, ...(projectId ? { projectId } : {}) });
  const url = `/api/harnesses/${encodeURIComponent(harnessId)}/controls?${query}`;
  type Response = { values: ControlValues; revision: number };
  const record = ({ values, revision }: Response) => ({ value: values, revision });
  return {
    id: `harness-runtime.controls.${harnessId}${group === "project" ? `.project.${projectId ?? "default"}` : ""}`,
    load: async () => record(await api.get<Response>(url)),
    save: async (values, expectedRevision) => {
      const stored = record(await api.put<Response>(url, { values, expectedRevision }));
      // Pending changes and restart notes come with the harness rows.
      invalidateRuntimeCatalogs();
      return stored;
    },
    // A half-typed value must not reach a harness.
    textCommit: "blur",
    labels,
  };
}
