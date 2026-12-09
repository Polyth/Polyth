// Key callouts: must-know items from a completed turn, always quoted from the
// assistant's own text. Pure and browser-safe (shared by the widget and server).
import type { SessionEvent } from "@polyth/contracts";

export const CALLOUT_KINDS = ["action", "risk", "failed-check", "unverified", "decision", "credential"] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

export interface Callout {
  /** Stable within a turn: `${seq}:${kind}:${index}`. */
  id: string;
  kind: CalloutKind;
  /** Verbatim text from the source message (whitespace-normalised). */
  quote: string;
  /** Seq of the assistant/message the quote came from. */
  seq: number;
  source: "heuristic" | "model";
}

interface CalloutSource { seq: number; text: string }

const MAX_QUOTE = 240;
export const MAX_CALLOUTS = 8;
/** Most urgent first: the agent waiting on an answer, then what broke, then
 *  what the person has to do, then what is merely worth knowing. */
export const CALLOUT_ORDER: readonly CalloutKind[] = ["decision", "failed-check", "credential", "action", "unverified", "risk"];

const CHECK = String.raw`(?:tests?|builds?|lint|typecheck|type check|checks?|ci|compilation|suites?|e2e|assertions?)`;

// JS `\b` is ASCII-only, so it never matches around Cyrillic letters (and a
// lookbehind is banned for older WebKit). Ukrainian rules therefore spell the
// boundary out: a non-letter at the start and a negative lookahead at the end.
const U_START = String.raw`(?:^|[^\p{L}\p{N}_])`;
const U_END = String.raw`(?![\p{L}\p{N}_])`;
/** A whole-word alternative list with a Unicode-aware boundary on both sides. */
const uw = (alternatives: string) => `${U_START}(?:${alternatives})${U_END}`;

// Ukrainian check nouns and failure forms. Stems cover the inflections the
// assistant actually writes (тести/тестів, збірка/збірки, впали/падає/провалився).
const UK_CHECK = String.raw`тест\p{L}*|тип-?чек\p{L}*|збірк\p{L}*|білд\p{L}*|лінт\p{L}*|перевірк\p{L}*|компіляц\p{L}*|сьют\p{L}*|ci|e2e`;
const UK_FAIL = String.raw`впал\p{L}*|впав\p{L}*|впад\p{L}*|пада\p{L}*|провал\p{L}*|злама\p{L}*|зламал\p{L}*|завалил\p{L}*|не пройш\p{L}*|не проход\p{L}*|не пройде\p{L}*|фейл\p{L}*|failed|failing|failures?`;
// "помилки" is only a failure when something reports them; "Додав перевірку
// помилок" is ordinary narration.
const UK_ERRORS = String.raw`(?:видає|видають|видав|видала|сипле|сиплють|показує|показують|показав|показала|повертає|повертають|є|з['’]явилися|залишилися|залишились|з|із|через)\s+(?:[\p{L}’'-]+\s+){0,2}помилк\p{L}*`;

