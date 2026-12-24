// The one set of text rules every chat search follows — the server's session
// search, the command palette's chat rows and the instant list filters in the
// sidebar and phone navigator — so the same words find the same chats
// wherever they are typed. Pure and dependency-free: safe in the browser.
import { searchTermStem, wordForms, type WordForms } from "./wordForms.ts";
export { searchTermStem } from "./wordForms.ts";

/** Most terms a query contributes; the rest of a pasted paragraph is noise. */
export const SEARCH_TERM_LIMIT = 12;

const COMBINING_MARKS = /[̀-ͯ]/g;
// Ukrainian writes its apostrophe four ways; each is one code unit, so mapping
// them to ASCII keeps highlight offsets aligned with the original text.
const APOSTROPHES = /[’ʼʹ`]/g;

/**
 * Case, diacritic and apostrophe fold. Unicode-aware (`toLowerCase`, never
 * SQLite's ASCII-only `lower()`), so «Пошук» finds «пошук» and "Café" finds
 * "cafe". Keeps the code-unit length for Latin and Cyrillic text.
 */
export function foldSearchText(s: string): string {
  return s.normalize("NFD").replace(COMBINING_MARKS, "").normalize("NFC").replace(APOSTROPHES, "'").toLowerCase();
}

/**
 * Folded search terms: whitespace-separated words, with a `"quoted phrase"`
 * kept as one term (it contains a space). Duplicates and quote characters are
 * dropped; at most {@link SEARCH_TERM_LIMIT} terms.
 */
export function searchTerms(raw: string): string[] {
  const out: string[] = [];
  for (const m of raw.matchAll(/"([^"]*)"|(\S+)/g)) {
    const term = foldSearchText((m[1] ?? m[2] ?? "").replace(/"/g, "").replace(/\s+/g, " ").trim());
    if (term && !out.includes(term)) out.push(term);
    if (out.length >= SEARCH_TERM_LIMIT) break;
  }
  return out;
}

/** Where `term` (or, failing that, its stem) first occurs in folded text. */
function termOccurrence(folded: string, term: string, from = 0): [number, number] | undefined {
  const at = folded.indexOf(term, from);
  if (at >= 0) return [at, at + term.length];
  const stem = searchTermStem(term);
  if (!stem) return undefined;
  const st = folded.indexOf(stem, from);
  return st >= 0 ? [st, st + stem.length] : undefined;
}

/** Whether one folded term occurs in text, exactly or by its stem. */
export function textHasTerm(text: string | null | undefined, term: string): boolean {
  return !!text && termOccurrence(foldSearchText(text), term) !== undefined;
}

/**
 * Every term occurs somewhere among `fields` — not necessarily in the same
 * one, so "auth fix" finds a chat titled "Auth" on branch `fix/login`.
 * An empty term list matches everything.
 */
export function matchesSearchTerms(fields: ReadonlyArray<string | null | undefined>, terms: readonly string[]): boolean {
  if (!terms.length) return true;
  const folded = fields.filter((f): f is string => !!f).map(foldSearchText);
  return terms.every((term) => folded.some((f) => termOccurrence(f, term) !== undefined));
}

/**
 * Highlight ranges for every term inside `text` (exact occurrences, or stem
 * occurrences when a term has no exact one), sorted, non-overlapping and
 * merged when adjacent. Returns no ranges rather than misaligned ones when
 * folding changes the string length.
 */
export function searchHighlightRanges(text: string, terms: readonly string[]): Array<[number, number]> {
  if (!text) return [];
  const folded = foldSearchText(text);
  if (folded.length !== text.length) return [];
  const hits: Array<[number, number]> = [];
  for (const raw of terms) {
    const term = foldSearchText(raw);
    if (!term) continue;
    const needle = folded.includes(term) ? term : searchTermStem(term);
    if (!needle) continue;
    let from = 0;
    while (from <= folded.length - needle.length) {
      const at = folded.indexOf(needle, from);
      if (at < 0) break;
      hits.push([at, at + needle.length]);
      from = at + needle.length;
    }
  }
  hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of hits) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/**
 * A bounded excerpt of `text` around the first term occurrence, with the
 * highlight ranges inside it. Used where no full-text index made a snippet.
 */
export const searchExcerpt = (text: string, terms: readonly string[], maxChars = 160): { snippet: string; ranges: Array<[number, number]> } =>
  excerptOf(text, maxChars, (flat) => searchHighlightRanges(flat, terms));

function excerptOf(text: string, maxChars = 160, marksIn: (flat: string) => Array<[number, number]>): { snippet: string; ranges: Array<[number, number]> } {
  const flat = text.replace(/\s+/g, " ").trim();
  const ranges = marksIn(flat);
  if (flat.length <= maxChars) return { snippet: flat, ranges };
  const anchor = ranges[0]?.[0] ?? 0;
  let start = Math.max(0, Math.min(anchor - Math.floor(maxChars / 2), flat.length - maxChars));
  if (start > 0) { const ws = flat.indexOf(" ", start); if (ws >= 0 && ws < anchor) start = ws + 1; }
  const end = Math.min(flat.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const shift = prefix.length - start;
  return {
    snippet: `${prefix}${flat.slice(start, end)}${suffix}`,
    ranges: ranges
      .filter(([a, b]) => a >= start && b <= end)
      .map(([a, b]) => [a + shift, b + shift] as [number, number]),
  };
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*(?:\|\s*)?:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*(?:\|\s*)?$/;

/** A markdown table reads as noise on one line: drop it when prose is around it, else keep its cells as "a · b; c · d". */
function plainWithoutTables(raw: string): string {
  const prose: string[] = [];
  const rows: string[] = [];
  for (const line of raw.split("\n")) {
    if (TABLE_RULE.test(line)) continue;
    if (!TABLE_ROW.test(line)) { prose.push(line); continue; }
    const cells = line.trim().slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean);
    if (cells.length > 0) rows.push(cells.join(" · "));
  }
  if (rows.length === 0) return prose.join("\n");
  return prose.join("").trim() !== "" ? prose.join("\n") : rows.join("; ");
}

/** Plain one-line text, markdown markers, tables and whitespace gone, cut at a word with "…". */
export function plainLine(raw: string, max: number): string {
  const limit = Math.max(1, Math.floor(Number.isFinite(max) ? max : 160));
  let text = plainWithoutTables(raw)
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[\s(])[*_]+(?=\S)/g, "$1")
    .replace(/(\S)[*_]+(?=[\s).,;:!?]|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  text = text.slice(0, limit - 1);
  const space = text.lastIndexOf(" ");
  if (space > limit / 2) text = text.slice(0, space);
  return `${text.replace(/[\s.,;:!?-]+$/, "")}…`;
}

/** Optimal-string-alignment Damerau-Levenshtein distance on code points. */
function editDistance(a: readonly string[], b: readonly string[]): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const grid: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i += 1) grid[i]![0] = i;
  for (let j = 0; j < cols; j += 1) grid[0]![j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        grid[i - 1]![j]! + 1,
        grid[i]![j - 1]! + 1,
        grid[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, grid[i - 2]![j - 2]! + 1);
      }
      grid[i]![j] = best;
    }
  }
  return grid[a.length]![b.length]!;
}

/**
 * Nearest words to `terms` as written in `texts`: Damerau-Levenshtein 1 for
 * 4..6-letter words, 2 for longer ones, compared with the same-length prefix
 * of each candidate so inflected forms count. First letter must match and
 * numbers are never corrected.
 */
export function closestWords(texts: readonly string[], terms: readonly string[], limit: number): string[] {
  const max = Math.max(0, Math.floor(limit));
  const lower = (value: string): string =>
    value.normalize("NFC").replace(APOSTROPHES, "'").toLowerCase();
  const wanted = terms.map(lower).filter((term) =>
    /^\p{L}+$/u.test(term) && [...term].length >= 4);
  if (!max || !wanted.length) return [];
  // A long talk repeats its words: each written one is weighed once, and only
  // those that begin as a wanted one does are looked at.
  const initials = [...new Set(wanted.map((term) => [...term][0]!))].join("");
  const words = new RegExp(`(?<![\\p{L}\\p{N}])[${initials}][\\p{L}\\p{N}]*`, "giu");
  const met = new Set<string>();
  const candidates = new Map<string, { written: string; position: number }>();
  for (const text of texts) {
    for (const [written] of text.matchAll(words)) {
      if (met.has(written)) continue;
      met.add(written);
      const folded = lower(written);
      if (candidates.has(folded) || !/^\p{L}+$/u.test(written)) continue;
      candidates.set(folded, { written, position: candidates.size });
    }
  }
  const hits: Array<{ written: string; folded: string; distance: number; position: number }> = [];
  for (const term of wanted) {
    const termChars = [...term];
    const threshold = termChars.length <= 6 ? 1 : 2;
    for (const [folded, candidate] of candidates) {
      if (!folded.startsWith(termChars[0]!)) continue;
      const distance = editDistance(termChars, [...folded].slice(0, termChars.length));
      if (distance === 0 || distance > threshold) continue;
      hits.push({ ...candidate, folded, distance });
    }
  }
  hits.sort((a, b) => a.distance - b.distance || a.position - b.position);
  const out = new Map<string, string>();
  for (const hit of hits) {
    if (out.size >= max) break;
    if (!out.has(hit.folded)) out.set(hit.folded, hit.written);
  }
  return [...out.values()];
}

/** A text beside its fold, for texts searched more than once. */
export interface FoldedText { text: string; folded: string }

export const foldedText = (text: string): FoldedText => ({ text, folded: foldSearchText(text) });

/**
 * What to look for when nothing holds every word as typed: a word that occurs
 * somewhere stays as it is, any other gives way to the nearest written ones.
 * Null when a word has nothing near it, or when every word occurs already.
 */
function closeForms(texts: readonly FoldedText[], terms: readonly string[], limit = 3): { forms: WordForms[]; words: string[] } | null {
  const forms: WordForms[] = [];
  const words: string[] = [];
  for (const term of terms) {
    const form = wordForms(term);
    if (texts.some(({ folded }) => form(folded).length > 0)) { forms.push(form); continue; }
    const found = closestWords(texts.map(({ text }) => text), [term], limit);
    if (!found.length) return null;
    const near = found.map((word) => wordForms(foldSearchText(word)));
    forms.push((folded, all) => near.flatMap((own) => own(folded, all)));
    words.push(...found);
  }
  return words.length ? { forms, words } : null;
}

export interface WordsFound<T> {
  items: T[];
  /** An excerpt of a text around what was found in it, with whole words marked. */
  excerpt(text: string, max?: number): { snippet: string; ranges: Array<[number, number]> };
  /** Nothing matched as typed: the nearest written words, which these items hold. */
  close?: string[];
}

/** The texts that hold every term in some form of the word, else inside longer
 *  words, else by the nearest written words. */
export function findWords<T extends FoldedText>(items: readonly T[], terms: readonly string[]): WordsFound<T> {
  const having = (forms: readonly WordForms[]): WordsFound<T> => ({
    items: items.filter(({ folded }) => forms.every((form) => form(folded).length > 0)),
    excerpt: (text, max) => excerptOf(text, max, (flat) => markForms(flat, forms)),
  });
  const typed = having(terms.map(wordForms));
  if (typed.items.length) return typed;
  const inside = items.filter(({ folded }) => terms.every((term) => termOccurrence(folded, term) !== undefined));
  if (inside.length) return { items: inside, excerpt: (text, max) => excerptOf(text, max, (flat) => wholeWords(flat, searchHighlightRanges(flat, terms))) };
  const near = closeForms(items, terms);
  const close = near && having(near.forms);
  return near && close?.items.length ? { ...close, close: near.words } : typed;
}

/** Every form of the terms in a text, as whole words. */
export const markWords = (text: string, terms: readonly string[]): Array<[number, number]> => markForms(text, terms.map(wordForms));

function markForms(text: string, forms: readonly WordForms[]): Array<[number, number]> {
  const folded = foldSearchText(text);
  if (folded.length !== text.length) return [];
  return joined(forms.flatMap((form) => form(folded, true)));
}

/** Marks grown to whole words: a word found by its root is lit as the reader sees it. */
export function wholeWords(text: string, ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const inWord = (at: number): boolean => at >= 0 && at < text.length && /[\p{L}\p{M}\p{N}'’ʼ]/u.test(text[at]!);
  return joined(ranges.map(([start, end]) => {
    let from = start;
    let to = end;
    while (inWord(from) && inWord(from - 1)) from -= 1;
    while (inWord(to - 1) && inWord(to)) to += 1;
    return [from, to];
  }));
}

function joined(ranges: Array<[number, number]>): Array<[number, number]> {
  const marks: Array<[number, number]> = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = marks.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else marks.push([from, to]);
  }
  return marks;
}
