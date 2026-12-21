// A message that opens with words selected in the conversation. "Quote in
// reply" and "New conversation" put the selection into the composer as a
// Markdown quote (Chat's `quoteForReply`), so what was sent starts with `>`
// lines; the person's bubble draws them as a quote, not as raw markers.

export interface QuotedMessage {
  /** The quoted words, markers removed. */
  quote: string;
  /** What the person said under the quote; empty when they sent it alone. */
  rest: string;
}

const QUOTE_LINE = /^[ \t]{0,3}>[ \t]?/;

/** The quote a message opens with and the words after it, or null when it
 *  does not open with one. Only the opening block counts: a `>` later in the
 *  message is the person's own text. */
export function leadingQuote(text: string): QuotedMessage | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let end = 0;
  while (end < lines.length && QUOTE_LINE.test(lines[end]!)) end += 1;
  if (end === 0) return null;
  const quote = lines.slice(0, end).map((line) => line.replace(QUOTE_LINE, "")).join("\n").trim();
  if (!quote) return null;
  return { quote, rest: lines.slice(end).join("\n").trim() };
}
