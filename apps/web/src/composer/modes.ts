// Pure decisions behind composer modes (web-sdk `ComposerMode`): trigger
// detection and the leave gestures. Composer.tsx owns state and rendering.
import { composerMode, fencedSpans } from "./language.ts";

interface ModeTriggerSource {
  id: string;
  trigger?: string;
}

/** A trigger found in the draft: the mode, and the draft and caret once the
 *  trigger word is gone. */
export interface ModeTriggerEdit {
  modeId: string;
  text: string;
  caret: number;
}

const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);

/** The trigger word that ends at `end`: a word of its own (the draft's start
 *  or whitespace before it), outside a ``` fence and outside a shell draft. */
function triggerEndingAt(
  text: string,
  end: number,
  modes: readonly ModeTriggerSource[],
): { modeId: string; from: number } | null {
  if (composerMode(text) === "shell") return null;
  for (const mode of modes) {
    const trigger = mode.trigger;
    if (!trigger || /\s/.test(trigger)) continue;
    const from = end - trigger.length;
    if (from < 0 || (from > 0 && !isSpace(text[from - 1]))) continue;
    if (text.slice(from, end).toLowerCase() !== trigger.toLowerCase()) continue;
    if (fencedSpans(text).some((span) => from >= span.from && from < span.to)) continue;
    return { modeId: mode.id, from };
  }
  return null;
}

/** The person just finished a trigger as a word of its own anywhere in the
 *  draft, after text they had already written too: the edit inserted text
 *  that ends at the caret with whitespace, right after the trigger. The
 *  trigger and that whitespace go; the rest of the draft stays. */
export function typedModeTrigger(
  previous: string,
  text: string,
  caret: number,
  modes: readonly ModeTriggerSource[],
): ModeTriggerEdit | null {
  const inserted = text.length - previous.length;
  if (inserted <= 0 || caret < inserted || caret > text.length) return null;
  const start = caret - inserted;
  if (text.slice(0, start) !== previous.slice(0, start) || text.slice(caret) !== previous.slice(start)) return null;
  if (!isSpace(text[caret - 1])) return null;
  const hit = triggerEndingAt(text, caret - 1, modes);
  if (!hit) return null;
  return { modeId: hit.modeId, text: text.slice(0, hit.from) + text.slice(caret), caret: hit.from };
}

/** Send with a trigger as the word at the caret, or as the draft's last word,
 *  enters the mode instead of sending: the trigger and one whitespace beside
 *  it go and the rest stays as the mode's draft. */
export function sendModeTrigger(
  text: string,
  caret: number,
  modes: readonly ModeTriggerSource[],
): ModeTriggerEdit | null {
  const ends = [caret, text.trimEnd().length];
  for (const end of ends) {
    if (end < 0 || end > text.length || (end < text.length && !isSpace(text[end]))) continue;
    const hit = triggerEndingAt(text, end, modes);
    if (!hit) continue;
    let from = hit.from;
    let to = end;
    if (from > 0 && isSpace(text[from - 1])) from -= 1;
    else if (isSpace(text[to])) to += 1;
    return { modeId: hit.modeId, text: text.slice(0, from) + text.slice(to), caret: from };
  }
  return null;
}

const SLASH_MODE_TRIGGER = /^\/([A-Za-z0-9_-]+)$/;

/** The name a trigger lists under in the `/` command menu, or null when it is
 *  not a slash word. */
export function slashModeName(trigger: string | undefined): string | null {
  return trigger ? SLASH_MODE_TRIGGER.exec(trigger)?.[1] ?? null : null;
}

/** The mode a draft enters when it starts with a mode's trigger followed by
 *  whitespace ("/btw " → btw), and the draft with the trigger removed. A bare
 *  trigger (still being typed, or a slash command that shares its prefix)
 *  never enters. Matching ignores case so a keyboard's auto-capital still
 *  counts. */
export function detectModeTrigger(
  text: string,
  modes: readonly ModeTriggerSource[],
): { modeId: string; rest: string } | null {
  for (const mode of modes) {
    const trigger = mode.trigger;
    if (!trigger || /\s/.test(trigger)) continue;
    if (text.length <= trigger.length) continue;
    if (text.slice(0, trigger.length).toLowerCase() !== trigger.toLowerCase()) continue;
    if (!/\s/.test(text[trigger.length]!)) continue;
    return { modeId: mode.id, rest: text.slice(trigger.length + 1) };
  }
  return null;
}

interface ModeLeaveKeyInput {
  key: string;
  text: string;
  selectionStart: number;
  selectionEnd: number;
  composing: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

/** Esc in an empty draft, or Backspace at the start of an empty draft, leaves
 *  the mode. Anything typed keeps it: those keys edit the draft instead. */
export function isModeLeaveKey(input: ModeLeaveKeyInput): boolean {
  if (input.composing || input.altKey || input.ctrlKey || input.metaKey) return false;
  if (input.text !== "") return false;
  if (input.key === "Escape") return !input.shiftKey;
  if (input.key === "Backspace") return input.selectionStart === 0 && input.selectionEnd === 0;
  return false;
}

/** Labels and placeholders may be functions so a locale switch stays live. */
export function modeText(value: string | (() => string) | undefined): string {
  if (typeof value === "function") {
    try { return value(); } catch { return ""; }
  }
  return value ?? "";
}
