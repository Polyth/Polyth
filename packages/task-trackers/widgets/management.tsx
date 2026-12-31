import { useId, useState, type ReactNode } from "react";
import { AdvancedSettings, AutosaveStatus, ErrorState, SettingsConflictNote, useSettingsDocument, useSettingsSurface } from "../../../apps/web/src/components/settings/parts.tsx";
import type { TaskTrackerProvider, TaskTrackerProviderDto } from "@polyth/contracts";
import { api } from "./api.ts";
import {
  AccountAvatar,
  connectCopy,
  PROVIDER_LABELS,
  ProviderMark,
  providerBlurb,
  providerState,
  relativeTime,
  stateLabel,
  STATE_TONES,
} from "./brand.tsx";
import { tt } from "./i18n.ts";
import { ConnectWizard } from "./connect.tsx";
import { connectionRecord, connectionSpec, policySpec, preferencesRecord, settingsSpec, useListedDocument } from "./documents.ts";
import { applyManagement, friendly, hostUi, loadManagement, useManagement } from "./store.ts";
import {
  TASK_TRACKER_AGENT_STOPS,
  TASK_TRACKER_PROVIDERS,
  type TaskTrackerConnectionDto,
  type TaskTrackerConnectionScope,
  type TaskTrackerManagementDto,
  type TaskTrackerPersonalConnectionDto,
  type TaskTrackerPreferences,
  type TaskTrackerPreferencesPatch,
  type TaskTrackerWidgetId,
} from "../src/types.ts";

const {
  Badge,
  Button,
  Checkbox,
  Notice,
  SettingsRow: Row,
  SettingsSection: Section,
  Skeleton,
  Switch,
  TextInput,
} = hostUi.components;

const WIDGET_KEYS = {
  "task-trackers.board": { title: "tasktrackers.widget.board.title", body: "tasktrackers.widget.board.body" },
  "task-trackers.linked-task": { title: "tasktrackers.widget.linked.title", body: "tasktrackers.widget.linked.body" },
  "task-trackers.overview": { title: "tasktrackers.widget.overview.title", body: "tasktrackers.widget.overview.body" },
} as const;

export function widgetCopy(id: TaskTrackerWidgetId): { title: string; body: string } {
  const keys = WIDGET_KEYS[id];
  return { title: tt(keys.title), body: tt(keys.body) };
}

const WIDGET_IDS = Object.keys(WIDGET_KEYS) as TaskTrackerWidgetId[];

const FEATURE_KEYS = [
  {
    key: "agentHandoff" as const,
    title: "tasktrackers.feature.agentHandoff.title",
    body: "tasktrackers.feature.agentHandoff.body",
  },
  {
    key: "statusUpdates" as const,
    title: "tasktrackers.feature.statusUpdates.title",
    body: "tasktrackers.feature.statusUpdates.body",
  },
  {
    key: "demo" as const,
    title: "tasktrackers.feature.demo.title",
    body: "tasktrackers.feature.demo.body",
  },
] as const;

export function SettingRow({
  title,
  body,
  checked,
  disabled,
  onChange,
  children,
}: {
  title: string;
  body: string;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <Row label={title} hint={body}>
      {children}
      <Switch checked={checked} disabled={disabled} label={title} onChange={onChange} />
    </Row>
  );
}

/**
 * Moving a linked card when its agent stops. Off by default; the column is a
 * name in the task's own board, so one Space setting covers many boards.
 */
