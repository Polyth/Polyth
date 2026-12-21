// Quote mirror: a draft's Markdown quotes read in the composer the way they
// read in the transcript (an accent bar, a quiet fill, dim ink, no `>` marks),
// while the field stays a plain IME-safe textarea that owns every character.
// The same layer draws the draft's mentions (a linked `@Title`) as the pill
// the transcript shows for them.
//
// A text layer under the field repeats its text line by line with identical
// metrics; the field's own glyphs turn transparent (`-webkit-text-fill-color`,
// so the caret keeps the ink colour) only while the draft holds a quote or a
// mention. The draft string, sending and history never change: this is
// presentation only. A mention is ink and a fill behind unchanged glyphs: no
// padding, weight or icon, or the layer would stop matching the field.
//
// The field's line boxes are fixed, so the band cannot get the transcript's
// vertical padding from extra space. Instead it reaches into a blank line next
// to the quote (a quote reply is followed by one): that line reads as the
// band's padding plus the gap before the reply. Not while the caret stands on
// that line: it is where the next words go, and the band would cover the caret.

import { quoteLineMask } from "../../markdown/parse.ts";

/** One textarea line as the mirror draws it. `marker` is the leading `>`
 *  run (kept as transparent text so every later glyph stays aligned). */
interface MirrorLine {
  text: string;
  marker: string;
  /** Position inside a run of quote lines, for the band's rounded ends. */
  edge?: "first" | "last" | "only" | "middle";
  /** The band may reach into the blank line (or the field's padding) above
   *  or below this run end. */
  reach?: "start" | "end" | "both";
  /** Mentions inside `text`, as `[from, to)` of it, in order. */
  marks?: Array<{ from: number; to: number; folder?: boolean; file?: boolean; project?: boolean }>;
}

/** A range of the whole draft the layer draws as a mention. */
export interface MirrorSpan {
  start: number;
  end: number;
  /** A folder named by its path (`@Name`): the `@` is drawn as a folder. */
  folder?: boolean;
  /** A file named by its path (`@name.ext`): the `@` is drawn as a file. */
  file?: boolean;
  /** A project dropped from the navigator: the `@` is drawn as a project. */
  project?: boolean;
}

const QUOTE_MARKER_RE = /^[ \t]*>(?:[ \t]?>)*[ \t]?/;
const HAS_QUOTE_RE = /(?:^|\n)[ \t]*>/;

/** Whether any line of the draft renders as a Markdown quote. The regex
 *  keeps ordinary keystrokes in quote-free drafts cheap. */
export function hasQuote(text: string): boolean {
  return HAS_QUOTE_RE.test(text) && quoteLineMask(text).includes(true);
}

const QUOTE_START_RE = /^[ \t]*>/;

/** The line a caret at `caret` stands on when that line is blank and a line
 *  beside it opens with `>`, which is the only case where a band could reach
 *  into it; -1 otherwise. Cheap enough for every caret move: it reads the
 *  caret's line and its two neighbours, and counts lines only on a match. */
export function caretReachLine(text: string, caret: number): number {
  if (caret < 0 || caret > text.length) return -1;
  const from = caret === 0 ? 0 : text.lastIndexOf("\n", caret - 1) + 1;
  const end = text.indexOf("\n", caret);
  const to = end < 0 ? text.length : end;
  if (text.slice(from, to).trim()) return -1;
  const above = from > 0 && QUOTE_START_RE.test(text.slice(from === 1 ? 0 : text.lastIndexOf("\n", from - 2) + 1, from - 1));
  const below = end >= 0 && QUOTE_START_RE.test(text.slice(end + 1));
  if (!above && !below) return -1;
  let line = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < from; i = text.indexOf("\n", i + 1)) line += 1;
  return line;
}

/** Split a draft into mirror lines. Quote lines are exactly the ones the
 *  transcript renders as a quote (`quoteLineMask`): a `>` inside a code fence
 *  or a math block stays plain text. `spans` (sorted, never across a line
 *  break) come back as each line's `marks`. `caretLine` is the blank line the
 *  caret stands on (`caretReachLine`): no band reaches into it. */
