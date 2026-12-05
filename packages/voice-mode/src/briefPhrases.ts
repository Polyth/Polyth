// The templates of the spoken session brief (`brief.ts`), per Polyth locale.
// Every sentence said about a session is one of these, filled with facts of
// the brief; verbatim parts replace their placeholder unchanged. Durations and
// counts follow a colon so no language has to inflect around them. The steps
// themselves are said with the narrator's phrases. English is canonical;
// `satisfies` makes a missing or extra key a type error.
import type { Locale } from "@polyth/contracts";
import { narrationPhrases, type NarrationPhrases } from "./narrationPhrases.ts";

const en = {
  idle: "I'm not working right now.",
  working: "I'm working.",
  /** {duration} is whole minutes, worded by `Intl` ("3 minutes"). */
  workingFor: "I'm working. Time so far: {duration}.",
  workingUnderMinute: "I'm working. Time so far: under a minute.",
  needsInput: "I'm waiting for you.",
  needsInputFor: "I'm waiting for you. Time since the work started: {duration}.",
  asked: "The last request: {text}",
  answer: "My last answer began: {text}",
  earlierAnswer: "Before that request, my answer began: {text}",
  permission: "I need your permission: {text}",
  question: "I have a question for you: {text}",
  options: "The options: {text}",
  secret: "A credential request needs you on screen.",
  moreRequests: "Other requests waiting: {count}.",
};

export type BriefTemplates = typeof en;
type Catalog = Record<keyof BriefTemplates, string>;

const uk = {
  idle: "Зараз я не працюю.",
  working: "Я працюю.",
  workingFor: "Я працюю. Минуло часу: {duration}.",
  workingUnderMinute: "Я працюю. Минуло часу: менше хвилини.",
  needsInput: "Я чекаю на вас.",
  needsInputFor: "Я чекаю на вас. Від початку роботи минуло: {duration}.",
  asked: "Останнє прохання: {text}",
  answer: "Моя остання відповідь починалася так: {text}",
  earlierAnswer: "До цього прохання моя відповідь починалася так: {text}",
  permission: "Мені потрібен ваш дозвіл: {text}",
  question: "У мене є запитання до вас: {text}",
  options: "Варіанти: {text}",
  secret: "Запит облікових даних потребує вашої дії на екрані.",
  moreRequests: "Інших запитів чекає: {count}.",
} satisfies Catalog;

const de = {
  idle: "Ich arbeite gerade nicht.",
  working: "Ich arbeite.",
  workingFor: "Ich arbeite. Bisherige Dauer: {duration}.",
  workingUnderMinute: "Ich arbeite. Bisherige Dauer: unter einer Minute.",
  needsInput: "Ich warte auf dich.",
  needsInputFor: "Ich warte auf dich. Zeit seit Arbeitsbeginn: {duration}.",
  asked: "Die letzte Anfrage: {text}",
  answer: "Meine letzte Antwort begann so: {text}",
  earlierAnswer: "Vor dieser Anfrage begann meine Antwort so: {text}",
  permission: "Ich brauche deine Erlaubnis: {text}",
  question: "Ich habe eine Frage an dich: {text}",
  options: "Zur Auswahl: {text}",
  secret: "Eine Anfrage nach Zugangsdaten braucht dich am Bildschirm.",
  moreRequests: "Weitere wartende Anfragen: {count}.",
} satisfies Catalog;

const fr = {
  idle: "Je ne travaille pas en ce moment.",
  working: "Je travaille.",
  workingFor: "Je travaille. Temps écoulé : {duration}.",
  workingUnderMinute: "Je travaille. Temps écoulé : moins d’une minute.",
  needsInput: "Je vous attends.",
  needsInputFor: "Je vous attends. Temps écoulé depuis le début du travail : {duration}.",
  asked: "La dernière demande : {text}",
  answer: "Ma dernière réponse commençait ainsi : {text}",
  earlierAnswer: "Avant cette demande, ma réponse commençait ainsi : {text}",
  permission: "J’ai besoin de votre autorisation : {text}",
  question: "J’ai une question pour vous : {text}",
  options: "Les choix : {text}",
  secret: "Une demande d’identifiants nécessite votre action à l’écran.",
  moreRequests: "Autres demandes en attente : {count}.",
} satisfies Catalog;

