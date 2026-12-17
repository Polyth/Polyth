// Small pieces shared by Focus and List: the round check, data and file pills,
// linked chats, the add row and the step editor.
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import type { PlanField, PlanFile, PlanItem } from "../src/model.ts";
import { usePanel } from "./context.ts";

export function CheckButton({ item, size = "md" }: { item: PlanItem; size?: "md" | "lg" }) {
  const { apply, readOnly, t } = usePanel();
  const byAgent = item.done && item.doneBy === "agent";
  return (
    <button
      type="button"
      className="plans-check"
      data-size={size}
      data-done={item.done || undefined}
      data-agent={byAgent || undefined}
      aria-pressed={item.done}
      aria-label={item.text}
      title={byAgent ? t("checkedByAgent") : undefined}
      disabled={readOnly}
      onClick={() => { void apply([{ op: "check", itemId: item.id, done: !item.done }]); }}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle className="plans-check-ring" cx="10" cy="10" r="8.25" />
        <path className="plans-check-mark" d="M6.2 10.4l2.5 2.5 5.1-5.6" />
      </svg>
    </button>
  );
}

const basename = (path: string): string => path.split(/[\\/]/u).filter(Boolean).pop() ?? path;

export function ItemPills({ item }: { item: PlanItem }) {
  const { copy, t, icon } = usePanel();
  const File = icon("FileIcon");
  if (!item.fields?.length && !item.files?.length) return null;
  return (
    <div className="plans-pills">
      {item.fields?.map((field, index) => (
        <button
          key={`f${index}`}
          type="button"
          className="plans-pill"
          title={t("copyValue", { name: field.name })}
          onClick={() => copy(field.value)}
        >
          <span className="plans-pill-name">{field.name}</span>
          <span className="plans-pill-value">{field.value}</span>
        </button>
      ))}
      {item.files?.map((file, index) => (
        <button
          key={`p${index}`}
          type="button"
          className="plans-pill"
          data-kind="file"
          title={file.path}
          onClick={() => copy(file.path)}
        >
          <File size={13} aria-hidden="true" />
          <span className="plans-pill-value">{file.label ?? basename(file.path)}</span>
        </button>
      ))}
    </div>
  );
}

const statusWord = (status: string | undefined, t: ReturnType<typeof usePanel>["t"]): string => {
  if (status === "working" || status === "reconciling" || status === "epoch-pending") return t("chatWorking");
  if (status === "waiting") return t("chatWaiting");
  if (status === "finished") return t("chatDone");
  if (status === "failed") return t("chatFailed");
  return t("chatIdle");
};

