import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { api } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import {
  BrainIcon, Button, ChevronDownIcon, ChevronLeftIcon, CloseIcon, CopyIcon, DeleteIcon, DownloadIcon, FileIcon, Icon,
  IconButton, Menu, Notice, PauseIcon, PlayIcon, Popover, promptAlert, SessionIcon, SettingsIcon, SuccessIcon,
  type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";
import { AgentMark } from "./AgentGlyph.tsx";
import AgentConversation from "./AgentConversation.tsx";
import AgentNotebook from "./AgentNotebook.tsx";
import AgentContextPanel from "./AgentContextPanel.tsx";
import AgentArtifacts from "./AgentArtifacts.tsx";
import AgentCalendar from "./AgentCalendar.tsx";
import { NavigatorButton } from "./PageBar.tsx";
import { agentLive, type AgentLive } from "./agentLive.ts";
import { statusLine } from "./agentText.ts";
import { useAgentSignInNotice } from "./agentSignIn.tsx";
import { useNow } from "./agentClock.ts";
import { onAgentPageRequest, putAgent, takeAgentPageRequest, type AgentTab } from "./agentsStore.ts";
import {
  agentName, deleteAgent, duplicateAgent, markAgentRead, openAgent, pauseAgent, runAgent, stopAgent,
} from "./agentActions.ts";
import { artifactSources } from "./agentStream.ts";

const ASIDE_HIDDEN_KEY = "polyth.agents.artifactsHidden";
/** The page width from which the artifacts sit beside the stream (the
 *  `agent-screen` container rule in styles.css). */
const ASIDE_MIN_WIDTH = 980;
const readAsideHidden = (): boolean => {
  try { return globalThis.localStorage?.getItem(ASIDE_HIDDEN_KEY) === "1"; } catch { return false; }
};

/** The status line's colour: only states that ask something of the person
 *  or are happening now are coloured. */
function statusTone(phase: ReturnType<typeof agentLive>["phase"]): string | undefined {
  if (phase === "needs-you" || phase === "review") return "attention";
  if (phase === "stopped") return "danger";
  if (phase === "working") return "working";
  return undefined;
}

/** The status line's words. A working agent's clock moves each second with
 *  its row's; the live region hears that it works, not every second. */
function StatusText({ agent, live }: { agent: ScheduleTaskDto; live: AgentLive }) {
  const now = useNow(live.phase === "working");
  const text = statusLine(agent, live, now || Date.now(), live.phase === "stopped" && !!agent.tripped);
  if (live.phase !== "working") return <span>{text}</span>;
  return (
    <>
      <span className="sr-only">{tr("agents.workingNow")}</span>
      <span aria-hidden="true">{text}</span>
    </>
  );
}

/** An agent's own screen, in place of Chat: who it is and what it is doing,
 *  then one stream of its work and your messages, with what it produced
 *  beside it when there is any. Its name opens the menu that leads to what
 *  it remembers and to its settings; the calendar jumps to a day. */
export default function AgentScreen({
  host,
  agent,
  error,
  onDismissError,
  onReview,
  onExport,
  onConvert,
  settings,
  settingsDirty,
}: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  error: string;
  onDismissError: () => void;
  onReview: (action: "trust-current" | "run-once" | "reject") => void;
  onExport?: () => void;
  onConvert?: () => void;
  settings: ReactNode;
  settingsDirty: boolean;
}) {
  const phone = useShellMode() === "phone";
  const [tab, setTab] = useState<AgentTab>(() => takeAgentPageRequest(agent.id)?.tab ?? "conversation");
  const [busy, setBusy] = useState(false);
  const live = agentLive(agent);
  const name = agentName(agent);
  const repository = agent.source === "loop-file";
  const running = live.running !== undefined;
  const paused = !agent.enabled;

  // Another agent opens on its conversation (or the tab asked for); a request
  // for this agent's tab (Settings from its row's menu) switches to it.
  const shown = useRef(agent.id);
  useEffect(() => {
    if (shown.current !== agent.id) {
      shown.current = agent.id;
      setTab(takeAgentPageRequest(agent.id)?.tab ?? "conversation");
    }
    return onAgentPageRequest(() => {
      const request = takeAgentPageRequest(agent.id);
      if (request?.tab) setTab(request.tab);
    });
  }, [agent.id]);

  // Jumps from the calendar or an artifact into the stream.
  const [jump, setJump] = useState<{ runId: string; nonce: number }>();
  const [shownDay, setShownDay] = useState<number>();
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const artifactsButton = useRef<HTMLButtonElement>(null);
  const jumpTo = (runId: string) => {
    setArtifactsOpen(false);
    setTab("conversation");
    setJump({ runId, nonce: Date.now() });
  };
  const sources = artifactSources(agent.history ?? []);
  const artifactCount = sources.agent + sources.auto;
  // Beside the stream on a wide page unless the person folded it away; then
  // the header's Artifacts button brings it back.
  const [asideHidden, setAsideHidden] = useState(readAsideHidden);
  const hideAside = (hidden: boolean) => {
    setAsideHidden(hidden);
    try { globalThis.localStorage?.setItem(ASIDE_HIDDEN_KEY, hidden ? "1" : "0"); } catch { /* a preference only */ }
  };
  const aside = artifactCount > 0 && !asideHidden;
  const openArtifacts = () => {
    const screen = artifactsButton.current?.closest<HTMLElement>(".agent-screen");
    if (asideHidden && screen && screen.clientWidth >= ASIDE_MIN_WIDTH) {
      hideAside(false);
      return;
    }
    setArtifactsOpen(!artifactsOpen);
  };

  const guard = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); } finally { setBusy(false); }
  };
  const runWithNote = async () => {
    const note = await promptAlert(tr("agents.runWithNoteMessage"), {
      title: tr("agents.runWithNote"),
      confirmLabel: tr("scheduleview.runNow"),
      placeholder: tr("agents.runWithNotePlaceholder"),
    });
    if (note !== null) await guard(() => runAgent(agent, note.trim() || undefined));
  };

  const menu: MenuEntry[] = [
    { id: "conversation", kind: "radio", checked: tab === "conversation", icon: SessionIcon, label: tr("agents.conversation"), onSelect: () => setTab("conversation") },
    { id: "memory", kind: "radio", checked: tab === "memory", icon: BrainIcon, label: tr("agents.memory"), onSelect: () => setTab("memory") },
    {
      id: "settings",
      kind: "radio",
      checked: tab === "settings",
      icon: SettingsIcon,
      label: tr("agents.settings"),
      ...(settingsDirty ? { detail: tr("agents.unsavedChanges") } : {}),
      onSelect: () => setTab("settings"),
    },
    "separator",
    ...(live.phase !== "review" && live.phase !== "draft" && !paused && !running ? [{ id: "run", label: tr("scheduleview.runNow"), icon: PlayIcon, onSelect: () => void guard(() => runAgent(agent)) } satisfies MenuEntry] : []),
    ...(live.phase !== "review" && !running ? [{ id: "run-note", label: tr("agents.runWithNote"), icon: PlayIcon, onSelect: () => void runWithNote() } satisfies MenuEntry] : []),
    ...(paused && live.phase !== "review" && !running ? [{ id: "run", label: tr("scheduleview.runNow"), icon: PlayIcon, onSelect: () => void guard(() => runAgent(agent)) } satisfies MenuEntry] : []),
    ...(live.phase !== "review" && live.phase !== "draft" && !paused
      ? [{ id: "pause", label: tr("agents.pauseWakes"), icon: PauseIcon, onSelect: () => void pauseAgent(agent, true) } satisfies MenuEntry]
      : []),
    ...(live.unread > 0 ? [{ id: "read", label: tr("agents.markRead"), icon: SuccessIcon, onSelect: () => void markAgentRead(agent) } satisfies MenuEntry] : []),
    ...(onExport ? [{ id: "export", label: tr("agents.exportToRepo"), icon: DownloadIcon, onSelect: onExport } satisfies MenuEntry] : []),
    ...(onConvert ? [{ id: "convert", label: tr("agents.convertLoop"), onSelect: onConvert } satisfies MenuEntry] : []),
    ...(!repository ? [
      {
        id: "duplicate",
        label: tr("scheduleview.duplicate"),
        icon: CopyIcon,
        onSelect: () => void duplicateAgent(agent).then((copy) => { if (copy && host) openAgent(host, copy, "settings"); }),
      } satisfies MenuEntry,
      "separator" as const,
      { id: "delete", label: tr("agents.deleteAgent"), icon: DeleteIcon, danger: true, onSelect: () => void deleteAgent(agent) } satisfies MenuEntry,
    ] : []),
  ];
  // Only a state that waits on the person leads in the header; running is
  // stopped on its own line in the stream (and from the composer).
  const primary = live.phase === "draft" ? (
    <Button size="sm" variant="primary" disabled={busy} onClick={() => void guard(() => pauseAgent(agent, false))}>
      {tr("scheduleview.activate")}
    </Button>
  ) : paused && live.phase !== "review" && !running ? (
    phone
      ? <IconButton icon={PlayIcon} size="lg" label={tr("agents.resume")} disabled={busy} onClick={() => void pauseAgent(agent, false)} />
      : <Button size="sm" iconStart={PlayIcon} disabled={busy} onClick={() => void pauseAgent(agent, false)}>{tr("agents.resume")}</Button>
  ) : null;
  const tone = statusTone(live.phase);
  const signIn = useAgentSignInNotice(host, agent);

  const sectionTitle = tab === "memory" ? tr("agents.memory") : tab === "settings" ? tr("agents.settings") : "";
  return (
    <div className="agent-screen" data-phase={live.phase} data-tab={tab} aria-busy={busy || undefined}>
      <header className="agent-head">
        <div className="agent-head-inner">
          <NavigatorButton />
          <span className="agent-head-glyph" aria-hidden="true">
            <AgentMark icon={agent.icon} color={agent.color} working={running} />
          </span>
          <div className="agent-head-titles">
            <h1 className="agent-head-name">
              <Menu label={tr("agents.agentActions")} align="start" entries={menu}>
                {(trigger) => (
                  <button {...trigger} type="button" className="agent-head-name-button" title={agent.description || name}>
                    <span className="agent-head-name-text">{name}</span>
                    {settingsDirty && <i className="agent-head-dirty" aria-label={tr("agents.unsavedChanges")} />}
                    <Icon icon={ChevronDownIcon} size="sm" className="agent-head-name-caret" />
                  </button>
                )}
              </Menu>
            </h1>
            <p className="agent-head-status" data-tone={tone} role="status">
              {tone && <i aria-hidden="true" />}
              <StatusText agent={agent} live={live} />
              {repository && <span className="agent-head-tag">{tr("agents.repository")}</span>}
            </p>
          </div>
          <div className="agent-head-actions">
            {primary}
            {tab === "conversation" && (
              <AgentCalendar runs={agent.history ?? []} {...(shownDay !== undefined ? { shownDay } : {})} onJump={jumpTo} />
            )}
            {artifactCount > 0 && tab === "conversation" && (
              <button
                ref={artifactsButton}
                type="button"
                className="agent-head-artifacts"
                aria-haspopup="dialog"
                aria-expanded={artifactsOpen}
                data-aside-hidden={asideHidden || undefined}
                onClick={openArtifacts}
              >
                <Icon icon={FileIcon} size="sm" />
                <span>{tr("agents.artifacts")}</span>
                <span className="agent-head-artifacts-count">{artifactCount}</span>
              </button>
            )}
          </div>
        </div>
        {sectionTitle && (
          <div className="agent-section-bar">
            <button type="button" className="agent-section-back" onClick={() => setTab("conversation")}>
              <Icon icon={ChevronLeftIcon} size="sm" />
              {tr("agents.conversation")}
            </button>
            <h2 className="agent-section-title">{sectionTitle}</h2>
          </div>
        )}
      </header>
      {artifactCount > 0 && (
        <Popover
          open={artifactsOpen}
          onClose={() => setArtifactsOpen(false)}
          anchorRef={artifactsButton}
          align="end"
          compact={phone}
          className="agent-artifacts-popover"
          ariaLabel={tr("agents.artifacts")}
        >
          <AgentArtifacts {...(host ? { host } : {})} agent={agent} onJump={jumpTo} />
        </Popover>
      )}

      {(error || signIn) && (
        <div className="agent-notices">
          {signIn}
          {error && <Notice
            tone="error"
            actions={<IconButton icon={CloseIcon} size="sm" label={tr("common.close")} onClick={onDismissError} />}
          >
            {error}
          </Notice>}
        </div>
      )}

      {tab === "conversation" && (
        <div className="agent-body" data-aside={aside || undefined}>
          <AgentConversation
            key={agent.id}
            host={host}
            agent={agent}
            live={live}
            {...(jump ? { jump } : {})}
            onShownDay={setShownDay}
            onReview={onReview}
            onRun={(message) => runAgent(agent, message.text || undefined, {
              ...(message.continuation !== "auto" ? { continuation: message.continuation } : {}),
              ...(message.continuation === "continue" && message.sessionId ? { sessionId: message.sessionId } : {}),
              ...(message.attachments.length ? { attachments: message.attachments } : {}),
            })}
            onStop={async () => { await stopAgent(agent); }}
          />
          {aside && (
            <aside className="agent-artifacts-aside">
              <AgentArtifacts {...(host ? { host } : {})} agent={agent} onJump={jumpTo} onHide={() => hideAside(true)} />
            </aside>
          )}
        </div>
      )}
      {tab === "memory" && (
        <div className="agents-scroll">
          <div className="agents-column">
            <AgentNotebook
              task={agent}
              onSave={async (text) => { putAgent(await api.scheduleUpdate(agent.id, { notebook: text })); }}
            />
            <section className="agents-section agent-memory-context" aria-labelledby={`context-${agent.id}`}>
              <h2 className="agents-section-title" id={`context-${agent.id}`}>{tr("agents.sectionUsage")}</h2>
              <AgentContextPanel task={agent} {...(host ? { host } : {})} />
            </section>
          </div>
        </div>
      )}
      {tab === "settings" && (
        <div className="agents-scroll">
          <div className="agents-column agent-settings">{settings}</div>
        </div>
      )}
    </div>
  );
}