export function mirrorLines(text: string, spans: readonly MirrorSpan[] = [], caretLine = -1): MirrorLine[] {
  const raw = text.split("\n");
  const mask = quoteLineMask(text);
  let offset = 0;
  let next = 0;
  const lines: MirrorLine[] = raw.map((line, i) => {
    const m = mask[i] ? QUOTE_MARKER_RE.exec(line) : null;
    const out: MirrorLine = m ? { text: line.slice(m[0].length), marker: m[0] } : { text: line, marker: "" };
    const textStart = offset + out.marker.length;
    const lineEnd = offset + line.length;
    while (next < spans.length && spans[next]!.start < lineEnd) {
      const span = spans[next]!;
      next += 1;
      // A span that is empty, reaches into the quote marks or leaves the line
      // is not drawn: the text still shows, unmarked.
      if (span.end <= span.start || span.start < textStart || span.end > lineEnd) continue;
      (out.marks ??= []).push({ from: span.start - textStart, to: span.end - textStart, ...(span.folder ? { folder: true } : {}), ...(span.file ? { file: true } : {}), ...(span.project ? { project: true } : {}) });
    }
    offset = lineEnd + 1;
    return out;
  });
  const blank = (i: number) => i < 0 || i >= lines.length
    || (i !== caretLine && !lines[i]!.marker && !lines[i]!.text.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.marker) continue;
    const prev = i > 0 && lines[i - 1]!.marker !== "";
    const next = i + 1 < lines.length && lines[i + 1]!.marker !== "";
    line.edge = prev ? (next ? "middle" : "last") : (next ? "first" : "only");
    const up = !prev && blank(i - 1);
    const down = !next && blank(i + 1);
    if (up || down) line.reach = up && down ? "both" : up ? "start" : "end";
  }
  return lines;
}

/** Text metrics the layer copies so it wraps exactly like the field. */
const COPIED = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontKerning",
  "fontFeatureSettings", "fontVariationSettings", "fontVariantLigatures", "fontOpticalSizing",
  "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textIndent", "textAlign",
  "tabSize", "direction", "whiteSpace", "overflowWrap", "wordBreak", "hyphens",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "color",
] as const;

/** Give `layer` the field's text metrics, size, place and scroll offset, so
 *  the same text wraps on the same lines in both. */
export function placeMirrorLayer(field: HTMLTextAreaElement, layer: HTMLElement): void {
  const cs = field.ownerDocument.defaultView?.getComputedStyle(field);
  if (!cs) return;
  for (const key of COPIED) layer.style[key] = cs[key];
  layer.style.width = `${field.clientWidth}px`;
  layer.style.height = `${field.clientHeight}px`;
  // Place by measured rects rather than offsetTop: the field's offsetParent
  // is not always the layer's containing block (a `display: contents`
  // wrapper, a transformed ancestor on the phone rail).
  const f = field.getBoundingClientRect();
  const l = layer.getBoundingClientRect();
  const left = (parseFloat(layer.style.left) || 0) + (f.left + field.clientLeft - l.left);
  const top = (parseFloat(layer.style.top) || 0) + (f.top + field.clientTop - l.top);
  layer.style.left = `${Math.round(left * 100) / 100}px`;
  layer.style.top = `${Math.round(top * 100) / 100}px`;
  layer.scrollTop = field.scrollTop;
  layer.scrollLeft = field.scrollLeft;
}

export interface QuoteMirror {
  /** Redraw after the field's value changed; cheap when nothing changed. */
  sync(): void;
  destroy(): void;
}

export const QUOTE_MIRROR_ATTR = "data-quote-mirror";

