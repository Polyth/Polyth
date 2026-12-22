/**
 * Phrase catalogs for the Today and Path screens. `uk` and `en` are authored;
 * the other ten locales are machine-translated and need a native review before
 * release (like `outreachCopy.ts`). Placeholders: {n} {title} {pct} {goal}
 * {label} {value} {days} {planned} {done} {due}. `uk` and `en` are plain
 * sentences: no shares, no counts of days, no dashes between clauses. The last
 * sentence is the news (`cheerParts`). The other ten still carry the numbers.
 */
export type PhraseId =
  | "firstDay" | "milestone" | "record" | "monthAgo" | "comeback" | "weeksInRow" | "strongWeek"
  | "nth" | "easyDone" | "easyOffer" | "allDone" | "nothingPlanned" | "progress";

export const PHRASE_IDS: readonly PhraseId[] = [
  "firstDay", "milestone", "record", "monthAgo", "comeback", "weeksInRow", "strongWeek",
  "nth", "easyDone", "easyOffer", "allDone", "nothingPlanned", "progress",
];

export type PhraseCatalog = Record<PhraseId, string>;

const uk: PhraseCatalog = {
  firstDay: "Перший день. Малий крок зараз важить більше за великий колись.",
  milestone: "Ти вже помітно ближче до «{goal}». Це зроблено твоїми кроками.",
  record: "Новий найкращий результат. {label}: {value}.",
  monthAgo: "Місяць тому {value} було межею. Сьогодні це звичайний день.",
  comeback: "Повернутися до плану і означає мати звичку. Крок зроблено.",
  weeksInRow: "Ще один тиждень, у якому практика була більшість днів. Так і будується звичка.",
  strongWeek: "Цього тижня практика була більшість днів. Це вже ритм.",
  nth: "«{title}» знову зроблено. Так це й стає частиною тебе.",
  easyDone: "Важкий день, а крок є. Легка версія теж практика.",
  easyOffer: "Важкий день? Легка версія теж рахується.",
  allDone: "Усе заплановане на сьогодні зроблено. Можна видихнути.",
  nothingPlanned: "Сьогодні нічого не заплановано. Відпочинок теж частина плану.",
  progress: "Дещо на сьогодні вже зроблено.",
};

const en: PhraseCatalog = {
  firstDay: "First day. A small step now beats a big one someday.",
  milestone: "You are clearly closer to “{goal}” now. Your steps did this.",
  record: "A new best. {label}: {value}.",
  monthAgo: "A month ago {value} was the limit. Today it is an ordinary day.",
  comeback: "Coming back to the plan is what a habit looks like. Step done.",
  weeksInRow: "Another week with practice on most days. This is how a habit is built.",
  strongWeek: "You practiced on most days this week. That's already a rhythm.",
  nth: "“{title}” is done once more. It's becoming part of who you are.",
  easyDone: "A hard day, and there's still a step. The easy version counts too.",
  easyOffer: "A hard day? The easy version counts too.",
  allDone: "Everything planned for today is done. You can breathe out.",
  nothingPlanned: "Nothing planned today. Rest is part of the plan.",
  progress: "Some of today is already done.",
};

// Machine-translated: needs native review.
const de: PhraseCatalog = {
  firstDay: "Erster Tag. Ein kleiner Schritt jetzt zählt mehr als ein großer irgendwann.",
  milestone: "{pct} % des Weges zu „{goal}“. Das haben deine Schritte geschafft.",
  record: "Neue Bestleistung: {label} — {value}.",
  monthAgo: "Vor einem Monat war {value} die Grenze. Heute ist das ein ganz normaler Tag.",
  comeback: "Zurück zum Plan zu finden, ist Gewohnheit in Aktion. Schritt getan.",
  weeksInRow: "Woche {n} in Folge mit mindestens vier Tagen Praxis. So entsteht eine Gewohnheit.",
  strongWeek: "{days} von {planned} Tagen diese Woche — das ist schon ein Rhythmus.",
  nth: "Das war {n}-mal: „{title}“. Es wird Teil von dir.",
  easyDone: "Ein schwerer Tag, und der Schritt ist trotzdem da. Die leichte Version zählt auch.",
  easyOffer: "Ein schwerer Tag? Die leichte Version zählt auch.",
  allDone: "Alles Geplante für heute ist erledigt. Du kannst durchatmen.",
  nothingPlanned: "Heute ist nichts geplant. Ruhe gehört zum Plan.",
  progress: "Heute {done} von {due} erledigt.",
};

