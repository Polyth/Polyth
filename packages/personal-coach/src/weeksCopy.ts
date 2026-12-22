/**
 * Copy of the weekly summary (`weeks.ts`). `uk` and `en` are authored; the
 * other ten locales are machine-translated and need a native review before
 * release (like `phrasesCopy.ts` and `outreachCopy.ts`). Placeholders: {days}
 * {planned} {a} {b} {title} {time} {from} {to} {unit}.
 */
export type WeekCopyId =
  | "daysPhrase" | "daysNone" | "obsMorning" | "obsEvening"
  | "focusTime" | "focusRaise" | "focusEasy" | "reasonTime" | "reasonRaise" | "reasonEasy"
  | "unitMin" | "discussShown";

export const WEEK_COPY_IDS: readonly WeekCopyId[] = [
  "daysPhrase", "daysNone", "obsMorning", "obsEvening", "focusTime", "focusRaise", "focusEasy",
  "reasonTime", "reasonRaise", "reasonEasy", "unitMin", "discussShown",
];

/**
 * How the week went, said plainly. A catalog that has these never says the
 * count of days; one without them falls back to `daysPhrase`.
 */
export type WeekDaysCopyId = "daysQuiet" | "daysSome" | "daysMost";

export type WeekCopy = Record<WeekCopyId, string> & Partial<Record<WeekDaysCopyId, string>>;

const uk: WeekCopy = {
  daysPhrase: "{days} з {planned} днів із практикою. Це вже ритм, а не випадковість.",
  daysQuiet: "Тихий тиждень. Наступний можна почати з малого.",
  daysSome: "Цього тижня знайшлося місце для практики.",
  daysMost: "Цього тижня практика була більшість днів. Це вже ритм.",
  daysNone: "Цього тижня нічого не було заплановано.",
  obsMorning: "Зранку ти практикуєш більше: у середньому {a} хв проти {b} хв ввечері.",
  obsEvening: "Ввечері ти практикуєш більше: у середньому {a} хв проти {b} хв зранку.",
  focusTime: "Перенести «{title}» на {time}",
  focusRaise: "Збільшити «{title}» з {from} до {to}",
  focusEasy: "Легка версія для «{title}» у важкі дні",
  reasonTime: "У цей час практики виходить більше.",
  reasonRaise: "Останні практики давалися легко.",
  reasonEasy: "Цього тижня двічі було важко.",
  unitMin: "хв",
  discussShown: "Обговорити підсумок тижня",
};

const en: WeekCopy = {
  daysPhrase: "{days} of {planned} days with practice. That is a rhythm, not luck.",
  daysQuiet: "A quiet week. The next one can start small.",
  daysSome: "You found room for practice this week.",
  daysMost: "You practiced on most days this week. That is already a rhythm.",
  daysNone: "Nothing was planned this week.",
  obsMorning: "You practice more in the morning: {a} min on average against {b} min in the evening.",
  obsEvening: "You practice more in the evening: {a} min on average against {b} min in the morning.",
  focusTime: "Move “{title}” to {time}",
  focusRaise: "Raise “{title}” from {from} to {to}",
  focusEasy: "Easy version of “{title}” on hard days",
  reasonTime: "You get more practice done at that time.",
  reasonRaise: "The last sessions felt easy.",
  reasonEasy: "It was hard twice this week.",
  unitMin: "min",
  discussShown: "Let's talk about my week",
};

const de: WeekCopy = {
  daysPhrase: "{days} von {planned} Tagen mit Übung. Das ist ein Rhythmus, kein Zufall.",
  daysNone: "Diese Woche war nichts geplant.",
  obsMorning: "Morgens übst du mehr: durchschnittlich {a} Min. gegenüber {b} Min. abends.",
  obsEvening: "Abends übst du mehr: durchschnittlich {a} Min. gegenüber {b} Min. morgens.",
  focusTime: "„{title}“ auf {time} verschieben",
  focusRaise: "„{title}“ steigern: {from} → {to}",
  focusEasy: "Leichte Version von „{title}“ an schweren Tagen",
  reasonTime: "Zu dieser Zeit schaffst du mehr.",
  reasonRaise: "Die letzten Einheiten fielen leicht.",
  reasonEasy: "Diese Woche war es zweimal schwer.",
  unitMin: "Min.",
  discussShown: "Die Woche besprechen",
};