function AutomationSettings({
  preferences,
  disabled,
  invalid,
  onPatch,
  onColumn,
  onColumnFocus,
  onColumnBlur,
}: {
  preferences: TaskTrackerPreferences;
  disabled: boolean;
  invalid: string | undefined;
  onPatch: (patch: TaskTrackerPreferencesPatch) => void;
  onColumn: (column: string) => void;
  onColumnFocus: () => void;
  onColumnBlur: () => void;
}) {
  const automation = preferences.automation;
  const columnId = useId();
  const label = (kind: (typeof TASK_TRACKER_AGENT_STOPS)[number]): string => tt(
    kind === "finished"
      ? "tasktrackers.automation.finished"
      : kind === "needs-input"
        ? "tasktrackers.automation.needsInput"
        : "tasktrackers.automation.error",
  );
  const toggle = (kind: (typeof TASK_TRACKER_AGENT_STOPS)[number]) =>
    onPatch({
      automation: {
        on: automation.on.includes(kind)
          ? automation.on.filter((item) => item !== kind)
          : [...automation.on, kind],
      },
    });
  return (
    <Section title={tt("tasktrackers.automation.title")}>
        <SettingRow
          title={tt("tasktrackers.automation.enabled")}
          body={tt("tasktrackers.automation.body")}
          checked={automation.enabled}
          disabled={disabled}
          onChange={(value) => onPatch({ automation: { enabled: value } })}
        />
        {automation.enabled && (
          <div className="tt-automation">
            <label className="tt-automation-column" htmlFor={columnId} data-autosave-row="">
              <span>{tt("tasktrackers.automation.column")}</span>
              <TextInput
                id={columnId}
                uiSize="sm"
                value={automation.column}
                maxLength={80}
                disabled={disabled}
                aria-invalid={invalid ? true : undefined}
                onChange={(event) => onColumn(event.target.value)}
                onFocus={onColumnFocus}
                onBlur={onColumnBlur}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            </label>
            <small className="tt-automation-hint">{tt("tasktrackers.automation.columnHint")}</small>
            {invalid && <p className="tt-inline-message error" role="alert">{invalid}</p>}
            <div className="tt-automation-kinds" role="group" aria-label={tt("tasktrackers.automation.title")} data-autosave-row="">
              {TASK_TRACKER_AGENT_STOPS.map((kind) => (
                <Checkbox
                  key={kind}
                  label={label(kind)}
                  checked={automation.on.includes(kind)}
                  disabled={disabled}
                  onChange={() => toggle(kind)}
                />
              ))}
            </div>
          </div>
        )}
    </Section>
  );
}

/** Older servers send neither field: their personal account was always on here. */
const isOn = (item: TaskTrackerPersonalConnectionDto): boolean => item.enabled !== false;

/** One own account, and whether it acts in this Space. */
function PersonalAccountRow({ connection }: { connection: TaskTrackerPersonalConnectionDto }) {
  return connection.id && connection.enabled !== undefined
    ? <ToggledAccountRow connection={connection} id={connection.id} />
    : <AccountSummary connection={connection} on={isOn(connection)} />;
}

function ToggledAccountRow({ connection, id }: { connection: TaskTrackerPersonalConnectionDto; id: string }) {
  const name = connection.account.name;
  const doc = useListedDocument(connectionSpec(id, name), connectionRecord(connection));
  const on = doc.value?.enabled ?? isOn(connection);
  return (
    <>
      <AccountSummary connection={connection} on={on}>
        <Switch
          className="tt-account-switch"
          checked={on}
          disabled={doc.phase === "error"}
          label={tt("tasktrackers.manage.useInSpace", { name })}
          onChange={(enabled) => doc.set({ enabled })}
        />
      </AccountSummary>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      {doc.phase === "error" && <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />}
    </>
  );
}

function AccountSummary({ connection, on, children }: {
  connection: TaskTrackerPersonalConnectionDto;
  on: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={`tt-account-row${on ? "" : " off"}`} data-autosave-row="">
      <AccountAvatar account={connection.account} />
      <span>
        <strong>{connection.account.name}</strong>
        <small>{on
          ? tt("tasktrackers.manage.changesAsYou")
          : tt("tasktrackers.manage.offInSpace", { site: connection.account.site ? ` · ${connection.account.site}` : "" })}</small>
      </span>
      {children}
    </div>
  );
}

/**
 * The caller's own accounts for one service. They belong to the person, not
 * the Space, and act here only while turned on here; agents use them only on
 * turns this person started.
 */
