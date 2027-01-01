// Model-privacy's settings page for agents: the account-synced browser preferences the page changes.
import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Model privacy",
  about: "Marks that say how a free model's provider treats the person's data.",
  documents: [accountSettings({
    showAll: { type: "switch", title: "Show reassuring marks too", default: false },
    composerChip: { type: "switch", title: "Chip beside the model", default: true },
  }, "preferences/package.model-privacy")],
};
