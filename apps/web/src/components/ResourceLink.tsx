import { useEffect, useRef, useState, type ReactNode } from "react";
import type { OpenResourceOptions, ResourceRef } from "@polyth/web-sdk";
import { openFileFromChat, openResource } from "../resources/navigation.ts";
import { resolveFileReference, type ResolvedFile } from "../resources/resolveFile.ts";
import { getState } from "../store.ts";
import { setDragResource } from "../dnd.ts";
import { canCopyImage, copyImageFromMenu, isCopyableImagePath } from "../imageClipboard.ts";
import { copyText } from "../utils.ts";
import { api } from "@polyth/session/web-api";
import ResponsiveOverlay from "./ui/ResponsiveOverlay.tsx";
import { CopyIcon, FileIcon, ImageIcon, Menu } from "./ui/index.ts";
import "./resource-link.css";
import { tr } from "../i18n/index.ts";

interface ResourceLinkProps {
  resource: ResourceRef;
  children?: ReactNode;
  alias?: string;
  mode?: "compact" | "qualified" | "location" | "range";
  selection?: OpenResourceOptions["selection"];
  /** File rows already carry validated identity; prose paths resolve on use. */
  resolve?: boolean;
  /** Extra class on the control (and on its not-found text), e.g. a markdown
   *  link that keeps the link look instead of the monospace path look. */
  className?: string;
  /** A file link returned in chat or a tool card: open the pinned file and
   *  reveal it in Files; Cmd/Ctrl-click keeps the quick preview tab. */
  fromChat?: boolean;
}

export default function ResourceLink({ resource, children, alias, mode = "qualified", selection, resolve = true, className, fromChat = false }: ResourceLinkProps) {
  const key = JSON.stringify([resource, selection]);
  const anchor = useRef<HTMLButtonElement>(null);
  const epoch = useRef(0);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<ResolvedFile[]>([]);
  const [deleted, setDeleted] = useState<ResolvedFile | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const preview = useRef(true);
  const chat = useRef(false);
  useEffect(() => {
    epoch.current++;
    setMissing(false); setBusy(false); setChoices([]); setDeleted(null);
    return () => { epoch.current++; };
  }, [key]);
  const suffix = selection && (mode === "location" || mode === "range")
    ? `:${selection.startLine}${mode === "range" && selection.endLine !== undefined && selection.endLine !== selection.startLine ? `–${selection.endLine}` : ""}` : "";
  const label = children ?? `${mode !== "compact" && alias ? `${alias} · ` : ""}${mode === "compact" ? resource.locator.split("/").pop() : resource.locator}${suffix}`;
  const choose = (match: ResolvedFile) => {
    setChoices([]);
    if (match.deletedDiff) setDeleted(match);
    else if (chat.current) openFileFromChat(match.ref, { preview: !preview.current, ...(selection ? { selection } : {}) });
    else openResource(match.ref, { preview: preview.current, ...(selection ? { selection } : {}) });
  };
  // An image file named in a chat can be copied without opening it.
  const copyable = fromChat && isCopyableImagePath(resource.locator);
  const imageUrl = async (): Promise<string> => {
    const matches = resolve ? (await resolveFileReference(resource)).filter((match) => !match.deletedDiff) : [{ ref: resource }];
    // The same path in several repositories: opening the link asks which one.
    if (matches.length !== 1) throw new Error(`no single file at ${resource.locator}`);
    const { projectId, locator, sessionId, repositoryId } = matches[0]!.ref;
    return api.filesRawUrl(projectId, locator, sessionId ?? undefined, repositoryId);
  };
  const extra = className ? ` ${className}` : "";
  if (missing) return <span className={`resource-link-missing${extra}`}>{label}</span>;
  return <>
    <button type="button" ref={anchor} className={`resource-link file-ref${extra}`} title={`${resource.locator}\n${tr("resourcelink.openFile")}`}
      aria-busy={busy || undefined} draggable={resource.repositoryId !== undefined}
      onDragStart={(event) => setDragResource(event.dataTransfer, resource, selection)}
      onContextMenu={copyable ? (event) => {
        if (!canCopyImage()) return;
        event.preventDefault();
        setMenuOpen(true);
      } : undefined}
      onClick={(event) => {
        preview.current = !(event.metaKey || event.ctrlKey);
        chat.current = fromChat;
        if (!resolve) { choose({ ref: resource, alias: alias ?? "" }); return; }
        const sequence = ++epoch.current;
        const origin = getState();
        setBusy(true);
        void resolveFileReference(resource).then((matches) => {
          if (sequence !== epoch.current) return;
          setBusy(false);
          const current = getState();
          if (current.activeProjectId !== origin.activeProjectId || current.activeSessionId !== origin.activeSessionId) return;
          if (matches.length === 0) setMissing(true);
          else if (matches.length === 1) choose(matches[0]!);
          else setChoices(matches);
        }).catch(() => { if (sequence === epoch.current) { setBusy(false); setMissing(true); } });
      }}>{label}</button>
    {copyable && (
      <Menu label={resource.locator} title={resource.locator.split("/").pop()} phonePresentation="sheet" open={menuOpen} onOpenChange={setMenuOpen}
        anchorRef={anchor} returnFocusRef={anchor}
        entries={[
          { id: "open", label: tr("resourcelink.openFile"), icon: FileIcon, onSelect: () => anchor.current?.click() },
          { id: "copy-image", label: tr("attachmentpills.copyImage"), icon: ImageIcon, onSelect: () => void copyImageFromMenu(imageUrl) },
          { id: "copy-path", label: tr("sidebar.copyProjectPath"), icon: CopyIcon, onSelect: () => void copyText(resource.locator) },
        ]}>
        {() => null}
      </Menu>
    )}
    <ResponsiveOverlay open={choices.length > 1} onClose={() => setChoices([])} title={tr("resourcelink.openPath", { path: resource.locator })}
      anchorRef={anchor} phone="sheet" className="resource-link-chooser">
      {choices.map((match) => <button type="button" className="resource-link-choice" key={match.ref.repositoryId} onClick={() => choose(match)}>
        <strong>{match.alias}{match.deletedDiff ? ` · ${tr("resourcelink.deleted")}` : ""}</strong><span>{match.ref.locator}</span>
      </button>)}
    </ResponsiveOverlay>
    <ResponsiveOverlay open={deleted !== null} onClose={() => setDeleted(null)} title={`${deleted?.alias ?? ""} · ${resource.locator} · ${tr("resourcelink.deleted")}`}
      phone="sheet" dialogSize="lg" className="resource-link-deleted">
      <pre>{deleted?.deletedDiff}</pre>
    </ResponsiveOverlay>
  </>;
}
