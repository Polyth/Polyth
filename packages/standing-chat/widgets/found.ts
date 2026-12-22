// Found words marked in the stream itself, painted over the text (CSS Custom
// Highlight API) so that nothing in it is drawn anew. They stay marked until
// the reader goes back or looks for something else.

const NAME = "standing-found";

interface Highlights { set(name: string, highlight: unknown): void; delete(name: string): void }
const registry = (): Highlights | undefined => (globalThis.CSS as unknown as { highlights?: Highlights } | undefined)?.highlights;

/** Where these words stand whole in a text, `[start, end)`. */
export function placesOf(text: string, words: readonly string[]): Array<[number, number]> {
  const places: Array<[number, number]> = [];
  // Folding case may change a length in rare scripts; such a text is matched as it is.
  const folded = text.toLocaleLowerCase();
  const read = folded.length === text.length ? folded : text;
  for (const word of new Set(words.map((item) => (read === text ? item : item.toLocaleLowerCase())))) {
    if (!word) continue;
    for (let at = read.indexOf(word); at >= 0; at = read.indexOf(word, at + word.length)) {
      if (!/[\p{L}\p{N}]$/u.test(read.slice(0, at)) && !/^[\p{L}\p{N}]/u.test(read.slice(at + word.length))) places.push([at, at + word.length]);
    }
  }
  return places.sort((a, b) => a[0] - b[0]);
}

export function clearFound(): void {
  registry()?.delete(NAME);
}

export function markFound(row: Element, words: readonly string[]): void {
  clearFound();
  const Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  const highlights = registry();
  if (!highlights || !Highlight || !words.length) return;
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(row, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    for (const [start, end] of placesOf(node.data, words)) {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      ranges.push(range);
    }
  }
  if (ranges.length) highlights.set(NAME, new Highlight(...ranges));
}
