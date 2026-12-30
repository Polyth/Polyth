// The chat composer's card with one message field and Send (web-sdk
// `ui.components.Composer`), for surfaces that write to a thread of their own:
// a package's composer, the package-embedded conversation and an agent whose
// person wants its field plain. It is the same `.composer-card` the chat draws,
// so every theme recipe that shapes the chat's composer shapes this one. A
// thread that wants the chat's own composer has ThreadComposer; the full
// Composer stays a singleton bound to the active chat.
// One line stands between the plus and Send; words that need more take the
// card's whole width and what stood beside them goes under.
import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../icons.tsx";
import { tr } from "../i18n/index.ts";
import { applyComposerEditorHeight, measureComposerEditor } from "../composerAutoGrow.ts";
import { useElementWidth } from "../useElementWidth.ts";
import { useThreadWords, type ThreadWordsProps } from "./composer/threadWords.ts";
import AdaptiveTextInput from "./input/AdaptiveTextInput.tsx";
import SlotHost from "./slots/SlotHost.ts";
import { AttachmentIcon, CloseIcon, IconButton, Icon as Glyph, Menu, PlusIcon, Spinner, type MenuEntry } from "./ui/index.ts";
import "./LeanComposer.css";

const MAX_ROWS = 6;

export type LeanComposerProps = ThreadWordsProps;

export default function LeanComposer(props: LeanComposerProps) {
  const { files, voice, menu, chip, disabled, className } = props;
  const form = useRef<HTMLFormElement | null>(null);
  const line = useRef<HTMLDivElement | null>(null);
  const { field, input, heard, name, text, attached, blocked, sending, submit } = useThreadWords(props, form);

  const width = useElementWidth(line);
  const [tall, setTall] = useState(false);
  /** What stands beside the words takes this much of their line. */
  const beside = useRef(0);
  const rowsOf = (el: HTMLTextAreaElement) => {
    const style = getComputedStyle(el);
    const row = parseFloat(style.lineHeight) || 22;
    const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    return { row, pad, count: (at?: number) => Math.round((measureComposerEditor(el, true, at) - pad) / row) };
  };
  // Judged by the width the words have on one line, whichever they stand in now,
  // so they do not go back and forth at the edge.
  useLayoutEffect(() => {
    const el = input.current?.element();
    if (!el || !line.current) return;
    const whole = line.current.getBoundingClientRect().width;
    if (!tall) beside.current = whole - el.getBoundingClientRect().width;
    setTall(rowsOf(el).count(whole - beside.current) > 1);
  }, [text, width]);
  // Grows with the draft up to six lines, then scrolls.
  useLayoutEffect(() => {
    const el = input.current?.element();
    if (!el) return;
    const { row, pad } = rowsOf(el);
    const natural = measureComposerEditor(el, true);
    const max = row * MAX_ROWS + pad;
    applyComposerEditorHeight(el, Math.min(max, natural));
    el.style.overflowY = natural > max ? "auto" : "hidden";
    if (!heard.current) return;
    heard.current = false;
    el.scrollTop = el.scrollHeight;
  }, [text, width, tall]);

  const ways: MenuEntry[] = [
    ...(files ? [{
      id: "files", label: tr("composer.addFiles"), icon: AttachmentIcon, disabled: !!attached.off, onSelect: () => attached.pick("files"),
      ...(attached.off ? { detail: attached.off } : {}),
    }] : []),
    ...(menu?.entries ?? []),
  ];
  return (
    <form
      ref={form}
      className={["lean-composer", className].filter(Boolean).join(" ")}
      aria-label={name}
      data-guide="field"
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <div className="composer-card lean-composer-card">
        {attached.question}
        {attached.tray}
        {chip && (
          <div className="lean-composer-chip">
            <Glyph icon={chip.icon} size="sm" />
            <span>{chip.label}</span>
            <IconButton size="lg" icon={CloseIcon} label={chip.removeLabel} onClick={() => { chip.onRemove(); input.current?.element()?.focus({ preventScroll: true }); }} />
          </div>
        )}
        <div ref={line} className="lean-composer-line" data-tall={tall || undefined}>
          {attached.inputs}
          {attached.busy ? (
            <span className="lean-composer-busy" role="status"><Spinner size="sm" label={tr("composer.addFiles")} /></span>
          ) : menu?.entries.length ? (
            <Menu label={menu.label} entries={ways} align="start">
              {(trigger) => <IconButton className="lean-composer-add" data-guide="field:add" size="lg" icon={PlusIcon} label={menu.label} disabled={disabled} {...trigger} />}
            </Menu>
          ) : files && (
            <IconButton className="lean-composer-add" size="lg" icon={PlusIcon} label={tr("composer.addFiles")} disabled={attached.full} onClick={() => attached.pick("files")} />
          )}
          <div className="lean-composer-words"><AdaptiveTextInput {...field} rows={1} /></div>
          {voice && <SlotHost slot="composer.voice" />}
          <button
            type="submit"
            className="send lean-composer-send"
            aria-label={tr("composer.sendMessage")}
            title={tr("composer.sendMessage")}
            aria-busy={sending || undefined}
            disabled={blocked}
          >
            <span className="send-plane" aria-hidden="true"><Icon.send /></span>
          </button>
        </div>
      </div>
    </form>
  );
}
