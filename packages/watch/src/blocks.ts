// An answer's Markdown as a flat list of small blocks a watch can lay out.
// Inline Markdown stays in the text (the app renders bold, code and links);
// everything a wrist cannot draw becomes a named placeholder.
import { fields, uiFence, type WatchReplies } from "./fence.ts";
import { clip, cut, type WatchBlock } from "./model.ts";

const CODE_CHARS = 1500;
const TABLE_ROWS = 24;
// These run on the server over whatever an agent wrote, so each must stay linear:
// `s` keeps `\s+(.*)$` from retrying at a U+2028, and ends are trimmed in code.
const ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/s;
const PICTURE_LINE = /^\s*(?:\[)?!\[([^\]]*)\]\([^)]*\)(?:\]\([^)]*\))?\s*$/;
const TAG = /<\/?(?:a|abbr|b|big|br|center|code|details|div|em|font|h[1-6]|hr|i|img|kbd|li|mark|ol|p|pre|q|s|small|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul)\b[^<>]*>/gi;
const COMMENT = /<!--(?:(?!<!--)[\s\S])*?-->/g;

const tableRule = (line: string): boolean => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|")
  .every((cell) => /^:?-{2,}:?$/.test(cell.trim()));

/** A heading's words without the closing `##`. */
function headingText(text: string): string {
  const said = text.trimEnd();
  let end = said.length;
  while (said[end - 1] === "#") end -= 1;
  return said.slice(0, end).trimEnd();
}

/** Takes every match out, and what only becomes one when another is gone. A
 *  few rounds do: the watch draws what is left as text, never as HTML. */
function without(text: string, pattern: RegExp): string {
  for (let round = 0; round < 8; round++) {
    const next = text.replace(pattern, "");
    if (next === text) break;
    text = next;
  }
  return text;
}

/** The inline text of a block: pictures become their captions, links that
 *  lead nowhere from a watch become their words, tags go. Code is untouched. */
