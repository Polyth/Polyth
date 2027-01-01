// Peak-pricing's settings page for agents: the account-synced browser preferences the page changes.
import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Peak pricing",
  about: "How the price of the hour is shown beside the model.",
  documents: [accountSettings({
    enabled: { type: "switch", title: "Show the chip", default: true },
    display: { type: "choice", title: "Display", options: { full: "Full", compact: "Compact", dot: "Dot only" }, default: "full" },
    tooltip: { type: "switch", title: "Show a summary on hover", default: true },
  }, "preferences/package.peak-pricing")],
};