export function createQuoteMirror(
  field: HTMLTextAreaElement,
  layer: HTMLElement,
  /** The draft's mentions, asked on every sync. */
  spansOf?: (value: string) => readonly MirrorSpan[],
): QuoteMirror {
  let shownValue: string | null = null;
  let active = false;
  const doc = field.ownerDocument;

  const placeLayer = () => placeMirrorLayer(field, layer);

  const followScroll = () => {
    layer.scrollTop = field.scrollTop;
    layer.scrollLeft = field.scrollLeft;
  };

  /** The blank line beside a quote that a drawn caret stands on, or -1. A
   *  selection draws no caret, nor does a field without focus. */
  const caretLine = (focused: boolean) => {
    const { selectionStart: start, selectionEnd: end } = field;
    return focused && start === end ? caretReachLine(field.value, start) : -1;
  };
  let shownCaret = -1;

  const draw = (value: string, spans: readonly MirrorSpan[], caret: number) => {
    const frag = doc.createDocumentFragment();
    for (const line of mirrorLines(value, spans, caret)) {
      const row = doc.createElement("div");
      row.className = line.marker ? "quote-mirror-line quote-mirror-quote" : "quote-mirror-line";
      if (line.edge) row.dataset.edge = line.edge;
      if (line.reach) row.dataset.reach = line.reach;
      if (line.marker) {
        const mark = doc.createElement("span");
        mark.className = "quote-mirror-mark";
        mark.textContent = line.marker;
        row.append(mark);
      }
      let at = 0;
      for (const mark of line.marks ?? []) {
        if (mark.from > at) row.append(line.text.slice(at, mark.from));
        const mention = doc.createElement("span");
        const glyphKind = mark.file ? "file" : mark.folder ? "folder" : mark.project ? "project" : null;
        mention.className = glyphKind ? `quote-mirror-mention quote-mirror-${glyphKind}` : "quote-mirror-mention";
        const label = line.text.slice(mark.from, mark.to);
        if (glyphKind) {
          // The `@` keeps its own width, so the field's text and caret line
          // up with the drawing; only its ink becomes a folder, file or project.
          const glyph = doc.createElement("span");
          glyph.className = `quote-mirror-${glyphKind}-glyph`;
          glyph.textContent = label.slice(0, 1);
          mention.append(glyph, label.slice(1));
        } else mention.textContent = label;
        row.append(mention);
        at = mark.to;
      }
      // An empty line still takes one line box, as it does in the field.
      row.append(at === 0 ? line.text || "​" : line.text.slice(at));
      frag.append(row);
    }
    layer.replaceChildren(frag);
  };

  const show = (on: boolean) => {
    if (on === active) return;
    active = on;
    layer.hidden = !on;
    if (on) field.setAttribute(QUOTE_MIRROR_ATTR, "");
    else {
      field.removeAttribute(QUOTE_MIRROR_ATTR);
      layer.replaceChildren();
      shownValue = null;
      shownCaret = -1;
    }
  };

  const sync = (focused = doc.activeElement === field) => {
    const value = field.value;
    const spans = spansOf?.(value) ?? [];
    if (spans.length === 0 && !hasQuote(value)) {
      show(false);
      return;
    }
    show(true);
    // The same text can gain or lose a mention (a link confirmed a moment
    // after the paste), and the caret can step onto a blank line beside a
    // quote, so what is drawn is the text, its spans and that line.
    const caret = caretLine(focused);
    const shown = `${caret}:${spans.map((span) => `${span.start}-${span.end}`).join(",")}\n${value}`;
    if (shown !== shownValue) {
      shownValue = shown;
      shownCaret = caret;
      draw(value, spans, caret);
    }
    placeLayer();
  };

  // The field grows with its text after this sync (the host's resize effect)
  // and moves when rows open around it; follow both.
  const resize = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { if (active) placeLayer(); })
    : null;
  resize?.observe(field);
  if (field.parentElement) resize?.observe(field.parentElement);
  const onScroll = () => { if (active) followScroll(); };
  field.addEventListener("scroll", onScroll, { passive: true });
  // The caret moves without an edit (arrows, a click, focus, blur). Browsers
  // report a field's caret moves to the document (fired there, or bubbling up
  // from the field), as `AdaptiveTextInput` relies on too.
  const onFocus = () => { if (active) sync(true); };
  const onBlur = () => { if (active && shownCaret !== -1) sync(false); };
  const onCaret = () => { if (active && caretLine(doc.activeElement === field) !== shownCaret) sync(); };
  field.addEventListener("focus", onFocus);
  field.addEventListener("blur", onBlur);
  doc.addEventListener("selectionchange", onCaret);

  return {
    sync: () => sync(),
    destroy() {
      resize?.disconnect();
      field.removeEventListener("scroll", onScroll);
      field.removeEventListener("focus", onFocus);
      field.removeEventListener("blur", onBlur);
      doc.removeEventListener("selectionchange", onCaret);
      show(false);
    },
  };
}
