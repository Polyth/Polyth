import { DEFAULT_TOOL_SILENCE_MINUTES, isToolSilenceMinutes, type ToolSilenceMinutes } from "@polyth/contracts";
import { sessionFetch } from "@polyth/session/web-api";
import {
  defineSettingsDocument, useSettingsDocument, type SettingsDocumentBinding, type SettingsSnapshot,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

const PATH = "/api/permissions/tool-silence";

interface ToolSilenceDraft { minutes: ToolSilenceMinutes }

const snapshotOf = (raw: unknown): SettingsSnapshot<ToolSilenceDraft> => {
  const { minutes, revision } = (raw ?? {}) as { minutes?: unknown; revision?: unknown };
  return {
    value: { minutes: isToolSilenceMinutes(minutes) ? minutes : DEFAULT_TOOL_SILENCE_MINUTES },
    revision: typeof revision === "number" ? revision : null,
  };
};

/** How long a command may stay silent in this Space. */
const toolSilenceDocument = defineSettingsDocument<ToolSilenceDraft>({
  id: "permissions.tool-silence",
  load: async () => snapshotOf(await sessionFetch<unknown>(PATH)),
  save: async ({ minutes }, expectedRevision) => snapshotOf(await sessionFetch<unknown>(PATH, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ minutes, ...(typeof expectedRevision === "number" ? { expectedRevision } : {}) }),
  })),
  rereadOnOpen: true,
  labels: () => ({ minutes: tr("permissionbanner.toolSilenceLabel") }),
});

export const useToolSilenceDocument = (): SettingsDocumentBinding<ToolSilenceDraft> => useSettingsDocument(toolSilenceDocument);
