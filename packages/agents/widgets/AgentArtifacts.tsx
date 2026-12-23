// Everything the agent has made or changed, newest first by day. A row opens;
// under a mouse it offers a question about the file, what changed in it, and more.
import { useMemo, useState } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { useStanding } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  AskIcon, DownloadIcon, ExternalLinkIcon, FileDiffIcon, Icon, IconButton, Menu, MoreIcon, TargetIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { aboutFile, artifactIcon, downloadFile } from "./agentArtifact.ts";
import { dayLabel, timeOf } from "./agentDates.ts";
import { useAgentPage } from "./agentPage.tsx";
import {
  artifactName, artifactSources, midnightOf, streamArtifacts, type ArtifactFilter, type StreamArtifact,
} from "./agentStream.ts";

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

function ArtifactRow({ item, onJump }: { item: StreamArtifact; onJump(runId: string): void }) {
  const { artifact, run } = item;
  const page = useAgentPage();
  const { compose } = useStanding();
  const name = artifactName(artifact);
  const origin = originOf(item);
  const inside = (
    <>
      <Icon icon={artifactIcon(artifact)} size="sm" className="agent-artifact-icon" />
      <span className="agent-artifact-text">
        <span className="agent-artifact-name">{name}</span>
        {origin !== name && <span className="agent-artifact-origin">{origin}</span>}
      </span>
      <time className="agent-artifact-time" dateTime={new Date(item.at).toISOString()}>{timeOf(item.at)}</time>
    </>
  );
  const jump = <IconButton icon={TargetIcon} size="sm" className="agent-artifact-jump" label={tr("agents.showInStream")} onClick={() => onJump(run.runId)} />;
  if (artifact.kind === "link") {
    return (
      <li className="agent-artifact-row">
        <a className="agent-artifact-open" href={artifact.ref} target="_blank" rel="noopener noreferrer" title={artifact.ref}>{inside}</a>
        <span className="agent-artifact-signs">{jump}</span>
      </li>
    );
  }
  return (
    <li className="agent-artifact-row">
      <button type="button" className="agent-artifact-open" title={artifact.ref} disabled={!page.host} onClick={(event) => page.pressFile(artifact, run, event.currentTarget)}>{inside}</button>
      <span className="agent-artifact-signs" data-file>
        {jump}
        <IconButton icon={AskIcon} size="sm" label={tr("agents.file.ask")} onClick={() => { page.toTalk(); compose({ text: aboutFile(artifact) }); }} />
        <IconButton icon={FileDiffIcon} size="sm" label={tr("agents.file.changes")} onClick={(event) => page.showFile(artifact, run, event.currentTarget)} />
        <Menu
          label={tr("agents.file.moreValue", { name })} align="end"
          entries={[
            { id: "open", label: tr("agents.file.open"), icon: ExternalLinkIcon, disabled: !page.host, onSelect: () => page.openFile(artifact, run) },
            { id: "download", label: tr("agents.file.download"), icon: DownloadIcon, onSelect: () => downloadFile(page.agent.projectId, artifact, run) },
            { id: "jump", label: tr("agents.showInStream"), icon: TargetIcon, onSelect: () => onJump(run.runId) },
          ]}
        >
          {(trigger) => <IconButton icon={MoreIcon} size="sm" label={tr("agents.file.moreValue", { name })} {...trigger} />}
        </Menu>
      </span>
    </li>
  );
}

const SHOWN = 24;

/** With a light filter when the agent listed some and Polyth found others.
 *  Renders nothing without any; its title is the page's own. */
export default function AgentArtifacts({ agent, onJump }: { agent: ScheduleTaskDto; onJump(runId: string): void }) {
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
    <section className="agent-artifacts" aria-label={tr("agents.artifacts")}>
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
            {group.items.map((item) => <ArtifactRow key={item.key} item={item} onJump={onJump} />)}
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
