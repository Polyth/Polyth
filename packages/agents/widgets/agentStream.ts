// The agent's artifacts: what a run produced, what Polyth found and what the
// page lists beside the stream. DOM-free so it is tested directly.
import type { AgentRunArtifactDto, ScheduleRunDto } from "@polyth/session/web-api";

/** An artifact with the run that made it. */
export interface StreamArtifact {
  key: string;
  artifact: AgentRunArtifactDto;
  run: ScheduleRunDto;
  at: number;
}

/** What a run made that the page lists: the files it wrote and what the
 *  agent itself listed. A link Polyth once lifted from the run's words is a
 *  source it cited, not something it made; records from before that rule
 *  still carry such links, so they are left out here. */
export function runArtifacts(run: ScheduleRunDto): AgentRunArtifactDto[] {
  return (run.artifacts ?? []).filter((artifact) => artifact.kind !== "link" || artifact.source === "agent");
}

/** Which artifacts the panel lists: everything, those the agent listed, or
 *  those Polyth found. */
export type ArtifactFilter = "all" | "agent" | "auto";

/** Every artifact of the journal, newest first; one per ref (the newest run
 *  that produced it wins). */
export function streamArtifacts(runs: readonly ScheduleRunDto[], filter: ArtifactFilter = "all"): StreamArtifact[] {
  const seen = new Set<string>();
  const out: StreamArtifact[] = [];
  const sorted = [...runs].sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  for (const run of sorted) {
    for (const artifact of runArtifacts(run)) {
      if (filter !== "all" && artifact.source !== filter) continue;
      const id = `${artifact.kind}:${artifact.ref}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ key: `${run.runId}:${id}`, artifact, run, at: artifact.at ?? run.finishedAt ?? run.startedAt });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Whether the journal holds artifacts of both sources (only then is a
 *  filter worth showing). */
export function artifactSources(runs: readonly ScheduleRunDto[]): { agent: number; auto: number } {
  const keys = { agent: new Set<string>(), auto: new Set<string>() };
  for (const run of runs) for (const artifact of runArtifacts(run)) keys[artifact.source].add(`${artifact.kind}:${artifact.ref}`);
  return { agent: keys.agent.size, auto: keys.auto.size };
}

/** The name an artifact shows: its title, else the file's name or the link's
 *  host and path. */
export function artifactName(artifact: AgentRunArtifactDto): string {
  if (artifact.title?.trim()) return artifact.title.trim();
  if (artifact.kind === "file") return artifact.ref.split("/").filter(Boolean).at(-1) ?? artifact.ref;
  try {
    const url = new URL(artifact.ref);
    const path = url.pathname.replace(/\/$/, "");
    return `${url.host}${path}`.slice(0, 80);
  } catch {
    return artifact.ref.slice(0, 80);
  }
}

/** Local midnight of a moment. */
export const midnightOf = (at: number): number => new Date(at).setHours(0, 0, 0, 0);
