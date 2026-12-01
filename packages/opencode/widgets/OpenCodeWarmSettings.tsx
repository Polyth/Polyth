import { useEffect } from "react";
import type { OpenCodeRuntimePolicyDto, OpenCodeRuntimePolicyStateDto } from "@polyth/contracts";
import { createApiTransport } from "@polyth/web-sdk";
import {
  defineSettingsDocument, EmptyState, ErrorState, NumberField, Row, Section, Seg, SettingsConflictNote, useSettingsDocument,
  type SettingsDocumentSpec,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { OPENCODE_MAX_IDLE_TTL_MINUTES, OPENCODE_MAX_WARM_WORKSPACES, parseOpenCodeRuntimePolicy } from "../src/runtimePolicy.ts";

const api = createApiTransport();
const PATH = "/api/opencode/runtime-policy";

const record = (state: OpenCodeRuntimePolicyStateDto) => ({
  value: parseOpenCodeRuntimePolicy(state.settings),
  revision: state.revision,
});

export const openCodeWarmSpec: SettingsDocumentSpec<OpenCodeRuntimePolicyDto> = defineSettingsDocument<OpenCodeRuntimePolicyDto>({
  id: "opencode.runtime-policy",
  load: async () => record(await api.get<OpenCodeRuntimePolicyStateDto>(PATH)),
  save: async (settings, expectedRevision) => record(await api.put<OpenCodeRuntimePolicyStateDto>(PATH, { settings, expectedRevision })),
  labels: () => ({
    mode: tr("opencode.warm.keepReady"),
    idleTtlMinutes: tr("opencode.warm.idleTime"),
    maxWarmWorkspaces: tr("opencode.warm.mostReady"),
  }),
});

export default function OpenCodeWarmSettings() {
  const doc = useSettingsDocument(openCodeWarmSpec);
  // A revisit keeps the loaded policy: re-read it for changes made elsewhere.
  useEffect(() => {
    if (doc.phase !== "ready") return;
    void api.get<OpenCodeRuntimePolicyStateDto>(PATH).then((state) => doc.applyRemote(record(state))).catch(() => {});
  }, []);
  const draft = doc.value;
  const policyHint = !draft ? "" : draft.mode === "default"
    ? tr("opencode.warm.hintDefault")
    : draft.mode === "keep-warm" ? tr("opencode.warm.hintKeepWarm")
      : tr("opencode.warm.hintOff");
  return <div className="pkg-opencode-warm" data-settings-item="opencode.runtime-policy" aria-busy={doc.phase === "loading"}>
    <Section title={tr("opencode.warm.sectionTitle")} hint={tr("opencode.warm.sectionHint")}>
      {doc.phase === "error"
        ? <ErrorState compact title={tr("opencode.warm.loadTitle")} error={doc.loadFailure} onRetry={doc.reload} />
        : !draft ? <EmptyState busy compact title={tr("opencode.warm.loading")} />
          : <>
            <Row label={tr("opencode.warm.keepReady")} hint={policyHint}>
              <Seg<OpenCodeRuntimePolicyDto["mode"]> label={tr("opencode.warm.keepReady")} value={draft.mode}
                options={[["default", tr("opencode.warm.modeDefault")], ["keep-warm", tr("opencode.warm.modeCustom")], ["off", tr("opencode.warm.modeOff")]]} onChange={(mode) => doc.set({ mode })} />
            </Row>
            <Row label={tr("opencode.warm.idleTime")} hint={draft.mode === "keep-warm" ? tr("opencode.warm.idleTimeHintKeepWarm") : tr("opencode.warm.idleTimeHintCustomOnly")} disabled={draft.mode !== "keep-warm"}>
              <NumberField label={tr("opencode.warm.idleTime")} unit={tr("opencode.warm.idleUnit")} min={1} max={OPENCODE_MAX_IDLE_TTL_MINUTES} value={draft.idleTtlMinutes}
                disabled={draft.mode !== "keep-warm"} onCommit={(idleTtlMinutes) => doc.set({ idleTtlMinutes })} />
            </Row>
            <Row label={tr("opencode.warm.mostReady")} hint={draft.mode === "off" ? tr("opencode.warm.mostReadyHintOff") : tr("opencode.warm.mostReadyHint")} disabled={draft.mode === "off"}>
              <NumberField label={tr("opencode.warm.mostReady")} min={1} max={OPENCODE_MAX_WARM_WORKSPACES} value={draft.maxWarmWorkspaces}
                disabled={draft.mode === "off"} onCommit={(maxWarmWorkspaces) => doc.set({ maxWarmWorkspaces })} />
            </Row>
            <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
          </>}
    </Section>
  </div>;
}
