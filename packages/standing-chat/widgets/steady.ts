// Written words reach the browser in lumps, a few times a second. They are
// shown at an even pace instead, word by word, never further behind than one
// lump takes to arrive.
import { useEffect, useRef, useState } from "react";

/** The shown part catches up with the written one in about this long. */
const BEHIND_MS = 450;
const FRAME_MS = 32;
/** A lump this long when first seen was there before the reader came: it is not acted out. */
const FIRST_LUMP = 400;

/** How much to show next: at least one more word, whole words only while more may come. */
export function nextLength(text: string, shown: number, elapsed: number, writing: boolean): number {
  const behind = text.length - shown;
  if (behind <= 0) return text.length;
  const target = shown + Math.max(1, Math.ceil(behind * Math.min(1, elapsed / BEHIND_MS)));
  const gap = text.slice(target).search(/\s/);
  if (gap >= 0) return target + gap;
  // The last word may still grow; it is shown when it is whole or nothing more comes.
  return writing ? shown + Math.max(0, text.slice(shown).search(/\s\S*$/)) : text.length;
}

export function useSteadyText(text: string, writing: boolean, still: boolean): { text: string; done: boolean } {
  const [shown, setShown] = useState(() => (writing && !still && text.length < FIRST_LUMP ? 0 : text.length));
  const latest = useRef({ text, writing });
  latest.current = { text, writing };
  const running = !still && (writing || shown < text.length);
  useEffect(() => {
    if (!running) return;
    let last = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      if (now - last >= FRAME_MS) {
        const elapsed = now - last;
        last = now;
        setShown((length) => nextLength(latest.current.text, Math.min(length, latest.current.text.length), elapsed, latest.current.writing));
      }
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [running]);
  // Words that were rewritten shorter are shown as they are now.
  const length = still ? text.length : Math.min(shown, text.length);
  return { text: length === text.length ? text : text.slice(0, length), done: !writing && length === text.length };
}
