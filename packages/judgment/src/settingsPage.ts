// Judgment's settings page for agents: the same routes, levels and limits as the page.
import type { SettingsArea, SettingsField } from "@polyth/plugins";

const base = {
  enabled: { type: "switch", title: "Use Judgment", default: true },
  engineId: { type: "text", title: "Judgment engine", max: 200, example: "judgment-local",
    about: "The id of a registered Judgment engine; leave empty for the recommended one." },
  providerId: { type: "text", title: "Route", max: 200, example: "small-model",
    about: "The provider route that answers Judgment questions; leave empty for the first connected one." },
  modelId: { type: "text", title: "Model", max: 200, example: "claude-haiku",
    about: "The model offered by the chosen route; leave empty for the route's default." },
  uses: { type: "json", title: "Uses", example: {},
    about: "Per feature that asks Judgment: { useId: { enabled?, params? } }." },
  scopes: { type: "json", title: "Uses: Model", example: {},
    about: "Per question scope target override: { scope: { engineId?, providerId?, modelId? } }." },
} satisfies Readonly<Record<string, SettingsField>>;

const fields = (inProject: boolean): Readonly<Record<string, SettingsField>> =>
  Object.fromEntries(Object.entries(base).map(([name, field]) => [
    inProject ? `project${name[0]!.toUpperCase()}${name.slice(1)}` : name,
    {
      ...field,
      ...(inProject ? { at: name, title: `This project: ${field.title}` } : {}),
    },
  ]));

export const settingsPage: SettingsArea = {
  title: "Judgment",
  about: "A second model that answers small questions for Polyth's features.",
  words: "judge evaluation second opinion model route uses scopes",
  documents: [
    {
      get: "/api/judgment/settings?projectId={project}",
      at: "global",
      put: "PUT /api/judgment/settings?projectId={project}",
      into: "config",
      with: { level: "global" },
      revision: ["revision", "revision"],
      fields: fields(false),
    },
    {
      get: "/api/judgment/settings?projectId={project}",
      at: "project",
      put: "PUT /api/judgment/settings?projectId={project}",
      into: "config",
      with: { level: "project" },
      revision: ["revision", "revision"],
      fields: fields(true),
    },
  ],
};
