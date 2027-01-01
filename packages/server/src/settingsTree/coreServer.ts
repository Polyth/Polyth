// The pages about the work itself: chats, projects, what agents follow, who
// sees what and how this Polyth is kept up to date.
import type { JsonValue } from "@polyth/contracts";
import { accountSettings, type SettingsArea, type SettingsDocument, type SettingsField } from "@polyth/plugins";

const model = (title: string, at: string, more: Partial<SettingsField> = {}): SettingsField =>
  ({ type: "model", title, at, default: null, ...more });
const compact = (preference: JsonValue): Record<string, JsonValue> => ({ "product/compactionDefault": preference });
const percents = [40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95];

const everyProject = { title: "project", get: "/api/projects" } as const;

export const sessions: SettingsArea = {
  title: "Sessions",
  about: "New chats: model, thinking, title; how many are listed; when a long one is shortened.",
  words: "chat memory compact default llm",
  documents: [accountSettings({
    defaultModel: model("Default model", "sessionDefaults/defaultModel"),
    defaultThinking: {
      type: "text", title: "Default thinking", at: "sessionDefaults/defaultThinking", default: null,
      example: "high", about: "A thinking level of that model", words: "reasoning effort variant",
    },
    defaultAgent: {
      type: "text", title: "Default agent", at: "sessionDefaults/defaultAgent", default: null,
      example: "build", about: "Role of an OpenCode agent",
    },
    smallModel: model("Small model", "sessionDefaults/smallModel", { about: "For titles, summaries and other light work" }),
    walkthroughModel: model("Walkthrough model", "sessionDefaults/walkthroughModel"),
    compaction: {
      type: "choice", title: "Chat memory", words: "compact context window shorten",
      about: "When it is shortened: auto leaves it to the agent, earlier is at 60% full, a percentage is a level of its own",
      options: { auto: "Automatic", earlier: "Earlier", manual: "Only when I ask", ...Object.fromEntries(percents.map((percent) => [`${percent}%`, `${percent}%`])) },
      sets: {
        auto: compact({ mode: "auto" }), earlier: compact({ mode: "earlier" }), manual: compact({ mode: "manual" }),
        ...Object.fromEntries(percents.map((percent) => [`${percent}%`, compact({ mode: "custom", percent })])),
      },
    },
    compactionModel: {
      type: "choice", title: "Compaction model", at: "sessionDefaults/compactionModel", default: "session",
      options: { session: "Session model", small: "Small model" }, about: "Shortens a long chat",
    },
    visibleChats: {
      type: "number", title: "Default sessions loaded", at: "product/defaultVisibleSessionCount",
      default: 6, min: 1, max: 1000, unit: "chats", words: "sessions list navigator sidebar", about: "A project lists so many at first",
    },
    autoTitles: { type: "switch", title: "Chat title: Automatic", at: "product/autoTitleSessions", default: true, about: "From its first message" },
    deleteFailedStarts: {
      type: "switch", title: "Delete failed startup sessions",
      at: "product/autoDeleteFailedStartupSessions", default: true,
    },
  })],
};

