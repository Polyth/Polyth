// What the reader has in front of them, as a place in the layout: the row at
// the top of the reading area and the block of it that stands there. An answer
// is often taller than the screen, so its own beginning says nothing about the
// paragraph being read: a picture, a diagram or a code block that settles
// further up in the same answer moves the paragraph and leaves the row where
// it was. Offsets are layout offsets, which neither a scroll nor a transform
// changes.

export interface ReaderAnchor {
  row: HTMLElement;
  /** Layout offset of the row in the scroller. */
  offset: number;
  /** The block read, and its layout offset in the scroller; null where the row
   *  itself is all there is to hold on to. */
  block: HTMLElement | null;
  top: number;
}

/** Elements that only hold blocks. Any other one is a block itself: its text
 *  does not move inside it. */
const HOLDERS = new Set(["DIV", "SECTION", "ARTICLE", "FIGURE", "BLOCKQUOTE", "UL", "OL", "LI"]);

/** Layout offset of `node` in `timeline`; null once it is no longer in it. */
function layoutTop(timeline: HTMLElement, node: HTMLElement): number | null {
  let top = 0;
  for (let at: HTMLElement | null = node; at; at = at.offsetParent as HTMLElement | null) {
    if (at === timeline) return top;
    top += at.offsetTop + (at === node ? 0 : at.clientTop);
  }
  return null;
}

/** The innermost block of `row` that reaches below `line` (content pixels of
 *  the scroller): the one that stands across it, or the first one under it. */
function blockAt(row: HTMLElement, line: number): HTMLElement | null {
  // Boxes are read against the row's own, so a glide of the row never counts.
  const edge = line - row.offsetTop + row.getBoundingClientRect().top;
  let found: HTMLElement | null = null;
  let holder: Element | null = row;
  while (holder !== null) {
    let next: HTMLElement | null = null;
    let top = 0;
    for (const child of holder.children) {
      const box = child.getBoundingClientRect();
      if (box.height <= 0 || box.bottom <= edge || !(child instanceof HTMLElement)) continue;
      next = child;
      top = box.top;
      break;
    }
    if (next !== null) found = next;
    holder = next !== null && top < edge && HOLDERS.has(next.tagName) ? next : null;
  }
  return found;
}

/** Take hold of what stands at `line` in `row`; `whole` holds the row alone. */
export function takeReaderAnchor(timeline: HTMLElement, row: HTMLElement, line: number, whole = false): ReaderAnchor {
  const offset = row.offsetTop;
  const block = whole || offset >= line ? null : blockAt(row, line);
  const top = block === null ? null : layoutTop(timeline, block);
  return top === null ? { row, offset, block: null, top: offset } : { row, offset, block, top };
}

/** How far layout above it moved the anchor: `total`, of which `inside` came
 *  from its own row. Null when nothing of it is left to measure. */
export function readerAnchorShift(timeline: HTMLElement, anchor: ReaderAnchor): { total: number; inside: number } | null {
  if (anchor.row.parentElement !== timeline || anchor.row.offsetHeight <= 0) return null;
  const moved = anchor.row.offsetTop - anchor.offset;
  const top = anchor.block === null || anchor.block.offsetHeight <= 0 ? null : layoutTop(timeline, anchor.block);
  // The block is gone (rendered anew, folded away): the row is what is left.
  const total = top === null ? moved : top - anchor.top;
  return { total, inside: total - moved };
}