const fr: PhraseCatalog = {
  firstDay: "Premier jour. Un petit pas maintenant vaut mieux qu'un grand pas un jour.",
  milestone: "{pct} % du chemin vers « {goal} ». Ce sont tes pas qui l'ont fait.",
  record: "Nouveau record : {label} — {value}.",
  monthAgo: "Il y a un mois, {value} était la limite. Aujourd'hui, c'est une journée ordinaire.",
  comeback: "Revenir au plan, c'est ça une habitude en action. Pas fait.",
  weeksInRow: "Semaine {n} d'affilée avec au moins quatre jours de pratique. C'est ainsi que se construit une habitude.",
  strongWeek: "{days} jours sur {planned} cette semaine — c'est déjà un rythme.",
  nth: "Déjà {n} fois : « {title} ». Ça devient une part de toi.",
  easyDone: "Une journée difficile, et pourtant un pas. La version facile compte aussi.",
  easyOffer: "Une journée difficile ? La version facile compte aussi.",
  allDone: "Tout ce qui était prévu aujourd'hui est fait. Tu peux souffler.",
  nothingPlanned: "Rien de prévu aujourd'hui. Le repos fait partie du plan.",
  progress: "{done} sur {due} faits aujourd'hui.",
};

const pl: PhraseCatalog = {
  firstDay: "Pierwszy dzień. Mały krok teraz znaczy więcej niż wielki kiedyś.",
  milestone: "{pct}% drogi do „{goal}”. To zrobiły twoje kroki.",
  record: "Nowy rekord: {label} — {value}.",
  monthAgo: "Miesiąc temu {value} było granicą. Dziś to zwykły dzień.",
  comeback: "Powrót do planu to właśnie nawyk w działaniu. Krok zrobiony.",
  weeksInRow: "{n}. tydzień z rzędu z co najmniej czterema dniami praktyki. Tak buduje się nawyk.",
  strongWeek: "{days} z {planned} dni w tym tygodniu — to już rytm.",
  nth: "To już {n}. raz: „{title}”. Staje się to częścią ciebie.",
  easyDone: "Trudny dzień, a krok jest. Łatwa wersja też się liczy.",
  easyOffer: "Trudny dzień? Łatwa wersja też się liczy.",
  allDone: "Wszystko zaplanowane na dziś jest zrobione. Możesz odetchnąć.",
  nothingPlanned: "Dziś nic nie zaplanowano. Odpoczynek to część planu.",
  progress: "Dziś zrobione: {done} z {due}.",
};

const ptBR: PhraseCatalog = {
  firstDay: "Primeiro dia. Um pequeno passo agora vale mais que um grande algum dia.",
  milestone: "{pct}% do caminho até “{goal}”. Foram os seus passos.",
  record: "Novo recorde: {label} — {value}.",
  monthAgo: "Um mês atrás, {value} era o limite. Hoje é um dia comum.",
  comeback: "Voltar ao plano é o hábito em ação. Passo dado.",
  weeksInRow: "Semana {n} seguida com pelo menos quatro dias de prática. É assim que um hábito se constrói.",
  strongWeek: "{days} de {planned} dias nesta semana — já é um ritmo.",
  nth: "Já são {n} vezes: “{title}”. Isso está virando parte de você.",
  easyDone: "Um dia difícil, e ainda assim um passo. A versão fácil também conta.",
  easyOffer: "Dia difícil? A versão fácil também conta.",
  allDone: "Tudo o que estava planejado para hoje foi feito. Pode respirar.",
  nothingPlanned: "Nada planejado para hoje. Descansar faz parte do plano.",
  progress: "{done} de {due} feitos hoje.",
};

