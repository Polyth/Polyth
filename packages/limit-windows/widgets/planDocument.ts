// One autosaved document per account: its whole plan, under that plan's own
// revision. Everything else in an account's view is the server's forecast.
import { defineSettingsDocument, type SettingsDocumentSpec } from "../../../apps/web/src/components/settings/parts.tsx";
import type { SourceView, WindowPlan } from "../src/types.ts";
import { readState, savePlan } from "./client.ts";
import { createCopy } from "./copy.ts";

type ViewListener = (view: SourceView, saved: boolean) => void;
const listeners = new Set<ViewListener>();

/** Every account view a document read or was answered with after a save. */
export function subscribeSourceViews(listener: ViewListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function record(view: SourceView, saved: boolean) {
  for (const listener of [...listeners]) listener(view, saved);
  return { value: view.plan, revision: view.revision };
}

const copy = () => createCopy(typeof document === "undefined" ? "en" : document.documentElement.lang || "en");

const specs = new Map<string, SettingsDocumentSpec<WindowPlan>>();

/** The document of one account the person may edit. Defining it also replays a
 *  change of theirs that a reload left unconfirmed. */
export function planSpec(sourceId: string): SettingsDocumentSpec<WindowPlan> {
  let spec = specs.get(sourceId);
  if (!spec) {
    spec = defineSettingsDocument<WindowPlan>({
      id: `limit-windows.plan.${sourceId}`,
      load: async () => {
        const view = (await readState()).sources.find((row) => row.id === sourceId);
        if (!view) throw Object.assign(new Error(copy().loadFailed), { status: 404 });
        return record(view, false);
      },
      save: async (plan, expectedRevision) => record(
        await savePlan(sourceId, plan, typeof expectedRevision === "number" ? expectedRevision : undefined),
        true,
      ),
      // A time starts requests: it leaves only with its field.
      textCommit: "blur",
      labels: () => {
        const text = copy();
        return {
          mode: text.when,
          times: text.hours,
          days: text.days,
          lead: text.lead,
          rolling: text.rolling,
          activeFrom: text.activeFrom,
          activeUntil: text.activeUntil,
          model: text.model,
          skipMeters: text.meters,
        };
      },
    });
    specs.set(sourceId, spec);
  }
  return spec;
}
