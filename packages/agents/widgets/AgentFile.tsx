// One file of a run on a surface of its own: what it says now with what the
// run changed in it, then what can be done with it, in signs.
import { useEffect, useRef, useState } from "react";
import { api, httpStatusOf, type AgentRunArtifactDto, type ScheduleRunDto } from "@polyth/session/web-api";
import { useStanding } from "@polyth/standing-chat/widgets";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../apps/web/src/markdown.tsx";
import { copyText } from "../../../apps/web/src/utils.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import Sheet from "../../../apps/web/src/components/mobile/Sheet.tsx";
import {
  AskIcon, CheckIcon, CopyIcon, DownloadIcon, ExternalLinkIcon, Icon, Popover,
} from "../../../apps/web/src/components/ui/index.ts";
import { aboutFile, artifactIcon, fileUrl, isImage } from "./agentArtifact.ts";
import { dayLabel, isToday, timeOf } from "./agentDates.ts";
import { artifactName } from "./agentStream.ts";
import { useAgentPage } from "./agentPage.tsx";
import { changedLines, filePieces, runEdits } from "./fileChanges.ts";

export interface OpenedFile {
  artifact: AgentRunArtifactDto;
  run: ScheduleRunDto;
  from: HTMLElement;
}

type Read = { state: "reading" | "image" | "none" | "gone" } | { state: "text"; text: string; cut: boolean };

const NOTHING: ReadonlySet<number> = new Set();

function changedAt(at: number): string {
  if (isToday(at)) return tr("agents.file.changedAtValue", { time: timeOf(at) });
  const day = dayLabel(at);
  return tr("agents.file.changedOnValue", { day: day.charAt(0).toLocaleLowerCase(getLocale()) + day.slice(1) });
}

function useFile({ artifact, run }: OpenedFile, projectId: string): { read: Read; changed: ReadonlySet<number> } {
  const [read, setRead] = useState<Read>({ state: isImage(artifact) ? "image" : "reading" });
  const [changed, setChanged] = useState<ReadonlySet<number>>(NOTHING);
  useEffect(() => {
    if (isImage(artifact)) return;
    let here = true;
    const edits = runEdits(projectId, run, artifact.ref).catch(() => []);
    void api.filesRead(projectId, artifact.ref, run.sessionId).then(async ({ content, truncated, tooLarge }) => {
      if (!here) return;
      setRead(tooLarge || !content.trim() ? { state: "none" } : { state: "text", text: content, cut: truncated });
      const lines = changedLines(content, await edits);
      if (here && lines.size) setChanged(lines);
    }, (reason: unknown) => { if (here) setRead({ state: httpStatusOf(reason) === 404 ? "gone" : "none" }); });
    return () => { here = false; };
  }, [artifact, projectId, run]);
  return { read, changed };
}

function FileText({ text, cut, changed, artifact, run, projectId }: {
  text: string; cut: boolean; changed: ReadonlySet<number>; projectId: string;
} & Pick<OpenedFile, "artifact" | "run">) {
  const markdown = /\.(md|mdx|markdown)$/i.test(artifact.ref);
  const box = useRef<HTMLDivElement | null>(null);
  const shown = filePieces(text, changed, markdown);
  useEffect(() => {
    const view = box.current;
    const first = view?.querySelector<HTMLElement>("ins");
    if (view && first && first.offsetTop + Math.min(first.offsetHeight, view.clientHeight / 2) > view.clientHeight) view.scrollTop = first.offsetTop - view.clientHeight / 4;
  }, [changed]);
  return (
    <>
      <div ref={box} className="agent-file-view" data-plain={!markdown || undefined} role="region" aria-label={artifactName(artifact)} tabIndex={0} dir="auto">
        {shown.pieces.map((piece) => {
          const words = markdown
            ? <MarkdownDoc text={piece.text} keyBase={`file-${piece.from}`} frontmatter={piece.from === 0} resourceContext={{ projectId, sessionId: run.sessionId ?? null }} documentPath={artifact.ref} />
            : piece.text;
          const Piece = piece.changed ? "ins" : "div";
          return <Piece key={piece.from} data-top={piece.from === 0 || undefined}>{words}</Piece>;
        })}
      </div>
      {(cut || shown.cut) && <p className="standing-facts">{tr("agents.file.part")}</p>}
    </>
  );
}

export function AgentFile({ file, onClose }: { file: OpenedFile; onClose(): void }) {
  const { artifact, run } = file;
  const page = useAgentPage();
  const { compose } = useStanding();
  const phone = useShellMode() !== "wide";
  const { projectId } = page.agent;
  const { read, changed } = useFile(file, projectId);
  const [copied, setCopied] = useState(false);
  const from = useRef<HTMLElement | null>(file.from);
  const name = artifactName(artifact);
  const url = fileUrl(projectId, artifact, run);
  const here = read.state !== "gone";
  const at = artifact.at ?? run.finishedAt ?? run.startedAt;
  const body = (
    <div className="standing-about agent-file" aria-busy={read.state === "reading" || undefined}>
      <p className="agent-file-title"><Icon icon={artifactIcon(artifact)} size="lg" /><b title={artifact.ref}>{name}</b><small>{changedAt(at)}</small></p>
      {read.state === "text" ? <FileText text={read.text} cut={read.cut} changed={changed} artifact={artifact} run={run} projectId={projectId} />
        : read.state === "image" ? <img className="agent-file-view" src={url} alt={name} />
          : read.state === "reading" ? <div className="agent-file-view" />
            : <p className="standing-facts">{tr(read.state === "gone" ? "agents.file.gone" : "agents.file.noPreview")}</p>}
      <div className="standing-signs" role="group" aria-label={tr("standing.messageActions")}>
        {here && (
          <button type="button" className="standing-sign" aria-label={tr("agents.file.open")} title={tr("agents.file.open")} onClick={() => { onClose(); page.openFile(artifact, run); }}>
            <Icon icon={ExternalLinkIcon} size="lg" />
          </button>
        )}
        <button type="button" className="standing-sign" aria-label={tr("agents.file.ask")} title={tr("agents.file.ask")} onClick={() => { onClose(); page.toTalk(); compose({ text: aboutFile(artifact) }); }}>
          <Icon icon={AskIcon} size="lg" />
        </button>
        {here && (
          <a className="standing-sign" href={`${url}&download=1`} download={name} aria-label={tr("agents.file.download")} title={tr("agents.file.download")}>
            <Icon icon={DownloadIcon} size="lg" />
          </a>
        )}
        {read.state === "text" && (
          <button
            type="button" className="standing-sign" aria-label={tr(copied ? "standing.copied" : "agents.file.copy")} title={tr(copied ? "standing.copied" : "agents.file.copy")}
            onClick={() => { void copyText(read.text).then((done) => { if (done) setCopied(true); }); }}
          ><Icon icon={copied ? CheckIcon : CopyIcon} size="lg" /></button>
        )}
      </div>
      <span className="sr-only" role="status">{copied ? tr("standing.copied") : ""}</span>
    </div>
  );
  if (phone) return <Sheet title={name} className="standing-about-sheet" onClose={onClose}>{body}</Sheet>;
  return (
    <Popover open onClose={onClose} anchorRef={from} align="end" className="standing-about-pop agent-file-pop" ariaLabel={name} initialFocus=".standing-sign">
      {body}
    </Popover>
  );
}