const it: PhraseCatalog = {
  firstDay: "Primo giorno. Un piccolo passo adesso vale più di uno grande un giorno.",
  milestone: "{pct}% della strada verso «{goal}». Lo hanno fatto i tuoi passi.",
  record: "Nuovo record: {label} — {value}.",
  monthAgo: "Un mese fa {value} era il limite. Oggi è una giornata qualunque.",
  comeback: "Tornare al piano è l'abitudine in azione. Passo fatto.",
  weeksInRow: "Settimana {n} di fila con almeno quattro giorni di pratica. Così si costruisce un'abitudine.",
  strongWeek: "{days} giorni su {planned} questa settimana — è già un ritmo.",
  nth: "Sono {n} volte: «{title}». Sta diventando parte di te.",
  easyDone: "Una giornata difficile, eppure un passo c'è. Anche la versione facile conta.",
  easyOffer: "Giornata difficile? Anche la versione facile conta.",
  allDone: "Tutto quello che era previsto per oggi è fatto. Puoi respirare.",
  nothingPlanned: "Oggi non c'è niente in programma. Il riposo fa parte del piano.",
  progress: "Oggi fatti {done} su {due}.",
};

const es: PhraseCatalog = {
  firstDay: "Primer día. Un pequeño paso ahora vale más que uno grande algún día.",
  milestone: "{pct}% del camino hacia «{goal}». Lo lograron tus pasos.",
  record: "Nuevo récord: {label} — {value}.",
  monthAgo: "Hace un mes {value} era el límite. Hoy es un día cualquiera.",
  comeback: "Volver al plan es el hábito en acción. Paso dado.",
  weeksInRow: "Semana {n} seguida con al menos cuatro días de práctica. Así se construye un hábito.",
  strongWeek: "{days} de {planned} días esta semana: ya es un ritmo.",
  nth: "Ya van {n} veces: «{title}». Se está volviendo parte de ti.",
  easyDone: "Un día difícil, y aun así hay un paso. La versión fácil también cuenta.",
  easyOffer: "¿Un día difícil? La versión fácil también cuenta.",
  allDone: "Todo lo planeado para hoy está hecho. Puedes respirar.",
  nothingPlanned: "Hoy no hay nada planeado. El descanso es parte del plan.",
  progress: "Hoy hechos {done} de {due}.",
};

const zhCN: PhraseCatalog = {
  firstDay: "第一天。现在迈出的小小一步，胜过将来某天的一大步。",
  milestone: "已完成通往“{goal}”道路的 {pct}%。这是你一步一步走出来的。",
  record: "新的最佳成绩：{label} — {value}。",
  monthAgo: "一个月前，{value} 还是极限。今天，这只是平常的一天。",
  comeback: "回到计划，这就是习惯在发挥作用。这一步完成了。",
  weeksInRow: "连续第 {n} 周每周至少练习四天。习惯就是这样养成的。",
  strongWeek: "本周 {planned} 天中有 {days} 天——这已经是节奏了。",
  nth: "这是第 {n} 次：“{title}”。它正在成为你的一部分。",
  easyDone: "艰难的一天，你仍然迈出了一步。简易版本同样算数。",
  easyOffer: "今天很难？简易版本同样算数。",
  allDone: "今天计划的事情都完成了。可以松一口气了。",
  nothingPlanned: "今天没有安排。休息也是计划的一部分。",
  progress: "今天已完成 {done}/{due}。",
};

