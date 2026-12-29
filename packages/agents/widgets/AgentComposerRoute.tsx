// The line over the words in an agent's composer, the same as a chat has: the
// model with its harness, how hard it thinks and what packages say of that
// model. A choice is kept in the agent's settings and applies from the next
// message.
import type { WebPackageHost } from "@polyth/web-sdk";
import { pickerModelMatches } from "@polyth/models/model-picker-state";
import { thinkingVariantLabel } from "@polyth/models/model-presentation";
import EffortControl from "../../../apps/web/src/components/composer/EffortControl.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { AgentRoutePicker, useRouteCatalog } from "./AgentEditor.tsx";
import type { AgentRoute } from "./agentModel.ts";

export default function AgentComposerRoute({ projectId, spaceId, route, onChange, host }: {
  projectId: string;
  spaceId: string | undefined;
  route: AgentRoute;
  onChange(next: AgentRoute): void;
  host: WebPackageHost | undefined;
}) {
  const scope = { projectId, ...(spaceId ? { spaceId } : {}) };
  const { models, harnessId } = useRouteCatalog(projectId, spaceId, route);
  const chosen = route.model;
  const model = chosen && models.find((candidate) => pickerModelMatches(candidate, chosen));
  const efforts = [...new Set(model?.variants ?? [])];
  const effort = efforts.find((variant) => variant === chosen?.variant);
  const think = (variant?: string): void => {
    const { variant: _, ...plain } = chosen!;
    onChange({ ...route, model: { ...plain, ...(variant ? { variant } : {}) } });
  };
  return (
    <>
      <AgentRoutePicker {...scope} route={route} onChange={onChange} direction="up" {...(host ? { host } : {})} />
      {efforts.length > 0 && (
        <EffortControl
          label={effort ? thinkingVariantLabel(effort) : tr("composer.auto")}
          entries={[
            { id: "auto", label: tr("composer.auto"), kind: "radio", checked: !effort, onSelect: () => think() },
            ...efforts.map((variant) => ({
              id: variant, label: thinkingVariantLabel(variant), kind: "radio" as const, checked: variant === effort, onSelect: () => think(variant),
            })),
          ]}
        />
      )}
      {host && <host.ui.Slot slot="composer.config" context={{ ...scope, ...(model ? { model } : {}), ...(harnessId ? { resolvedHarnessId: harnessId } : {}) }} />}
    </>
  );
}
