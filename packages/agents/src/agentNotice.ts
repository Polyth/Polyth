// What a finished run says on the person's phone. The agent is the sender, so
// it is worded as its own message: its report's sentence as it wrote it, and
// for a run that failed, plain words in the agent's language. Pure.
import { clip, failureWords } from "./agentPrompt.ts";
import type { ScheduleRunRecord } from "./index.ts";

export type NoticeReason = "report" | "tripped" | "failed";

function failedWhy(run: Pick<ScheduleRunRecord, "cause" | "error" | "resumed">, locale: "uk" | "en"): string {
  if (locale === "en") return failureWords(run);
  const detail = run.error ? ` (${run.error})` : "";
  if (run.cause === "route") return clip(`модель відмовила в запиті${detail}`, 200);
  if (run.cause === "approval") return "запит надто довго чекав на твою відповідь";
  if (run.cause === "start") return clip(`не вдалося почати${detail}`, 200);
  if (run.cause === "cut") return run.resumed ? "роботу обірвало, я продовжив, і її обірвало знову" : "роботу обірвало до кінця";
  return clip(run.error ?? "сталася помилка", 200);
}

export function noticeWords(run: ScheduleRunRecord, reason: NoticeReason, locale: "uk" | "en"): string {
  const uk = locale === "uk";
  if (reason === "tripped") {
    return uk
      ? `Зупиняюся, доки ти мене не відновиш: ${failedWhy(run, locale)}`
      : `I've stopped until you resume me: ${failedWhy(run, locale)}`;
  }
  if (reason === "failed") return uk ? `Не вдалося закінчити: ${failedWhy(run, locale)}` : `I couldn't finish: ${failedWhy(run, locale)}`;
  return run.headline ?? (uk ? "Є новини, глянь у чаті" : "I have an update for you");
}
