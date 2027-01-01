// What came of a helper's work, in one line: the `Result:` line its rules ask
// for, else the first sentence of its report. Browser-safe.

const LONGEST = 180;
/** A first sentence shorter than this ("Done.") says nothing by itself. */
const TELLING = 24;

const MARKED = /^[\s>*_#-]*(?:result|результат)[\s*_]*[::][\s*_]*(\S.*)$/i;

/** Markdown taken off one line, down to its words. */
const plain = (line: string): string => line
  .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/<\/?[a-z][^>]*>/gi, "")
  .replace(/^\s*(?:>\s*)*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/, "")
  .replace(/(\*\*|__|`)/g, "")
  .replace(/(^|\s)[*_](\S(?:.*?\S)?)[*_](?=[\s.,;:!?)]|$)/g, "$1$2")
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
    if (fenced || /^\s*(#{1,6}\s|\||[-*_=]{3,}\s*$|<!--)/.test(raw)) {
      if (lines.length) break;
      continue;
    }
    const line = plain(raw);
    if (!line) { if (lines.join(" ").length >= TELLING) break; continue; }
    lines.push(line);
    if (lines.join(" ").length > LONGEST * 2) break;
  }
  const words = lines.join(" ");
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
  const marked = report.split("\n").findLast((line) => MARKED.test(line));
  const told = marked && plain(MARKED.exec(marked)![1]!);
  return told ? short(told) : firstSentence(report);
}