const UK_CREDENTIAL = String.raw`секрет(?:а|у|і|и|ів|ом|ами|ах)?|токен(?:а|у|і|и|ів|ом|ами|ах)?|ключ(?:а|у|і|ів|ем|ами|ах)?|парол(?:ь|я|ю|і|ів|ем|ями|ях)?|креденшел\p{L}*|креденшл\p{L}*|логін(?:а|у|і|и|ів|ом)?|api[ _-]?key|api-ключ\p{L}*|обліков\p{L}* дан\p{L}*|2fa|mfa|oauth|авторизац\p{L}*|автентифікац\p{L}*|увійти|увійдіть|вхід`;
const UK_NEED = String.raw`потрібн\p{L}*|потрібен|потрібна|потрібні|треба|необхідн\p{L}*|мусиш|мусить|мусите|задай|задайте|задати|вкажи|вкажіть|вказати|додай|додайте|додати|встанови|встановіть|встановити|введи|введіть|ввести|надай|надайте|надати|відсутн\p{L}*|немає|нема|бракує|прострочен\p{L}*|недійсн\p{L}*|expired|missing`;
const UK_FAIL_SKIP = String.raw`${uw(String.raw`(?:має|повинен|повинна|повинні|мусить|очікувано|очікується|навмисно|спеціально)`)}[^.\n]*(?:впасти|впаде|провалитись|провалитися|провалити|зламатись|зламатися|зламати)|${uw(String.raw`мутаційн\p{L}*|red[- ]green|очікуван\p{L}* (?:падіння|провал)|навмисн\p{L}*|спеціально`)}|${uw(String.raw`виправ\p{L}*|полагод\p{L}*|усун\p{L}*|виріш\p{L}*`)}|${uw(String.raw`(?:0|нуль|жод\p{L}*|нічого)`)}[^.\n]{0,40}${uw(String.raw`провал\p{L}*|помилк\p{L}*|фейл\p{L}*|впал\p{L}*|впав\p{L}*`)}|${uw(String.raw`помилк\p{L}*|провал\p{L}*|фейл\p{L}*`)}[^.\n]{0,20}${uw(String.raw`немає|нема|не було|відсутні`)}`;
const UK_UNVERIFIED = String.raw`${uw(String.raw`не (?:запускав|запускала|запускали|запустив|запустила|запустили|перевірив|перевірила|перевірили|перевіряв|перевіряла|перевіряли|тестував|тестувала|тестували|протестував|виконав|виконала|виконали|виміряв)`)}|${uw(String.raw`не вдалося (?:запустити|перевірити|протестувати|виконати|зібрати|відтворити)`)}|${uw(String.raw`не перевірено|не перевірявся|не перевірялася|не перевірялись|не протестовано|не запущено|не запускався|не виконано|не виміряно`)}|${uw(UK_CHECK)}[^.\n]*${uw(String.raw`пропущено|не запускався|не запускалася|не запускались|не виконувався|не виконувались|не перевірено`)}|${uw(String.raw`пропустив|пропустила|пропустили|пропущено`)}[^.\n]*${uw(UK_CHECK)}|${uw(String.raw`без перевірки|без тестування|без запуску тестів`)}`;
const UK_UNVERIFIED_SKIP = String.raw`${uw(String.raw`(?:0|нуль|жод\p{L}*|нічого)`)}[^.\n]{0,30}${uw(String.raw`пропущено|пропущених`)}|${uw(String.raw`усі тести запущено|всі тести запущено`)}`;
const UK_DECISION = String.raw`${uw(String.raw`чи (?:треба|потрібно|варто|хочеш|бажаєш|можна|робити|залишати|залишити|додати|прибрати|видаляти|видалити|вибирати|вибрати)`)}|${uw(String.raw`(?:треба|потрібно|варто) (?:мені|нам|тобі)?\s*(?:вирішити|обрати|вибрати|визначити|уточнити)`)}|${uw(String.raw`хочеш|бажаєш|волієш`)}[^.\n]*${uw(String.raw`щоб`)}|${uw(String.raw`який (?:варіант|підхід|спосіб)|яку (?:опцію|версію)|котрий (?:варіант|з них)|котру (?:опцію|версію)`)}|${uw(String.raw`виріши|вирішіть|обери|оберіть|вибери|виберіть|підтвердь|підтвердіть`)}|${uw(String.raw`твоє (?:рішення|слово|бажання)|ваше (?:рішення|слово|бажання)|як вчинити|як бути|що робити`)}`;
const UK_DECISION_SKIP = String.raw`${uw(String.raw`скажи|скажіть|повідом\p{L}*|напиши|напишіть`)}[^.\n]*${uw(String.raw`якщо|як що`)}[^.\n]*${uw(String.raw`щось|що-?небудь|треба|потрібно|потрібна|потрібні|знадобиться|виникнуть|виникне`)}|${uw(String.raw`якщо|коли`)}[^.\n]{0,20}${uw(String.raw`тобі|вам`)}[^.\n]{0,10}${uw(String.raw`треба|потрібно|щось|що-?небудь`)}`;
const UK_ACTION = String.raw`${uw(String.raw`(?:тобі|вам) (?:потрібно|треба|необхідно|варто|доведеться|слід|прийдеться)`)}|${uw(String.raw`ти (?:маєш|мусиш|повинен|повинна|зможеш)|ви (?:маєте|мусите|повинні)`)}|${uw(String.raw`(?:будь ласка|ласка),?\s*(?:запусти|перезапусти|встанови|онови|задай|додай|перевір|видали|прибери|зроби|виконай|відкрий|задеплой|закоміть|запуш|переконайся|збережи|виправ)`)}|${uw(String.raw`перезапусти|перезапустіть|виконай|виконайте|запусти|запустіть|зроби|зробіть|встанови|встановіть|онови|оновіть|задай|задайте|вкажи|вкажіть|додай|додайте|видали|видаліть|перевір|перевірте|відкрий|відкрийте|задеплой|задеплойте|закоміть|запуш|запуште|переконайся|переконайтеся|не забудь|не забудьте|пам['’]ятай`)}|${uw(String.raw`(?:зроби|зробіть|виконай|виконайте|запусти|запустіть|встанови|встановіть|перезапусти|перезапустіть)`)}[^.\n]*${uw(String.raw`вручну`)}|${uw(String.raw`вручну`)}[^.\n]*${uw(String.raw`зроби|виконай|запусти|встанови|перезапусти`)}|${uw(String.raw`перед (?:тим як |тим, як )?(?:задеплоїти|змержити|випустити|зарелізити|запустити|оновити|відправити)`)}`;
const UK_ACTION_SKIP = String.raw`^\s*(?:якщо|коли)${U_END}|${uw(String.raw`(?:тобі|вам) (?:слід|варто) (?:тепер |зараз )?(?:побачити|помітити|отримати|знайти)|ти (?:маєш|повинен|повинна) (?:побачити|помітити|отримати|знайти)`)}`;
const UK_RISK = String.raw`^\W*(?:увага|обережно|важливо|небезпека)\s*[:!,-]|${uw(String.raw`незворотн\p{L}*|безповоротн\p{L}*|не можна (?:скасувати|відмінити|відкотити)|неможливо (?:скасувати|відмінити|відкотити)|втрат\p{L}* даних|втрату даних|втрата даних`)}|${uw(String.raw`може|можуть`)}[^.\n]{0,30}${uw(String.raw`зламати|втратити|перезаписати|видалити|пошкодити|стерти|зруйнувати|поламати`)}|${uw(String.raw`зламає|зламають|втратиш|втратите|видалить|перезапише|пошкодить|зітре|знищить`)}|${uw(String.raw`ризик\p{L}*|небезпечн\p{L}*|уразлив\p{L}*|вразлив\p{L}*|несумісн\p{L}*|не сумісн\p{L}*|зворотно несумісн\p{L}*`)}|${uw(String.raw`force[- ]?push|breaking change`)}`;
const UK_RISK_SKIP = String.raw`(?:ризик\p{L}*|небезпек\p{L}*|уразлив\p{L}*|вразлив\p{L}*)\s+(?:немає|нема|не (?:було|виявлено|знайдено)|відсутній|відсутні)|${uw(String.raw`немає|нема|без`)}[^.\n]{0,20}${uw(String.raw`ризик\p{L}*|небезпек\p{L}*|уразлив\p{L}*|вразлив\p{L}*|злама|зачіпа|стосуєтьс\p{L}*|торкаєтьс\p{L}*|торка|впливає|змінює`)}|${uw(String.raw`не (?:зачіпає|впливає|стосується|торкається|торкаєтьс\p{L}*|змінює|ламає|порушує)`)}|${uw(String.raw`виправ|полагод|усун`)}[^.\n]*${uw(String.raw`уразлив\p{L}*|небезпек\p{L}*|вразлив\p{L}*`)}|${uw(String.raw`(?:0|нуль|жод\p{L}*|без)`)}[^.\n]{0,30}${uw(String.raw`уразлив\p{L}*|вразлив\p{L}*|небезпек\p{L}*`)}|${uw(String.raw`уразлив\p{L}*|вразлив\p{L}*|небезпек\p{L}*`)}[^.\n]{0,20}${uw(String.raw`немає|нема|не (?:знайдено|виявлено|було)`)}`;

interface RuleVariant { pattern: RegExp; skip?: RegExp }
const uk = (pattern: string, skip?: string): RuleVariant => ({
  pattern: new RegExp(pattern, "iu"),
  skip: skip ? new RegExp(skip, "iu") : undefined,
});

// Ordered by priority: the first rule that matches a sentence and is not
// excused by its `skip` wins. `skip` drops the common false alarms (an expected
// failure in a mutation check, "no breaking changes", a polite sign-off), so a
// sentence it excuses can still match a later rule. The English and Ukrainian
// variants of a rule are judged separately, so each language keeps its own
// precision bar.
const RULES: ReadonlyArray<{ kind: CalloutKind; pattern: RegExp; skip?: RegExp; uk?: RuleVariant }> = [
  {
    kind: "credential",
    pattern: /\b(api[ _-]?key|token|password|passphrase|secret|credential|log ?in|sign ?in|2fa|mfa|oauth|authori[sz]e)\b.*\b(need|require|must|set|provide|enter|add|missing|expired|invalid)|\b(need|require|must|set|provide|enter|add|missing|expired|invalid)\b.*\b(api[ _-]?key|token|password|passphrase|secret|credential|2fa|mfa|oauth)\b/i,
    skip: /\bno\s+(?:\w+\s+){0,2}(?:is\s+|are\s+)?(?:needed|required)\b|\b(?:not|isn't|aren't) (?:needed|required)\b/i,
    uk: uk(
      `${uw(UK_CREDENTIAL)}[^.\\n]*${uw(UK_NEED)}|${uw(UK_NEED)}[^.\\n]*${uw(UK_CREDENTIAL)}`,
      `^\\s*(?:якщо|коли)${U_END}|${uw(String.raw`(?:немає|нема|без) потреби`)}|${uw(String.raw`(?:не потрібно|не треба|не потрібен|не потрібна|не потрібні|не знадобиться)`)}|${uw(String.raw`уже задано|вже задано|уже вказано|вже вказано|уже додано|вже додано|уже встановлено|вже встановлено`)}`,
    ),
  },
  {
    kind: "failed-check",
    pattern: new RegExp(String.raw`\b${CHECK}\b[^.\n]*\b(?:fail(?:ed|s|ing|ures?)?|broke(?:n)?|errored)\b|\b[1-9]\d*\s+(?:${CHECK}\s+)?(?:failed|failing|failures?)\b|\b(?:failed|failing) ${CHECK}\b`, "i"),
    // An expected or hypothetical failure, a zero count, or one already fixed.
    skip: /\b(?:should|would|will|must|to|can|could|might|may|expected to|supposed to|meant to)\s+(?:\w+ly\s+|now\s+|still\s+)?fail\b|\bfail(?:s|ed)? (?:as expected|without the fix|before the fix)\b|\b(?:mutation|red[- ]green|deliberately|intentionally|on purpose)\b|\b(?:no|zero|0|none of the|nothing)\s+(?:\w+\s+){0,2}(?:fail(?:ed|s|ing|ures?)?)\b|\b(?:fix(?:ed|es)?|resolved|addressed)\s+(?:the\s+|a\s+|\d+\s+)?(?:\w+\s+){0,2}(?:fail(?:ing|ed|ures?)|broken)\b|\bfail(?:ed|ing|s)?\b[^.\n]*\b(?:now|then)\b[^.\n]*\bpass/i,
    uk: uk(
      `${uw(UK_CHECK)}[^.\\n]*${uw(UK_FAIL)}|${uw(UK_FAIL)}[^.\\n]*${uw(UK_CHECK)}|${UK_ERRORS}|${uw(`[1-9]\\d*\\s+(?:(?:${UK_CHECK})\\s+)?(?:помилк|провал|фейл)\\p{L}*`)}`,
      UK_FAIL_SKIP,
    ),
  },
  {
    kind: "unverified",
    pattern: new RegExp(String.raw`\b(?:not (?:verified|tested)|unverified|untested|(?:did(?:n't| not)|could(?:n't| not)|wasn't able to|was not able to|unable to) (?:run|verify|test|be (?:run|verified|tested))\b[^.\n]*|${CHECK}\b[^.\n]*\b(?:skipped|not run)\b|\bskipped (?:the )?${CHECK}\b)`, "i"),
    skip: /\b(?:no|zero|0|none)\s+(?:\w+\s+){0,2}(?:were\s+|was\s+)?skipped\b/i,
    uk: uk(UK_UNVERIFIED, UK_UNVERIFIED_SKIP),
  },
  {
    kind: "decision",
    pattern: /\b(which (?:one|option|approach|do you|would you)|do you (?:want|prefer)|would you (?:like|prefer)|want me to|should (?:i|we)|shall (?:i|we)|any preference|let me know|your (?:call|decision|choice)|need(?:s)? (?:your|a) (?:\w+ )?(?:decision|input|confirmation|approval)|please (?:confirm|choose|decide|approve)|decide (?:whether|between))\b/i,
    // A polite sign-off is not a question unless it names the options.
    skip: /\blet me know if (?:you(?:'d| would)? (?:like|want|need)|there(?:'s| is) anything|anything|you have (?:any )?questions)\b(?![^.?!]*\b(?:or|whether)\b)/i,
    uk: uk(UK_DECISION, UK_DECISION_SKIP),
  },
  {
    kind: "action",
    pattern: /\b(you (?:need|must|have|will need|'ll need) to|you should|you'll want to|please (?:run|restart|install|update|set|add|review|check|delete|remove|rotate|re-?run)|remember to|make sure (?:you|to)|manual(?:ly)? (?:step|action|steps)|before (?:you )?(?:deploy|merge|ship|release|running))\b/i,
    // "you should now see…" describes the result; "If you need to…" is a how-to.
    skip: /\byou should (?:now |also )?(?:see|notice|get|find|be able|have)\b|^if you\b/i,
    uk: uk(UK_ACTION, UK_ACTION_SKIP),
  },
  {
    kind: "risk",
    pattern: /^\W*(?:warning|caution|careful|danger|heads[- ]up|important)\b\s*[:!,-]|\b(breaking change|irreversible|cannot be undone|can't be undone|data loss|lose (?:data|work|changes)|destructive|insecure|vulnerab\w*|security (?:risk|issue|hole)|not safe|unsafe|may (?:break|lose|overwrite|delete|corrupt)|will (?:overwrite|delete|remove|drop|wipe|erase)|force[- ]push(?:ed|ing)?|backward[- ]incompatible)\b/i,
    // A zero count or a negation that governs the word ("finds 0
    // vulnerabilities", "never touches the vulnerable code") is an all-clear.
    skip: /\b(?:no|not|non|without|nothing|isn't|aren't|won't|doesn't)\b[^.\n]{0,24}\b(?:breaking|destructive|data loss|irreversible|unsafe|risky?)\b|\b(?:fix(?:ed|es)?|patched|resolved|closed)\b[^.\n]*\b(?:vulnerab|security|unsafe|insecure)|\b(?:no|zero|0|none of the|never|not|isn't|aren't|doesn't|don't|didn't|won't)\s+(?:[\w-]+\s+){0,2}vulnerab/i,
    uk: uk(UK_RISK, UK_RISK_SKIP),
  },
];

const ruleMatches = (rule: (typeof RULES)[number], unit: string): boolean => {
  if (rule.pattern.test(unit) && !rule.skip?.test(unit)) return true;
  const variant = rule.uk;
  return Boolean(variant && variant.pattern.test(unit) && !variant.skip?.test(unit));
};

const norm = (text: string) => text.replace(/\s+/g, " ").trim();

/** Split into sentence-ish units; list items and lines stay whole. */
export function splitUnits(text: string): string[] {
  const units: string[] = [];
  let inFence = false;
  for (const raw of text.split("\n")) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^\s*>\s?/, "").replace(/^#{1,6}\s+/, "");
    // No lookbehind: a regex literal with one is a SyntaxError that fails the
    // whole package bundle on WebKit before 16.4 (older iPhones).
    // Cyrillic capitals need `\p{Lu}`; `[A-Z]` only sees Latin letters.
    for (const part of line.replace(/([.!?])\s+(?=[\p{Lu}0-9`"'(*])/gu, "$1\n").split("\n")) {
      const unit = norm(part.replace(/\*\*|__/g, ""));
      if (unit.length >= 12) units.push(unit);
    }
  }
  return units;
}

const clip = (unit: string) => (unit.length <= MAX_QUOTE ? unit : `${unit.slice(0, MAX_QUOTE - 1)}…`);

export function extractCalloutsFromText(source: CalloutSource): Callout[] {
  const out: Callout[] = [];
  for (const unit of splitUnits(source.text)) {
    const rule = RULES.find((candidate) => ruleMatches(candidate, unit));
    if (!rule) continue;
    out.push({ id: `${source.seq}:${rule.kind}:${out.length}`, kind: rule.kind, quote: clip(unit), seq: source.seq, source: "heuristic" });
  }
  return out;
}

/** Assistant text of the latest completed turn (after the last user message). */
export function latestTurnSources(events: readonly SessionEvent[]): CalloutSource[] {
  const lastUser = events.findLastIndex((event) => event.type === "user/message" && !event.ignorable);
  const tail = events.slice(lastUser + 1);
  if (!tail.some((event) => event.type === "turn/stopped" && (event.data as { reason?: unknown }).reason === "completed")) return [];
  const sources: CalloutSource[] = [];
  for (const event of tail) {
    if (event.type !== "assistant/message" || event.ignorable) continue;
    const text = (event.data as { text?: unknown }).text;
    if (typeof text === "string" && text.trim()) sources.push({ seq: event.seq, text });
  }
  return sources;
}

/** Prefer higher-severity kinds, keep the cap, preserve reading order within a kind. */
function rankCallouts(callouts: readonly Callout[]): Callout[] {
  const seen = new Set<string>();
  const unique = callouts.filter((callout) => {
    const key = callout.quote.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const order = (callout: Callout) => CALLOUT_ORDER.indexOf(callout.kind);
  return unique.map((callout, index) => ({ callout, index }))
    .sort((a, b) => order(a.callout) - order(b.callout) || a.index - b.index)
    .slice(0, MAX_CALLOUTS)
    .map(({ callout }) => callout);
}

export function extractCallouts(events: readonly SessionEvent[]): { atSeq: number; callouts: Callout[] } {
  const sources = latestTurnSources(events);
  const atSeq = sources.at(-1)?.seq ?? 0;
  return { atSeq, callouts: rankCallouts(sources.flatMap(extractCalloutsFromText)) };
}

// ---- optional model pass -------------------------------------------------

export function buildCalloutPrompt(sources: readonly CalloutSource[]): string {
  const body = sources.map((source) => `[#${source.seq}]\n${source.text}`).join("\n\n").slice(-12_000);
  return [
    "You review one assistant turn and surface ONLY what the user must not miss:",
    "an action they must take, a risk or warning, a failed check, a check that",
    "was skipped or could not run (unverified), a decision needed from them,",
    "or a credential/manual step. Expected failures (a mutation check, a test",
    "written to fail first) and polite sign-offs do not qualify.",
    `Output at most ${MAX_CALLOUTS} lines, each exactly: <kind> | <message number> | <verbatim quote>`,
    `kind is one of: ${CALLOUT_KINDS.join(", ")}.`,
    "The quote MUST be copied word for word from that message (one sentence or line).",
    "Never paraphrase, summarise or add anything not written. Output `none` if nothing qualifies.",
    "Do not use tools. Do not wrap the answer in code fences.",
    "",
    "<turn>",
    body,
    "</turn>",
  ].join("\n");
}

/** Keep only items whose quote is verbatim in the cited message. */
export function parseCalloutReply(raw: string, sources: readonly CalloutSource[]): Callout[] {
  const bySeq = new Map(sources.map((source) => [source.seq, norm(source.text)]));
  const out: Callout[] = [];
  for (const line of raw.split("\n")) {
    const match = line.trim().match(/^([a-z-]+)\s*\|\s*#?(\d+)\s*\|\s*(.+)$/i);
    if (!match) continue;
    const kind = match[1]!.toLowerCase() as CalloutKind;
    const seq = Number(match[2]);
    const quote = norm(match[3]!.replace(/^["“'`]+|["”'`]+$/g, "").replace(/\*\*|__/g, ""));
    const text = bySeq.get(seq)?.replace(/\*\*|__/g, "");
    if (!CALLOUT_KINDS.includes(kind) || !text || quote.length < 8 || !text.includes(quote)) continue;
    out.push({ id: `${seq}:${kind}:m${out.length}`, kind, quote: clip(quote), seq, source: "model" });
  }
  return rankCallouts(out);
}

/** Merge model items over heuristic ones, deduping overlapping quotes. */
export function mergeCallouts(heuristic: readonly Callout[], model: readonly Callout[]): Callout[] {
  const covered = (a: string, b: string) => a.includes(b) || b.includes(a);
  const extra = model.filter((item) => !heuristic.some((h) => h.seq === item.seq && covered(h.quote.toLowerCase(), item.quote.toLowerCase())));
  return rankCallouts([...heuristic, ...extra]);
}
