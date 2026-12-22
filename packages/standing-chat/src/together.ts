// What is read as one stays on one line: the groups of a number, a sum and its
// sign, "× 15". For words that are shown, never for words that are kept. Pure.
const NB = "\u00a0";
const SIGN = "[₴$€£¥%]|(?:грн|UAH|USD|EUR|GBP|PLN)(?!\\p{L})";
const GROUPS = /(?<=\d) (?=\d{3}(?!\d))/gu;
const AFTER = new RegExp(`(?<=\\d) (?=${SIGN})`, "gu");
const BEFORE = /(?<=[₴$€£¥×]) (?=\d)/gu;

export const together = (text: string): string => text.replace(GROUPS, NB).replace(AFTER, NB).replace(BEFORE, NB);
