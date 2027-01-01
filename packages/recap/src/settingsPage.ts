import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Session Assist",
  about: "Recaps of quiet chats, callouts and the suggested next prompt.",
  documents: [{
    get: "/api/settings/assist",
    fields: {
      idleSeconds: { type: "number", title: "Quiet time", min: 10, max: 3600, default: 120, about: "Seconds of inactivity after a reply before a recap is generated" },
      suggestNextPrompt: { type: "switch", title: "Suggest the next prompt", default: true },
      suggestionPriority: {
        type: "choice", title: "When the harness suggests too",
        options: { harness: "Harness first", assist: "Polyth first" }, default: "harness",
        about: "Which suggestion wins the composer chip when both offer one",
      },
      showCallouts: { type: "switch", title: "Key callouts", default: false },
      showRecap: {
        type: "switch", title: "Show recap", default: true,
        risks: ["spends"],
      },
      recapLength: {
        type: "choice", title: "Recap length",
        options: { short: "Short (12 words)", medium: "Medium (20 words)", detailed: "Detailed (40 words)" }, default: "medium",
      },
    },
  }],
};
