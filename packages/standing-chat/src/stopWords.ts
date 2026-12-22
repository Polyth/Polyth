// Words that stop what is leaving, before any model hears them. A plain list
// per language, read in all of them: who stops something is in a hurry. They
// only freeze the ten seconds, so a word too many costs one more press. Pure.

const STOPS: Readonly<Record<string, readonly string[]>> = {
  uk: ["стоп", "зачекай", "зачекайте", "не надсилай", "не надсилайте", "скасуй", "скасуйте"],
  en: ["stop", "wait", "don't send", "do not send", "dont send", "cancel"],
};
const ALL = Object.values(STOPS).flat();

/** Whether the words begin with one of them, as a word of its own. */
export function isStop(text: string): boolean {
  const said = text.normalize("NFC").toLocaleLowerCase("uk").replace(/[’‘`ʼ]/gu, "'").replace(/^[^\p{L}]+/u, "").replace(/\s+/gu, " ");
  return ALL.some((words) => said.startsWith(words) && !/^['-]?[\p{L}\p{N}]/u.test(said.slice(words.length)));
}
