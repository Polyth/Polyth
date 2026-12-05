import { useEffect } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { Textarea } from "../../../apps/web/src/components/ui/index.ts";
import {
  ErrorState, Section, SettingsConflictNote, useSettingsDocument, type SettingsDocumentSpec,
} from "../../../apps/web/src/components/settings/parts.tsx";

const api = createApiTransport();
const MAX_SYSTEM_PROMPT = 64 * 1024;

type PromptResponse = { systemPrompt: string; revision: number };
type PromptRecord = { systemPrompt: string };

/** One harness's system prompt. Agents read it and every save re-provisions
 *  running harnesses, so typed text leaves only with the field. */
function promptDocument(harnessId: string, label: () => string): SettingsDocumentSpec<PromptRecord> {
  const url = `/api/harnesses/${encodeURIComponent(harnessId)}/system-prompt`;
  const record = ({ systemPrompt, revision }: PromptResponse) => ({ value: { systemPrompt }, revision });
  return {
    id: `harness-runtime.system-prompt.${harnessId}`,
    load: async () => record(await api.get<PromptResponse>(url)),
    save: async ({ systemPrompt }, expectedRevision) =>
      record(await api.put<PromptResponse>(url, { systemPrompt, expectedRevision })),
    textCommit: "blur",
    longText: ["systemPrompt"],
    labels: () => ({ systemPrompt: label() }),
  };
}

export default function HarnessSystemPrompt({ host, harnessId }: { host: WebPackageHost; harnessId: string }) {
  const t = (key: string, values?: Record<string, string | number>) => host.ui.locale.translate(`harnessruntime.systemPrompt.${key}`, values);
  const spec = promptDocument(harnessId, () => t("title"));
  const doc = useSettingsDocument(spec);
  const value = doc.value?.systemPrompt ?? "";

  // A first load is the document's own; later visits re-read the record.
  useEffect(() => {
    if (doc.phase === "ready") void spec.load().then(doc.applyRemote, () => {});
  }, [harnessId]);

  return (
    <div className="pkg-harnesses pkg-harnesses-panel">
      <Section itemId={`harness.${harnessId}.systemPrompt`} title={t("title")}
        hint={t("hint")}>
        {doc.phase === "error" ? <ErrorState compact title={t("loadTitle")} error={doc.loadFailure} onRetry={doc.reload} /> : <>
          <Textarea
            key={harnessId}
            aria-label={t("title")}
            {...doc.text("systemPrompt")}
            placeholder={t("placeholder")}
            minRows={8}
            maxRows={18}
            autoGrow
            maxLength={MAX_SYSTEM_PROMPT}
            disabled={doc.phase !== "ready"}
            spellCheck
          />
          <small className="pkg-harnesses-panel-count">{value.length.toLocaleString()} / {MAX_SYSTEM_PROMPT.toLocaleString()}</small>
          <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
        </>}
      </Section>
    </div>
  );
}
