// Start's own handbook page and its first announcement. Other packages
// contribute theirs the same way (host.services.get(PACKAGE_GUIDES)).
import type { PackageGuideContribution } from "@polyth/plugins";

export const startGuide: PackageGuideContribution = {
  packageId: "start",
  title: { en: "Start", uk: "Старт" },
  summary: {
    en: "The guide agent: handbook answers, what's new with visual guides, weekly digest.",
    uk: "Агент-провідник: відповіді з довідника, що нового з візуальними гайдами, тижневий підсумок.",
  },
  keywords: ["start", "help", "guide", "what's new", "digest", "старт", "допомога", "довідка", "що нового"],
  page: `Start is a Polyth Agent every person gets, named Start, with a compass glyph. It lives in the person's own private folder (the Personal project, or their "Only me" room) and is listed on the Agents page.

What it does
- Answers "how do I…" questions from this handbook: each package adds its own page.
- What's new: a window with each new feature, its picture and a "Show me" button that points at the real controls with arrows and captions. Unseen features also get a small "New" mark where they live. A single new feature with a guide opens that guide by itself, and Start can offer it in chat as a "Show me" button.
- Weekly digest, Monday morning in the person's time zone: one line of recognition, up to three suggestions. A quiet week sends nothing.

Where
- Start button (compass) on the rails opens a conversation with Start.
- What's new opens from the "What's new" command, or by itself when something new arrived.
- Start's files are in .agents/start/ of its folder; profile/tuning.md holds its settings (digest every 1/2/4 weeks or off, tone, length, topics). Edit it freely.

Limits
- Start never makes itself louder or more expensive without asking. Deleting the agent on the Agents page stops it; it is not recreated until the person asks.`,
  news: [
    {
      // The phone composer is the shell's own; Start speaks for the shell.
      id: "phone-composer",
      date: "2026-12-28",
      device: "phone",
      icon: "options",
      where: { en: "The composer on a phone", uk: "Композер на телефоні" },
      title: { en: "Two looks of the composer, buttons of your own", uk: "Два вигляди композера, кнопки ваші" },
      body: {
        en: "A compact row while you are not writing, the full one once you touch the field. Arrange the buttons of each: “+”, “Edit buttons”.",
        uk: "Компактний рядок, поки не пишете, і повний, щойно торкнулися поля. Кнопки для кожного розставте окремо: «+», «Налаштувати кнопки».",
      },
      media: { kind: "pattern", pattern: "composer-looks" },
      spotlight: [
        {
          place: "chat/composer",
          anchors: [".composer-add-trigger"],
          title: { en: "Start with “+”", uk: "Почніть із «+»" },
          body: {
            en: "Its last row, “Edit buttons”, opens the composer's editor. Holding a button of the composer leads there too.",
            uk: "Останній рядок меню, «Налаштувати кнопки», відкриває редактор. Туди ж веде довге натискання на кнопку композера.",
          },
          prefer: "top",
        },
        {
          place: "composer/compact",
          anchors: ["[data-guide=\"composer:view-compact\"]"],
          title: { en: "Compact", uk: "Компактний" },
          body: { en: "The composer while you are not writing. Keep only what you need most in this row.", uk: "Такий композер, поки ви не пишете. Лишіть у рядку найпотрібніше." },
          prefer: "top",
        },
        {
          place: "composer/full",
          anchors: ["[data-guide=\"composer:view-full\"]"],
          title: { en: "Full", uk: "Повний" },
          body: { en: "The composer once you touch the field. It has more room and buttons of its own.", uk: "Такий він, коли ви торкнулися поля. Тут місця більше, і кнопки свої." },
          prefer: "top",
        },
      ],
    },
    {
      id: "meet-start",
      date: "2026-12-19",
      title: { en: "Meet Start, your guide", uk: "Знайомтеся: Старт, ваш провідник" },
      body: {
        en: "Ask Start how anything in Polyth works, see what's new with guides like this one, and get a short weekly digest.",
        uk: "Питайте Старт, як працює будь-що в Polyth, дивіться, що нового, з такими гайдами, і отримуйте короткий тижневий підсумок.",
      },
      icon: "compass",
      where: { en: "Agents, Start", uk: "Агенти, Старт" },
      media: { kind: "pattern", pattern: "compass" },
      badge: ["[data-guide=\"capability:start\"]"],
      spotlight: [
        {
          anchors: ["[data-guide=\"capability:start\"]"],
          title: { en: "Start lives here", uk: "Старт живе тут" },
          body: {
            en: "Open it to ask anything. It answers from the handbook and points at the right place.",
            uk: "Відкрийте, щоб спитати будь-що. Він відповідає з довідника й показує потрібне місце.",
          },
          prefer: "left",
        },
        {
          anchors: ["[data-guide=\"capability:schedule\"]"],
          title: { en: "Start is among your Agents", uk: "Старт — серед ваших агентів" },
          body: {
            en: "Open Agents to pause it, change its model or read its digests.",
            uk: "Відкрийте «Агенти», щоб призупинити його, змінити модель або читати підсумки.",
          },
          prefer: "left",
        },
      ],
    },
  ],
};