const bg: PhraseCatalog = {
  firstDay: "Първи ден. Малката крачка сега струва повече от голямата някой ден.",
  milestone: "{pct}% от пътя към „{goal}“. Това са направили твоите крачки.",
  record: "Нов най-добър резултат: {label} — {value}.",
  monthAgo: "Преди месец {value} беше границата. Днес това е обикновен ден.",
  comeback: "Връщането към плана е навикът в действие. Крачката е направена.",
  weeksInRow: "{n}-а седмица поред с поне четири дни практика. Така се изгражда навик.",
  strongWeek: "{days} от {planned} дни тази седмица — това вече е ритъм.",
  nth: "Това е {n}-и път: „{title}“. Така то става част от теб.",
  easyDone: "Труден ден, а крачката я има. Лесната версия също се брои.",
  easyOffer: "Труден ден? Лесната версия също се брои.",
  allDone: "Всичко планирано за днес е направено. Можеш да си поемеш дъх.",
  nothingPlanned: "Днес нищо не е планирано. Почивката е част от плана.",
  progress: "Днес са направени {done} от {due}.",
};

const ar: PhraseCatalog = {
  firstDay: "اليوم الأول. خطوة صغيرة الآن أفضل من خطوة كبيرة يوماً ما.",
  milestone: "{pct}% من الطريق إلى «{goal}». خطواتك هي التي فعلت ذلك.",
  record: "أفضل نتيجة جديدة: {label} — {value}.",
  monthAgo: "قبل شهر كان {value} هو الحد. اليوم أصبح يوماً عادياً.",
  comeback: "العودة إلى الخطة هي العادة وهي تعمل. تمت الخطوة.",
  weeksInRow: "الأسبوع {n} على التوالي بأربعة أيام ممارسة على الأقل. هكذا تُبنى العادة.",
  strongWeek: "{days} من {planned} أيام هذا الأسبوع — هذا إيقاع بالفعل.",
  nth: "هذه المرة {n}: «{title}». إنها تصبح جزءاً منك.",
  easyDone: "يوم صعب، ومع ذلك هناك خطوة. النسخة السهلة تُحتسب أيضاً.",
  easyOffer: "يوم صعب؟ النسخة السهلة تُحتسب أيضاً.",
  allDone: "كل ما خُطط لهذا اليوم أُنجز. يمكنك أن تتنفس.",
  nothingPlanned: "لا شيء مخطط اليوم. الراحة جزء من الخطة.",
  progress: "أُنجز اليوم {done} من {due}.",
};

const pt: PhraseCatalog = {
  firstDay: "Primeiro dia. Um pequeno passo agora vale mais do que um grande um dia.",
  milestone: "{pct}% do caminho até «{goal}». Foram os teus passos.",
  record: "Novo recorde: {label} — {value}.",
  monthAgo: "Há um mês {value} era o limite. Hoje é um dia comum.",
  comeback: "Voltar ao plano é o hábito em ação. Passo dado.",
  weeksInRow: "Semana {n} seguida com pelo menos quatro dias de prática. É assim que se constrói um hábito.",
  strongWeek: "{days} de {planned} dias esta semana — já é um ritmo.",
  nth: "Já são {n} vezes: «{title}». Está a tornar-se parte de ti.",
  easyDone: "Um dia difícil, e ainda assim há um passo. A versão fácil também conta.",
  easyOffer: "Dia difícil? A versão fácil também conta.",
  allDone: "Tudo o que estava planeado para hoje está feito. Podes respirar.",
  nothingPlanned: "Nada planeado para hoje. Descansar faz parte do plano.",
  progress: "{done} de {due} feitos hoje.",
};

/** Catalog ids match the package's other 12 locales. */
export const phraseCatalogs: Record<string, PhraseCatalog> = {
  uk, en, de, fr, pl, "pt-BR": ptBR, it, es, "zh-CN": zhCN, bg, ar, pt,
};