function PersonalAccount({
  provider,
  connections,
  emphasize,
  available,
  onConnect,
}: {
  provider: TaskTrackerProvider;
  /** Every account of this service the caller owns, across Spaces. */
  connections: TaskTrackerPersonalConnectionDto[];
  /** Primary only when it is the caller's one way to connect. */
  emphasize: boolean;
  available: boolean;
  onConnect: (provider: TaskTrackerProvider, scope: TaskTrackerConnectionScope) => void;
}) {
  const [busy, setBusy] = useState<"verify" | "disconnect" | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const active = connections.find(isOn);
  const primary = active ?? connections[0];
  const run = async (kind: "verify" | "disconnect") => {
    setBusy(kind);
    setMessage(null);
    try {
      applyManagement(kind === "verify"
        ? await api.taskTrackerVerifyConnection(provider, "personal", primary?.id)
        : await api.taskTrackerDisconnect(provider, "personal", primary?.id));
      if (kind === "verify") setMessage({ tone: "success", text: tt("tasktrackers.manage.yourAccountWorks") });
    } catch (cause) {
      setMessage({ tone: "error", text: friendly(kind === "verify" ? tt("tasktrackers.manage.providerNoResponse", { provider: PROVIDER_LABELS[provider] }) : tt("tasktrackers.manage.couldNotDisconnect"), cause) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="tt-personal">
      <span className="tt-personal-label ui-meta">{tt("tasktrackers.manage.yourAccount")}</span>
      {connections.length > 0 ? connections.map((connection) => (
        <PersonalAccountRow connection={connection} key={connection.id ?? connection.provider} />
      )) : (
        <p className="tt-service-hint">{tt("tasktrackers.manage.connectOwnHint")}</p>
      )}
      {connections.length > 0 && !active && (
        <p className="tt-service-hint">{tt("tasktrackers.manage.turnOnHint")}</p>
      )}
      {message && <p className={`tt-inline-message ${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}
      <div className="tt-service-actions">
        <Button
          size="sm"
          variant={active || !emphasize ? "quiet" : "primary"}
          disabled={!available || busy !== null}
          onClick={() => onConnect(provider, "personal")}
        >
          {active ? tt("tasktrackers.manage.reconnect") : tt("tasktrackers.manage.connectMyAccount")}
        </Button>
        {primary && (
          <>
            <Button size="sm" variant="ghost" busy={busy === "verify"} disabled={busy !== null} onClick={() => void run("verify")}>{tt("tasktrackers.manage.test")}</Button>
            <Button size="sm" variant="ghost" busy={busy === "disconnect"} disabled={busy !== null} onClick={() => void run("disconnect")}>{tt("tasktrackers.manage.disconnect")}</Button>
          </>
        )}
      </div>
    </div>
  );
}

function ServiceCard({
  provider,
  info,
  connection,
  personal,
  preferences,
  canManage,
  canConnect,
  vaultAvailable,
  personalAvailable,
  onEnabled,
  onConnect,
}: {
  provider: TaskTrackerProvider;
  info: TaskTrackerProviderDto | undefined;
  connection: TaskTrackerConnectionDto | undefined;
  personal: TaskTrackerPersonalConnectionDto[];
  preferences: TaskTrackerPreferences;
  canManage: boolean;
  canConnect: boolean;
  vaultAvailable: boolean;
  personalAvailable: boolean;
  onEnabled: (enabled: boolean) => void;
  onConnect: (provider: TaskTrackerProvider, scope: TaskTrackerConnectionScope) => void;
}) {
  const titleId = useId();
  const enabled = preferences.providers[provider];
  const state = providerState(info ? { ...info, enabled } : undefined);
  const [busy, setBusy] = useState<"verify" | "disconnect" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const run = async (kind: "verify" | "disconnect") => {
    setBusy(kind);
    setMessage(null);
    try {
      if (kind === "verify") {
        applyManagement(await api.taskTrackerVerifyConnection(provider));
        setMessage({ tone: "success", text: tt("tasktrackers.manage.connectionWorks") });
      } else {
        applyManagement(await api.taskTrackerDisconnect(provider));
        setConfirming(false);
      }
    } catch (cause) {
      setMessage({
        tone: "error",
        text: friendly(kind === "verify" ? tt("tasktrackers.manage.providerNoResponse", { provider: PROVIDER_LABELS[provider] }) : tt("tasktrackers.manage.couldNotDisconnect"), cause),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className={`tt-service-card ${provider}${enabled ? "" : " off"}`} data-state={state} data-settings-item={`task-trackers-${provider}`} aria-labelledby={titleId}>
      <header className="tt-service-head" data-autosave-row="">
        <ProviderMark provider={provider} size="lg" />
        <span className="tt-service-title">
          <strong id={titleId}>{PROVIDER_LABELS[provider]}</strong>
          <small>{providerBlurb(provider)}</small>
        </span>
        <Switch
          checked={enabled}
          disabled={!canManage}
          label={tt("tasktrackers.manage.useProvider", { name: PROVIDER_LABELS[provider] })}
          onChange={onEnabled}
        />
      </header>
      {!enabled && <p className="tt-service-off-hint ui-meta">{tt("tasktrackers.manage.turnedOff")}</p>}

      <div className="tt-collapse" data-open={enabled}>
        <div className="tt-collapse-inner">
          <div className="tt-service-status">
            <Badge tone={state === "demo" ? "info" : STATE_TONES[state]} dot>{state === "demo" ? tt("tasktrackers.manage.usingDemo") : stateLabel(state)}</Badge>
            {connection && <small>{tt("tasktrackers.manage.checked", { time: relativeTime(connection.verifiedAt) })}</small>}
            {state === "env" && <small>{tt("tasktrackers.manage.fromEnv", { env: info?.requiredEnv.join(", ") ?? "" })}</small>}
          </div>

          {(connection || canManage) && <span className="tt-personal-label ui-meta">{tt("tasktrackers.manage.sharedAccount")}</span>}
          {connection ? (
            <div className="tt-account-row">
              <AccountAvatar account={connection.account} />
              <span>
                <strong>{connection.account.name}</strong>
                <small>{connection.account.site ?? connection.account.email ?? ""}</small>
              </span>
            </div>
          ) : (
            <p className="tt-service-hint">
              {state === "env"
                ? tt("tasktrackers.manage.serverCredentials")
                : canManage
                  ? tt("tasktrackers.manage.connectUnderMinute", { how: connectCopy(provider).how })
                  : tt("tasktrackers.manage.noSharedAccount")}
            </p>
          )}

          {message && <p className={`tt-inline-message ${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}

          <div className="tt-service-actions">
            {confirming ? (
              <div className="tt-confirm" role="group" aria-label={tt("tasktrackers.manage.disconnectProvider", { provider: PROVIDER_LABELS[provider] })}>
                <span>{tt("tasktrackers.manage.removeCredential")}</span>
                <Button size="sm" variant="danger" busy={busy === "disconnect"} onClick={() => void run("disconnect")}>{tt("tasktrackers.manage.disconnect")}</Button>
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirming(false)}>{tt("tasktrackers.manage.keep")}</Button>
              </div>
            ) : (
              <>
                {canManage && <Button
                  size="sm"
                  variant={connection ? "quiet" : "primary"}
                  disabled={!vaultAvailable || busy !== null}
                  onClick={() => onConnect(provider, "space")}
                >
                  {connection ? tt("tasktrackers.manage.reconnect") : tt("tasktrackers.manage.connectProvider", { provider: PROVIDER_LABELS[provider] })}
                </Button>}
                {connection && canManage && (
                  <>
                    <Button size="sm" variant="ghost" busy={busy === "verify"} disabled={busy !== null} onClick={() => void run("verify")}>
                      {tt("tasktrackers.manage.testConnection")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirming(true)}>
                      {tt("tasktrackers.manage.disconnect")}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
          {canConnect && (
            <PersonalAccount
              provider={provider}
              connections={personal}
              emphasize={!canManage}
              available={personalAvailable}
              onConnect={onConnect}
            />
          )}
        </div>
      </div>
    </article>
  );
}

/** The package's management surface: services, behavior, and widgets. */
export function TaskTrackerManagement({ intro = true }: { intro?: boolean }) {
  const { data, error, loading } = useManagement();

  if (!data) {
    return (
      <div className="tt-manage" aria-busy={loading}>
        {error ? (
          <Notice tone="error" actions={<Button size="sm" onClick={() => void loadManagement(true)}>{tt("tasktrackers.manage.tryAgain")}</Button>}>
            {error}
          </Notice>
        ) : (
          <div className="tt-manage-skeleton" role="status" aria-label={tt("tasktrackers.manage.loadingSettings")}>
            <Skeleton shape="block" height={120} /><Skeleton shape="block" height={120} /><Skeleton shape="block" height={72} />
          </div>
        )}
      </div>
    );
  }

  return <ManagementSettings data={data} error={error} intro={intro} />;
}

/** May agents use the Space's shared accounts? Admins only. */
function AgentPolicy({ listed, disabled }: { listed: boolean; disabled: boolean }) {
  const doc = useSettingsDocument(policySpec);
  return (
    <>
      <SettingRow
        title={tt("tasktrackers.manage.agentsMayUse")}
        body={tt("tasktrackers.manage.agentsMayUseBody")}
        checked={doc.value?.agentsMayUseService ?? listed}
        disabled={disabled || doc.phase !== "ready"}
        onChange={(agentsMayUseService) => doc.set({ agentsMayUseService })}
      />
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      {doc.phase === "error" && <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />}
    </>
  );
}

function ManagementSettings({ data, error, intro }: { data: TaskTrackerManagementDto; error: string; intro: boolean }) {
  const [connecting, setConnecting] = useState<{ provider: TaskTrackerProvider; scope: TaskTrackerConnectionScope } | null>(null);
  const settings = useListedDocument(settingsSpec, preferencesRecord(data));
  const preferences = settings.value ?? data.preferences;
  // Outside the Settings window (the package's own page) it marks rows itself.
  useSettingsSurface(".tt-manage", !intro);
  const patch = (change: TaskTrackerPreferencesPatch) => settings.set((current) => {
    const automation = { ...current.automation, ...change.automation };
    // Turned off with the name erased: keep the stored one, not the default.
    if (!automation.enabled && !automation.column.trim() && settings.saved) {
      automation.column = settings.saved.automation.column;
    }
    return {
      ...current,
      ...change,
      providers: { ...current.providers, ...change.providers },
      automation,
      widgets: { ...current.widgets, ...change.widgets },
    };
  });
  const canManage = data.canManage;
  const readOnly = !canManage || settings.phase === "error";
  const canConnect = data.canConnect ?? canManage;
  const liveCount = data.providers.filter((item) => {
    const state = providerState({ ...item, enabled: preferences.providers[item.provider] });
    return state === "connected" || state === "env";
  }).length;
  const enabledCount = TASK_TRACKER_PROVIDERS.filter((provider) => preferences.providers[provider]).length;
  // Older servers sent no personal availability: it followed the vault.
  const personalAvailable = data.personalAvailable ?? data.vaultAvailable;
  const personalFor = (provider: TaskTrackerProvider) => (data.personalConnections ?? [])
    .filter((item) => item.provider === provider)
    .sort((a, b) => Number(isOn(b)) - Number(isOn(a)));

  const automation = (
    <AutomationSettings
      preferences={preferences}
      disabled={readOnly}
      invalid={settings.invalid}
      onPatch={patch}
      onColumn={(column) => settings.set(
        (current) => ({ ...current, automation: { ...current.automation, column } }),
        { typing: true },
      )}
      onColumnFocus={() => settings.hold("automation")}
      onColumnBlur={() => settings.release("automation")}
    />
  );

  return (
    <div className="tt-manage">
      {intro && (
        <header className="tt-manage-intro">
          {/* The settings shell already shows the page title; repeating it
              here read as two headings. Keep the one-line purpose + summary. */}
          <p>{tt("tasktrackers.manage.intro")}</p>
          <div className="tt-manage-stats" role="group" aria-label={tt("tasktrackers.manage.summary")}>
            <span>{tt("tasktrackers.manage.connectedCount", { count: liveCount })}</span>
            <span>{tt("tasktrackers.manage.turnedOnCount", { count: enabledCount, total: TASK_TRACKER_PROVIDERS.length })}</span>
          </div>
        </header>
      )}

      {!canManage && <Notice tone="info">{canConnect
        ? tt("tasktrackers.manage.adminsOnly")
        : tt("tasktrackers.manage.viewOnly")}</Notice>}
      {!data.vaultAvailable && (
        <Notice tone="warning" heading={tt("tasktrackers.manage.vaultOff")}>
          {tt("tasktrackers.manage.vaultOffBody")}
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {/* The Settings window shows save state itself; the package page keeps
          a line for it, so the first save never pushes the page down. */}
      {!intro && <div className="tt-manage-save"><AutosaveStatus /></div>}
      <SettingsConflictNote conflicts={settings.conflicts} onResolve={settings.resolve} />
      {settings.phase === "error" && <ErrorState compact error={settings.loadFailure} onRetry={settings.reload} />}

      <Section title={tt("tasktrackers.manage.services")}>
        <div className="tt-service-grid">
          {TASK_TRACKER_PROVIDERS.map((provider) => (
            <ServiceCard
              key={provider}
              provider={provider}
              info={data.providers.find((item) => item.provider === provider)}
              connection={data.connections.find((item) => item.provider === provider)}
              personal={personalFor(provider)}
              preferences={preferences}
              canManage={canManage}
              canConnect={canConnect}
              vaultAvailable={data.vaultAvailable}
              personalAvailable={personalAvailable}
              onEnabled={(value) => patch({ providers: { [provider]: value } })}
              onConnect={(next, scope) => setConnecting({ provider: next, scope })}
            />
          ))}
        </div>
      </Section>

      <Section title={tt("tasktrackers.manage.features")}>
          {FEATURE_KEYS.map((feature) => (
            <SettingRow
              key={feature.key}
              title={tt(feature.title)}
              body={tt(feature.body)}
              checked={preferences[feature.key]}
              disabled={readOnly}
              onChange={(value) => patch({ [feature.key]: value })}
            />
          ))}
          {canManage && data.agentsMayUseService !== undefined && (
            <AgentPolicy listed={data.agentsMayUseService} disabled={!personalAvailable} />
          )}
      </Section>

      {!intro && automation}

      <Section title={tt("tasktrackers.manage.widgets")} itemId="task-trackers-widgets">
          {WIDGET_IDS.map((id) => (
            <SettingRow
              key={id}
              title={widgetCopy(id).title}
              body={widgetCopy(id).body}
              checked={preferences.widgets[id]}
              disabled={readOnly}
              onChange={(value) => patch({ widgets: { [id]: value } })}
            />
          ))}
      </Section>

      {/* Settings folds it; the package's own page has no folds. */}
      {intro && <AdvancedSettings labels={[tt("tasktrackers.automation.title")]}>{automation}</AdvancedSettings>}

      {connecting && (
        <ConnectWizard
          provider={connecting.provider}
          scope={connecting.scope}
          existing={connecting.scope === "personal"
            ? personalFor(connecting.provider).find(isOn)
            : data.connections.find((item) => item.provider === connecting.provider)}
          onClose={() => setConnecting(null)}
        />
      )}
    </div>
  );
}

/** Settings → Task trackers. */
export function TaskTrackerSettingsPage() {
  return <div className="tt-settings-page"><TaskTrackerManagement /></div>;
}
