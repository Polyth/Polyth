// IME-safe uncontrolled text input. Public props deliberately omit
// `value`/`defaultValue` bindings per keystroke: the DOM owns live text, React
// observes committed edits, and programmatic changes flow through the handle.
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type ClipboardEvent,
  type MouseEvent,
} from "react";
import {
  admitCommand,
  beginComposition,
  commitEdit,
  createGate,
  endComposition,
  insertAt,
  isCompositionKey,
  replaceAll,
  type EditorCommand,
  type TextSelection,
} from "./editorCore.ts";
import { createGhostCompletion, type GhostCompletion } from "./ghostCompletion.ts";
import { createQuoteMirror, type MirrorSpan, type QuoteMirror } from "./quoteMirror.ts";

export interface TextInputHandle {
  /** Replace all text. Deferred while an IME composition is active.
   *  `silent` skips onTextChange so programmatic history recall is not a user edit. */
  replaceText(text: string, selection?: TextSelection, opts?: { silent?: boolean }): void;
  /** Insert at the caret (or over the selection). Deferred while composing. */
  insertText(text: string): void;
  /** Move the caret without editing the text (stepping over a mention). */
  select(start: number, end?: number): void;
  focus(): void;
  getText(): string;
  getSelection(): { start: number; end: number };
  isComposing(): boolean;
  /** Commit an active IME composition now (a Send tap while a phone keyboard
   *  still holds the last word). No-op when nothing is being composed.
   *  `inPlace` closes it without moving focus, for a write that does not come
   *  from a tap (live dictation): outside a tap a blur may take the phone
   *  keyboard away, and the script write that follows cancels the platform's
   *  composition anyway. */
  finishComposition(opts?: { inPlace?: boolean }): void;
  /** Have the platform redraw the caret where the text now is, after the
   *  layout around the focused field changed without a selection change.
   *  iOS draws the caret above the page and does not measure it again when
   *  layout moves the field, so a row that opened beside the field left the
   *  caret over that row until the next tap or keystroke. The field runs an
   *  empty animation, whose end makes WebKit measure the caret again. No-op on
   *  other engines, unfocused, or while composing. */
  refreshCaret(): void;
  /** Draw the field's decorations again for the text it holds: the host's
   *  `mentionSpans` answer changed without an edit. */
  redraw(): void;
  /** Draw `suffix` after the text as a suggested continuation (needs the
   *  `ghost` prop), or clear it with `null`. Returns what was drawn: the words
   *  that fit without growing the field, "" when none do, when the caret is
   *  not at the end of a focused field, or during a composition. */
  showGhost(suffix: string | null): string;
  element(): HTMLTextAreaElement | null;
}

// iOS WebKit (Safari and the app's WebView) is the engine that supports
// -webkit-touch-callout, and the one whose caret is drawn outside the page.
let caretOutsidePage: boolean | null = null;
function caretDrawnOutsidePage(): boolean {
  caretOutsidePage ??= typeof CSS !== "undefined" && typeof CSS.supports === "function"
    && CSS.supports("-webkit-touch-callout", "none");
  return caretOutsidePage;
}

interface AdaptiveTextInputProps {
  initialText?: string;
  placeholder?: string;
  rows?: number;
  className?: string;
  disabled?: boolean;
  ariaLabel?: string;
  /** Stable DOM hook for the shared composer focus command. */
  "data-composer-input"?: "";
  /** Optional combobox relationship: the host sets these
   *  only while a discovery token drives an autocomplete popup. The textarea
   *  stays uncontrolled and IME admission is untouched. */
  role?: string;
  ariaAutocomplete?: "list" | "none" | "inline" | "both";
  ariaExpanded?: boolean;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  /** Fires on committed edits only — never mid-composition. `source` is
   *  "program" for a replaceText/insertText call (a send clearing the field, a
   *  recalled prompt) and "user" for typing, cut, delete and paste. */
  onTextChange?: (text: string, source?: "user" | "program") => void;
  /** Live text while an IME composition is open, then `null` once it ends.
   *  Phone keyboards compose whole words, so the committed text can be empty
   *  while the field visibly holds one; use this for display state such as
   *  whether Send is enabled, never for edits. */
  onComposingText?: (text: string | null) => void;
  /** Raw keydown with a composition flag; return true to consume the event. */
  onKeyIntercept?: (e: KeyboardEvent<HTMLTextAreaElement>, composing: boolean) => boolean;
  /** Fires after native ArrowUp/Down when the caret did not move. */
  onUnmovedArrow?: (key: "ArrowUp" | "ArrowDown") => void;
  onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onFocusChange?: (focused: boolean) => void;
  /** Draw Markdown quote lines the way the transcript does (bar, fill, dim
   *  ink, no `>` marks) through a text layer under the field. Presentation
   *  only: the text is unchanged. */
  quoteMirror?: boolean;
  /** Ranges of the text to draw as a mention (the pill a linked `@Title` is in
   *  the transcript), through the same layer: needs `quoteMirror`. Asked on
   *  every edit, so it must be cheap; call `redraw()` when its answer changes
   *  under an unchanged text. Presentation only. */
  mentionSpans?: (text: string) => readonly MirrorSpan[];
  /** Allow `showGhost`: a suggested continuation drawn after the text in the
   *  placeholder's ink (ghostCompletion.ts). Tab, ArrowRight or a tap on it
   *  inserts all of it, Ctrl/Alt+ArrowRight its first word, Esc dismisses it;
   *  any other edit or caret move clears it. Nothing enters the text before
   *  that. */
  ghost?: boolean;
  /** The person dismissed the drawn suggestion with Esc. */
  onGhostDismiss?: () => void;
}

