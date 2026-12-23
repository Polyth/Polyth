// What a run's file or link looks like and where it is.
import { api, type AgentRunArtifactDto, type ScheduleRunDto } from "@polyth/session/web-api";
import { FileDiffIcon, FileIcon, ImageIcon, LinkIcon, type LucideIcon } from "../../../apps/web/src/components/ui/index.ts";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const DIFF = /\.(patch|diff)$/i;

export const isImage = (artifact: AgentRunArtifactDto): boolean => artifact.kind === "file" && IMAGE.test(artifact.ref);

export function artifactIcon(artifact: AgentRunArtifactDto): LucideIcon {
  if (artifact.kind === "link") return LinkIcon;
  if (DIFF.test(artifact.ref)) return FileDiffIcon;
  return isImage(artifact) ? ImageIcon : FileIcon;
}

export const fileUrl = (projectId: string, artifact: AgentRunArtifactDto, run: ScheduleRunDto): string =>
  api.filesRawUrl(projectId, artifact.ref, run.sessionId);

/** The person's next words are about this file: it is named in them, so what is sent is what is seen. */
export const aboutFile = (artifact: AgentRunArtifactDto): string => `${artifact.ref}: `;

export function downloadFile(projectId: string, artifact: AgentRunArtifactDto, run: ScheduleRunDto): void {
  const link = document.createElement("a");
  link.href = `${fileUrl(projectId, artifact, run)}&download=1`;
  link.download = "";
  link.click();
}
