// What a binary change looks like: the file itself, before and after, where
// Git only says "Binary files differ".
import { createContext, useContext, useState } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import EmptyState from "../../../apps/web/src/components/EmptyState.tsx";
import { FileIcon, Icon as UiIcon } from "../../../apps/web/src/components/ui/index.ts";
import { previewMediaOf, type PreviewMediaKind } from "../src/previewMedia.ts";

export type DiffSide = "before" | "after";

export interface DiffMediaRevisions {
  before: string;
  after: string;
  projectId: string;
  sessionId?: string;
  repositoryId?: string;
}

/** Where the surrounding diff's two sides live. Without it a binary change has no preview. */
export const DiffMediaContext = createContext<DiffMediaRevisions | null>(null);

export function diffBlobUrl(source: DiffMediaRevisions, side: DiffSide, path: string, version = ""): string {
  const query = new URLSearchParams({ projectId: source.projectId, path, rev: source[side] });
  if (source.sessionId) query.set("sessionId", source.sessionId);
  if (source.repositoryId) query.set("repositoryId", source.repositoryId);
  // Ignored by the server: a changed file must not show the browser's cached picture.
  if (version) query.set("v", version);
  return `/api/git/blob?${query}`;
}

const BINARY_LINE = /^Binary files (.+) and (.+) differ$/m;

/** The sides of a binary file patch, or null when the patch is textual. */
export function binaryPatchSides(diff: string, path: string): { beforePath: string | null; afterPath: string | null; version: string } | null {
  const match = BINARY_LINE.exec(diff);
  if (!match) return null;
  return {
    beforePath: match[1] === "/dev/null" ? null : /^rename from (.+)$/m.exec(diff)?.[1] ?? path,
    afterPath: match[2] === "/dev/null" ? null : path,
    version: /^index ([0-9a-f.]+)/m.exec(diff)?.[1] ?? "",
  };
}

function Media({ kind, src, alt, onSize }: { kind: PreviewMediaKind; src: string; alt: string; onSize: (size: string) => void }) {
  const [failed, setFailed] = useState(false);
  const fail = () => setFailed(true);
  if (failed) return <p className="git-media-failed" role="status">{tr("gitview.previewFailed")}</p>;
  if (kind === "image") return <a className="git-media-open" href={src} target="_blank" rel="noreferrer"><img className="git-media-item" src={src} alt={alt} onError={fail} onLoad={(event) => onSize(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`)} /></a>;
  if (kind === "video") return <video className="git-media-item" src={src} controls preload="metadata" onError={fail} />;
  if (kind === "audio") return <audio className="git-media-audio" src={src} controls preload="metadata" onError={fail} />;
  return <iframe className="git-media-pdf" src={src} title={alt} />;
}

function Pane({ label, side, kind, src, path }: { label: string; side: DiffSide; kind: PreviewMediaKind; src: string; path: string }) {
  const [size, setSize] = useState("");
  return (
    <figure className="git-media-pane" data-side={side}>
      <figcaption><span>{label}</span>{size && <span className="git-media-size">{size}</span>}</figcaption>
      <div className="git-media-stage"><Media kind={kind} src={src} alt={`${label}: ${path}`} onSize={setSize} /></div>
    </figure>
  );
}

export function BinaryPreview({ beforePath, afterPath, version = "" }: { beforePath: string | null; afterPath: string | null; version?: string }) {
  const source = useContext(DiffMediaContext);
  const panes = (["before", "after"] as const).flatMap((side) => {
    const path = side === "before" ? beforePath : afterPath;
    const media = path ? previewMediaOf(path) : null;
    return source && path && media ? [{ side, path, kind: media.kind, src: diffBlobUrl(source, side, path, version) }] : [];
  });
  if (panes.length === 0) return <EmptyState variant="compact" mark={<UiIcon icon={FileIcon} size="lg" />} title={tr("gitview.reviewBinary")} />;
  const label = (side: DiffSide) => side === "before"
    ? tr(afterPath ? "gitview.previewBefore" : "gitview.previewDeletedFile")
    : tr(beforePath ? "gitview.previewAfter" : "gitview.previewNewFile");
  return (
    <div className="git-media-preview">
      {panes.map((pane) => <Pane key={pane.src} {...pane} label={label(pane.side)} />)}
    </div>
  );
}
