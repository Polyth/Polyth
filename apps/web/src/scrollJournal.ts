// TEMPORARY device diagnostic (2026-12-06), the transcript half of
// viewportProbe.ts: "the chat jumped while I was scrolling" on a phone, which
// no engine here reproduces. A short ring of what moved the transcript, kept
// from boot so the three-finger overlay can show the seconds BEFORE the tap:
//   - the Timeline names its own decisions (history landing above the window,
//     a reveal, a restored reading position, a touch coming to rest, layout
//     that moved under a finger);
//   - viewportProbe.ts adds what it measured on the scroller itself (a row
//     whose layout offset changed, a scroll that leapt in one step).
// A few short strings per gesture; nothing is read from the DOM here. Remove
// together with viewportProbe.ts.

const MAX_NOTES = 12;

export interface ScrollNote {
  at: number;
  text: string;
}

const notes: ScrollNote[] = [];

export function noteScroll(text: string): void {
  notes.push({ at: Date.now(), text });
  if (notes.length > MAX_NOTES) notes.shift();
}

export function scrollNotes(): readonly ScrollNote[] {
  return notes;
}

/** Signed whole pixels: `+1840`, `-12`, `0`. */
export function signedPx(value: number): string {
  const rounded = Math.round(value);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}
