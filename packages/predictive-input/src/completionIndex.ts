// The person's own phrases as a next-word table: for the last one to three
// words, which word came next, how often and how recently. A completion is a
// walk through that table from the end of the draft, taken only while one
// continuation clearly leads. No model, no network: a lookup per keystroke.

/** A prompt the person sent, with when (ms since epoch) if known. */
export interface IndexedPrompt {
  text: string;
  at?: number;
}

export interface CompletionIndex {
  /** The continuation of `draft`, "" when the history has no clear one.
   *  `skip` names continuations the person dismissed for that draft. */
  complete(draft: string, skip?: (suggestion: string) => boolean): string;
}

interface Next {
  /** The word as last written (its casing and punctuation). */
  text: string;
  count: number;
  weight: number;
}

/** Marks the start of a sentence in a context. */
const START = "\u0002";
/** Longest context a continuation is looked up by. */
const CONTEXT = 3;
/** A completion never runs longer than this many words. */
const MAX_WORDS = 8;
/** A continuation is offered only if the person wrote it at least twice … */
const MIN_COUNT = 2;
/** … and it has at least this share of what followed the same words. */
const MIN_SHARE = 0.5;
/** Words this long are hashes, keys and links, not phrases. */
const MAX_WORD = 32;
/** A prompt this old weighs half as much. */
const HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
// ponytail: the table holds up to three entries per word of history, in
// memory, rebuilt per page load. Fine for the few hundred prompts the history
// route returns; a server-built index with pruning is the upgrade path.

const endsSentence = (word: string) => /[.!?…:;]["')\]»]*$/.test(word);
const fold = (word: string) => word.toLowerCase();

/** A line as the words a context is made of; null where the line is not prose
 *  to learn from (a command, a quote, a code fence). */
function wordsOf(line: string): string[] | null {
  if (/^\s*(?:[/>#|]|```|~~~)/.test(line)) return null;
  return line.split(/\s+/).filter(Boolean);
}

export function buildCompletionIndex(prompts: readonly IndexedPrompt[], now = Date.now()): CompletionIndex {
  const table = new Map<string, Map<string, Next>>();
  const add = (context: string, word: string, weight: number) => {
    let nexts = table.get(context);
    if (!nexts) table.set(context, nexts = new Map());
    const key = fold(word);
    const next = nexts.get(key);
    if (next) {
      next.count += 1;
      next.weight += weight;
    } else nexts.set(key, { text: word, count: 1, weight });
  };
  // Oldest first, so the casing kept for a word is the first seen; counts and
  // weights do not depend on order.
  for (const prompt of prompts) {
    const weight = prompt.at === undefined ? 1 : 0.5 ** (Math.max(0, now - prompt.at) / HALF_LIFE_MS);
    let fenced = false;
    for (const line of prompt.text.split("\n")) {
      if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
      const words = fenced ? null : wordsOf(line);
      if (!words) continue;
      let context: string[] = [START];
      for (const word of words) {
        if (word.length > MAX_WORD) {
          context = [];
          continue;
        }
        for (let n = 1; n <= context.length; n++) add(context.slice(-n).join(" "), word, weight);
        context = endsSentence(word) ? [START] : [...context, fold(word)].slice(-CONTEXT);
      }
    }
  }

  /** The leading next word for the longest context that has a clear one. */
  const step = (context: readonly string[], prefix: string): Next | null => {
    for (let n = Math.min(CONTEXT, context.length); n >= 1; n--) {
      const nexts = table.get(context.slice(-n).join(" "));
      if (!nexts) continue;
      let best: Next | null = null;
      let total = 0;
      for (const [key, next] of nexts) {
        if (prefix && (!key.startsWith(prefix) || key === prefix)) continue;
        total += next.weight;
        if (!best || next.weight > best.weight) best = next;
      }
      if (best && best.count >= MIN_COUNT && best.weight >= total * MIN_SHARE) return best;
    }
    return null;
  };

  return {
    complete(draft, skip) {
      const line = draft.slice(draft.lastIndexOf("\n") + 1);
      const words = wordsOf(line);
      if (!words || words.length === 0) return "";
      // The word under the caret is a prefix to finish, unless the draft ends
      // in whitespace.
      const typing = /\s$/.test(line) ? "" : words.pop()!;
      if (typing.length > MAX_WORD) return "";
      let context: string[] = [START];
      for (const word of words) context = endsSentence(word) ? [START] : [...context, fold(word)].slice(-CONTEXT);
      // Never guess a prompt's first word from one letter.
      if (words.length === 0 && typing.length < 2) return "";
      let out = "";
      let prefix = fold(typing);
      for (let i = 0; i < MAX_WORDS; i++) {
        const next = step(context, prefix);
        if (!next) {
          // Nothing finishes the word under the caret: it may be whole.
          if (!prefix) break;
          context = endsSentence(typing) ? [START] : [...context, prefix].slice(-CONTEXT);
          prefix = "";
          continue;
        }
        out += prefix ? next.text.slice(prefix.length) : (out || !/\s$/.test(line) ? " " : "") + next.text;
        if (endsSentence(next.text)) break;
        context = [...context, fold(next.text)].slice(-CONTEXT);
        prefix = "";
      }
      return out && !skip?.(out) ? out : "";
    },
  };
}
