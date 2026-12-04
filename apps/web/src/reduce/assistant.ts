// reduceEvent family: assistant/chunk, assistant/reasoning-chunk, assistant/message
import type {
  SessionEvent,
  TokenUsage,
} from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str, num, obj, findAssistant, pushAssistant, findUnfinalizedAssistantPrefix, adoptAssistantPart, markFirstOutput, turnTiming, touch } from "./helpers.ts";
import type {
  RenderModel,
} from "./types.ts";

export function reduceAssistant(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "assistant/chunk":
    case "assistant/reasoning-chunk": {
      markFirstOutput(model, ev.time);
      const partId = str(d, "partId") ?? "";
      let m = findAssistant(model, partId);
      if (!m) {
        m = {
          kind: "assistant",
          id: partId,
          partId,
          eventSeq: ev.seq,
          text: "",
          reasoning: "",
          finalized: false,
          time: ev.time,
          ...(model.hiddenPromptAt !== undefined ? { hiddenPromptAt: model.hiddenPromptAt } : {}),
          ...(model.turn?.model ? { model: model.turn.model } : {}),
          ...(model.turn?.agent ? { agent: model.turn.agent } : {}),
          ...(model.turn?.harnessId ? { harnessId: model.turn.harnessId } : {}),
          ...(model.turn?.runtimeLegId ? { runtimeLegId: model.turn.runtimeLegId } : {}),
          ...(model.turn?.profileId ? { profileId: model.turn.profileId } : {}),
          ...(model.turn?.viaAccount ? { viaAccount: model.turn.viaAccount } : {}),
          ...turnTiming(model),
        };
        pushAssistant(model, m);
      }
      const text = str(d, "text") ?? "";
      if (ev.type === "assistant/chunk") {
        m.text += text;
      } else {
        m.reasoning += text;
        if (m.reasoningStartedAt === undefined) m.reasoningStartedAt = ev.time;
        m.reasoningEndedAt = ev.time;
      }
      touch(m);
      break;
    }
    case "assistant/message": {
      markFirstOutput(model, ev.time);
      const partId = str(d, "partId") ?? "";
      const text = str(d, "text");
      let m = findAssistant(model, partId);
      if (!m) {
        m = findUnfinalizedAssistantPrefix(model, text);
        if (m) adoptAssistantPart(model, m, partId);
      }
      if (!m) {
        m = {
          kind: "assistant",
          id: partId,
          partId,
          eventSeq: ev.seq,
          text: "",
          reasoning: "",
          finalized: false,
          time: ev.time,
          ...(model.hiddenPromptAt !== undefined ? { hiddenPromptAt: model.hiddenPromptAt } : {}),
          ...(model.turn?.model ? { model: model.turn.model } : {}),
          ...(model.turn?.agent ? { agent: model.turn.agent } : {}),
          ...(model.turn?.harnessId ? { harnessId: model.turn.harnessId } : {}),
          ...(model.turn?.runtimeLegId ? { runtimeLegId: model.turn.runtimeLegId } : {}),
          ...(model.turn?.profileId ? { profileId: model.turn.profileId } : {}),
          ...(model.turn?.viaAccount ? { viaAccount: model.turn.viaAccount } : {}),
          ...turnTiming(model),
        };
        pushAssistant(model, m);
      }
      if (!m.model && model.turn?.model) m.model = model.turn.model;
      if (!m.agent && model.turn?.agent) m.agent = model.turn.agent;
      if (!m.harnessId && model.turn?.harnessId) m.harnessId = model.turn.harnessId;
      if (!m.runtimeLegId && model.turn?.runtimeLegId) m.runtimeLegId = model.turn.runtimeLegId;
      if (!m.profileId && model.turn?.profileId) m.profileId = model.turn.profileId;
      if (!m.viaAccount && model.turn?.viaAccount) m.viaAccount = model.turn.viaAccount;
      // Chunks make an answer visible before its canonical message row exists.
      // Actions such as pinning must nevertheless target that final row: the
      // server deliberately rejects transient `assistant/chunk` events.
      m.eventSeq = ev.seq;
      m.finalized = true;
      m.completedAt = ev.time; // semantic completion time, not first chunk
      if (text !== undefined) m.text = text;
      const reasoning = str(d, "reasoning");
      if (reasoning !== undefined) m.reasoning = reasoning;
      const tokens = obj(d, "tokens") as TokenUsage | undefined;
      if (tokens !== undefined) m.tokens = tokens;
      const cost = num(d, "cost");
      if (cost !== undefined) m.cost = cost;
      touch(m);
      break;
    }
  }
  return model;
}
