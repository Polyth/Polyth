import type { SettingsArea } from "@polyth/plugins";
import { webSearchRegionNames } from "./settings.ts";

export const settingsPage: SettingsArea = {
  title: "Web search",
  about: "Whether agents search the web, with which service, region and filter.",
  documents: [{
    get: "/api/web-search/settings",
    at: "settings",
    who: "admin",
    fields: {
      enabled: {
        type: "switch", title: "Allow web search", default: true,
        risks: ["sends"],
      },
      provider: {
        type: "choice", title: "Provider",
        options: { auto: "Auto", keyless: "Free", tavily: "Tavily" }, default: "auto",
        about: "Free needs no key; Tavily needs one; Auto picks",
      },
      region: {
        type: "choice", title: "Search region",
        options: webSearchRegionNames("en", "Worldwide"), default: "wt-wt",
      },
      safeSearch: { type: "choice", title: "Safe search", options: ["strict", "moderate", "off"], default: "moderate" },
      maxResults: { type: "number", title: "Maximum results", min: 1, max: 10, default: 8 },
    },
  }],
};
