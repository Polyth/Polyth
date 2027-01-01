// Image generation's settings page for agents: the same routes and limits as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Images",
  about: "Whether agents make images, and with which model.",
  words: "image generation generate edit model billing",
  documents: [{
    get: "/api/image-generation/settings",
    at: "settings",
    who: "admin",
    fields: {
      enabled: {
        type: "switch", title: "Images",
        default: false,
        risks: ["spends"],
      },
      model: {
        type: "model", title: "Image model",
        example: { harnessId: "opencode", providerID: "google", modelID: "gemini-2.5-flash-image" },
        about: "One that makes images, with its harness: harness::provider/model",
        risks: ["spends"],
      },
    },
  }],
};
