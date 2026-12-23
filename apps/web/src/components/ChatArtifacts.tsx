// What an answer made for its reader: "2 artifacts · all 7 in chat" on the
// answer's own line, and the shelf it opens. Code changes are not here; they
// stay with the changed files above the composer.
import { useRef, useState } from "react";
import { api, type SessionArtifactDto } from "@polyth/session/web-api";
import { requestConversationReveal } from "../conversationReveal.ts";
import { getLocale, tr } from "../i18n/index.ts";
import { canCopyImage, copyImageFromMenu, isCopyableImagePath } from "../imageClipboard.ts";
import ImageLightbox from "../markdown/ImageLightbox.tsx";
import { openFileFromChat } from "../resources/navigation.ts";
import { newestFirst, useSessionArtifacts } from "../sessionArtifacts.ts";
import { copyText } from "../utils.ts";
import { fmtSize } from "./AttachmentPills.tsx";
import { ChatIcon, CopyIcon, DownloadIcon, IconButton, ImageIcon, Menu, MoreIcon, Tabs, type MenuEntry } from "./ui/index.ts";
import ResponsiveOverlay from "./ui/ResponsiveOverlay.tsx";
import "./chat-artifacts.css";

type Scope = "answer" | "chat" | "person";
const PICTURE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;
/** The server's limit for sending one file (`MAX_RAW_BYTES`). */
const MAX_SENT = 20 * 1024 * 1024;

function countLabel(count: number): string {
  const form = new Intl.PluralRules(getLocale()).select(count);
  return tr(form === "one" ? "artifacts.one" : form === "few" ? "artifacts.few" : form === "many" ? "artifacts.many" : "artifacts.other", { count });
}

/** `_inbox` keeps a file under a unique prefix; people know it without. */
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1).replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(?=.)/i, "");

export default function ChatArtifacts({ projectId, sessionId, from, until }: {
  projectId: string;
  sessionId: string;
  /** The answer's turn: events from its prompt up to the next one. */
  from: number;
  until: number;
}) {
  const list = useSessionArtifacts(sessionId);
  const lineRef = useRef<HTMLSpanElement>(null);
  const [scope, setScope] = useState<Scope | null>(null);
  const [menuOf, setMenuOf] = useState<string | null>(null);
  const [picture, setPicture] = useState<{ images: { src: string; alt: string }[]; start: number } | null>(null);

  const made = list.filter((item) => item.from === "agent");
  const own = newestFirst(made.filter((item) => item.seq >= from && item.seq < until));
  if (own.length === 0) return null;
  const chat = newestFirst(made);
  // The chat's total stands once, under the newest answer that made something.
  const newest = own[0]!.seq === chat[0]!.seq;

  const urlOf = (path: string) => api.filesRawUrl(projectId, path, sessionId);
  const shown = scope === "chat" ? chat : scope === "person" ? newestFirst(list.filter((item) => item.from === "person")) : own;
  const open = (item: SessionArtifactDto) => {
    setScope(null);
    if (!PICTURE.test(item.path)) {
      openFileFromChat({ scheme: "file", locator: item.path, projectId, sessionId }, { preview: false });
      return;
    }
    const pictures = shown.filter((other) => PICTURE.test(other.path));
    setPicture({ images: pictures.map((other) => ({ src: urlOf(other.path), alt: nameOf(other.path) })), start: pictures.indexOf(item) });
  };
  // The shelf hears Escape before the menu standing on it does.
  const dismiss = () => {
    if (menuOf === null) { setScope(null); return; }
    document.querySelector<HTMLElement>('.chat-artifacts-shelf li [aria-expanded="true"]')?.focus();
    setMenuOf(null);
  };
  const actions = (item: SessionArtifactDto): MenuEntry[] => [
    ...(isCopyableImagePath(item.path) && canCopyImage()
      ? [{ id: "copy-image", label: tr("attachmentpills.copyImage"), icon: ImageIcon, onSelect: () => void copyImageFromMenu(urlOf(item.path)) }]
      : []),
    { id: "copy-path", label: tr("sidebar.copyProjectPath"), icon: CopyIcon, onSelect: () => void copyText(item.path) },
    {
      id: "save", label: tr("attachmentpills.download"), icon: DownloadIcon,
      ...(item.size > MAX_SENT ? { disabled: true, detail: `> ${fmtSize(MAX_SENT)}` } : {}),
      onSelect: () => {
        const link = document.createElement("a");
        link.href = `${urlOf(item.path)}&download=1`;
        link.download = nameOf(item.path);
        link.click();
      },
    },
    { id: "jump", label: tr("sessionsearch.openMessage"), icon: ChatIcon, onSelect: () => { setScope(null); void requestConversationReveal(sessionId, item.seq); } },
  ];

  return (
    <>
      <span className="chat-artifacts" ref={lineRef}>
        <button type="button" aria-haspopup="dialog" aria-expanded={scope === "answer"} onClick={() => setScope("answer")}>{countLabel(own.length)}</button>
        {newest && chat.length > 0 && (
          <button type="button" className="chat-artifacts-all" aria-haspopup="dialog" aria-expanded={scope === "chat"} onClick={() => setScope("chat")}>
            {tr("artifacts.all", { count: chat.length })}
          </button>
        )}
      </span>
      <ResponsiveOverlay open={scope !== null} onClose={dismiss} title={tr("artifacts.title")} anchorRef={lineRef} phone="sheet" className="chat-artifacts-shelf">
        <Tabs size="sm" label={tr("artifacts.title")} value={scope ?? "answer"} onChange={(id) => setScope(id as Scope)}
          tabs={[
            { id: "answer", label: tr("artifacts.thisAnswer") },
            { id: "chat", label: tr("artifacts.wholeChat") },
            { id: "person", label: tr("artifacts.fromYou") },
          ]} />
        {shown.length === 0 && <p className="chat-artifacts-empty">{tr("artifacts.empty")}</p>}
        <ul>
          {shown.map((item) => (
            <li key={item.path}>
              <button type="button" className="chat-artifacts-file" title={item.path} onClick={() => open(item)}>
                {PICTURE.test(item.path)
                  ? <img src={urlOf(item.path)} alt="" loading="lazy" />
                  : <span className="chat-artifacts-kind" aria-hidden="true">{/\.([a-z0-9]{1,5})$/i.exec(item.path)?.[1] ?? "…"}</span>}
                <span className="chat-artifacts-text">
                  <span className="chat-artifacts-name ui-ellipsis">{nameOf(item.path)}</span>
                  <span className="chat-artifacts-meta">{fmtSize(item.size)}</span>
                </span>
              </button>
              <Menu label={`${tr("common.more")}: ${nameOf(item.path)}`} title={nameOf(item.path)} align="end" entries={actions(item)}
                open={menuOf === item.path} onOpenChange={(next) => setMenuOf(next ? item.path : null)}>
                {(trigger) => <IconButton {...trigger} icon={MoreIcon} label={`${tr("common.more")}: ${nameOf(item.path)}`} size="sm" variant="ghost" />}
              </Menu>
            </li>
          ))}
        </ul>
      </ResponsiveOverlay>
      {picture && <ImageLightbox images={picture.images} start={picture.start} onClose={() => setPicture(null)} />}
    </>
  );
}
