import { getLocale, tr } from "./i18n/index.ts";

/** "1 changed file" / "5 changed files". Locales without a usable singular
 *  (Slavic and Arabic plurals) word the phrase so one form fits every count. */
export function changedFilesLabel(count: number): string {
  const one = new Intl.PluralRules(getLocale()).select(count) === "one";
  return tr(one ? "statusbar.changedFileOne" : "statusbar.changedFileOther", { count });
}

/** Hover hint for a rail launcher carrying a change count: the launcher's
 *  own name plus the exact number, including when the badge shows a dot. */
export function railCountTitle(title: string, count: number): string {
  return count > 0 ? `${title} · ${changedFilesLabel(count)}` : title;
}
