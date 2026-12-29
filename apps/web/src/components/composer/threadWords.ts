// The words of a thread that keeps its own draft: what its two composers, the
// one field (LeanComposer) and the chat's look (ThreadComposer), do alike.
// The field is the chat's own, so a quote reads as a quote and a word still
// being composed is never overwritten; to the owner it is a controlled one.
// The person's own send shortcut sends; composing text never does.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefAttributes, type RefObject } from "react";
import type { WebComposerProps } from "@polyth/web-sdk";
import { useComposerDictation } from "../../composer/useComposerDictation.ts";
import { tr } from "../../i18n/index.ts";
import { useShellMode } from "../../responsiveShell.ts";
import { matchesSendShortcut } from "../../settings.ts";
import { useStore } from "../../store.ts";
import type { AdaptiveTextInputProps, TextInputHandle } from "../input/AdaptiveTextInput.tsx";
import type { LucideIcon, MenuEntry } from "../ui/index.ts";
import { useComposerFiles, type ComposerFilesOptions } from "./ComposerFiles.tsx";

export interface ComposerChip { icon: LucideIcon; label: string; removeLabel: string; onRemove(): void }

/** What the owner of such a thread gives its composer. */
export interface ThreadWordsProps extends WebComposerProps {
  /** Files that go with the message; the owner keeps the list and sends it. */
  files?: ComposerFilesOptions;
  /** The dictation package's mic. */
  voice?: boolean;
  /** Other ways for these words to go, behind the plus and after the files. */
  menu?: { label: string; entries: readonly MenuEntry[] };
  /** The way chosen for them, above the field until it is taken off or they are sent. */
  chip?: ComposerChip | null;
  /** What was sent last: the arrow up in an empty field brings it back. */
  lastSent?(): string | undefined;
}

/** `rests`: on a phone the composer is one line until it is written in. */
export function useThreadWords(
  { value, onChange, onSend, placeholder, label, maxLength, disabled, inputRef, files, chip, lastSent }: ThreadWordsProps,
  root: RefObject<HTMLElement | null>, rests = false,
) {
  const input = useRef<TextInputHandle>(null);
  const [sending, setSending] = useState(false);
  /** The word a phone keyboard still holds is in the field and not in the draft. */
  const [composing, setComposing] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const phone = useShellMode() === "phone";
  const shortcut = useStore((state) => (phone ? state.settings.mobileSendShortcut : state.settings.desktopSendShortcut));
  const text = composing ?? value;
  const hasDraft = text.trim() !== "" || !!files?.value.length;
  const attached = useComposerFiles(files, !(rests && phone && !focused && !hasDraft && !chip));
  const name = label || placeholder || tr("composer.sendMessage");

  // ---- the owner's value and the field's text ----
  /** What the owner was told the field holds, or put into it. */
  const told = useRef(value);
  const [round, setRound] = useState(0);
  const onTextChange = (next: string): void => {
    if (next === told.current) return;
    told.current = next;
    onChange(next);
    setRound((count) => count + 1);
  };
  // `round`: the owner may answer an edit with the value it already had.
  useLayoutEffect(() => {
    if (value === told.current) return;
    told.current = value;
    input.current?.replaceText(value);
  }, [value, round]);
  useLayoutEffect(() => {
    const field = input.current?.element() ?? null;
    if (typeof inputRef === "function") {
      const release = inputRef(field);
      return () => { if (typeof release === "function") release(); else inputRef(null); };
    }
    if (!inputRef) return undefined;
    inputRef.current = field;
    return () => { inputRef.current = null; };
  }, [inputRef]);

  /** What the mic hears comes at the end: the field keeps it in view. */
  const heard = useRef(false);
  useComposerDictation(root, {
    read: () => input.current?.getText() ?? value,
    write: (words) => {
      input.current?.finishComposition({ inPlace: true });
      heard.current = true;
      input.current?.replaceText(maxLength === undefined ? words : words.slice(0, maxLength));
    },
  });

  // A way was chosen from a menu: what comes next is the words.
  const way = chip?.label;
  const hadWay = useRef(way);
  useEffect(() => {
    if (way === hadWay.current) return;
    hadWay.current = way;
    if (way) requestAnimationFrame(() => input.current?.element()?.focus({ preventScroll: true }));
  }, [way]);

  const submit = (): void => {
    input.current?.finishComposition();
    const words = (input.current?.getText() ?? value).trim();
    if ((!words && !files?.value.length) || sending || disabled || attached.busy) return;
    const result = onSend(words);
    setRound((count) => count + 1);
    if (!result || typeof (result as Promise<unknown>).then !== "function") return;
    setSending(true);
    void (result as Promise<unknown>).catch(() => undefined).finally(() => setSending(false));
  };
  const onKeyIntercept = (event: KeyboardEvent<HTMLTextAreaElement>, isComposing: boolean): boolean => {
    if (isComposing) return false;
    const chord = event.metaKey || event.ctrlKey;
    const empty = !input.current?.getText() && !chord && !event.shiftKey && !event.altKey;
    if (empty && event.key === "ArrowUp") {
      const last = lastSent?.();
      if (last) onChange(last);
      return !!last;
    }
    // The chosen way is left as a mode of the chat is.
    if (empty && chip && (event.key === "Backspace" || event.key === "Escape")) {
      event.stopPropagation();
      chip.onRemove();
      return true;
    }
    if (event.key !== "Enter" || !(chord || matchesSendShortcut(shortcut, event.shiftKey))) return false;
    submit();
    return true;
  };

  const field: AdaptiveTextInputProps & RefAttributes<TextInputHandle> = {
    ref: input, initialText: value, ariaLabel: name, placeholder: placeholder ?? "", quoteMirror: true,
    enterKeyHint: shortcut === "enter" ? "send" : "enter",
    ...(disabled !== undefined ? { disabled } : {}), ...(maxLength !== undefined ? { maxLength } : {}),
    onTextChange, onComposingText: setComposing, onKeyIntercept, onPaste: attached.onPaste,
    onFocusChange: (on) => { if (on) setFocused(true); },
  };
  return {
    /** Props of the field itself; the look adds its class and rows. */
    field,
    input, heard, name, phone, shortcut, text, hasDraft, attached, submit,
    /** The field was gone into and not left since (`useComposerDisengage`). */
    focused, setFocused,
    sending,
    /** Nothing can go out now. */
    blocked: !hasDraft || sending || !!disabled || attached.busy,
  };
}
