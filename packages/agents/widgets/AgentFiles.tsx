// The files and links of a run where it speaks of them. In its bubble stand the
// ones it names as its result; everything it touched is in the details.
import type { AgentRunArtifactDto, ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Icon } from "../../../apps/web/src/components/ui/index.ts";
import { artifactIcon } from "./agentArtifact.ts";
import { artifactName } from "./agentStream.ts";
import { useAgentPage } from "./agentPage.tsx";

const shownArtifact = ({ kind, source }: AgentRunArtifactDto): boolean => kind !== "link" || source === "agent";

export function runFiles(run: ScheduleRunDto, all = false): AgentRunArtifactDto[] {
  return (run.artifacts ?? []).filter((artifact) => shownArtifact(artifact) && (all || artifact.source === "agent"));
}

export function AgentFileRow({ artifact, run, className = "standing-file" }: { artifact: AgentRunArtifactDto; run: ScheduleRunDto; className?: string }) {
  const page = useAgentPage();
  const inside = <><Icon icon={artifactIcon(artifact)} size={className === "standing-file" ? "sm" : "lg"} /><span>{artifactName(artifact)}</span></>;
  if (artifact.kind === "link") {
    return <a className={className} href={artifact.ref} target="_blank" rel="noopener noreferrer" title={artifact.ref}>{inside}</a>;
  }
  return <button type="button" className={className} title={artifact.ref} disabled={!page.host} onClick={(event) => page.pressFile(artifact, run, event.currentTarget)}>{inside}</button>;
}

export function AgentFiles({ run }: { run: ScheduleRunDto }) {
  const files = runFiles(run);
  if (!files.length) return null;
  return (
    <ul className="standing-files" aria-label={tr("agents.artifacts")}>
      {files.map((artifact) => <li key={`${artifact.kind}:${artifact.ref}`}><AgentFileRow artifact={artifact} run={run} /></li>)}
    </ul>
  );
}
