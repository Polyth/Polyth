import { useEffect } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import {
  defineSettingsDocument,
  EmptyState,
  ErrorState,
  PageHead,
  Row,
  Section,
  SettingsConflictNote,
  Toggle,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { todoStrings } from "./strings.ts";
import {
  DEFAULT_TODO_RULE,
  TODO_RULE_MAX_CHARS,
  parseTodoRuleSettings,
  todoRuleSection,
  type TodoRuleSettings,
} from "@polyth/todos/rule";

interface SettingsSnapshot {
  revision: number;
  settings: TodoRuleSettings;
  active: boolean;
}

/** The rule plus the read-only fact whether this server sends it to agents. */
type TodoRuleRecord = TodoRuleSettings & { active: boolean };

const api = createApiTransport();
const PATH = "/api/todos/rule";

const record = (answer: SettingsSnapshot) => ({
  value: { ...parseTodoRuleSettings(answer.settings), active: answer.active },
  revision: answer.revision,
});

let currentLocale: () => string = () => "en";

// Agents read the rule, so typed text is sent when the person leaves the field.
export const todoRuleSpec = defineSettingsDocument<TodoRuleRecord>({
  id: "todos.rule",
  load: async () => record(await api.get<SettingsSnapshot>(PATH)),
  save: async ({ enabled, text }, expectedRevision) => record(await api.put<SettingsSnapshot>(PATH, {
    settings: { enabled, text },
    expectedRevision,
  })),
  validate: ({ text }) => text.length > TODO_RULE_MAX_CHARS
    ? todoStrings(currentLocale()).ruleTooLong.replace("{max}", String(TODO_RULE_MAX_CHARS))
    : null,
  longText: ["text"],
  textCommit: "blur",
  labels: () => {
    const t = todoStrings(currentLocale());
    return { enabled: t.requireLabel, text: t.ruleTextLabel };
  },
});

export default function TodoRuleSettingsPage({ host }: { host: WebPackageHost }) {
  const t = todoStrings(host.ui.locale.get());
  currentLocale = () => host.ui.locale.get();
  const doc = useSettingsDocument(todoRuleSpec);

  // A revisit keeps the loaded record: re-read it for changes made elsewhere.
  useEffect(() => {
    if (doc.phase !== "ready") return;
    void api.get<SettingsSnapshot>(PATH).then((answer) => doc.applyRemote(record(answer))).catch(() => {});
  }, []);

  const { Button, Textarea } = host.ui.components;
  const draft = doc.value;
  if (doc.phase === "error") {
    return (
      <section className="todos-settings">
        <PageHead blurb={t.settingsPageBlurb} />
        <ErrorState title={t.settingsUnavailable} error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }
  if (!draft) {
    return (
      <section className="todos-settings">
        <PageHead blurb={t.settingsPageBlurb} />
        <EmptyState title={t.settingsLoading} busy />
      </section>
    );
  }

  const tooLong = draft.text.length > TODO_RULE_MAX_CHARS;
  const preview = todoRuleSection({ enabled: true, text: draft.text });

  return (
    <section className="todos-settings">
      <PageHead blurb={t.settingsPageBlurb} />

      <Section title={t.sectionAgentRule}>
        <Row
          label={t.requireLabel}
          hint={t.requireHint}
          itemId="todos.rule-enabled"
        >
          <Toggle on={draft.enabled} onChange={(enabled) => doc.set({ enabled })} label={t.requireLabel} />
        </Row>

        <Row
          layout="stacked"
          label={t.ruleTextLabel}
          hint={t.ruleTextHint}
          itemId="todos.rule-text"
        >
          <div className="todos-settings__rule">
            <Textarea
              {...doc.text("text")}
              rows={5}
              placeholder={DEFAULT_TODO_RULE}
              aria-label={t.ruleTextLabel}
            />
            <div className="todos-settings__rule-meta">
              <Button
                size="sm"
                variant="ghost"
                disabled={draft.text.trim() === DEFAULT_TODO_RULE}
                onClick={() => doc.set({ text: DEFAULT_TODO_RULE })}
              >
                {t.restoreDefault}
              </Button>
              <small className={tooLong ? "todos-settings__count todos-settings__count--over" : "todos-settings__count"}>
                {draft.text.length} / {TODO_RULE_MAX_CHARS}
              </small>
            </div>
            {doc.invalid ? <div className="todos-settings__hint" role="alert">{doc.invalid}</div> : null}
            <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
            <details className="todos-settings__preview">
              <summary>{t.previewSummary}</summary>
              <pre>{preview}</pre>
            </details>
          </div>
        </Row>

        {doc.saved && !doc.saved.active && doc.saved.enabled ? (
          <div className="todos-settings__hint" role="status">{t.savedNotActive}</div>
        ) : null}
      </Section>
    </section>
  );
}
