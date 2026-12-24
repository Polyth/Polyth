// Widget-local strings. English is complete; other locales fall back to it
// key by key.
const en = {
  settingsTitle: "Context",
  pageBlurb: "What Polyth adds to the first prompt of every chat, source by source. Keep parts of it out, or let tools load on demand, per Space, project or harness.",
  loading: "Loading context sources…",
  unavailable: "Context settings are unavailable",
  readOnly: "Only Space admins can change these settings.",

  sectionScope: "Where it applies",
  scopeHint: "Sizes are shown for the project and harness chosen here. A project's profile wins over a harness's, and both win over the Space's.",
  project: "Project",
  anyProject: "Any project",
  harness: "Harness",
  anyHarness: "Any harness",
  spaceProfile: "Profile for this Space",
  projectProfile: "Profile for this project",
  harnessProfile: "Profile for this harness",
  inherit: "Same as above",
  full: "Full",
  effective: "Chats here use the {profile} profile.",

  sectionSubagents: "Subagents",
  shortSubagents: "Shorter start for subagents",
  shortSubagentsHint: "A chat another agent opens starts without the instructions meant for a person. On Claude it also has no claude.ai connectors (mail, calendar).",

  sectionSize: "Size",
  inPrompt: "In the first prompt",
  onDemand: "Loaded on demand",
  keptOut: "Kept out",
  tokens: "≈ {count} tokens",
  sizeHint: "Estimated at four characters per token. This is Polyth's part only: the harness's own prompt and tools, your instruction files, plugins and connectors are not included.",
  connectors: "claude.ai connectors",
  connectorsHint: "Claude Code loads them itself. You can turn them off in its settings.",
  connectorsOpen: "Open Claude Code settings",

  sectionProfile: "Profile",
  editing: "Edit profile",
  name: "Name",
  newProfile: "New profile",
  newProfileName: "Custom",
  deleteProfile: "Delete profile",
  fullNote: "Full sends everything and cannot be changed. Create a profile to keep parts out.",
  profileLimit: "A Space holds at most {max} profiles.",

  sectionSources: "Sources",
  sourcesHint: "Applies to new chats. A tool that loads on demand stays callable: the agent sees its name and asks for the rest.",
  allOf: "Everything from {owner}",
  stateOn: "On",
  stateLazy: "On demand",
  stateOff: "Off",
  stateMixed: "Mixed",
  locked: "Always sent",
  lockedHint: "Polyth always sends this.",
  mcpHint: "Managed in Settings → MCP.",
  sourceCount: "{count} sources",
  ownerPerson: "Your text",
  ownerPolyth: "Polyth",
  kindBehavior: "Behavior section",
  kindInstruction: "Instruction",
  kindSkill: "Skill",
  kindTool: "Tool",
  kindContext: "Context",
  kindExtension: "Extension",
  kindMcp: "MCP server",

  cardTitle: "Added by Polyth",
  cardMeasured: "First request: {count} tokens in total",
  cardShare: "Polyth's part: ≈ {count} tokens ({percent}%)",
  cardEstimate: "≈ {count} tokens in the first prompt",
  cardProfile: "{profile} profile",
  cardOpen: "Context settings",
  cardOwn: "Of this, Polyth adds",

  chatTools: "Tools",
  chatSkills: "Skills",
  chatToolsHint: "Turn a package's tools on or off for this chat",
  chatSkillsHint: "Turn skills on or off for this chat, or use one now",
  chatSearchTools: "Search tools",
  chatSearchSkills: "Search skills",
  chatOff: "{count} off",
  chatOnlyHere: "For this chat only",
  chatManage: "Manage",
  chatAllOn: "Turn all on",
  chatUseNow: "Use now",
  chatUseNamed: "Use {name} now",
  chatUseSkillText: "Use the {name} skill: ",
  chatHeld: "Off for this Space",
  chatNoMatch: "Nothing matches",
  chatNoTools: "No tools to switch here",
  chatNoSkills: "No skills yet",
  chatLoading: "Loading…",
  chatLoadFailed: "Couldn't load this chat's tools",
  chatSaveFailed: "Couldn't save the change",
  chatReadOnly: "Only Space members can change this",
  chatShared: "This chat's harness shares one tool list between its chats, so switches here can't reach it.",
};

export type ContextStrings = typeof en;