const AdaptiveTextInput = forwardRef<TextInputHandle, AdaptiveTextInputProps>(function AdaptiveTextInput(
  {
    initialText = "", placeholder, rows = 3, className, disabled, ariaLabel,
    "data-composer-input": dataComposerInput,
    role, ariaAutocomplete, ariaExpanded, ariaControls, ariaActiveDescendant,
    onTextChange, onComposingText, onKeyIntercept, onUnmovedArrow, onPaste, onFocusChange,
    quoteMirror = false, mentionSpans, ghost = false, onGhostDismiss,
  },
  ref,
) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const mirror = useRef<QuoteMirror | null>(null);
  // Every path that changes the field's value redraws the quote layer.
  const syncMirror = () => mirror.current?.sync();
  const ghostLayerRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<GhostCompletion | null>(null);
  // The mount-time text only. A host that passes its live draft here would
  // otherwise have React rewrite `defaultValue` (the textarea's child text)
  // on every keystroke: an O(draft) DOM mutation that also re-runs `:has()`
  // invalidation up the whole shell.
  const [mountText] = useState(initialText);
  const gate = useRef(createGate());
  const committed = useRef(initialText);
  const arrowGen = useRef(0);
  const historyTick = useRef(0);
  // A blur/focus round trip that only commits the IME is not a focus change.
  const refocusing = useRef(false);
  // The imperative handle is built once; it must still reach current callbacks.
  const latest = useRef({ onTextChange, onComposingText, mentionSpans });
  latest.current = { onTextChange, onComposingText, mentionSpans };

  const applyCommand = (cmd: EditorCommand) => {
    const el = taRef.current;
    if (!el) return;
    if (cmd.kind === "replace") {
      const r = replaceAll(cmd.text, cmd.selection);
      el.value = r.value;
      el.setSelectionRange(r.caret, r.selEnd);
      // An unfocused field keeps its old scroll: a caret placed at the start
      // must also bring the first line into view.
      if (cmd.selection && r.caret === 0) el.scrollTop = 0;
      if (cmd.silent) historyTick.current++;
      else arrowGen.current++;
    } else {
      const r = insertAt(el.value, cmd.text, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length);
      el.value = r.value;
      el.setSelectionRange(r.caret, r.caret);
    }
    committed.current = el.value;
    syncMirror();
    ghostRef.current?.sync();
    if (cmd.kind !== "replace" || !cmd.silent) onTextChange?.(el.value, "program");
  };

  const runOrDefer = (cmd: EditorCommand) => {
    if (admitCommand(gate.current, cmd) === "apply") applyCommand(cmd);
  };

  // Close the composition gate and commit what the field holds. Runs on
  // compositionend, and also when the browser dropped a composition without
  // one: Chromium cancels it silently when script writes `value`, and some
  // phone keyboards lose it. A gate left open would ignore every later input,
  // leaving Send disabled until another composition happened to end.
  const closeComposition = () => {
    const el = taRef.current;
    el?.classList.remove("is-composing");
    commitEdit(gate.current);
    const deferred = endComposition(gate.current);
    latest.current.onComposingText?.(null);
    if (el) {
      committed.current = el.value;
      syncMirror();
      latest.current.onTextChange?.(el.value, "user");
    }
    for (const cmd of deferred) applyCommand(cmd);
  };

  useImperativeHandle(ref, () => ({
    replaceText(text, selection, opts) {
      runOrDefer({
        kind: "replace",
        text,
        ...(selection ? { selection } : {}),
        generation: gate.current.generation,
        ...(opts?.silent ? { silent: true } : {}),
      });
    },
    insertText(text) {
      runOrDefer({ kind: "insert", text, generation: gate.current.generation });
    },
    select(start, end) {
      const el = taRef.current;
      if (!el) return;
      const at = Math.max(0, Math.min(start, el.value.length));
      const head = Math.max(at, Math.min(end ?? at, el.value.length));
      el.setSelectionRange(at, head);
      ghostRef.current?.sync();
    },
    focus() {
      taRef.current?.focus();
    },
    getText() {
      return taRef.current?.value ?? committed.current;
    },
    getSelection() {
      const el = taRef.current;
      return { start: el?.selectionStart ?? 0, end: el?.selectionEnd ?? 0 };
    },
    isComposing() {
      return gate.current.composing;
    },
    finishComposition(opts) {
      if (!gate.current.composing) return;
      if (opts?.inPlace) {
        closeComposition();
        return;
      }
      const el = taRef.current;
      // Moving focus is the portable way to make the platform IME commit:
      // browsers end the composition (compositionend) before blur, and the
      // keyboard learns the word is final. Refocusing in the same task keeps
      // the caret and, inside a tap, the phone keyboard.
      if (el && el.ownerDocument.activeElement === el) {
        refocusing.current = true;
        try {
          el.blur();
          el.focus({ preventScroll: true });
        } finally {
          refocusing.current = false;
        }
      }
      if (gate.current.composing) closeComposition();
    },
    refreshCaret() {
      const el = taRef.current;
      if (!el || el.ownerDocument.activeElement !== el || gate.current.composing || !caretDrawnOutsidePage()) return;
      if (typeof el.animate !== "function") return;
      // iOS WebKit measures the caret again when an animation ends on an
      // element that holds the selection (WebPage::animationDidFinishForElement
      // in WebPageIOS.mm). Stepping the selection away and back did not move
      // it on a phone. This animation has no keyframes: it ends a frame later
      // and changes no style, layer, text or selection.
      el.animate([], { duration: 1 });
    },
    redraw() {
      syncMirror();
    },
    showGhost(suffix) {
      const g = ghostRef.current;
      if (!g) return "";
      if (suffix === null || gate.current.composing) {
        g.clear();
        return "";
      }
      return g.offer(suffix);
    },
    element() {
      return taRef.current;
    },
  }), []);

  // Uncontrolled: seed the DOM once on mount. Session switches use the handle.
  useLayoutEffect(() => {
    const el = taRef.current;
    if (el && el.value !== initialText) el.value = initialText;
    // intentionally mount-only: rerenders must never clobber live text
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const el = taRef.current;
    const layer = layerRef.current;
    if (!quoteMirror || !el || !layer) return;
    // Read through the ref: a new callback identity never rebuilds the layer.
    const m = createQuoteMirror(el, layer, (value) => latest.current.mentionSpans?.(value) ?? []);
    mirror.current = m;
    m.sync();
    return () => {
      m.destroy();
      mirror.current = null;
    };
  }, [quoteMirror]);

  useLayoutEffect(() => {
    const el = taRef.current;
    const layer = ghostLayerRef.current;
    if (!ghost || !el || !layer) return;
    const g = createGhostCompletion(el, layer);
    ghostRef.current = g;
    return () => {
      g.destroy();
      ghostRef.current = null;
    };
  }, [ghost]);

  // The platform can change the field without an `input` event (dictation and
  // some phone keyboards have). The host would go on holding the old text and
  // keep Send disabled over a visible draft, so the next sign of life in the
  // field (a caret move, a lifted key, focus) commits what it holds. A no-op
  // whenever the last edit was observed, and never during a composition.
  const reconcile = () => {
    const el = taRef.current;
    if (!el || gate.current.composing || el.value === committed.current) return;
    commitEdit(gate.current);
    committed.current = el.value;
    syncMirror();
    latest.current.onTextChange?.(el.value, "user");
  };
  useEffect(() => {
    const doc = taRef.current?.ownerDocument;
    if (!doc) return;
    const onSelectionChange = () => {
      if (doc.activeElement !== taRef.current) return;
      reconcile();
      // A caret that left the end of the text has nothing drawn after it.
      ghostRef.current?.sync();
    };
    doc.addEventListener("selectionchange", onSelectionChange);
    return () => doc.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  // A field removed mid-composition must not leave its live text behind.
  useEffect(() => () => {
    if (gate.current.composing) latest.current.onComposingText?.(null);
  }, []);

  const onInput = (e: FormEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    // The composing word is in the field's value too; the layer shows it live.
    syncMirror();
    // Typing through the suggestion keeps what is still ahead of the text.
    if (gate.current.composing) ghostRef.current?.clear();
    else ghostRef.current?.sync();
    if (gate.current.composing) {
      const native = e.nativeEvent as Partial<InputEvent>;
      // An input that is not part of any composition proves the composition
      // ended without compositionend; commit instead of ignoring it forever.
      if (native.isComposing === false && !native.inputType?.includes("Composition")) {
        closeComposition();
        return;
      }
      onComposingText?.(el.value); // committed on compositionend
      return;
    }
    commitEdit(gate.current);
    committed.current = el.value;
    onTextChange?.(el.value, "user");
  };

  const onCompositionStart = (_e: CompositionEvent<HTMLTextAreaElement>) => {
    beginComposition(gate.current);
    ghostRef.current?.clear();
    taRef.current?.classList.add("is-composing");
  };

  const onCompositionEnd = (_e: CompositionEvent<HTMLTextAreaElement>) => {
    closeComposition();
  };

  // Browsers commit a composition before blur; one still open here was lost.
  const onBlur = () => {
    ghostRef.current?.clear();
    if (gate.current.composing) closeComposition();
    if (!refocusing.current) onFocusChange?.(false);
  };

  // Insert a piece of the drawn suggestion; what is left of it stays drawn.
  const acceptGhost = (piece: string) => {
    runOrDefer({ kind: "insert", text: piece, generation: gate.current.generation });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = isCompositionKey(
      { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode },
      gate.current.composing,
    );
    // A drawn suggestion owns its keys: it shows only at the end of the text
    // with no popup open, where Tab and ArrowRight would otherwise do nothing
    // to the draft.
    const g = ghostRef.current;
    if (g && !composing && g.text() && !e.shiftKey && !e.metaKey) {
      const plain = !e.altKey && !e.ctrlKey;
      const take = (e.key === "Tab" || e.key === "ArrowRight") && plain ? g.text()
        : e.key === "ArrowRight" && e.altKey !== e.ctrlKey ? g.word()
        : "";
      if (take) {
        e.preventDefault();
        acceptGhost(take);
        return;
      }
      if (e.key === "Escape" && plain) {
        e.preventDefault();
        g.clear();
        onGhostDismiss?.();
        return;
      }
    }
    if (onKeyIntercept?.(e, composing)) {
      e.preventDefault();
      return;
    }
    if (
      onUnmovedArrow
      && (e.key === "ArrowUp" || e.key === "ArrowDown")
      && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
      && !composing
    ) {
      const ta = taRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const key = e.key;
      const gen = arrowGen.current;
      const tick = historyTick.current;
      // Chrome applies the textarea caret default action after the keydown
      // microtask checkpoint. Wait a macrotask so native wrap movement is
      // visible before we decide whether history may run. Silent history
      // replacement changes the caret; stacked key-repeat timeouts must still
      // step. Non-silent session switches bump arrowGen so stale timeouts die.
      setTimeout(() => {
        if (taRef.current !== ta) return;
        if (arrowGen.current !== gen) return;
        const unmoved = ta.selectionStart === start && ta.selectionEnd === end;
        if (unmoved || historyTick.current !== tick) onUnmovedArrow(key);
      }, 0);
    }
  };

  const field = (
    <textarea
      ref={taRef}
      className={className}
      rows={rows}
      placeholder={placeholder}
      disabled={disabled}
      aria-label={ariaLabel}
      data-composer-input={dataComposerInput}
      {...(role ? { role } : {})}
      {...(ariaAutocomplete ? { "aria-autocomplete": ariaAutocomplete } : {})}
      {...(ariaExpanded !== undefined ? { "aria-expanded": ariaExpanded } : {})}
      {...(ariaControls ? { "aria-controls": ariaControls } : {})}
      {...(ariaActiveDescendant ? { "aria-activedescendant": ariaActiveDescendant } : {})}
      defaultValue={mountText}
      onInput={onInput}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      onKeyDown={onKeyDown}
      onKeyUp={reconcile}
      onPaste={onPaste}
      {...(ghost ? {
        // A tap or click on the suggestion takes it (a phone has no Tab).
        onClick: (e: MouseEvent<HTMLTextAreaElement>) => {
          const g = ghostRef.current;
          if (g?.text() && !gate.current.composing && g.hit(e.clientX, e.clientY)) acceptGhost(g.text());
        },
      } : {})}
      onFocus={() => {
        reconcile();
        if (!refocusing.current) onFocusChange?.(true);
      }}
      onBlur={onBlur}
    />
  );
  if (!quoteMirror && !ghost) return field;
  // The layer comes first: both are positioned without a z-index, so the
  // field paints over it in DOM order and stacks nothing above its siblings.
  return (
    <>
      {quoteMirror && <div ref={layerRef} className="quote-mirror" aria-hidden="true" hidden />}
      {ghost && <div ref={ghostLayerRef} className="quote-mirror composer-ghost" aria-hidden="true" hidden />}
      {field}
    </>
  );
});

export default AdaptiveTextInput;
