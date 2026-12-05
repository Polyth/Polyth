// A person's own notes: what only they and their private chats can see, the line
// that offers one for sharing, and old shared notes from their private chats.
// Everything here reads and writes the signed-in person's notes; no request can
// name anyone else's (Spaces §14.6).
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ErrorState, SettingsConflictNote, useSettingsDocument } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { Project } from "@polyth/contracts";
import type { MemoryReceiptDto } from "../src/contracts.ts";
import type { WebNotificationInput } from "@polyth/web-sdk";
import { memoryError, personalMemoryApi, type MemoryDto, type PersonalMemoryPage } from "../src/client.ts";
import type { Translate } from "./i18n.ts";
import { ActionMenu, Btn, TextArea, TextField, useConfirm } from "./ui.tsx";
import { noteSnapshot, noteSpec } from "./documents.ts";

export type Notify = (input: WebNotificationInput) => unknown;

/** Shares at once: the text was on screen and Undo is right there, so nothing asks again. */
async function shareNote(projectId: string, note: MemoryDto, translate: Translate, notify: Notify | undefined, changed: () => void): Promise<boolean> {
  try {
    const shared = await personalMemoryApi.publish(projectId, note.id, note.revision);
    changed();
    notify?.({
      kind: "success",
      title: translate("memory.share.done"),
      duration: 8000,
      actions: [{
        label: translate("memory.share.undo"),
        run: async () => {
          try { await personalMemoryApi.unpublish(projectId, note.id, shared.memoryId ?? ""); changed(); }
          catch { notify({ kind: "error", title: translate("memory.mine.failed") }); }
        },
      }],
    });
    return true;
  } catch {
    notify?.({ kind: "error", title: translate("memory.share.failed") });
    return false;
  }
}

/** The exact text and who will see it, right before the one act. */
function ShareText({ note, translate }: { note: MemoryDto; translate: Translate }) {
  return (
    <>
      <p className="memory-share-text">{note.body}</p>
      <p className="memory-share-who ui-meta">{translate("memory.share.who")}</p>
    </>
  );
}

type NoteItem = PersonalMemoryPage["here"][number];

/** A note's title and body, typed in place: under the section head for a new
 *  note, where the note was for an edit. */
function NoteFields({ title, body, setTitle, setBody, disabled, field, onCommit, translate, autoFocus, notices, actions }: {
  title: string;
  body: string;
  setTitle(value: string): void;
  setBody(value: string): void;
  disabled?: boolean;
  field?(key: "title" | "body"): { onFocus(): void; onBlur(): void };
  /** Ctrl/⌘+Enter. */
  onCommit(): void;
  translate: Translate;
  autoFocus?: boolean;
  notices?: ReactNode;
  actions: ReactNode;
}) {
  const id = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (autoFocus) titleRef.current?.focus(); }, []);
  return (
    <div
      className="memory-mine-editor"
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onCommit(); }
      }}
    >
      {notices}
      <label className="memory-field"><span className="memory-field-label">{translate("memory.field.title")}</span><TextField id={`${id}-title`} inputRef={titleRef} value={title} onChange={setTitle} {...field?.("title")} {...(disabled ? { disabled } : {})} /></label>
      <label className="memory-field"><span className="memory-field-label">{translate("memory.field.body")}</span><TextArea value={body} autoGrow minRows={3} maxRows={10} onChange={setBody} {...field?.("body")} {...(disabled ? { disabled } : {})} /></label>
      <div className="memory-actions">{actions}</div>
    </div>
  );
}

