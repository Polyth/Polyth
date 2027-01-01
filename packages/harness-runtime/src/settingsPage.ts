// Harness runtime's settings pages for agents: default harness, per-harness prompts, preferences and generic controls.
import type { SettingsArea, SettingsDocument } from "@polyth/plugins";

const harnesses = { title: "harness", get: "/api/harnesses", id: "id", name: "name" } as const;
const perHarness = (get: string, fields: SettingsDocument["fields"], extra: Partial<SettingsDocument> = {}): SettingsDocument => ({
  each: harnesses,
  get,
  put: get.startsWith("PUT ") ? get : `PUT ${get}`,
  ...extra,
  fields,
});

export const settingsPage: SettingsArea = {
  title: "Harnesses",
  about: "Which agent CLIs (harnesses) run, the default one, their extra system prompt.",
  words: "harness cli agent runtime system prompt controls preferences default enabled priority",
  documents: [
    {
      get: "/api/harnesses/default",
      put: "PUT /api/harnesses/default",
      fields: {
        harnessId: {
          type: "text", title: "My default harness",
          pattern: /^[a-z][a-z0-9-]*$/, example: "opencode", default: null,
          about: "A harness id usable in this Space, or none for the project default.",
        },
      },
    },
    perHarness("/api/harnesses/preferences", {
      enabled: {
        type: "switch", title: "Available for new conversations", default: true,
      },
      priority: {
        type: "number", title: "Priority", min: -10000, max: 10000, example: 10,
        about: "Smaller runs earlier in new conversations; ties follow the harness name.",
      },
    }, { at: "harnesses/{item}", into: "preferences/{item}" }),
    perHarness("/api/harnesses/{item}/system-prompt", {
      systemPrompt: {
        type: "text", title: "System prompt", max: 65536, default: "",
        example: "Always answer in British English.",
        about: "Extra instructions for this harness only, added after Polyth's global behavior.",
      },
    }),
  ],
};
