// Which written words are forms of a searched one. A prefix finds «коліном» by
// «колін», but not «сходи» by «сходами», «болю» by «біль» or «сну» by «сон»:
// Ukrainian changes both the ending and the vowel before it. This knows the
// endings and those two changes, and asks what is left of a short stem to be
// an ending, so «вагою» finds «вагу» and leaves «вагон» alone. Other languages
// keep the prefix rule. Pure and dependency-free: safe in the browser.

/**
 * Prefix stem of an inflected word, so «пошуків» also finds «пошук» and
 * "messages" finds "message". Ukrainian and English endings are 1–3 letters;
 * keeping at least four (five for longer words) letters keeps a stem from
 * matching unrelated words. Numbers, paths, phrases and short words stay exact.
 */
export function searchTermStem(term: string): string | undefined {
  if (!/^\p{L}+$/u.test(term)) return undefined;
  const letters = [...term];
  if (letters.length < 4) return undefined;
  const keep = letters.length >= 6 ? Math.max(5, letters.length - 3) : 4;
  const stem = letters.slice(0, keep).join("");
  return stem === term ? undefined : stem;
}

/** Endings as folded text writes them: й is и, ї is і. */
const ENDINGS: ReadonlySet<string> = new Set([
  // nouns
  "", "а", "у", "о", "е", "и", "і", "ю", "я", "є", "ь", "ом", "ем", "єм", "ою", "ею", "єю", "ам", "ям", "ами", "ями",
  "ах", "ях", "ів", "еи", "ові", "еві", "єві", "ьми", "ші",
  // adjectives
  "ии", "іи", "оі", "ого", "ому", "им", "ім", "их", "іх", "ими", "іми", "ішии", "іша", "іше", "іші",
  // verbs
  "в", "ти", "ла", "ло", "ли", "ть", "ш", "мо", "те", "єш", "ємо", "єте", "ють", "еш", "емо", "ете", "уть", "иш", "ить", "имо", "ите",
  "ать", "ять", "ати", "ав", "ала", "ало", "али", "аю", "аєш", "ає", "аємо", "аєте", "ають", "яти", "яв", "яла", "яло", "яли", "яю", "яє", "яють",
  "ити", "ив", "ила", "ило", "или", "іти", "ів", "іла", "іло", "іли", "ію", "іє", "іють", "ути", "ув", "ула", "уло", "ули", "ує", "ують", "ую",
]);
const LONGEST_ENDING = 4;
/** After a stem that lost its vowel an ending must follow; after one that has it back, none. */
const OPEN: ReadonlySet<string> = new Set([...ENDINGS].filter((ending) => /^[аеєиіоуюя]/u.test(ending)));
const CLOSED: ReadonlySet<string> = new Set(["", "ь"]);
/** A shorter stem says too little by itself. */
const STEM = 3;

/** «біль» — «болю», «ніч» — «ночі», and back. */
function turned(stem: string): string[] {
  const match = /^(.*?)([іое])([^аеєиіоуюя]+)$/u.exec(stem);
  if (!match) return [];
  const [, before, vowel, after] = match;
  return vowel === "і" ? [`${before}о${after}`, `${before}е${after}`] : [`${before}і${after}`];
}

interface Needle {
  text: string;
  /** What may follow it to the end of the word; null: anything. */
  ends: ReadonlySet<string> | null;
}

function needles(term: string): Needle[] {
  const found: Needle[] = [{ text: term, ends: null }];
  if (term.includes(" ")) return found;
  const stem = searchTermStem(term);
  if (stem) found.push({ text: stem, ends: null });
  if (!/^[а-яєіґ']+$/u.test(term)) return found;
  const word = term.replace(/с[яь]$/u, "");
  const add = (text: string, ends: ReadonlySet<string> = ENDINGS): void => {
    if (text !== term && !found.some((needle) => needle.text === text)) found.push({ text, ends });
  };
  for (let length = Math.min(LONGEST_ENDING, word.length - 2); length >= 0; length -= 1) {
    const bare = word.slice(0, word.length - length);
    if (!ENDINGS.has(word.slice(bare.length))) continue;
    // «сну» — «сон», «дня» — «день»: a vowel comes back between two consonants.
    const closed = /^(.*[^аеєиіоуюя])([^аеєиіоуюяь])$/u.exec(bare);
    if (closed && length) for (const vowel of "ое") add(`${closed[1]}${vowel}${closed[2]}`, CLOSED);
    if (bare === "тижн") add("тижден", CLOSED);
    if (bare.length < STEM) { if (closed && length) add(bare, OPEN); continue; }
    add(bare);
    for (const stem of turned(bare)) add(stem);
    break;
  }
  // «сон» — «сну», «тиждень» — «тижня»: the last vowel is gone, so an ending must follow.
  const fleeting = /^(.*[^аеєиіоуюя])[ое]([^аеєиіоуюяь])ь?$/u.exec(word);
  if (fleeting) add(`${fleeting[1]}${fleeting[2]}`.replace("ждн", "жн"), OPEN);
  return found;
}

const LETTER = /[\p{L}\p{N}]/u;

const wordEnd = (folded: string, from: number): number => {
  let end = from;
  while (end < folded.length && (LETTER.test(folded[end]!) || folded[end] === "'")) end += 1;
  return end;
};

/** Where the forms of a folded term stand in a folded text, as whole words. */
export type WordForms = (folded: string, all?: boolean) => Array<[number, number]>;

export function wordForms(term: string): WordForms {
  const list = needles(term);
  return (folded, all = false) => {
    const marks = new Map<number, number>();
    for (const { text, ends } of list) {
      for (let at = folded.indexOf(text); at >= 0; at = folded.indexOf(text, at + 1)) {
        if (at > 0 && (LETTER.test(folded[at - 1]!) || folded[at - 1] === "'")) continue;
        const end = wordEnd(folded, at + text.length);
        if (ends && !ends.has(folded.slice(at + text.length, end).replace(/с[яь]$/u, ""))) continue;
        marks.set(at, Math.max(marks.get(at) ?? 0, end));
        if (!all) return [...marks];
      }
    }
    return [...marks].sort((a, b) => a[0] - b[0]);
  };
}