const fr: WeekCopy = {
  daysPhrase: "{days} jours sur {planned} avec pratique. C’est un rythme, pas un hasard.",
  daysNone: "Rien n’était prévu cette semaine.",
  obsMorning: "Tu pratiques plus le matin : {a} min en moyenne contre {b} min le soir.",
  obsEvening: "Tu pratiques plus le soir : {a} min en moyenne contre {b} min le matin.",
  focusTime: "Déplacer « {title} » à {time}",
  focusRaise: "Augmenter « {title} » : {from} → {to}",
  focusEasy: "Version facile de « {title} » les jours difficiles",
  reasonTime: "À ce moment-là, tu en fais davantage.",
  reasonRaise: "Les dernières séances étaient faciles.",
  reasonEasy: "Cela a été dur deux fois cette semaine.",
  unitMin: "min",
  discussShown: "Parler de ma semaine",
};

const pl: WeekCopy = {
  daysPhrase: "{days} z {planned} dni z praktyką. To rytm, a nie przypadek.",
  daysNone: "W tym tygodniu nic nie było zaplanowane.",
  obsMorning: "Rano ćwiczysz więcej: średnio {a} min wobec {b} min wieczorem.",
  obsEvening: "Wieczorem ćwiczysz więcej: średnio {a} min wobec {b} min rano.",
  focusTime: "Przenieś „{title}” na {time}",
  focusRaise: "Zwiększ „{title}”: {from} → {to}",
  focusEasy: "Łatwa wersja „{title}” w trudne dni",
  reasonTime: "O tej porze robisz więcej.",
  reasonRaise: "Ostatnie sesje szły łatwo.",
  reasonEasy: "W tym tygodniu dwa razy było ciężko.",
  unitMin: "min",
  discussShown: "Omów mój tydzień",
};

const ptBR: WeekCopy = {
  daysPhrase: "{days} de {planned} dias com prática. Isso é ritmo, não sorte.",
  daysNone: "Nada estava planejado nesta semana.",
  obsMorning: "Você pratica mais de manhã: {a} min em média contra {b} min à noite.",
  obsEvening: "Você pratica mais à noite: {a} min em média contra {b} min de manhã.",
  focusTime: "Mover “{title}” para {time}",
  focusRaise: "Aumentar “{title}”: {from} → {to}",
  focusEasy: "Versão fácil de “{title}” nos dias difíceis",
  reasonTime: "Nesse horário você rende mais.",
  reasonRaise: "As últimas práticas foram fáceis.",
  reasonEasy: "Foi difícil duas vezes nesta semana.",
  unitMin: "min",
  discussShown: "Conversar sobre a minha semana",
};

const it: WeekCopy = {
  daysPhrase: "{days} giorni su {planned} con pratica. È un ritmo, non fortuna.",
  daysNone: "Questa settimana non era previsto nulla.",
  obsMorning: "Pratichi di più al mattino: {a} min in media contro {b} min la sera.",
  obsEvening: "Pratichi di più la sera: {a} min in media contro {b} min la mattina.",
  focusTime: "Sposta «{title}» alle {time}",
  focusRaise: "Aumenta «{title}»: {from} → {to}",
  focusEasy: "Versione facile di «{title}» nei giorni difficili",
  reasonTime: "A quell’ora riesci a fare di più.",
  reasonRaise: "Le ultime sessioni sono state facili.",
  reasonEasy: "Questa settimana è stata dura due volte.",
  unitMin: "min",
  discussShown: "Parliamo della mia settimana",
};

const es: WeekCopy = {
  daysPhrase: "{days} de {planned} días con práctica. Eso es ritmo, no suerte.",
  daysNone: "Esta semana no había nada planeado.",
  obsMorning: "Practicas más por la mañana: {a} min de media frente a {b} min por la noche.",
  obsEvening: "Practicas más por la noche: {a} min de media frente a {b} min por la mañana.",
  focusTime: "Mover «{title}» a las {time}",
  focusRaise: "Subir «{title}»: {from} → {to}",
  focusEasy: "Versión fácil de «{title}» en los días difíciles",
  reasonTime: "A esa hora haces más.",
  reasonRaise: "Las últimas sesiones fueron fáciles.",
  reasonEasy: "Esta semana fue difícil dos veces.",
  unitMin: "min",
  discussShown: "Hablar de mi semana",
};

