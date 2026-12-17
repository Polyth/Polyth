import { useMemo, useState, type ReactNode } from "react";
import type { AgentRunArtifactDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  ChevronRightIcon, FileDiffIcon, FileIcon, Icon, IconButton, ImageIcon, LinkIcon, TargetIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { dayLabel, timeOf } from "./agentDates.ts";
import {
  artifactName, artifactSources, midnightOf, runArtifacts, streamArtifacts, type ArtifactFilter, type StreamArtifact,
} from "./agentStream.ts";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const DIFF = /\.(patch|diff)$/i;

export function artifactIcon(artifact: AgentRunArtifactDto) {
  if (artifact.kind === "link") return LinkIcon;
  if (DIFF.test(artifact.ref)) return FileDiffIcon;
  if (IMAGE.test(artifact.ref)) return ImageIcon;
  return FileIcon;
}

/** Opens a file in the project's viewer; a link opens in the browser. */
function ArtifactOpen({ host, projectId, sessionId, artifact, className, children }: {
  host?: WebPackageHost;
  projectId: string;
  sessionId: string | null;
  artifact: AgentRunArtifactDto;
  className: string;
  children: ReactNode;
}) {
  const title = artifact.ref;
  if (artifact.kind === "link") {
    return <a className={className} href={artifact.ref} target="_blank" rel="noopener noreferrer" title={title}>{children}</a>;
  }
  return (
    <button
      type="button"
      className={className}
      title={title}
      disabled={!host}
      onClick={() => host?.navigation.openResource({ scheme: "file", locator: artifact.ref, projectId, sessionId })}
    >
      {children}
    </button>
  );
}

/** A run's artifacts, under its report. */
export function ArtifactChips({ host, task, run }: { host?: WebPackageHost; task: ScheduleTaskDto; run: ScheduleRunDto }) {
  const artifacts = runArtifacts(run);
  if (!artifacts.length) return null;
  return (
    <ul className="agent-artifact-chips" aria-label={tr("agents.artifacts")}>
      {artifacts.map((artifact) => (
        <li key={`${artifact.kind}:${artifact.ref}`}>
          <ArtifactOpen
            {...(host ? { host } : {})}
            projectId={task.projectId}
            sessionId={run.sessionId ?? null}
            artifact={artifact}
            className="agent-artifact-chip"
          >
            <Icon icon={artifactIcon(artifact)} size="sm" />
            <span>{artifactName(artifact)}</span>
          </ArtifactOpen>
        </li>
      ))}
    </ul>
  );
}

const FILTER_KEY = "polyth.agents.artifactFilter";
const readFilter = (): ArtifactFilter => {
  try {
    const value = globalThis.localStorage?.getItem(FILTER_KEY);
    return value === "agent" || value === "auto" ? value : "all";
  } catch {
    return "all";
  }
};

/** What the run that made it was: its headline, or the reply it came with. */
function originOf(item: StreamArtifact): string {
  const { run } = item;
  if (run.input || run.attachments?.length) return tr("agents.artifactFromReplyValue", { time: timeOf(run.finishedAt ?? run.startedAt) });
  return run.headline?.split("\n")[0]?.trim() || timeOf(run.startedAt);
}

const SHOWN = 24;

/** The agent's artifacts, newest first by day, with a light filter when the
 *  agent listed some and Polyth found others. Renders nothing without any.
 *  `onHide`: the list sits beside the stream and folds away into the
 *  header's Artifacts button. */
export default function AgentArtifacts({ host, agent, onJump, onHide, className }: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  onJump: (runId: string) => void;
  onHide?: () => void;
  className?: string;
}) {
  const runs = agent.history ?? [];
  const sources = useMemo(() => artifactSources(runs), [runs]);
  const [filter, setFilter] = useState<ArtifactFilter>(readFilter);
  const [all, setAll] = useState(false);
  const both = sources.agent > 0 && sources.auto > 0;
  const shownFilter: ArtifactFilter = both ? filter : "all";
  const items = useMemo(() => streamArtifacts(runs, shownFilter), [runs, shownFilter]);
  const total = sources.agent + sources.auto;
  if (!total) return null;
  const choose = (next: ArtifactFilter) => {
    setFilter(next);
    try { globalThis.localStorage?.setItem(FILTER_KEY, next); } catch { /* a preference only */ }
  };
  const visible = all ? items : items.slice(0, SHOWN);
  const groups: Array<{ at: number; items: StreamArtifact[] }> = [];
  for (const item of visible) {
    const at = midnightOf(item.at);
    const last = groups.at(-1);
    if (last?.at === at) last.items.push(item);
    else groups.push({ at, items: [item] });
  }
  const options: Array<{ id: ArtifactFilter; label: string }> = [
    { id: "all", label: tr("agents.artifactsAll") },
    { id: "agent", label: tr("agents.artifactsByAgent") },
    { id: "auto", label: tr("agents.artifactsFound") },
  ];
  return (
    <section className={`agent-artifacts${className ? ` ${className}` : ""}`} aria-label={tr("agents.artifacts")}>
      <header className="agent-artifacts-head">
        <h2 className="agent-artifacts-title">{tr("agents.artifacts")}</h2>
        <span className="agent-artifacts-count">{items.length}</span>
        {onHide && (
          <IconButton
            icon={ChevronRightIcon}
            size="sm"
            className="agent-artifacts-hide"
            label={tr("agents.artifactsHide")}
            onClick={onHide}
          />
        )}
      </header>
      {both && (
        <div className="agent-artifacts-filter" role="radiogroup" aria-label={tr("agents.artifactsFilter")}>
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={shownFilter === option.id}
              className="agent-artifacts-filter-option"
              onClick={() => choose(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
      {groups.map((group) => (
        <div key={group.at} className="agent-artifacts-day">
          <h3 className="agent-artifacts-day-label">{dayLabel(group.at)}</h3>
          <ul className="agent-artifacts-list">
            {group.items.map((item) => (
              <li key={item.key} className="agent-artifact-row">
                <ArtifactOpen
                  {...(host ? { host } : {})}
                  projectId={agent.projectId}
                  sessionId={item.run.sessionId ?? null}
                  artifact={item.artifact}
                  className="agent-artifact-open"
                >
                  <Icon icon={artifactIcon(item.artifact)} size="sm" className="agent-artifact-icon" />
                  <span className="agent-artifact-text">
                    <span className="agent-artifact-name">{artifactName(item.artifact)}</span>
                    <span className="agent-artifact-origin">{originOf(item)}</span>
                  </span>
                  <time className="agent-artifact-time" dateTime={new Date(item.at).toISOString()}>{timeOf(item.at)}</time>
                </ArtifactOpen>
                <IconButton
                  icon={TargetIcon}
                  size="sm"
                  className="agent-artifact-jump"
                  label={tr("agents.showInStream")}
                  onClick={() => onJump(item.run.runId)}
                />
              </li>
            ))}
          </ul>
        </div>
      ))}
      {items.length > SHOWN && (
        <button type="button" className="agent-artifacts-more" onClick={() => setAll(!all)}>
          {all ? tr("agents.showLess") : tr("agents.artifactsAllValue", { count: items.length })}
        </button>
      )}
    </section>
  );
}
