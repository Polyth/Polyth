// A letter or an invitation changed by hand: a sheet on a phone, the message
// itself on a wide screen. What was typed is kept until it is saved or undone,
// also when the letter is answered elsewhere meanwhile.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { JsonObject, PermissionInputDto } from "@polyth/contracts";
import { errorCodeOf } from "@polyth/session/web-api";
import { StandingAct, StandingIcon, StandingMishap, StandingUnder } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { uploadInboxFile } from "../../../apps/web/src/attachments.ts";
import { copyText } from "../../../apps/web/src/utils.ts";
import Sheet from "../../../apps/web/src/components/mobile/Sheet.tsx";
import { AttachmentIcon, CheckIcon, CloseIcon, FileIcon, Icon, Spinner, UndoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { letterChanges, letterDraft, letterProblem, sameDraft, withField, type LetterDraft, type LetterField, type LetterProblem } from "./letterModel.ts";

/** Changes nobody has saved yet, by the request they are for: in this page's memory only. */
export const letterDrafts = new Map<string, LetterDraft>();

const FILES_MAX = 20;
const nameOf = ({ key }: Pick<LetterField, "key">): string => {
  switch (key) {
    case "start": return tr("agents.letter.start");
    case "end": return tr("agents.letter.end");
    case "body": case "about": case "comment": return tr("agents.letter.text");
    default: return tr(`standing.hold.fact.${key}`);
  }
};
const problemWords = ({ key, what, value }: LetterProblem): string =>
  what === "address" ? tr("agents.letter.badAddressValue", { value: value! }) : what === "order" ? tr("agents.letter.badOrder") : tr("agents.letter.emptyValue", { field: nameOf({ key }) });

export function LetterEditor({ dto, zone, invite, projectId, open, phone, save, onClose }: {
  dto: PermissionInputDto;
  zone: string;
  invite: boolean;
  projectId: string;
  /** It still waits: what is written here can still go. */
  open: boolean;
  phone: boolean;
  save(input: JsonObject): Promise<unknown>;
  onClose(): void;
}) {
  const id = dto.requestId;
  const now = letterDraft(dto, zone);
  const [draft, setDraft] = useState<LetterDraft>(() => letterDrafts.get(id) ?? now);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(0);
  const [wrong, setWrong] = useState<LetterProblem | null>(null);
  const [mishap, setMishap] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const ids = useId();
  const changed = !sameDraft(draft, now);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  useEffect(() => { if (changed) letterDrafts.set(id, draft); else letterDrafts.delete(id); }, [changed, draft, id]);
  useLayoutEffect(() => {
    // The words are what is changed most; the rest is one tab away.
    const field = form.current?.querySelector<HTMLTextAreaElement>("textarea.agent-letter-words") ?? form.current?.querySelector<HTMLElement>("textarea, input");
    field?.focus({ preventScroll: true });
    if (field instanceof HTMLTextAreaElement) field.setSelectionRange(field.value.length, field.value.length);
    // Where it is saved has to be in sight as well: the fields are longer than the message was.
    if (!phone) form.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, []);

  const put = (next: LetterDraft): void => { setDraft(next); setWrong(null); setMishap(null); setCopied(false); };
  const done = async (): Promise<void> => {
    if (busy || loading || !open) return;
    const problem = letterProblem(draft, dto.input.action);
    if (problem) {
      setWrong(problem);
      form.current?.querySelector<HTMLElement>(`[name="${problem.key}"]`)?.focus();
      return;
    }
    // Against what stands now, so that what is on the screen is what will stand.
    const input = letterChanges(dto, draft, zone);
    if (!Object.keys(input).length) { letterDrafts.delete(id); onClose(); return; }
    setBusy(true);
    setMishap(null);
    try {
      await save(input);
      letterDrafts.delete(id);
      if (here.current) onClose();
    } catch (error) {
      if (!here.current) return;
      const said = errorCodeOf(error) === "invalid-input" && error instanceof Error ? error.message : "";
      setMishap([tr("standing.notSaved"), said].filter(Boolean).join(": "));
      setBusy(false);
    }
  };
  const attach = async (picked: readonly File[]): Promise<void> => {
    const room = FILES_MAX - (draft.files?.length ?? 0) - loading;
    for (const file of picked.slice(0, Math.max(0, room))) {
      setLoading((count) => count + 1);
      const result = await uploadInboxFile(projectId, null, file);
      if (!here.current) return;
      setLoading((count) => count - 1);
      if (result.ok && result.ref.path) { const { path } = result.ref; setDraft((was) => ({ ...was, files: [...was.files ?? [], path] })); }
      else setMishap(tr("composer.couldNotAttachValue", { name: file.name, reason: result.ok ? "" : result.reason }));
    }
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void done(); }
    else if (event.key === "Enter" && !(event.target as HTMLElement).classList.contains("agent-letter-words") && (event.target as HTMLElement).matches("input, textarea")) event.preventDefault();
    else if (event.key === "Escape" && !phone) { event.preventDefault(); event.stopPropagation(); onClose(); }
  };

  const fieldOf = (field: LetterField) => {
    const { key, sort, value } = field;
    const name = nameOf(field);
    const bad = wrong?.key === key;
    const said = { name: key, value, readOnly: busy, "aria-invalid": bad || undefined, ...(bad ? { "aria-describedby": `${ids}-wrong` } : {}) };
    const problem = bad && <p id={`${ids}-wrong`} className="agent-letter-wrong" role="alert">{problemWords(wrong)}</p>;
    if (sort === "words") {
      return <div key={key} className="agent-letter-field-words"><textarea {...said} className="agent-letter-words" aria-label={name} dir="auto" onChange={(event) => put(withField(draft, key, event.target.value))} />{problem}</div>;
    }
    return (
      <div key={key} className="agent-letter-field">
        <label htmlFor={`${ids}-${key}`}>{name}</label>
        {sort === "time" || sort === "day"
          ? <input {...said} id={`${ids}-${key}`} type={sort === "day" ? "date" : "datetime-local"} onChange={(event) => put(withField(draft, key, event.target.value))} />
          : <textarea {...said} id={`${ids}-${key}`} rows={1} dir="auto" {...(sort === "people" ? { inputMode: "email" as const, autoCapitalize: "none", spellCheck: false } : {})} onChange={(event) => put(withField(draft, key, event.target.value.replace(/\n/g, " ")))} />}
        {sort === "people" && value && <StandingIcon icon={CloseIcon} label={tr("agents.letter.clearValue", { field: name })} disabled={busy} onClick={() => { put(withField(draft, key, "")); document.getElementById(`${ids}-${key}`)?.focus(); }} />}
        {problem}
      </div>
    );
  };
  const lines = draft.fields.filter(({ sort }) => sort !== "words");
  const words = draft.fields.filter(({ sort }) => sort === "words");
  const fields = (
    <>
      {lines.map(fieldOf)}
      {words.map(fieldOf)}
      {draft.files && draft.files.length + loading > 0 && (
        <ul className="agent-letter-files" aria-label={tr("standing.hold.fact.files")}>
          {draft.files.map((path, index) => {
            const file = path.split("/").at(-1) || path;
            return (
              <li key={`${path}:${index}`}>
                <span title={path}><Icon icon={FileIcon} size="sm" /><span>{file}</span></span>
                <StandingIcon icon={CloseIcon} label={tr("agents.letter.dropFileValue", { name: file })} disabled={busy} onClick={() => put({ ...draft, files: draft.files!.filter((_, at) => at !== index) })} />
              </li>
            );
          })}
          {loading > 0 && <li><span><Spinner size="sm" /><span>{tr("agents.letter.attaching")}</span></span></li>}
        </ul>
      )}
      {!open && (
        <StandingMishap actions={<StandingAct onClick={() => { void copyText(words.map(({ value }) => value).join("\n\n")).then((ok) => { if (ok) setCopied(true); }); }}>{tr(copied ? "standing.copied" : "common.copy")}</StandingAct>}>
          {tr("agents.letter.over")}
        </StandingMishap>
      )}
      {mishap && <StandingMishap>{mishap}</StandingMishap>}
    </>
  );
  const signs = (
    <>
      <StandingIcon icon={UndoIcon} label={tr("agents.letter.reset")} disabled={!changed || busy} onClick={() => put(now)} />
      {draft.files && <StandingIcon icon={AttachmentIcon} label={tr("agents.letter.attach")} disabled={busy || draft.files.length + loading >= FILES_MAX} onClick={() => picker.current?.click()} />}
    </>
  );
  const input = <input ref={picker} type="file" multiple hidden onChange={(event) => { const picked = [...event.target.files ?? []]; event.target.value = ""; void attach(picked); }} />;
  if (phone) {
    return (
      <Sheet
        title={tr(invite ? "agents.letter.nameInvite" : "agents.letter.name")} size="tall" className="agent-letter-sheet" onClose={onClose}
        action={{ label: tr("common.done"), onClick: () => void done(), busy, disabled: !open || loading > 0 }}
        footer={<div className="agent-letter-signs">{signs}</div>}
      >
        <div ref={form} className="agent-letter-form" onKeyDown={onKeyDown}>{fields}{input}</div>
      </Sheet>
    );
  }
  return (
    <>
      <div ref={form} className="msg assistant standing-balloon agent-letter-form" role="group" aria-label={tr("agents.letter.edit")} onKeyDown={onKeyDown}>{fields}{input}</div>
      <StandingUnder>
        <span className="agent-letter-signs">{signs}</span>
        <StandingIcon icon={CloseIcon} label={tr("common.close")} disabled={busy} onClick={onClose} />
        <StandingIcon icon={CheckIcon} label={tr("common.save")} disabled={busy || loading > 0 || !open} onClick={() => void done()} />
      </StandingUnder>
    </>
  );
}
