// Package-owned copy (like the gallery's): a handful of keys, read with the
// host's current locale; unknown locales fall back to English.
type Key =
  | "start.title"
  | "start.description"
  | "start.news"
  | "start.newsDescription"
  | "start.newsTitle"
  | "start.unavailable";

const EN: Record<Key, string> = {
  "start.title": "Start",
  "start.description": "Start here: ask how anything works, see what's new, get a weekly digest.",
  "start.news": "What's new",
  "start.newsDescription": "New features with pictures and Show me guides.",
  "start.newsTitle": "Polyth",
  "start.unavailable": "Start needs the Agents package.",
};

const CATALOGS: Record<string, Record<Key, string>> = {
  en: EN,
  uk: {
    "start.title": "Старт",
    "start.description": "Почни звідси: питай, як усе працює, дивись, що нового, отримуй тижневий підсумок.",
    "start.news": "Що нового",
    "start.newsDescription": "Нові функції з картинками та гайдами «Покажи мені».",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Для Старту потрібен пакет «Агенти».",
  },
  de: {
    "start.title": "Start",
    "start.description": "Hier anfangen: fragen, wie alles funktioniert, Neues sehen, wöchentliche Übersicht erhalten.",
    "start.news": "Neuigkeiten",
    "start.newsDescription": "Neue Funktionen mit Bildern und „Zeig es mir“-Anleitungen.",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Start benötigt das Paket „Agenten“.",
  },
  fr: {
    "start.title": "Départ",
    "start.description": "Commencez ici : demandez comment tout fonctionne, voyez les nouveautés, recevez un résumé hebdomadaire.",
    "start.news": "Nouveautés",
    "start.newsDescription": "Nouvelles fonctions avec images et guides « Montrez-moi ».",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Départ nécessite le paquet Agents.",
  },
  pl: {
    "start.title": "Start",
    "start.description": "Zacznij tutaj: pytaj, jak wszystko działa, sprawdzaj nowości, dostawaj cotygodniowe podsumowanie.",
    "start.news": "Co nowego",
    "start.newsDescription": "Nowe funkcje z obrazkami i przewodnikami „Pokaż mi”.",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Start wymaga pakietu Agenci.",
  },
  "pt-BR": {
    "start.title": "Início",
    "start.description": "Comece aqui: pergunte como tudo funciona, veja as novidades e receba um resumo semanal.",
    "start.news": "Novidades",
    "start.newsDescription": "Novos recursos com imagens e guias \"Mostre-me\".",
    "start.newsTitle": "Polyth",
    "start.unavailable": "O Início precisa do pacote Agentes.",
  },
  pt: {
    "start.title": "Início",
    "start.description": "Comece aqui: pergunte como tudo funciona, veja as novidades e receba um resumo semanal.",
    "start.news": "Novidades",
    "start.newsDescription": "Novas funcionalidades com imagens e guias \"Mostrar\".",
    "start.newsTitle": "Polyth",
    "start.unavailable": "O Início precisa do pacote Agentes.",
  },
  it: {
    "start.title": "Inizio",
    "start.description": "Inizia da qui: chiedi come funziona tutto, scopri le novità, ricevi un riepilogo settimanale.",
    "start.news": "Novità",
    "start.newsDescription": "Nuove funzioni con immagini e guide \"Mostrami\".",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Inizio richiede il pacchetto Agenti.",
  },
  es: {
    "start.title": "Inicio",
    "start.description": "Empieza aquí: pregunta cómo funciona todo, mira las novedades y recibe un resumen semanal.",
    "start.news": "Novedades",
    "start.newsDescription": "Funciones nuevas con imágenes y guías \"Muéstramelo\".",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Inicio necesita el paquete Agentes.",
  },
  "zh-CN": {
    "start.title": "开始",
    "start.description": "从这里开始：询问任何功能怎么用，查看新功能，每周收到简短摘要。",
    "start.news": "新功能",
    "start.newsDescription": "带图片和“演示给我看”指引的新功能。",
    "start.newsTitle": "Polyth",
    "start.unavailable": "“开始”需要“智能体”包。",
  },
  bg: {
    "start.title": "Старт",
    "start.description": "Започни оттук: питай как работи всичко, виж какво ново, получавай седмично обобщение.",
    "start.news": "Какво ново",
    "start.newsDescription": "Нови функции с картинки и ръководства „Покажи ми“.",
    "start.newsTitle": "Polyth",
    "start.unavailable": "Старт изисква пакета „Агенти“.",
  },
  ar: {
    "start.title": "البداية",
    "start.description": "ابدأ من هنا: اسأل كيف يعمل أي شيء، واطلع على الجديد، واحصل على ملخص أسبوعي.",
    "start.news": "ما الجديد",
    "start.newsDescription": "ميزات جديدة مع صور وأدلة «أرني».",
    "start.newsTitle": "Polyth",
    "start.unavailable": "تحتاج البداية إلى حزمة الوكلاء.",
  },
};

export function startText(locale: string, key: Key): string {
  return (CATALOGS[locale] ?? CATALOGS[locale.split("-")[0]!] ?? EN)[key];
}