/** A note that exists saves itself, once the person leaves a field. */
function SavedNoteEditor({ projectId, note, onStored, onDone, translate }: { projectId: string; note: NoteItem; onStored(): void; onDone(): void; translate: Translate }) {
  const doc = useSettingsDocument(noteSpec({ projectId, id: note.id, onStored, t: translate }));
  // A note opened again may have moved on: the agent writes here too.
  const reopened = useRef(doc.phase === "ready");
  useEffect(() => {
    // A failed re-read changes nothing: the next save meets the newer revision.
    if (reopened.current) void personalMemoryApi.get(projectId, note.id).then((full) => doc.applyRemote(noteSnapshot(full)), () => undefined);
    return () => { doc.release("title"); doc.release("body"); };
  }, []);
  const problem = doc.invalid ?? doc.rejected;
  return (
    <NoteFields
      title={doc.value?.title ?? note.title} body={doc.value?.body ?? note.snippet} disabled={doc.phase !== "ready"} translate={translate}
      setTitle={(title) => doc.set({ title }, { typing: true })} setBody={(body) => doc.set({ body }, { typing: true })}
      field={(key) => ({ onFocus: () => doc.hold(key), onBlur: () => doc.release(key) })} onCommit={doc.flush}
      notices={<>
        {doc.phase === "error" && <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />}
        {problem && <p className="memory-help" role="alert">{problem}</p>}
        <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      </>}
      actions={<Btn variant="ghost" onClick={onDone}>{translate("memory.action.done")}</Btn>}
    />
  );
}

