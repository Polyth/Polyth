// The agent's model, chosen where the person writes to it: the same picker the
// agent's settings page and Chat's composer use, in the same place — the quiet
// row above the editor. The choice is saved on the agent, so it is the route of
// the next message, the next wake and the next scheduled run alike; it is not a
// one-off for this conversation.
import { useMemo } from "react";
import ModelPicker from "@polyth/models/model-picker";
import { useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import type { HarnessSelection } from "@polyth/contracts";
import { api, type ScheduleTaskInputDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { friendlyError } from "../../../apps/web/src/settings.ts";
import { setUiError, useStore } from "../../../apps/web/src/store.ts";
import { pinnedHarnessOf } from "./agentSignIn.tsx";
import { optimistic } from "./agentsStore.ts";

type ExecutionModel = NonNullable<ScheduleTaskInputDto["model"]>;

/** Save one route change on the agent itself: the page, the navigator and the
 *  next run all read the same saved agent. A failure puts the old route back and
 *  says so, because the chip is the only place the person set it. */
async function saveRoute(agent: ScheduleTaskDto, patch: Partial<ScheduleTaskInputDto>, shown: Partial<ScheduleTaskDto>): Promise<void> {
  try {
    await optimistic(agent.id, shown, () => api.scheduleUpdate(agent.id, patch));
  } catch (cause) {
    setUiError(friendlyError(tr("agents.model"), cause), null, undefined, "error");
  }
}

export default function AgentModelChip({ host, agent }: { host?: WebPackageHost; agent: ScheduleTaskDto }) {
  const globalModels = useStore((state) => state.models);
  const globalAgents = useStore((state) => state.agents);
  const projects = useStore((state) => state.projectRegistry.projects);
  const project = projects.find((item) => item.id === agent.projectId);
  const spaceId = project?.spaceId;
  const selectedHarnessId = pinnedHarnessOf(agent);
  // The same catalog the settings page reads for this project and harness, so
  // the two places can never disagree about what can be picked.
  const routeCatalog = useRuntimeCatalog(null, globalModels, globalAgents, {
    ...(spaceId ? { spaceId } : {}),
    ...(agent.projectId ? { projectId: agent.projectId } : {}),
    ...(selectedHarnessId ? { harnessId: selectedHarnessId } : {}),
  });
  const catalogHarnessId = selectedHarnessId ?? routeCatalog.harnessId ?? agent.model?.harnessId;
  const executionModels = useMemo(
    () => catalogHarnessId
      ? routeCatalog.models.filter((candidate) => !candidate.harnessId || candidate.harnessId === catalogHarnessId)
      : routeCatalog.models,
    [routeCatalog.models, catalogHarnessId],
  );
  const pickModel = (model?: ExecutionModel): void => {
    if (!model) {
      // Auto: the agent follows the project's own route again.
      void saveRoute(agent, { model: null }, { model: undefined });
      return;
    }
    const harness: HarnessSelection | undefined = model.harnessId
      ? { mode: "pinned", harnessId: model.harnessId }
      : undefined;
    void saveRoute(agent, { model, ...(harness ? { harness } : {}) }, { model, ...(harness ? { harness } : {}) });
  };
  // A profile has its own catalog, so the previous profile's model would be a
  // route the new one cannot serve: switching harness returns the agent to Auto
  // until the person picks a model from that profile.
  const pickHarness = (selection: HarnessSelection): void => {
    void saveRoute(agent, { harness: selection, model: null }, { harness: selection, model: undefined });
  };
  return (
    <ModelPicker
      models={executionModels}
      {...(catalogHarnessId ? { harnessId: catalogHarnessId } : {})}
      {...(agent.model ? { value: agent.model } : {})}
      catalogLoading={routeCatalog.discovery.state === "pending"}
      direction="up"
      emptyLabel={tr("composer.auto")}
      header={host ? (
        <host.ui.Slot
          slot="modelPicker.header"
          context={{
            ...(spaceId ? { spaceId } : {}),
            projectId: agent.projectId,
            harnessSelection: agent.harness,
            ...(catalogHarnessId ? { resolvedHarnessId: catalogHarnessId } : {}),
            pendingHarnessSelection: agent.harness,
            onSelectHarness: pickHarness,
          }}
        />
      ) : undefined}
      onPick={pickModel}
    />
  );
}
