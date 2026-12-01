import { useEffect, useSyncExternalStore } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import {
  defineSettingsDocument,
  ErrorState,
  PageHead,
  Row,
  Section,
  SettingsConflictNote,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

const AUTO_SHELL = "auto";
const SHELL_PATH = "/api/terminals/shell";

interface ShellSnapshot {
  shell: string;
  revision?: number;
  autoShell: string;
  effectiveShell: string;
  available: Array<{ path: string; name: string }>;
}

type ShellFacts = Omit<ShellSnapshot, "shell" | "revision">;

const parseSnapshot = (value: unknown): ShellSnapshot => {
  const raw = (value ?? {}) as Partial<ShellSnapshot>;
  return {
    shell: typeof raw.shell === "string" ? raw.shell : AUTO_SHELL,
    revision: typeof raw.revision === "number" ? raw.revision : 0,
    autoShell: typeof raw.autoShell === "string" ? raw.autoShell : "",
    effectiveShell: typeof raw.effectiveShell === "string" ? raw.effectiveShell : "",
    available: Array.isArray(raw.available)
      ? raw.available.filter((option): option is { path: string; name: string } =>
        typeof option?.path === "string" && typeof option?.name === "string")
      : [],
  };
};

// What the host has installed comes with every answer; only the choice itself
// is the autosaved document.
let shellFacts: ShellFacts | null = null;
const factListeners = new Set<() => void>();
const subscribeFacts = (listener: () => void) => {
  factListeners.add(listener);
  return () => { factListeners.delete(listener); };
};
const readFacts = () => shellFacts;

function shellRecord(response: unknown) {
  const { shell, revision, ...facts } = parseSnapshot(response);
  shellFacts = facts;
  for (const listener of [...factListeners]) listener();
  return { value: { shell }, revision: revision ?? 0 };
}

const api = createApiTransport();

const shellDocument = defineSettingsDocument<{ shell: string }>({
  id: "terminal.shell",
  load: async () => shellRecord(await api.get<unknown>(SHELL_PATH)),
  save: async ({ shell }, expectedRevision) => shellRecord(await api.put<unknown>(SHELL_PATH, {
    shell,
    ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
  })),
  labels: () => ({ shell: tr("terminalsettings.shell") }),
});

export default function TerminalSettingsPage({ host }: { host: WebPackageHost }) {
  const { Select } = host.ui.components;
  const t = host.ui.locale.translate;
  const doc = useSettingsDocument(shellDocument);
  const facts = useSyncExternalStore(subscribeFacts, readFacts, readFacts);

  // The document loads once per Space; reopening the page re-reads the
  // installed shells and a choice made elsewhere.
  useEffect(() => {
    if (doc.phase === "ready") void shellDocument.load().then(doc.applyRemote, () => {});
  }, []);

  if (doc.phase === "error") {
    return (
      <section className="terminal-settings">
        <PageHead blurb={t("terminalsettings.blurb")} />
        <ErrorState title={t("terminalsettings.loadFailed")} error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }

  const shell = doc.value?.shell;
  const staleShell = shell !== undefined && shell !== AUTO_SHELL && facts !== null
    && !facts.available.some((option) => option.path === shell) ? shell : null;
  const autoName = facts?.autoShell.split(/[\\/]/).pop() ?? "";
  const options = [
    { value: AUTO_SHELL, label: autoName ? t("terminalsettings.autoWithShell", { shell: autoName }) : t("terminalsettings.auto") },
    ...(facts?.available ?? []).map((option) => ({ value: option.path, label: `${option.name} — ${option.path}` })),
    ...(staleShell ? [{ value: staleShell, label: t("terminalsettings.missingShell", { shell: staleShell }) }] : []),
  ];

  return (
    <section className="terminal-settings">
      <PageHead blurb={t("terminalsettings.blurb")} />
      <Section title={t("terminalsettings.shellSection")}>
        <Row label={t("terminalsettings.shell")} hint={t("terminalsettings.shellHint")} itemId="terminal.shell">
          <Select
            label={t("terminalsettings.shell")}
            ariaLabel={t("terminalsettings.shell")}
            value={shell ?? AUTO_SHELL}
            disabled={shell === undefined}
            options={options}
            onChange={(value: unknown) => doc.set({ shell: String(value) })}
          />
        </Row>
        {staleShell && <p className="set-row-hint" role="status">{t("terminalsettings.staleShell", { shell: staleShell })}</p>}
        <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      </Section>
    </section>
  );
}