function NoteList({ title, hint, notes, translate, onShare, openId, renderOpen, onEdit, onRemove, busy }: {
  title: string;
  hint: string;
  notes: PersonalMemoryPage["here"];
  translate: Translate;
  onShare?: ((note: NoteItem) => void) | undefined;
  /** The note shown open (being edited or offered for sharing). */
  openId: string | null;
  renderOpen(note: NoteItem): ReactNode;
  onEdit(note: NoteItem): void;
  onRemove(note: NoteItem): void;
  busy: boolean;
}) {
  if (notes.length === 0) return null;
  return (
    <div className="memory-mine-group">
      <h4>{title}</h4>
      <p className="memory-help">{hint}</p>
      <ul className="memory-mine-list">
        {notes.map((note) => (
          <li key={note.id} className="memory-mine-note" data-memory-note={note.id} data-open={openId === note.id || undefined}>
            {openId === note.id ? renderOpen(note) : (
              <>
                <button type="button" className="memory-mine-note-main" disabled={busy} onClick={() => onEdit(note)}>
                  <strong>{note.title}</strong>
                  <span>{note.snippet}</span>
                  {note.about && <small>{translate("memory.mine.about", { name: note.about })}</small>}
                </button>
                <ActionMenu
                  label={translate("memory.mine.actions", { title: note.title })}
                  disabled={busy}
                  entries={[
                    { id: "edit", label: translate("memory.mine.edit"), onSelect: () => onEdit(note) },
                    ...(onShare ? [{ id: "share", label: translate("memory.share.action"), onSelect: () => onShare(note) }] : []),
                    "separator",
                    { id: "delete", label: translate("memory.mine.delete"), danger: true, onSelect: () => onRemove(note) },
                  ]}
                />
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function MyNotes({ projectId, project, translate, notify, hidden }: { projectId: string; project: Readonly<Project>; translate: Translate; notify?: Notify | undefined; hidden?: boolean }) {
  const [page, setPage] = useState<PersonalMemoryPage | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<"here" | "about-me" | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [sharing, setSharing] = useState<MemoryDto | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const confirm = useConfirm();
  const load = useCallback(async () => {
    try { setPage(await personalMemoryApi.page(projectId)); setFailed(null); }
    catch (cause) { setPage(null); setFailed(memoryError(cause, translate).kind === "forbidden" ? null : translate("memory.mine.failed")); }
  }, [projectId, translate]);
  useEffect(() => { void load(); }, [load]);
  const run = async (work: () => Promise<MemoryReceiptDto>): Promise<boolean> => {
    setBusy(true);
    try { await work(); await load(); return true; }
    catch { setFailed(translate("memory.mine.failed")); return false; }
    finally { setBusy(false); }
  };
  if (!page && !failed) return null;
  // Someone working alone has nobody to keep notes from, so nothing new appears
  // for them; what they already have stays reachable.
  const withOthers = project.othersHere === true;
  const hasNotes = !!page && (page.here.length > 0 || page.aboutMe.length > 0);
  if (!withOthers && !hasNotes) return null;
  const closeEditor = () => { setAdding(null); setEditing(null); setSharing(null); setTitle(""); setBody(""); };
  const startAdding = (where: "here" | "about-me") => { closeEditor(); setAdding(where); };
  const ready = !busy && !!title.trim() && !!body.trim();
  // What's typed stays on screen when adding fails, so it can be tried again.
  const create = () => {
    if (adding && ready) void run(() => personalMemoryApi.create(projectId, adding, title.trim(), body)).then((added) => { if (added) closeEditor(); });
  };
  const startEditing = (id: string) => { closeEditor(); setEditing(id); };
  // The list carries a snippet; sharing needs the whole note.
  const withWholeNote = (id: string, use: (note: MemoryDto) => void) => {
    setBusy(true);
    void personalMemoryApi.get(projectId, id)
      .then((note) => { closeEditor(); use(note); })
      .catch(() => setFailed(translate("memory.mine.failed")))
      .finally(() => setBusy(false));
  };
  const share = (note: MemoryDto) => {
    setBusy(true);
    void shareNote(projectId, note, translate, notify, () => void load()).then((shared) => { setBusy(false); if (shared) closeEditor(); });
  };
  // A note is gone for good once deleted, so the one act asks first.
  const remove = async (note: NoteItem) => {
    if (!await confirm(translate("memory.mine.deleteConfirm", { title: note.title }), { confirmLabel: translate("memory.mine.delete"), destructive: true })) return;
    if (editing === note.id || sharing?.id === note.id) closeEditor();
    void run(() => personalMemoryApi.remove(projectId, note.id, note.revision));
  };
  const openId = editing ?? sharing?.id ?? null;
  const renderOpen = (note: NoteItem) => editing === note.id ? <SavedNoteEditor key={note.id} projectId={projectId} note={note} onStored={() => void load()} onDone={closeEditor} translate={translate} /> : sharing && (
    <div className="memory-mine-sharing">
      <strong>{note.title}</strong>
      <ShareText note={sharing} translate={translate} />
      <div className="memory-actions">
        <Btn variant="primary" disabled={busy} onClick={() => share(sharing)}>{translate("memory.share.confirm")}</Btn>
        <Btn variant="ghost" disabled={busy} onClick={closeEditor}>{translate("memory.cancel")}</Btn>
      </div>
    </div>
  );
  return (
    <section className="memory-section memory-mine" aria-labelledby="memory-mine-heading" hidden={hidden}>
      <div className="memory-section-head">
        <div>
          <h3 id="memory-mine-heading">{translate("memory.mine.title")}</h3>
          <p className="memory-section-copy">{translate("memory.mine.hint")}</p>
        </div>
        <div className="memory-actions">
          <Btn disabled={busy} onClick={() => startAdding("here")}>{translate("memory.mine.add")}</Btn>
          <Btn disabled={busy} onClick={() => startAdding("about-me")}>{translate("memory.mine.addAboutMe")}</Btn>
        </div>
      </div>
      {failed && <p className="memory-help" role="alert">{failed}</p>}
      {adding && !editing && (
        <NoteFields title={title} body={body} setTitle={setTitle} setBody={setBody} onCommit={create} translate={translate} autoFocus
          actions={<>
            <Btn variant="primary" disabled={!busy && !ready} busy={busy} onClick={create}>{tr("common.create")}</Btn>
            <Btn variant="ghost" disabled={busy} onClick={closeEditor}>{translate("memory.cancel")}</Btn>
          </>} />
      )}
      {page && withOthers && page.review.length > 0 && (
        <div className="memory-mine-group">
          <h4>{translate("memory.mine.review")}</h4>
          <p className="memory-help">{translate("memory.mine.reviewHint")}</p>
          {page.review.map((note) => (
            <div key={note.id} className="memory-mine-note" data-memory-review={note.id}>
              <div className="memory-mine-note-copy"><strong>{note.title}</strong><span>{note.body}</span></div>
              <Btn disabled={busy} onClick={() => void run(() => personalMemoryApi.makePersonal(projectId, note.id, note.revision))}>{translate("memory.mine.makePersonal")}</Btn>
            </div>
          ))}
        </div>
      )}
      {page && (
        <>
          <NoteList
            title={translate("memory.mine.here")}
            hint={translate("memory.mine.hereHint")}
            notes={page.here}
            translate={translate}
            busy={busy}
            onShare={withOthers ? (note) => withWholeNote(note.id, setSharing) : undefined}
            openId={openId}
            renderOpen={renderOpen}
            onEdit={(note) => startEditing(note.id)}
            onRemove={(note) => void remove(note)}
          />
          <NoteList
            title={translate("memory.mine.aboutMe")}
            hint={translate("memory.mine.aboutMeHint")}
            notes={page.aboutMe}
            translate={translate}
            busy={busy}
            openId={openId}
            renderOpen={renderOpen}
            onEdit={(note) => startEditing(note.id)}
            onRemove={(note) => void remove(note)}
          />
        </>
      )}
    </section>
  );
}

/** Which memory the agent has in the chat on screen, beside who can read it. */
export function ChatMemoryScope({ privateChat, translate, onOpenNotes }: { privateChat: boolean; translate: Translate; onOpenNotes?: (() => void) | undefined }) {
  return (
    <div className="memory-chat-scope ui-meta">
      <span>{translate(privateChat ? "memory.scope.personal" : "memory.scope.shared")}</span>
      {privateChat && onOpenNotes && <button type="button" className="memory-chat-scope-notes" onClick={onOpenNotes}>{translate("memory.mine.title")}</button>}
    </div>
  );
}

/** One line under the reply that saved a note: it already works, and it can be
 *  shared from here. Nothing waits on an answer: the next message lets it go. */
export function ShareOffer({ projectId, sessionId, settled, latestPromptAt, translate, notify }: {
  projectId: string;
  sessionId: string;
  /** No turn is running: an offer is made during one, and shows once it ends. */
  settled: boolean;
  latestPromptAt: number;
  translate: Translate;
  notify?: Notify | undefined;
}) {
  const [note, setNote] = useState<MemoryDto | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const page = await personalMemoryApi.page(projectId);
      setNote(page.proposals.find((offer) => offer.sources.some((source) => source.sessionId === sessionId)) ?? null);
    } catch {
      setNote(null);
    }
  }, [projectId, sessionId]);
  useEffect(() => { if (settled) void load(); }, [load, settled]);
  if (!settled || !note || (note.shareProposedAt ?? 0) < latestPromptAt) return null;
  const share = () => {
    setBusy(true);
    void shareNote(projectId, note, translate, notify, () => void load()).finally(() => setBusy(false));
  };
  return (
    <details key={note.id} className="memory-share-offer ui-meta" data-memory-share-offer={note.id}>
      <summary>
        <span className="memory-share-saved ui-ellipsis">{translate("memory.share.saved", { title: note.title })}</span>
        <span className="memory-share-action">{translate("memory.share.action")}</span>
      </summary>
      <ShareText note={note} translate={translate} />
      <button type="button" className="memory-share-confirm" disabled={busy} onClick={share}>{translate("memory.share.confirm")}</button>
    </details>
  );
}

/** Before someone joins: what they'll be able to read from day one. */
export function InvitationNotice({ translate }: { translate: Translate }) {
  const [notes, setNotes] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void personalMemoryApi.sharedCount().then((value) => { if (live) setNotes(value.notes); }).catch(() => { if (live) setNotes(null); });
    return () => { live = false; };
  }, []);
  if (!notes) return null;
  return <p className="memory-help" data-memory-invitation-notice="">{translate("memory.invite.notice", { count: notes })}</p>;
}
