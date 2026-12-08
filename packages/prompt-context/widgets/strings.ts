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

  sectionSize: "Size",
  inPrompt: "In the first prompt",
  onDemand: "Loaded on demand",
  keptOut: "Kept out",
  tokens: "≈ {count} tokens",
  sizeHint: "Estimated at four characters per token. This is Polyth's part only: the harness's own prompt and tools, your instruction files, plugins and connectors are not included.",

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

  sectionSize: "Розмір",
  inPrompt: "У першому промпті",
  onDemand: "На вимогу",
  keptOut: "Не надсилається",
  tokens: "≈ {count} токенів",
  sizeHint: "Оцінка: чотири символи на токен. Це лише частина Polyth: власний промпт та інструменти харнеса, ваші файли інструкцій, плагіни й конектори сюди не входять.",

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
};

const LOCALES: Record<string, Partial<ContextStrings>> = { uk };

export function contextStrings(locale: string): ContextStrings {
  const own = LOCALES[locale] ?? LOCALES[locale.split("-")[0] ?? ""];
  return own ? { ...en, ...own } : en;
}

export const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match);

/** 1234 → "1.2k"; small counts stay exact. */
export const compactCount = (count: number): string =>
  count < 1000 ? String(count) : `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