export const projects: SettingsArea = {
  title: "Projects",
  about: "One project: name, icon, colour, default model, isolated chats, clean-up of old ones.",
  words: "repository workspace worktree",
  documents: [{
    each: everyProject,
    get: "/api/projects",
    at: "id={item}",
    put: "PATCH /api/projects/{item}",
    into: "",
    fields: {
      name: { type: "text", title: "Project title", min: 1, max: 120, words: "rename" },
      icon: { type: "text", title: "Project icon", default: "", example: "🚀", about: "An emoji or the name of an icon" },
      color: { type: "text", title: "Color", default: "", pattern: /^(?:#[0-9a-f]{6})?$/i, example: "#3b82f6" },
      greeting: {
        type: "text", title: "New session greeting", default: null, max: 160,
        example: "What are we building?", about: "{project} is the project's name",
      },
      model: model("Default model", "defaults/model"),
      rememberModel: {
        type: "switch", title: "Remember model selection", at: "defaults/rememberModelSelection",
        about: "The model picked last becomes the default",
      },
      harness: {
        type: "json", title: "Default harness", at: "defaults/harness", default: null,
        example: { mode: "pinned", harnessId: "opencode" }, about: "Or {\"mode\":\"auto\"}",
      },
      isolation: {
        type: "choice", title: "Isolation level", at: "defaults/isolation", default: "off",
        options: { off: "Off", workspace: "Git workspace" }, about: "Off: chats share the folder; Git workspace: own worktree",
      },
      isolateByDefault: { type: "switch", title: "Isolate new chats by default", at: "defaults/isolateByDefault", default: false },
    },
  }, {
    each: everyProject,
    get: "/api/projects/{item}/settings",
    at: "settings",
    fields: {
      canvas: { type: "switch", title: "Canvas", at: "canvasEnabled", default: false, about: "A board of widgets beside the chat" },
    },
  }, {
    ...accountSettings({
      cleanUp: {
        type: "switch", title: "Archive automatically", at: "autoCleanup", default: false,
        about: "Only this person's own finished chats", words: "archive expired retention",
      },
      cleanUpAfter: { type: "number", title: "Expire sessions after", unit: "days", at: "days", default: 30, min: 1, max: 3650 },
      cleanUpBy: {
        type: "choice", title: "When cleaning up", at: "action", default: "archive", options: ["archive", "delete"],
        risks: ["deletes"],
      },
      skipIsolated: {
        type: "switch", title: "Skip isolated sessions", default: true,
        about: "Off also removes their worktrees, with changes that were never merged",
      },
      deleteArchives: {
        type: "switch", title: "Delete from archive automatically", at: "autoDeleteArchives", default: false,
        risks: ["deletes"],
      },
      deleteArchivesAfter: { type: "number", title: "Delete archives older than", unit: "days", at: "archiveDays", default: 30, min: 1, max: 3650 },
    }, "sessionDefaults/projectRetention/{item}"),
    each: everyProject,
  }],
};

/** Where the buttons and tabs are (apps/web/src/capabilityLayout.ts), by the
 *  ids the window has met. */
function arrangement(scope: string, get: string, under: string): SettingsDocument[] {
  const kept = (fields: SettingsDocument["fields"]): SettingsDocument => ({ ...accountSettings(fields, under), get, when: { scope } });
  const ids = (title: string, at: string): SettingsField => ({ type: "list", title, at, default: [], example: "git", about: "Button ids in order" });
  return [{
    ...kept({
      place: {
        type: "choice", title: "Placement", at: "placements/{item}/tier", words: "button hide show move remove icon toolbar panel rail top right",
        options: { primary: "Top rail", more: "Right rail", technical: "Hidden" }, about: "Search still finds a hidden one",
      },
    }),
    each: { title: "button", get, at: `settings/${under}/seen` },
  }, kept({
    topOrder: ids("Top rail", "railOrder/top"),
    rightOrder: ids("Right rail", "railOrder/right"),
    tabOrder: ids("View tabs", "viewTabs/order"),
    hiddenTabs: ids("Hidden tabs", "viewTabs/hidden"),
  })];
}

export const layout: SettingsArea = {
  title: "Interface",
  about: "Where each button and tab is: top rail, right rail or hidden.",
  words: "hide show move toolbar icon panel customize arrange",
  documents: [
    accountSettings({
      scope: {
        type: "choice", title: "Interface", at: "preferences/core.project-interface/mode", default: "per-project",
        options: { "per-project": "Separate per project", shared: "Same for all" }, about: "Whether every project has the buttons in the same places",
      },
    }),
    ...arrangement("per-project", "/api/projects/{project}/settings", "capabilityLayout"),
    ...arrangement("shared", "/api/settings/client", "preferences/core.shared-project-interface/capabilityLayout"),
  ],
};

export const behavior: SettingsArea = {
  title: "Behavior",
  about: "Delegation, AGENTS.md, confirmations. The global instructions: polyth_behavior_update.",
  words: "rules instructions agents.md",
  documents: [{
    get: "/api/settings/behavior/subagents",
    who: "owner",
    fields: { favoriteSubagents: { type: "switch", title: "Delegate only to favorite models", at: "enabled", words: "delegate" } },
  }, {
    get: "/api/settings/behavior/workspace-instructions",
    who: "owner",
    fields: {
      workspaceInstructions: {
        type: "switch", title: "Include project AGENTS.md", at: "enabled",
        words: "workspace instructions",
      },
    },
  }, accountSettings({
    confirmArchive: { type: "switch", title: "Confirm before archiving sessions", at: "ui/confirmSessionArchive", default: false },
    editorAutosave: { type: "switch", title: "Editor autosave", at: "ui/editorAutosave", default: true },
    sharedPinnedWindow: { type: "switch", title: "Keep the pinned window", at: "ui/sharedPinnedWindow", default: true },
  })],
};

export const sharing: SettingsArea = {
  title: "Sharing",
  about: "Who in this Space may open chats and share them.",
  words: "people members private visibility access",
  documents: [{
    get: "/api/sharing/policy",
    who: "admin",
    fields: {
      newChats: {
        type: "choice", title: "New chats", at: "defaultVisibility", default: "private",
        options: { private: "Private", space: "Everyone in this Space" }, risks: ["people"],
      },
      wholeSpace: {
        type: "switch", title: "Sharing with the whole Space", at: "allowSpaceVisibility", default: true,
        risks: ["people"],
      },
      membersMayShare: {
        type: "switch", title: "Members may share", default: true,
        risks: ["people"],
      },
      highestAccess: {
        type: "choice", title: "Highest access members may give", at: "maxMemberAccess", default: "manage",
        options: { view: "Can view", collaborate: "Can collaborate", manage: "Can manage" },
      },
    },
  }],
};

export const updates: SettingsArea = {
  title: "Updates",
  about: "Whether this server installs new releases by itself.",
  words: "version upgrade release",
  documents: [{
    get: "/api/system/auto-update",
    who: "owner",
    fields: {
      automatic: {
        type: "switch", title: "Update automatically", at: "enabled",
        about: "The server restarts once no chat is working",
      },
    },
  }],
};

export const packages: SettingsArea = {
  title: "Packages",
  about: "The parts of Polyth itself, each on or off. Added ones are in plugins.",
  words: "plugin extension feature module enable disable",
  rows: {
    builtin: {
      title: "Packages",
      get: "/api/packages",
      at: "packages",
      put: "PATCH /api/packages/{id}",
      except: "core",
      who: "owner",
      fields: { enabled: { type: "switch", title: "On", notice: "enableNotice" } },
    },
  },
};

/** The MCP servers a person adds have their own tool, and hold keys. */
export const mcp: SettingsArea = { title: "MCP servers", about: "Servers that give agents more tools.", tool: "polyth_mcp" };
