// Question copy serializers over the shared normal form (pure — node:test
// friendly). Serializers never include hidden permission or session metadata,
// or internal event envelope fields.
import type { JsonObject, QuestionItem } from "@polyth/contracts";
import { normalizeQuestions as normalForm, type AnswerMap } from "@polyth/session/questions";
import { tr } from "./i18n/index.ts";

export { answersForSubmit, answerValid, firstInvalidStep, isOtherLike, type AnswerMap } from "@polyth/session/questions";

export const normalizeQuestions = (raw: JsonObject[]): QuestionItem[] =>
  normalForm(raw, (number) => tr("questionserializers.questionValue", { number }));

/** A preview as the Markdown it is rendered from. A mockup drawn in plain
 *  characters means its columns, which Markdown would run together, so one that
 *  brings no code fence of its own gets one. */
export function previewMarkdown(text: string): string {
  if (/^[ \t]*(?:```|~~~)/m.test(text) || /^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*\|/m.test(text)) return text;
  const drawn = /[\u2500-\u259f]/.test(text) || /^[ \t]*\+[-=+]{2,}/m.test(text) || (text.includes("\n") && /\S {3,}\S/.test(text));
  return drawn ? `\`\`\`\n${text}\n\`\`\`` : text;
}

const mdEscape = (s: string): string => s.replace(/([\\`*_[\]])/g, "\\$1");

/** Copy as Markdown: heading, prompt, options with selected markers, answers. */
export function questionsToMarkdown(items: QuestionItem[], answers: AnswerMap): string {
  const lines: string[] = [];
  items.forEach((item, i) => {
    lines.push(`## ${i + 1}. ${mdEscape(item.title ?? item.prompt)}`);
    if (item.title) lines.push(mdEscape(item.prompt));
    const a = answers[item.id];
    const selected = new Set(Array.isArray(a) ? a : a !== undefined ? [a] : []);
    if (item.options && item.options.length > 0) {
      for (const o of item.options) {
        const mark = selected.has(o.value) ? "x" : " ";
        lines.push(`- [${mark}] ${mdEscape(o.label)}${o.description ? ` — ${mdEscape(o.description)}` : ""}`);
        if (o.preview) lines.push("", ...previewMarkdown(o.preview).split("\n").map((line) => line && `  ${line}`), "");
      }
      const other = [...selected].filter((v) => !item.options!.some((o) => o.value === v));
      for (const v of other) lines.push(`- [x] Other: ${mdEscape(v)}`);
    } else {
      lines.push(a === undefined || a === "" ? "_No answer_" : `> ${String(a).split("\n").join("\n> ")}`);
    }
    lines.push("");
  });
  return lines.join("\n").trimEnd() + "\n";
}

/** One answer as the person would say it: option labels, never raw values. */
export function answerText(item: QuestionItem, answer: string | string[] | undefined): string {
  const values = Array.isArray(answer) ? answer : answer !== undefined ? [answer] : [];
  return values
    .map((value) => item.options?.find((option) => option.value === value)?.label ?? value)
    .filter((text) => text.trim() !== "")
    .join(", ");
}

/** Composer seed after rewinding an answer: each question quoted with its
 *  answer below, so the edited reply still says what it answers. */
export function questionAnswerDraft(items: QuestionItem[], answers: AnswerMap): string {
  return items
    .map((item) => {
      const quoted = (item.title ? `${item.title}\n${item.prompt}` : item.prompt).split("\n").map((line) => `> ${line}`).join("\n");
      return `${quoted}\n${answerText(item, answers[item.id])}`;
    })
    .join("\n\n");
}

/** Copy as JSON: stable `{requestId, questions, answers}` with deterministic
 *  key order — question order as asked, answer keys in question order. */
export function questionsToJson(requestId: string, items: QuestionItem[], answers: AnswerMap): string {
  const orderedAnswers: AnswerMap = {};
  for (const item of items) {
    if (answers[item.id] !== undefined) orderedAnswers[item.id] = answers[item.id]!;
  }
  return JSON.stringify(
    {
      requestId,
      questions: items.map((q) => ({
        id: q.id,
        ...(q.title !== undefined ? { title: q.title } : {}),
        prompt: q.prompt,
        type: q.type,
        ...(q.options !== undefined ? { options: q.options } : {}),
        ...(q.required !== undefined ? { required: q.required } : {}),
        ...(q.allowOther !== undefined ? { allowOther: q.allowOther } : {}),
      })),
      answers: orderedAnswers,
    },
    null,
    2,
  );
}