export function ChatLinks({ item }: { item: PlanItem }) {
  const { host, t, icon } = usePanel();
  const Chat = icon("ChatIcon");
  // Re-render when any session projection changes (status words stay live).
  useSyncExternalStore(host.sessions.subscribe, () => item.chats?.map((id) => host.sessions.get(id)?.status ?? "").join("|") ?? "");
  if (!item.chats?.length) return null;
  return (
    <div className="plans-chats">
      {item.chats.slice(-3).map((id) => {
        const session = host.sessions.get(id) as ({ title?: string; status?: string } | undefined);
        const title = session?.title || t("untitledChat");
        const status = session?.status;
        return (
          <button
            key={id}
            type="button"
            className="plans-chat"
            data-status={status}
            aria-label={t("openChat", { title })}
            onClick={() => { void host.conversation.openSession(id); }}
          >
            <Chat size={13} aria-hidden="true" />
            <span className="plans-chat-title">{title}</span>
            <span className="plans-chat-status">{statusWord(status, t)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** A quiet "+ Add a step" that turns into an input; Enter adds and keeps the
 *  input open for the next step, Escape closes it. */
export function AddRow({ parentId, label, depth = 0 }: { parentId: string | null; label?: string; depth?: number }) {
  const { apply, t, icon, readOnly } = usePanel();
  const Plus = icon("PlusIcon");
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  if (readOnly) return null;
  const submit = (): void => {
    const text = value.trim();
    if (!text) { setOpen(false); return; }
    setValue("");
    void apply([{ op: "add", parentId, item: { text } }]);
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
    if (event.key === "Escape") { event.stopPropagation(); setValue(""); setOpen(false); }
  };
  if (!open) {
    return (
      <button type="button" className="plans-add" data-depth={depth} onClick={() => setOpen(true)}>
        <Plus size={15} aria-hidden="true" />
        <span>{label ?? t("addStep")}</span>
      </button>
    );
  }
  return (
    <div className="plans-add-input" data-depth={depth}>
      <span className="plans-check-ghost" aria-hidden="true" />
      <input
        ref={input}
        value={value}
        placeholder={t("addPlaceholder")}
        aria-label={label ?? t("addStep")}
        maxLength={2000}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKey}
        onBlur={() => { if (!value.trim()) setOpen(false); }}
      />
    </div>
  );
}

/** Edit one step: text, note, data and files. Only filled parts are kept. */
export function ItemEditor({ item, onDone }: { item: PlanItem; onDone: () => void }) {
  const { apply, t, icon, host } = usePanel();
  const { Button, TextInput, Textarea } = host.ui.components;
  const Close = icon("CloseIcon");
  const [text, setText] = useState(item.text);
  const [note, setNote] = useState(item.note ?? "");
  const [fields, setFields] = useState<PlanField[]>(item.fields ?? []);
  const [files, setFiles] = useState<PlanFile[]>(item.files ?? []);
  const save = async (): Promise<void> => {
    if (!text.trim()) return;
    await apply([{
      op: "edit",
      itemId: item.id,
      text,
      note: note.trim() ? note : null,
      fields: fields.filter((field) => field.name.trim()),
      files: files.filter((file) => file.path.trim()),
    }]);
    onDone();
  };
  return (
    <form
      className="plans-editor"
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onDone(); } }}
    >
      <TextInput autoFocus value={text} maxLength={2000} aria-label={t("edit")} onChange={(event) => setText(event.target.value)} />
      <Textarea
        autoGrow
        minRows={2}
        maxRows={8}
        value={note}
        placeholder={t("notePlaceholder")}
        aria-label={t("note")}
        onChange={(event) => setNote(event.target.value)}
      />
      {fields.length > 0 && <div className="plans-editor-label">{t("fields")}</div>}
      {fields.map((field, index) => (
        <div className="plans-editor-row" key={`f${index}`}>
          <TextInput uiSize="sm" value={field.name} placeholder={t("fieldName")} aria-label={t("fieldName")}
            onChange={(event) => setFields(fields.map((entry, at) => (at === index ? { ...entry, name: event.target.value } : entry)))} />
          <TextInput uiSize="sm" value={field.value} placeholder={t("fieldValue")} aria-label={t("fieldValue")}
            onChange={(event) => setFields(fields.map((entry, at) => (at === index ? { ...entry, value: event.target.value } : entry)))} />
          <button type="button" className="plans-icon-btn" aria-label={t("delete")} onClick={() => setFields(fields.filter((_, at) => at !== index))}>
            <Close size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
      {files.length > 0 && <div className="plans-editor-label">{t("files")}</div>}
      {files.map((file, index) => (
        <div className="plans-editor-row" data-kind="file" key={`p${index}`}>
          <TextInput uiSize="sm" value={file.path} placeholder={t("filePath")} aria-label={t("filePath")}
            onChange={(event) => setFiles(files.map((entry, at) => (at === index ? { ...entry, path: event.target.value } : entry)))} />
          <button type="button" className="plans-icon-btn" aria-label={t("delete")} onClick={() => setFiles(files.filter((_, at) => at !== index))}>
            <Close size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
      <div className="plans-editor-more">
        <button type="button" className="plans-link" onClick={() => setFields([...fields, { name: "", value: "" }])}>+ {t("addField")}</button>
        <button type="button" className="plans-link" onClick={() => setFiles([...files, { path: "" }])}>+ {t("addFile")}</button>
      </div>
      <div className="plans-editor-actions">
        <Button type="button" size="sm" variant="quiet" onClick={onDone}>{t("cancel")}</Button>
        <Button type="submit" size="sm" variant="primary" disabled={!text.trim()}>{t("save")}</Button>
      </div>
    </form>
  );
}