const uk: Partial<ContextStrings> = {
  settingsTitle: "Контекст",
  pageBlurb: "Що Polyth додає до першого промпту кожного чату, джерело за джерелом. Частину можна не надсилати, а інструменти підвантажувати на вимогу: для Space, проєкту чи харнеса.",
  loading: "Завантаження джерел контексту…",
  unavailable: "Налаштування контексту недоступні",
  readOnly: "Змінювати ці налаштування можуть лише адміністратори Space.",

  sectionScope: "Де це діє",
  scopeHint: "Розміри показано для вибраних тут проєкту та харнеса. Профіль проєкту має перевагу над профілем харнеса, а обидва над профілем Space.",
  project: "Проєкт",
  anyProject: "Будь-який проєкт",
  harness: "Харнес",
  anyHarness: "Будь-який харнес",
  spaceProfile: "Профіль цього Space",
  projectProfile: "Профіль цього проєкту",
  harnessProfile: "Профіль цього харнеса",
  inherit: "Як рівнем вище",
  full: "Повний",
  effective: "Чати тут використовують профіль «{profile}».",

  sectionSubagents: "Субагенти",
  shortSubagents: "Коротший старт для субагентів",
  shortSubagentsHint: "Чат, який відкрив інший агент, починається без інструкцій для людини. У Claude він також не має конекторів claude.ai (пошта, календар).",

  sectionSize: "Розмір",
  inPrompt: "У першому промпті",
  onDemand: "На вимогу",
  keptOut: "Не надсилається",
  tokens: "≈ {count} токенів",
  sizeHint: "Оцінка: чотири символи на токен. Це лише частина Polyth: власний промпт та інструменти харнеса, ваші файли інструкцій, плагіни й конектори сюди не входять.",
  connectors: "Конектори claude.ai",
  connectorsHint: "Claude Code завантажує їх сам. Вимкнути їх можна в його налаштуваннях.",
  connectorsOpen: "Відкрити налаштування Claude Code",

  sectionProfile: "Профіль",
  editing: "Редагувати профіль",
  name: "Назва",
  newProfile: "Новий профіль",
  newProfileName: "Власний",
  deleteProfile: "Видалити профіль",
  fullNote: "Повний профіль надсилає все і не змінюється. Створіть профіль, щоб щось не надсилати.",
  profileLimit: "У Space може бути щонайбільше {max} профілів.",

  sectionSources: "Джерела",
  sourcesHint: "Діє для нових чатів. Інструмент «на вимогу» лишається доступним: агент бачить його назву і запитує решту.",
  allOf: "Усе від {owner}",
  stateOn: "Увімк.",
  stateLazy: "На вимогу",
  stateOff: "Вимк.",
  stateMixed: "Змішано",
  locked: "Надсилається завжди",
  lockedHint: "Polyth завжди це надсилає.",
  mcpHint: "Керується в Settings → MCP.",
  sourceCount: "Джерел: {count}",
  ownerPerson: "Ваш текст",
  kindBehavior: "Секція поведінки",
  kindInstruction: "Інструкція",
  kindSkill: "Скіл",
  kindTool: "Інструмент",
  kindContext: "Контекст",
  kindExtension: "Розширення",
  kindMcp: "MCP-сервер",

  cardTitle: "Додає Polyth",
  cardMeasured: "Перший запит: {count} токенів загалом",
  cardShare: "Частина Polyth: ≈ {count} токенів ({percent}%)",
  cardEstimate: "≈ {count} токенів у першому промпті",
  cardProfile: "Профіль «{profile}»",
  cardOpen: "Налаштування контексту",
  cardOwn: "З них додає Polyth",

  chatTools: "Інструменти",
  chatSkills: "Скіли",
  chatToolsHint: "Увімкнути чи вимкнути інструменти пакета в цьому чаті",
  chatSkillsHint: "Увімкнути чи вимкнути скіли в цьому чаті або використати одразу",
  chatSearchTools: "Пошук інструментів",
  chatSearchSkills: "Пошук скілів",
  chatOff: "{count} вимк.",
  chatOnlyHere: "Лише для цього чату",
  chatManage: "Керувати",
  chatAllOn: "Увімкнути всі",
  chatUseNow: "Використати",
  chatUseNamed: "Використати {name} зараз",
  chatUseSkillText: "Використай скіл {name}: ",
  chatHeld: "Вимкнено для цього Space",
  chatNoMatch: "Нічого не знайдено",
  chatNoTools: "Тут немає інструментів для перемикання",
  chatNoSkills: "Скілів ще немає",
  chatLoading: "Завантаження…",
  chatLoadFailed: "Не вдалося завантажити інструменти чату",
  chatSaveFailed: "Не вдалося зберегти зміну",
  chatReadOnly: "Змінювати можуть лише учасники Space",
  chatShared: "Харнес цього чату має один список інструментів на всі свої чати, тож перемикачі тут до нього не дійдуть.",
};

const LOCALES: Record<string, Partial<ContextStrings>> = { uk };

export function contextStrings(locale: string): ContextStrings {
  const own = LOCALES[locale] ?? LOCALES[locale.split("-")[0] ?? ""];
  return own ? { ...en, ...own } : en;
}

/** `harness-runtime` → "Harness runtime": package ids are the only name the
 *  widgets have for a source's owner. */
export const ownerName = (owner: string, t: ContextStrings): string => {
  if (owner === "person") return t.ownerPerson;
  if (owner === "polyth") return t.ownerPolyth;
  const words = owner.replace(/[-_.]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : owner;
};

export const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match);

/** 1234 → "1.2k"; small counts stay exact. */
export const compactCount = (count: number): string =>
  count < 1000 ? String(count) : `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
