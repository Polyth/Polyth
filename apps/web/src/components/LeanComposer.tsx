// The chat composer's card with one message field and Send (web-sdk
// `ui.components.Composer`), for surfaces that write to a thread of their own:
// a package's composer and the package-embedded conversation. It is the same
// `.composer-card` the chat draws, so every theme recipe that shapes the chat's
// composer shapes this one; the full Composer stays a singleton bound to the
// active chat. `files` adds the way to attach some, `voice` the dictation
// package's mic, `menu` more ways for the words to go and `chip` the one chosen;
// `controls` stand under the field, like the chat's model and harness.
// The person's own send shortcut sends; composing text never does.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import type { WebComposerProps } from "@polyth/web-sdk";
import { Icon } from "../icons.tsx";
import { tr } from "../i18n/index.ts";
import { useShellMode } from "../responsiveShell.ts";
import { matchesSendShortcut } from "../settings.ts";
import { useStore } from "../store.ts";
import { useComposerDictation } from "../composer/useComposerDictation.ts";
import { useComposerFiles, type ComposerFilesOptions } from "./composer/ComposerFiles.tsx";
import SlotHost from "./slots/SlotHost.ts";
import { CloseIcon, IconButton, Icon as Glyph, Menu, PlusIcon, type LucideIcon, type MenuEntry } from "./ui/index.ts";
import "./LeanComposer.css";

const MAX_ROWS = 6;

function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): (node: T | null) => void {
  return (node) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else ref.current = node;
    }
  };
}

export interface LeanComposerProps extends WebComposerProps {
  /** Files that go with the message; the owner keeps the list and sends it. */
  files?: ComposerFilesOptions;
  voice?: boolean;
  /** Other ways for these words to go, behind the plus and after the files. */
  menu?: { label: string; entries: readonly MenuEntry[] };
  /** The way chosen for them, above the field until it is taken off or they are sent. */
  chip?: ComposerChip | null;
  /** The owner's own controls, in a row under the field. */
  controls?: ReactNode;
  /** What was sent last: the arrow up in an empty field brings it back. */
  lastSent?(): string | undefined;
}

export interface ComposerChip { icon: LucideIcon; label: string; removeLabel: string; onRemove(): void }

export default function LeanComposer({ value, onChange, onSend, placeholder, label, maxLength, disabled, inputRef, className, files, voice, menu, chip, controls, lastSent }: LeanComposerProps) {
  const form = useRef<HTMLFormElement | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const [sending, setSending] = useState(false);
  const attached = useComposerFiles(files);
  const phone = useShellMode() === "phone";
  const shortcut = useStore((state) => (phone ? state.settings.mobileSendShortcut : state.settings.desktopSendShortcut));
  const empty = value.trim() === "" && !files?.value.length;
  useComposerDictation(form, { read: () => field.current?.value ?? value, write: (text) => onChange(maxLength ? text.slice(0, maxLength) : text) });

  // Grows with the draft up to six lines, then scrolls.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : undefined;
    const line = parseFloat(style?.lineHeight ?? "") || 22;
    const pad = (parseFloat(style?.paddingTop ?? "") || 0) + (parseFloat(style?.paddingBottom ?? "") || 0);
    el.style.height = "auto";
    const max = line * MAX_ROWS + pad;
    el.style.height = `${Math.min(max, el.scrollHeight)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [value]);

  // A way was chosen from a menu: what comes next is the words.
  const way = chip?.label;
  const hadWay = useRef(way);
  useEffect(() => {
    if (way === hadWay.current) return;
    hadWay.current = way;
    if (way) requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
  }, [way]);

  const submit = () => {
    const text = value.trim();
    if (empty || sending || disabled || attached.busy) return;
    const result = onSend(text);
    if (!result || typeof (result as Promise<unknown>).then !== "function") return;
    setSending(true);
    void (result as Promise<unknown>).catch(() => undefined).finally(() => setSending(false));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const chord = event.metaKey || event.ctrlKey;
    if (event.key === "ArrowUp" && !value && !chord && !event.shiftKey && !event.altKey) {
      const last = lastSent?.();
      if (!last) return;
      event.preventDefault();
      onChange(last);
      return;
    }
    if (event.key !== "Enter" || !(chord || matchesSendShortcut(shortcut, event.shiftKey))) return;
    event.preventDefault();
    submit();
  };
  const ways: MenuEntry[] = [...(files ? [attached.entry] : []), ...(menu?.entries ?? [])];
  const name = label || placeholder || tr("composer.sendMessage");

  return (
    <form
      ref={form}
      className={["lean-composer", className].filter(Boolean).join(" ")}
      aria-label={name}
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <div className="composer-card lean-composer-card">
        {attached.row}
        {chip && (
          <div className="lean-composer-chip">
            <Glyph icon={chip.icon} size="sm" />
            <span>{chip.label}</span>
            <IconButton size="lg" icon={CloseIcon} label={chip.removeLabel} onClick={() => { chip.onRemove(); field.current?.focus({ preventScroll: true }); }} />
          </div>
        )}
        <div className="lean-composer-line">
          {attached.input}
          {!menu?.entries.length || attached.busy ? attached.add : (
            <Menu label={menu.label} entries={ways} align="start">
              {(trigger) => <IconButton className="lean-composer-add" size="lg" icon={PlusIcon} label={menu.label} disabled={disabled} {...trigger} />}
            </Menu>
          )}
          <textarea
            ref={mergeRefs(field, inputRef)}
            rows={1}
            value={value}
            maxLength={maxLength}
            placeholder={placeholder ?? ""}
            aria-label={name}
            disabled={disabled}
            enterKeyHint={shortcut === "enter" ? "send" : "enter"}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={attached.onPaste}
          />
          {voice && <SlotHost slot="composer.voice" />}
          <button
            type="submit"
            className="send lean-composer-send"
            aria-label={tr("composer.sendMessage")}
            title={tr("composer.sendMessage")}
            aria-busy={sending || undefined}
            disabled={empty || sending || disabled || attached.busy}
          >
            <span className="send-plane" aria-hidden="true"><Icon.send /></span>
          </button>
        </div>
        {controls && <div className="lean-composer-controls">{controls}</div>}
      </div>
    </form>
  );
}
