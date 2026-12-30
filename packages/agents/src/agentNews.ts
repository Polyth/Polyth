// What the Agents package announces in What's new (PACKAGE_GUIDES): one card per
// feature with a guide that opens an agent's page and points at the control.
// Items of one day are shown in this order, eight at a time.
import type { GuideNewsItem } from "@polyth/plugins";

const PAGE = { en: "The agent's page", uk: "Сторінка агента" };
const TALK = { en: "The agent's conversation", uk: "Розмова з агентом" };
const MEMORY = { en: "Agent, Memory", uk: "Агент, Пам’ять" };
const PLANNER = { en: "Agent, Planner", uk: "Агент, Планувальник" };
const FIELD = "[data-guide=\"field\"]";
/** The first row where there is one, else the section's title. */
const rowOf = (section: string) => [`[data-guide="${section}"] [data-row]`, `[data-guide="${section}"] h2`];

export const agentsNews: GuideNewsItem[] = [
  {
    id: "conversation",
    date: "2026-12-28",
    icon: "chat",
    where: PAGE,
    title: { en: "You talk with an agent now", uk: "З агентом тепер розмовляють" },
    body: {
      en: "Reports, your answers and checks run in one stream, like in a messenger. New agents decide themselves when to start a new conversation.",
      uk: "Звіти, ваші відповіді й перевірки йдуть однією стрічкою, як у месенджері. Нові агенти самі вирішують, коли почати нову розмову.",
    },
    media: { kind: "pattern", pattern: "talk" },
    badge: ["[data-guide=\"capability:schedule\"]"],
    spotlight: [
      {
        place: "agents/talk",
        anchors: [FIELD],
        title: { en: "Write to the agent here", uk: "Пишіть агентові тут" },
        body: { en: "It answers in the same stream its reports are in.", uk: "Він відповідає в тій самій стрічці, де й звіти." },
        prefer: "top",
      },
      {
        anchors: ["[data-guide=\"view:more\"]"],
        title: { en: "Everything else is here", uk: "Усе інше тут" },
        body: { en: "The agent's settings, memory and materials.", uk: "Налаштування агента, його пам’ять і матеріали." },
      },
    ],
  },
  {
    id: "memory",
    date: "2026-12-28",
    icon: "notebook",
    where: MEMORY,
    title: { en: "See what the agent knows about you", uk: "Видно, що агент про вас знає" },
    body: {
      en: "Read every fact, correct it, pin it or add your own. Each one says which conversation it came from.",
      uk: "Прочитайте кожен факт, виправте його, закріпіть або додайте свій. Біля факту видно, з якої він розмови.",
    },
    media: { kind: "pattern", pattern: "facts" },
    spotlight: [
      {
        place: "agents/memory",
        anchors: rowOf("agent:facts"),
        title: { en: "Every fact is yours", uk: "Кожен факт ваш" },
        body: {
          en: "Pin it, correct it or make the agent forget it. Project memory has to be on.",
          uk: "Закріпіть, виправте або забудьте. Потрібна ввімкнена пам’ять проєкту.",
        },
      },
    ],
  },
  {
    id: "planner",
    date: "2026-12-28",
    icon: "schedule",
    where: PLANNER,
    title: { en: "The agent's tasks and its week", uk: "Задачі агента і його тиждень" },
    body: {
      en: "What waits for you, when the agent wakes and what it does then. Add a task for the next wake, for always or for now.",
      uk: "Що чекає на вас, коли агент прокинеться і що тоді робитиме. Додайте задачу на наступний раз, назавжди або на зараз.",
    },
    media: { kind: "pattern", pattern: "planner" },
    badge: ["[data-guide=\"view:plan\"]"],
    spotlight: [
      {
        place: "agents/talk",
        anchors: ["[data-guide=\"view:plan\"]"],
        title: { en: "The planner is here", uk: "Тут планувальник" },
        body: { en: "Open the agent's tasks. On a phone you can swipe left.", uk: "Відкрийте задачі агента. На телефоні можна змахнути ліворуч." },
      },
      {
        place: "agents/plan",
        anchors: ["[data-guide=\"agent:when\"]"],
        title: { en: "The week is under the hour", uk: "Тиждень схований під годиною" },
        body: { en: "Press it to see the coming days and change the schedule.", uk: "Натисніть, щоб побачити наступні дні й змінити розклад." },
      },
      {
        place: "agents/plan",
        anchors: ["[data-guide=\"agent:tasks\"]"],
        title: { en: "Add a task", uk: "Додайте задачу" },
        body: { en: "Write it here and choose when: at the next wake, always or now.", uk: "Напишіть її тут і оберіть коли: наступного разу, завжди чи зараз." },
        prefer: "top",
      },
    ],
  },
  {
    id: "consent",
    date: "2026-12-28",
    icon: "ask",
    where: TALK,
    title: { en: "The agent asks before it acts", uk: "Агент питає, перш ніж діяти" },
    body: {
      en: "A request stands as a message of its own: what it will do and why. Answer with a button or in your own words.",
      uk: "Прохання стоїть окремим повідомленням: що він зробить і чому. Відповідайте кнопкою або своїми словами.",
    },
    media: { kind: "pattern", pattern: "consent" },
    spotlight: [
      {
        place: "agents/talk",
        anchors: ["[data-guide=\"agent:ask\"]", FIELD],
        title: { en: "Answer in the conversation", uk: "Відповідайте в розмові" },
        body: {
          en: "Press a button on the request, or write here what to do instead.",
          uk: "Натисніть кнопку на проханні або напишіть агентові, як зробити інакше.",
        },
        prefer: "top",
      },
    ],
  },
  {
    id: "letters",
    date: "2026-12-28",
    icon: "mail",
    where: TALK,
    title: { en: "No letter leaves without you", uk: "Лист не піде без вас" },
    body: {
      en: "Edit the text yourself or say what to change. Earlier versions are kept, and sending can be cancelled.",
      uk: "Правте текст самі або скажіть, що змінити. Попередні версії зберігаються, а надсилання можна скасувати.",
    },
    media: { kind: "pattern", pattern: "letter" },
    spotlight: [
      {
        place: "agents/talk",
        anchors: [FIELD],
        title: { en: "Say what to change", uk: "Скажіть, що змінити" },
        body: {
          en: "Press Change on the letter, then write here how it should read.",
          uk: "Натисніть «Змінити» на листі й напишіть тут, яким він має бути.",
        },
        prefer: "top",
      },
    ],
  },
  {
    id: "later",
    date: "2026-12-28",
    icon: "clock",
    where: { en: "Message field, “+”", uk: "Поле повідомлення, «+»" },
    title: { en: "Write now, it reads later", uk: "Напишіть зараз, прочитає згодом" },
    body: {
      en: "Choose “With the next check” and the message waits for the agent to wake. Nothing starts now.",
      uk: "Оберіть «З наступною перевіркою», і повідомлення дочекається пробудження. Зараз нічого не запуститься.",
    },
    media: { kind: "pattern", pattern: "later" },
    spotlight: [
      {
        place: "agents/talk",
        anchors: ["[data-guide=\"field:add\"]", FIELD],
        title: { en: "A message for later", uk: "Повідомлення на потім" },
        body: { en: "Choose “With the next check” here, then write and send as usual.", uk: "Оберіть тут «З наступною перевіркою», а тоді пишіть і надсилайте як завжди." },
        prefer: "top",
      },
    ],
  },
  {
    id: "composer-model",
    date: "2026-12-28",
    icon: "model",
    where: { en: "Agent settings, Model", uk: "Налаштування агента, Модель" },
    title: { en: "The agent's composer: with a model or plain", uk: "Композер агента: з моделлю чи простий" },
    body: {
      en: "Now it is the same as in a chat: the model and harness stand over your words. “Simplified message box” leaves only the field.",
      uk: "Тепер він такий самий, як у чаті: модель і харнес стоять над текстом. «Спрощене поле повідомлення» залишає саме поле.",
    },
    media: { kind: "pattern", pattern: "composer-model" },
    spotlight: [
      {
        place: "agents/talk",
        anchors: ["[data-guide=\"field:controls\"]", FIELD],
        title: { en: "The model is in the composer", uk: "Модель просто в композері" },
        body: { en: "Choose it over your words. It is saved for the agent and works from the next message.", uk: "Обирайте її над текстом. Вибір зберігається для агента й діє з наступного повідомлення." },
        prefer: "top",
      },
      {
        place: "agents/model",
        anchors: ["[data-guide=\"agent:simple-composer\"]"],
        title: { en: "Or keep it plain", uk: "Або залиште простий" },
        body: {
          en: "With this on, only the field is left. The model is then changed here, in the settings.",
          uk: "З цим перемикачем лишається саме поле. Модель тоді змінюється тут, у налаштуваннях.",
        },
      },
    ],
  },
  {
    id: "always",
    date: "2026-12-27",
    icon: "always",
    where: PLANNER,
    title: { en: "Things that have no date", uk: "Справи, що не мають дати" },
    body: {
      en: "Add a task and choose “Always”. The agent goes over this list every time it wakes.",
      uk: "Додайте задачу й оберіть «Завжди». Агент переглядає цей список щоразу, коли прокидається.",
    },
    media: { kind: "pattern", pattern: "always" },
    spotlight: [
      {
        place: "agents/plan",
        anchors: ["[data-guide=\"agent:always\"]", "[data-guide=\"agent:tasks\"]"],
        title: { en: "And this one stays", uk: "А це назавжди" },
        body: { en: "What you add with “Always” has no end until you remove it.", uk: "Додане з «Завжди» не має кінця, доки ви самі його не приберете." },
        prefer: "top",
      },
    ],
  },
  {
    id: "forget",
    date: "2026-12-27",
    icon: "eraser",
    where: MEMORY,
    title: { en: "Forgotten stays forgotten", uk: "Забуте не повертається" },
    body: {
      en: "Press Forget on a fact and the agent cannot learn those words again. A whole conversation can be forgotten the same way.",
      uk: "Натисніть «Забути» біля факту, і агент не зможе вивчити ці слова знову. Цілу розмову можна забути так само.",
    },
    media: { kind: "pattern", pattern: "forget" },
    spotlight: [
      {
        place: "agents/memory",
        anchors: rowOf("agent:facts"),
        title: { en: "Forget one fact", uk: "Забути один факт" },
        body: { en: "Forget is next to every fact and asks once more before it acts.", uk: "«Забути» стоїть біля кожного факту й перепитує, перш ніж спрацювати." },
      },
    ],
  },
  {
    id: "handover",
    date: "2026-12-27",
    icon: "history",
    where: MEMORY,
    title: { en: "A new conversation knows the last one", uk: "Нова розмова знає про попередню" },
    body: {
      en: "The agent starts from a short summary, and when it lacks a detail it finds and rereads the old conversation itself.",
      uk: "Агент починає з короткого підсумку, а коли бракує деталей, сам знаходить і перечитує давню розмову.",
    },
    media: { kind: "pattern", pattern: "handover" },
    spotlight: [
      {
        place: "agents/memory",
        anchors: rowOf("agent:conversations"),
        title: { en: "Summaries are kept here", uk: "Підсумки зберігаються тут" },
        body: { en: "Open one to read what the agent took from that conversation.", uk: "Розгорніть будь-який, щоб прочитати, що агент узяв із тієї розмови." },
      },
    ],
  },
];