export function inline(text: string): string {
  return text.split(/(`+[^`]*`+)/).map((part, at) => at % 2 ? part : without(part.replace(/<br\s*\/?>/gi, "\n"), TAG)
    .replace(/!\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/\[([^[\]]+)\]\(\s*<?((?:[^()\s<>]|\([^()\s<>]*\))+)>?(?:\s+"[^"]*")?\s*\)/g, (whole, label: string, target: string) =>
      /^(?:https?|mailto|tel|polyth):/i.test(target) ? whole : label)).join("").trim();
}

function table(lines: readonly string[]): WatchBlock[] {
  const cells = (line: string) => fields(line.trim().replace(/^\|/, "").replace(/\|$/, "")).map(inline);
  const heads = cells(lines[0]!);
  const rows = lines.slice(2);
  const blocks = rows.slice(0, TABLE_ROWS).flatMap((line): WatchBlock[] => {
    const [first = "", ...rest] = cells(line);
    const c = rest.flatMap((cell, at) => cell ? [heads[at + 1] ? `${heads[at + 1]}: ${cell}` : cell] : []);
    if (!first && !c.length) return [];
    return [{ k: "row", t: first || c.shift()!, ...(c.length ? { c } : {}) }];
  });
  if (rows.length > TABLE_ROWS) blocks.push({ k: "p", t: "…" });
  return blocks;
}

export interface WatchText { blocks: WatchBlock[]; replies?: WatchReplies }

export function parseBlocks(markdown: string): WatchText {
  const lines = without(markdown.replace(/\r\n?/g, "\n"), COMMENT).split("\n");
  const blocks: WatchBlock[] = [];
  let replies: WatchReplies | undefined;
  let paragraph: string[] = [];
  let quote: string[] = [];
  let item: WatchBlock | undefined;
  /** Indents of the open list levels, outermost first. */
  let levels: number[] = [];

  const flush = () => {
    const said = inline(paragraph.join("\n"));
    if (said) blocks.push({ k: "p", t: said });
    paragraph = [];
    const quoted = inline(quote.join("\n"));
    if (quoted) blocks.push({ k: "q", t: quoted });
    quote = [];
    if (item) item.t = inline(item.t);
    item = undefined;
  };

  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const fence = /^\s*(`{3,}|~{3,}(?!~))([^`]*)$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      const close = new RegExp(`^\\s*${fence[1]![0] === "`" ? "`" : "~"}{${fence[1]!.length},}\\s*$`);
      for (at += 1; at < lines.length && !close.test(lines[at]!); at++) body.push(lines[at]!);
      const info = fence[2]!.trim();
      const lang = info.split(/\s+/)[0]!.toLowerCase();
      if (lang === "ui") {
        const drawn = uiFence(info.slice(2), body);
        blocks.push(...drawn.blocks);
        if (drawn.replies) replies = drawn.replies;
      } else if (lang === "page") {
        const title = info.slice(4).replace(/(?:·\s*)?from=\S+/, "").replace(/\s+/g, " ").trim();
        blocks.push({ k: "skip", t: "page", ...(title ? { c: [clip(title, 120)] } : {}) });
      } else if (lang === "mermaid") {
        blocks.push({ k: "skip", t: "diagram" });
      } else if (body.some((text) => text.trim())) {
        blocks.push({ k: "code", t: clip(body.join("\n").replace(/^\n+/, "").trimEnd(), CODE_CHARS), ...(lang ? { lang: cut(lang, 20) } : {}) });
      }
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (line.includes("|") && lines[at + 1]?.includes("-") && tableRule(lines[at + 1]!) && lines[at + 1]!.includes("|")) {
      flush();
      const rows = [line, lines[at + 1]!];
      for (at += 2; at < lines.length && lines[at]!.includes("|") && lines[at]!.trim(); at++) rows.push(lines[at]!);
      at -= 1;
      blocks.push(...table(rows));
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/s.exec(line);
    if (heading) {
      flush();
      levels = [];
      const text = inline(headingText(heading[1]!));
      if (text) blocks.push({ k: "h", t: text });
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flush(); levels = []; blocks.push({ k: "hr", t: "" }); continue; }
    const picture = PICTURE_LINE.exec(line);
    if (picture) {
      flush();
      blocks.push({ k: "skip", t: "image", ...(picture[1]!.trim() ? { c: [clip(picture[1]!.trim(), 200)] } : {}) });
      continue;
    }
    const quoted = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quoted) {
      if (!quote.length) flush();
      quote.push(quoted[1]!);
      continue;
    }
    const entry = ITEM.exec(line);
    if (entry) {
      flush();
      const indent = entry[1]!.replace(/\t/g, "    ").length;
      while (levels.length && indent < levels.at(-1)!) levels.pop();
      if (!levels.length || indent > levels.at(-1)! + 1) levels.push(indent);
      const task = /^\[([ xX])\]\s+(.*)$/s.exec(entry[4]!);
      item = {
        k: "li", t: task ? task[2]! : entry[4]!, d: Math.min(levels.length, 3),
        ...(entry[3] ? { n: Number(entry[3]) } : {}),
        ...(task ? { done: task[1] !== " " } : {}),
      };
      blocks.push(item);
      continue;
    }
    if (item) { item.t += `\n${line.trim()}`; continue; }
    // Text after a list that is not indented under it ends the list.
    if (!/^\s/.test(line)) levels = [];
    if (quote.length) { quote.push(line.trim()); continue; }
    paragraph.push(line.trim());
  }
  flush();
  return { blocks: blocks.filter((block) => block.k === "hr" || block.t), ...(replies ? { replies } : {}) };
}

const size = (block: WatchBlock): number => block.t.length + (block.c?.reduce((sum, cell) => sum + cell.length, 0) ?? 0);

/** The first blocks that fit `max` characters. A first block that is longer
 *  than all of it is cut, so a page is never empty. */
export function fitBlocks(blocks: readonly WatchBlock[], max: number): { blocks: WatchBlock[]; used: number } {
  const out: WatchBlock[] = [];
  let left = max;
  for (const block of blocks) {
    if (size(block) > left) {
      if (!out.length) out.push({ ...block, t: clip(block.t, max), ...(block.c ? { c: block.c.slice(0, 2).map((cell) => clip(cell, 120)) } : {}) });
      break;
    }
    out.push(block);
    left -= size(block);
  }
  return { blocks: out, used: out.length };
}
