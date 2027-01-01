import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Usage",
  about: "How limits, resets and pace are shown, and when to warn.",
  documents: [
    accountSettings({
      displayMode: { type: "choice", title: "Limit values", options: ["remaining", "used"], default: "remaining" },
      resetFormat: { type: "choice", title: "Reset time", options: ["relative", "exact", "both"], default: "relative" },
      showPace: { type: "switch", title: "Show pace", default: true },
      showProjections: { type: "switch", title: "Show projections", default: true },
      paceSensitivity: { type: "choice", title: "Pace sensitivity", options: ["stable", "balanced", "responsive"], default: "balanced" },
      lowRemainingPercent: { type: "number", title: "Low remaining threshold", min: 1, max: 50, default: 10 },
      paceWarnings: { type: "switch", title: "Pace risk", default: true },
      barFactor: {
        type: "choice", title: "Colour by",
        options: { percent: "By remaining", pace: "By pace", static: "One colour" }, default: "pace",
        about: "Pace follows burn rate; one colour stays fixed",
      },
      barColor: { type: "choice", title: "Bar colour", options: ["accent", "green", "amber", "red", "blue", "purple", "neutral"], default: "accent", about: "Used only while Colour by is static" },
      criticalRemainingPercent: { type: "number", title: "Critical remaining threshold", min: 0, max: 50, default: 2, about: "Remaining share below which a percent-coloured bar turns red; capped at the low remaining threshold" },
      hiddenSources: { type: "list", title: "Limit sources: Hidden", max: 128, default: [], example: "openai", about: "Normalized provider ids hidden from the Limits page and widgets; they stay connected" },
      showRelayMembers: { type: "switch", title: "Show Relay accounts separately", default: false },
    }, "preferences/package.usage.limits"),
    accountSettings({
      enabled: { type: "switch", title: "Usage notifications", default: true },
      keepOnScreen: { type: "switch", title: "Keep warnings on screen", default: false },
      mutedSources: { type: "list", title: "Watch sources: Off", max: 128, default: [], example: "openai", about: "Normalized provider ids whose limits never raise alerts" },
      pace: { type: "switch", title: "Pace too high", default: true },
      paceLevel: { type: "choice", title: "Alert when", options: { elevated: "Above pace", likely: "Likely to run out" }, default: "elevated" },
      low: { type: "switch", title: "Running low", default: true },
      lowLevels: {
        type: "list", title: "Levels", max: 4, default: [25, 10], example: 25,
        options: { 50: "50%", 25: "25%", 10: "10%", 5: "5%" }, about: "Each alerts once per limit period",
      },
      exhausted: { type: "switch", title: "Limit reached", default: true },
      restored: { type: "switch", title: "Available again", default: true },
      turn: { type: "switch", title: "Turn summary", default: false },
      turnScope: { type: "choice", title: "Chats", options: { active: "This chat", all: "All chats" }, default: "active" },
      turnParts: {
        type: "list", title: "Show", max: 3, default: ["tokens", "cost", "limits"],
        options: { tokens: "Tokens", cost: "Cost", limits: "Limits left" },
      },
      turnMinTokens: { type: "number", title: "Skip turns under", min: 0, max: 10_000_000, default: 0, about: "Turns under this many tokens stay quiet; 0 reports every turn" },
      turnDuration: { type: "choice", title: "On screen", options: { brief: "4 s", normal: "8 s", long: "15 s" }, default: "brief" },
      cache: { type: "switch", title: "Cache about to expire", default: false },
      cacheLeadMinutes: { type: "choice", title: "Warn before", options: [1, 2, 5], default: 1, about: "Minutes before a chat's prompt cache lapses" },
      sourceProblems: { type: "switch", title: "Sign-in needed", default: true },
    }, "preferences/package.usage.alerts"),
  ],
};
