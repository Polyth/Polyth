// A saved memory, open for editing: it saves itself as it changes, its title
// and body only once the person leaves them (agents read both).
import { useEffect, useRef, type ComponentProps } from "react";
import { ErrorState, SettingsConflictNote, useSettingsDocument } from "../../../apps/web/src/components/settings/parts.tsx";
import type { MemoryDto } from "../src/client.ts";
import { recordSnapshot, recordSpec } from "./documents.ts";
import { MemoryEditor, type EditorDraft } from "./MemoryEditor.tsx";

type EditorProps = Omit<ComponentProps<typeof MemoryEditor>, "draft" | "loading" | "unsaved" | "onChange" | "field" | "onCommit" | "onCreate">;

export function SavedMemoryEditor({ projectId, id, placeholder, record, read, onRecord, onReadError, notices, ...editor }: EditorProps & {
  projectId: string;
  id: string;
  /** What the list row already shows, on screen until the record arrives. */
  placeholder: EditorDraft;
  /** The newest whole record the page holds (an action reads it again). */
  record: MemoryDto | null;
  read(): Promise<MemoryDto>;
  onRecord(memory: MemoryDto): void;
  onReadError(cause: unknown): void;
}) {
  const doc = useSettingsDocument(recordSpec({ projectId, id, read, onRecord, t: editor.t }));
  // A record opened again may have moved on: agents and other people write too.
  const reopened = useRef(doc.phase === "ready");
  useEffect(() => {
    if (reopened.current) void read().then(onRecord, onReadError);
    // Leaving the page is leaving its fields: what was typed goes out now.
    return () => { doc.release("title"); doc.release("body"); };
  }, []);
  useEffect(() => { if (record?.id === id) doc.applyRemote(recordSnapshot(record)); }, [record, doc.phase]);
  const ready = doc.phase === "ready";
  const problem = doc.invalid ?? doc.rejected;
  return <MemoryEditor {...editor}
    draft={doc.value ? { id, revision: placeholder.revision, ...doc.value } : placeholder}
    loading={!ready} unsaved={doc.unsaved}
    notices={<>
      {notices}
      {doc.phase === "error" && <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />}
      {problem && <div className="memory-notice memory-notice-error" role="alert">{problem}</div>}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </>}
    field={(key) => ({ onFocus: () => doc.hold(key), onBlur: () => doc.release(key) })}
    onChange={({ id: _id, revision: _revision, ...value }, typing) => doc.set(() => value, { typing })}
    onCommit={doc.flush} />;
}