const pl = {
  idle: "Teraz nie pracuję.",
  working: "Pracuję.",
  workingFor: "Pracuję. Upłynęło: {duration}.",
  workingUnderMinute: "Pracuję. Upłynęło: mniej niż minuta.",
  needsInput: "Czekam na ciebie.",
  needsInputFor: "Czekam na ciebie. Od początku pracy upłynęło: {duration}.",
  asked: "Ostatnia prośba: {text}",
  answer: "Moja ostatnia odpowiedź zaczynała się tak: {text}",
  earlierAnswer: "Przed tą prośbą moja odpowiedź zaczynała się tak: {text}",
  permission: "Potrzebuję twojej zgody: {text}",
  question: "Mam do ciebie pytanie: {text}",
  options: "Do wyboru: {text}",
  secret: "Prośba o dane logowania wymaga twojego działania na ekranie.",
  moreRequests: "Inne oczekujące prośby: {count}.",
} satisfies Catalog;

const ptBR = {
  idle: "Não estou trabalhando agora.",
  working: "Estou trabalhando.",
  workingFor: "Estou trabalhando. Tempo até agora: {duration}.",
  workingUnderMinute: "Estou trabalhando. Tempo até agora: menos de um minuto.",
  needsInput: "Estou esperando por você.",
  needsInputFor: "Estou esperando por você. Tempo desde o início do trabalho: {duration}.",
  asked: "O último pedido: {text}",
  answer: "Minha última resposta começava assim: {text}",
  earlierAnswer: "Antes desse pedido, minha resposta começava assim: {text}",
  permission: "Preciso da sua permissão: {text}",
  question: "Tenho uma pergunta para você: {text}",
  options: "As opções: {text}",
  secret: "Um pedido de credencial precisa de você na tela.",
  moreRequests: "Outros pedidos aguardando: {count}.",
} satisfies Catalog;

const pt = {
  idle: "Não estou a trabalhar neste momento.",
  working: "Estou a trabalhar.",
  workingFor: "Estou a trabalhar. Tempo decorrido: {duration}.",
  workingUnderMinute: "Estou a trabalhar. Tempo decorrido: menos de um minuto.",
  needsInput: "Estou à sua espera.",
  needsInputFor: "Estou à sua espera. Tempo desde o início do trabalho: {duration}.",
  asked: "O último pedido: {text}",
  answer: "A minha última resposta começava assim: {text}",
  earlierAnswer: "Antes desse pedido, a minha resposta começava assim: {text}",
  permission: "Preciso da sua autorização: {text}",
  question: "Tenho uma pergunta para si: {text}",
  options: "As opções: {text}",
  secret: "Um pedido de credenciais precisa de si no ecrã.",
  moreRequests: "Outros pedidos em espera: {count}.",
} satisfies Catalog;

const it = {
  idle: "Ora non sto lavorando.",
  working: "Sto lavorando.",
  workingFor: "Sto lavorando. Tempo trascorso: {duration}.",
  workingUnderMinute: "Sto lavorando. Tempo trascorso: meno di un minuto.",
  needsInput: "Ti sto aspettando.",
  needsInputFor: "Ti sto aspettando. Tempo dall’inizio del lavoro: {duration}.",
  asked: "L’ultima richiesta: {text}",
  answer: "La mia ultima risposta iniziava così: {text}",
  earlierAnswer: "Prima di questa richiesta, la mia risposta iniziava così: {text}",
  permission: "Mi serve il tuo permesso: {text}",
  question: "Ho una domanda per te: {text}",
  options: "Le opzioni: {text}",
  secret: "Una richiesta di credenziali richiede il tuo intervento sullo schermo.",
  moreRequests: "Altre richieste in attesa: {count}.",
} satisfies Catalog;

