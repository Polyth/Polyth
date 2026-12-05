// The autosave documents behind Settings → Task trackers: the Space's settings,
// the policy that lets agents use the shared accounts, and one per own account
// (on or off in this Space). Connect, test and disconnect stay actions.
import { useEffect, useRef } from "react";
import {
  defineSettingsDocument,
  useSettingsDocument,
  type SettingsDocumentSpec,
  type SettingsSnapshot,
} from "../../../apps/web/src/components/settings/parts.tsx";
import {
  TASK_TRACKER_PROVIDERS,
  type TaskTrackerManagementDto,
  type TaskTrackerPersonalConnectionDto,
  type TaskTrackerPreferences,
} from "../src/types.ts";
import { api } from "./api.ts";
import { PROVIDER_LABELS } from "./brand.tsx";
import { tt } from "./i18n.ts";
import { applyManagement } from "./store.ts";

/** Every settings answer also refreshes what the board and widgets read. */
const stored = async (request: Promise<TaskTrackerManagementDto>): Promise<TaskTrackerManagementDto> => {
  const data = await request;
  applyManagement(data);
  return data;
};

export const preferencesRecord = (data: TaskTrackerManagementDto): SettingsSnapshot<TaskTrackerPreferences> =>
  ({ value: data.preferences, revision: data.revision ?? 0 });

export const settingsSpec = defineSettingsDocument<TaskTrackerPreferences>({
  id: "task-trackers.settings",
  load: async () => preferencesRecord(await stored(api.taskTrackerSettings())),
  save: async (value, expectedRevision) => preferencesRecord(await stored(
    api.taskTrackerUpdateSettings({ ...value, expectedRevision: Number(expectedRevision) }),
  )),
  // A blank column would silently become the default one.
  validate: (value) => value.automation.enabled && !value.automation.column.trim()
    ? tt("tasktrackers.automation.columnRequired")
    : null,
  // The column name moves cards: it is sent only once the person leaves it.
  textCommit: "blur",
  labels: () => ({
    ...Object.fromEntries(TASK_TRACKER_PROVIDERS.map((provider) =>
      [`providers.${provider}`, tt("tasktrackers.manage.useProvider", { name: PROVIDER_LABELS[provider] })])),
    "automation.column": tt("tasktrackers.automation.column"),
    "automation.on": tt("tasktrackers.automation.title"),
  }),
});

export interface PolicyValue { agentsMayUseService: boolean }

export const policySpec = defineSettingsDocument<PolicyValue>({
  id: "task-trackers.policy",
  load: async () => {
    const policy = await api.taskTrackerServicePolicy();
    return { value: { agentsMayUseService: policy.agentsMayUseService }, revision: policy.revision ?? 0 };
  },
  save: async (value, expectedRevision) => {
    const data = await stored(api.taskTrackerSetServicePolicy(value.agentsMayUseService, Number(expectedRevision)));
    return {
      value: { agentsMayUseService: data.agentsMayUseService === true },
      revision: data.policyRevision ?? 0,
    };
  },
  labels: () => ({ agentsMayUseService: tt("tasktrackers.manage.agentsMayUse") }),
  // It says what agents may act with, and another admin may have changed it.
  rereadOnOpen: true,
});

/** Older servers send no `enabled`: a personal account was always on there. */
export const connectionRecord = (item: TaskTrackerPersonalConnectionDto): SettingsSnapshot<{ enabled: boolean }> =>
  ({ value: { enabled: item.enabled !== false }, revision: item.enabledRevision ?? 0 });

export function connectionSpec(connectionId: string, name: string): SettingsDocumentSpec<{ enabled: boolean }> {
  const record = (data: TaskTrackerManagementDto) => {
    const item = data.personalConnections?.find((candidate) => candidate.id === connectionId);
    if (!item) {
      throw Object.assign(new Error(tt("tasktrackers.manage.accountGone")), { status: 404, code: "not-found" });
    }
    return connectionRecord(item);
  };
  return {
    id: `task-trackers.connection.${connectionId}`,
    load: async () => record(await stored(api.taskTrackerSettings())),
    save: async (value, expectedRevision) => record(await stored(
      api.taskTrackerSetPersonalEnabled(connectionId, value.enabled, Number(expectedRevision)),
    )),
    labels: () => ({ enabled: tt("tasktrackers.manage.useInSpace", { name }) }),
  };
}

/** A document whose first read is the record the page already holds, so
 *  opening it asks nothing. A later read (a conflict) asks the server. */
export function useListedDocument<T extends object>(spec: SettingsDocumentSpec<T>, listed: SettingsSnapshot<T>) {
  const held = useRef<SettingsSnapshot<T> | undefined>(listed);
  const doc = useSettingsDocument<T>({
    ...spec,
    load: () => {
      const first = held.current;
      held.current = undefined;
      return first ? Promise.resolve(first) : spec.load();
    },
  });
  // Runs after the document opened: one that was already open never reads it.
  useEffect(() => { held.current = undefined; }, []);
  // The page's copy moved on (a connect, a disconnect, another write).
  useEffect(() => { doc.applyRemote(listed); }, [listed.revision, doc.phase]);
  return doc;
}
