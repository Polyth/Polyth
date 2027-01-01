// What came of a helper's work, in one line: the `Result:` line its rules ask
// for, else the first sentence of its report. Browser-safe.
//
// Reports are text of any length from outside: every expression here reads it
// once, so a part that repeats never holds what the next match could begin with.

const LONGEST = 180;
/** A first sentence shorter than this ("Done.") says nothing by itself. */
const TELLING = 24;
/** As much of one line as could still be shown, a long address included. */
const LINE = 4_000;

const MARK = /^[\s>*_#-]*(?:result|результат)[\s*_]*[::]/i;
/** A link or an image; its address may hold one pair of brackets. */
const LINK = /!?\[([^[\]]*)\]\([^()]*(?:\([^()]*\)[^()]*)*\)/g;

/** Markdown taken off one line, down to its words. */
const plain = (line: string): string => line.slice(0, LINE)
  .replace(LINK, (whole, label: string) => whole.startsWith("!") ? "" : label)
  .replace(/^\s*(?:>\s*)*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/, "")
  .replace(/\*\*|__|`/g, "")
  .replace(/(^|[\s(])\*(?=\S)([^*]*[^\s*])\*(?=[\s.,;:!?)]|$)/g, "$1$2")
  .replace(/(^|[\s(])_(?=\S)([^_]*[^\s_])_(?=[\s.,;:!?)]|$)/g, "$1$2")
  .replace(/\s+/g, " ")
  .trim();

function short(text: string): string {
  if (text.length <= LONGEST) return text;
  const cut = text.slice(0, LONGEST - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > LONGEST / 2 ? space : cut.length).replace(/[\s,;:–—-]+$/, "")}…`;
}

/** The first thing a text says: its opening sentence, and the next one too
 *  while the opening is only "Done." */
export function firstSentence(text: string): string | undefined {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; continue; }
    // A heading, a table, a rule or a tag is not what it says.
    if (fenced || /^\s*(#{1,6}\s|\||[-*_=]{3,}\s*$|<[a-z/!])/i.test(raw)) {
      if (lines.length) break;
      continue;
    }
    const line = plain(raw);
    if (!line) { if (lines.join(" ").length >= TELLING) break; continue; }
    lines.push(line);
    if (lines.join(" ").length > LONGEST * 2) break;
  }
  // No more than could be shown: what ends a sentence is looked for in this.
  const words = lines.join(" ").slice(0, LONGEST * 2);
  if (!words) return undefined;
  const ends = /[.!?…]+["»”')\]]*(?=\s+\S)/g;
  for (let end = ends.exec(words); end; end = ends.exec(words)) {
    const stop = end.index + end[0].length;
    if (stop >= TELLING) return short(words.slice(0, stop));
  }
  return short(words.replace(/:$/, ""));
}

/** What a report says came of the work. */
export function resultLine(report: string): string | undefined {
  const lines = report.split("\n");
  const at = lines.findLastIndex((line) => MARK.test(line));
  if (at < 0) return firstSentence(report);
  const told = plain(lines[at]!.replace(MARK, "").replace(/^[\s*_]+/, ""));
  // The word may stand alone, with what came of it on the next line.
  return told ? short(told) : firstSentence(lines.slice(at + 1).join("\n")) ?? firstSentence(lines.slice(0, at).join("\n"));
}