const es = {
  idle: "Ahora no estoy trabajando.",
  working: "Estoy trabajando.",
  workingFor: "Estoy trabajando. Tiempo transcurrido: {duration}.",
  workingUnderMinute: "Estoy trabajando. Tiempo transcurrido: menos de un minuto.",
  needsInput: "Te estoy esperando.",
  needsInputFor: "Te estoy esperando. Tiempo desde que empezó el trabajo: {duration}.",
  asked: "La última petición: {text}",
  answer: "Mi última respuesta empezaba así: {text}",
  earlierAnswer: "Antes de esa petición, mi respuesta empezaba así: {text}",
  permission: "Necesito tu permiso: {text}",
  question: "Tengo una pregunta para ti: {text}",
  options: "Las opciones: {text}",
  secret: "Una solicitud de credenciales requiere tu intervención en pantalla.",
  moreRequests: "Otras solicitudes en espera: {count}.",
} satisfies Catalog;

const zhCN = {
  idle: "我现在没有在工作。",
  working: "我正在工作。",
  workingFor: "我正在工作。已用时间：{duration}。",
  workingUnderMinute: "我正在工作。已用时间：不到一分钟。",
  needsInput: "我在等你。",
  needsInputFor: "我在等你。工作开始至今：{duration}。",
  asked: "最近的请求：{text}",
  answer: "我上一次回答的开头是：{text}",
  earlierAnswer: "在这个请求之前，我回答的开头是：{text}",
  permission: "我需要你的许可：{text}",
  question: "我有一个问题要问你：{text}",
  options: "可选项：{text}",
  secret: "有一个凭据请求需要你在屏幕上处理。",
  moreRequests: "其他等待中的请求：{count}。",
} satisfies Catalog;

const bg = {
  idle: "В момента не работя.",
  working: "Работя.",
  workingFor: "Работя. Изминало време: {duration}.",
  workingUnderMinute: "Работя. Изминало време: под минута.",
  needsInput: "Чакам ви.",
  needsInputFor: "Чакам ви. Време от началото на работата: {duration}.",
  asked: "Последната заявка: {text}",
  answer: "Последният ми отговор започваше така: {text}",
  earlierAnswer: "Преди тази заявка отговорът ми започваше така: {text}",
  permission: "Трябва ми вашето разрешение: {text}",
  question: "Имам въпрос към вас: {text}",
  options: "Възможностите: {text}",
  secret: "Заявка за идентификационни данни изисква действието ви на екрана.",
  moreRequests: "Други чакащи заявки: {count}.",
} satisfies Catalog;

const ar = {
  idle: "لا أعمل الآن.",
  working: "أنا أعمل.",
  workingFor: "أنا أعمل. الوقت المنقضي: {duration}.",
  workingUnderMinute: "أنا أعمل. الوقت المنقضي: أقل من دقيقة.",
  needsInput: "أنا في انتظارك.",
  needsInputFor: "أنا في انتظارك. الوقت منذ بدء العمل: {duration}.",
  asked: "آخر طلب: {text}",
  answer: "بدأ ردّي الأخير هكذا: {text}",
  earlierAnswer: "قبل ذلك الطلب، بدأ ردّي هكذا: {text}",
  permission: "أحتاج إلى إذنك: {text}",
  question: "لديّ سؤال لك: {text}",
  options: "الخيارات: {text}",
  secret: "هناك طلب بيانات اعتماد يحتاج إليك على الشاشة.",
  moreRequests: "طلبات أخرى في الانتظار: {count}.",
} satisfies Catalog;

export const BRIEF_TEMPLATES: Readonly<Record<Locale, BriefTemplates>> = {
  en, uk, de, fr, pl, "pt-BR": ptBR, pt, it, es, "zh-CN": zhCN, bg, ar,
};

export interface BriefPhrases extends BriefTemplates {
  /** The catalog's locale: how a duration is worded. */
  locale: string;
  /** The narrator's phrases, for the step in progress. */
  steps: NarrationPhrases;
}

/** The phrases of one Polyth locale (`narrationLocale` resolves a speech
 *  language to one); English for anything else. */
export function briefPhrases(locale: string): BriefPhrases {
  const known = (BRIEF_TEMPLATES as Readonly<Record<string, BriefTemplates>>)[locale];
  const resolved = known ? locale : "en";
  return { ...(known ?? en), locale: resolved, steps: narrationPhrases(resolved) };
}