const zhCN: WeekCopy = {
  daysPhrase: "{planned} 天中有 {days} 天坚持练习。这是节奏，不是运气。",
  daysNone: "本周没有任何计划。",
  obsMorning: "你早上练得更多：平均 {a} 分钟，晚上为 {b} 分钟。",
  obsEvening: "你晚上练得更多：平均 {a} 分钟，早上为 {b} 分钟。",
  focusTime: "把“{title}”移到 {time}",
  focusRaise: "提高“{title}”：{from} → {to}",
  focusEasy: "困难的日子用“{title}”的轻松版",
  reasonTime: "这个时间你完成得更多。",
  reasonRaise: "最近几次练习都很轻松。",
  reasonEasy: "本周有两次很吃力。",
  unitMin: "分钟",
  discussShown: "聊聊我这一周",
};

const bg: WeekCopy = {
  daysPhrase: "{days} от {planned} дни с практика. Това е ритъм, не късмет.",
  daysNone: "Тази седмица нищо не беше планирано.",
  obsMorning: "Сутрин практикуваш повече: средно {a} мин срещу {b} мин вечер.",
  obsEvening: "Вечер практикуваш повече: средно {a} мин срещу {b} мин сутрин.",
  focusTime: "Премести „{title}“ в {time}",
  focusRaise: "Увеличи „{title}“: {from} → {to}",
  focusEasy: "Лека версия на „{title}“ в трудните дни",
  reasonTime: "В този час успяваш повече.",
  reasonRaise: "Последните практики минаха леко.",
  reasonEasy: "Тази седмица два пъти беше трудно.",
  unitMin: "мин",
  discussShown: "Да поговорим за седмицата ми",
};

const ar: WeekCopy = {
  daysPhrase: "{days} من {planned} أيام مع ممارسة. هذا إيقاع وليس حظاً.",
  daysNone: "لم يكن هناك شيء مخطط لهذا الأسبوع.",
  obsMorning: "تمارس أكثر في الصباح: {a} دقيقة في المتوسط مقابل {b} دقيقة مساءً.",
  obsEvening: "تمارس أكثر في المساء: {a} دقيقة في المتوسط مقابل {b} دقيقة صباحاً.",
  focusTime: "انقل «{title}» إلى {time}",
  focusRaise: "ارفع «{title}»: {from} ← {to}",
  focusEasy: "النسخة السهلة من «{title}» في الأيام الصعبة",
  reasonTime: "في هذا الوقت تنجز أكثر.",
  reasonRaise: "كانت الجلسات الأخيرة سهلة.",
  reasonEasy: "كان الأمر صعباً مرتين هذا الأسبوع.",
  unitMin: "د",
  discussShown: "لنتحدث عن أسبوعي",
};

const pt: WeekCopy = {
  daysPhrase: "{days} de {planned} dias com prática. Isto é ritmo, não sorte.",
  daysNone: "Nada estava planeado esta semana.",
  obsMorning: "Praticas mais de manhã: {a} min em média contra {b} min à noite.",
  obsEvening: "Praticas mais à noite: {a} min em média contra {b} min de manhã.",
  focusTime: "Mover «{title}» para as {time}",
  focusRaise: "Aumentar «{title}»: {from} → {to}",
  focusEasy: "Versão fácil de «{title}» nos dias difíceis",
  reasonTime: "A essa hora rendes mais.",
  reasonRaise: "As últimas sessões foram fáceis.",
  reasonEasy: "Esta semana foi difícil duas vezes.",
  unitMin: "min",
  discussShown: "Falar sobre a minha semana",
};

export const weekCopyCatalogs: Record<string, WeekCopy> = {
  uk, en, de, fr, pl, "pt-BR": ptBR, it, es, "zh-CN": zhCN, bg, ar, pt,
};
