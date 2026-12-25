// What a chat asks, in the words of a matter. Pure.
import type { QuestionItem } from "@polyth/contracts";
import type { PendingPermission } from "../../../../apps/web/src/reduce.ts";

const MOST = 4;
const SHORT = 48;

/** One question whose few short answers can be buttons: a press is the answer.
 *  Options with something to look at need the card. */
export function quickQuestion(items: readonly QuestionItem[]): QuestionItem | null {
  const [item] = items;
  const options = item?.options ?? [];
  return items.length === 1 && item!.type === "single" && options.length > 0 && options.length <= MOST
    && options.every(({ label, preview }) => label.length <= SHORT && !preview) ? item! : null;
}

export { wholeAnswer } from "../../src/answers.ts";

export interface PermissionWords {
  /** What it would do, when it was named for a person: "Надіслати лист". */
  title: string | null;
  facts: ReadonlyArray<{ name?: string; value: string }>;
  risky: boolean;
}

/** A name of a tool is not words for a person. */
const forPeople = (title: string, { permission, tool }: PendingPermission): boolean =>
  title.length <= 80 && !/[_{}<>\\/]|::|^\S+:|package-tool/.test(title) && /\p{L}\s+\p{L}|[^\p{ASCII}]/u.test(title)
  && ![permission, tool ?? ""].some((name) => name.toLowerCase() === title.toLowerCase());

export function permissionWords(request: PendingPermission): PermissionWords {
  const { preview, patterns } = request;
  const title = preview?.title?.trim() ?? "";
  const named = forPeople(title, request);
  const lines = preview?.lines?.length ? preview.lines : patterns;
  return {
    title: named ? title : null,
    // Every line is there: what is asked for is never shortened.
    facts: lines.map((line) => line.trim()).filter((line) => line && line !== title).map((line) => {
      const [, name, value] = /^([\p{L}][\p{L}\p{N} _-]{0,28}):\s(.+)$/su.exec(line) ?? [];
      return name ? { name, value: value!.trim() } : { value: line };
    }),
    risky: preview?.risk === "high" || !!preview?.reasons?.length,
  };
}

/** "Надіслати лист" after "Так,"; "PDF" stays as it is. */
export const midSentence = (words: string): string =>
  (/^\p{Lu}\p{Ll}/u.test(words) ? words[0]!.toLocaleLowerCase() + words.slice(1) : words);
