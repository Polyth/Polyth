// reduceEvent family: turn/started, turn/stopped, turn/resume-cancelled, …
import type {
  ModelRef,
  RateLimitScope,
  SessionEvent,
  TokenUsage,
} from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str, num, obj, markProviderNotice, finalizeOrphanedTools, sameContextModel } from "./helpers.ts";
import type {
  TurnLimitState,
  TurnState,
  RenderModel,
} from "./types.ts";

export function reduceTurn(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "turn/started": {
      const turnModel = obj(d, "model") as ModelRef | undefined;
      const previousModel = model.contextUsage?.model ?? model.turn?.model;
      const harnessId = str(d, "harnessId");
      const previousHarness = model.contextUsage?.harnessId ?? model.turn?.harnessId;
      if ((turnModel && previousModel && !sameContextModel(turnModel, previousModel))
        || (harnessId && previousHarness && harnessId !== previousHarness)) {
        model.contextUsage = null;
        model.contextResetAt = ev.time;
      }
      model.turn = {
        turnId: str(d, "turnId") ?? "",
        status: "working",
        model: turnModel,
        agent: str(d, "agent"),
        harnessId: str(d, "harnessId"),
        runtimeLegId: str(d, "runtimeLegId"),
        profileId: str(d, "profileId"),
        viaAccount: str(d, "viaAccount"),
        startedAt: ev.time,
      };
      // Same-model samples remain useful. Never manufacture a zero sample or
      // relabel another model's footprint during a switch.
      break;
    }
    case "turn/stopped": {
      const reason = str(d, "reason");
      const status: TurnState["status"] =
        reason === "aborted" ? "aborted" : reason === "error" ? "failed" : "stopped";
      // A provider rate-limit / quota / overload stop carries a resume plan;
      // the timeline shows a countdown with cancel / switch-model instead of
      // the generic failure line.
      const retry = obj(d, "retry");
      const limit: TurnLimitState | undefined =
        retry && typeof retry.resumeAt === "number"
          ? {
              scope: (typeof retry.scope === "string" ? retry.scope : "unknown") as RateLimitScope,
              ...(typeof retry.provider === "string" ? { provider: retry.provider } : {}),
              ...(typeof retry.retryAfterSec === "number" ? { retryAfterSec: retry.retryAfterSec } : {}),
              ...(typeof retry.maxAttempts === "number" ? { maxAttempts: retry.maxAttempts } : {}),
              resumeAt: retry.resumeAt,
              attempt: typeof retry.attempt === "number" ? retry.attempt : 1,
            }
          // The provider refused the selected model or quota is exhausted:
          // no wait can clear it, so the same inline surface offers the model switch without a countdown.
          : str(d, "code") === "model-unavailable"
            ? { scope: "unknown" as RateLimitScope, attempt: 1, code: "model-unavailable" as const }
            : str(d, "code") === "quota-exhausted"
              ? { scope: "quota" as RateLimitScope, attempt: 1, code: "quota-exhausted" as const }
              : undefined;
      const t = model.turn;
      if (t) {
        t.status = status;
        t.reason = reason;
        t.stoppedAt = ev.time;
        const error = str(d, "error");
        if (error !== undefined) t.error = error;
        if (str(d, "code") === "context-full") t.contextFull = true;
        else delete t.contextFull;
        if (limit) {
          t.limit = limit;
          t.providerLimited = true;
        } else {
          delete t.limit;
          delete t.providerLimited;
        }
        if (retry) markProviderNotice(model, t.startedAt);
      } else {
        // Unmatched stop: a partial log, or a long turn whose turn/started lies
        // before the loaded tail. The server copies the turn's identity onto
        // its stop; an older log has none, so no model and no duration.
        const startedAt = num(d, "startedAt");
        const stopModel = obj(d, "model") as ModelRef | undefined;
        model.turn = {
          turnId: str(d, "turnId") ?? "", status, reason, error: str(d, "error"), stoppedAt: ev.time,
          ...(stopModel ? { model: stopModel } : {}),
          ...(str(d, "harnessId") ? { harnessId: str(d, "harnessId") } : {}),
          ...(startedAt !== undefined && startedAt <= ev.time ? { startedAt } : {}),
          ...(limit ? { limit, providerLimited: true as const } : {}),
          ...(str(d, "code") === "context-full" ? { contextFull: true as const } : {}),
        };
      }
      finalizeOrphanedTools(model, status, ev.time);
      // A person's own Stop needs no words. Work another agent chat cancelled
      // does: without them it looks like a crash. An interrupt is followed by
      // the message that caused it, which already says why.
      const stoppedBy = status === "aborted" ? str(d, "abortedBySessionId") : undefined;
      if (stoppedBy && !str(d, "interruptQueueId")) {
        model.messages.push({
          kind: "notice",
          id: ev.id,
          eventSeq: ev.seq,
          topic: "turn-stopped-by-chat",
          bySessionId: stoppedBy,
          time: ev.time,
        });
      }
      break;
    }
    case "turn/resume-cancelled": {
      // The wait ended (user cancelled, switched model, or the resend fired).
      if (model.turn) delete model.turn.limit;
      break;
    }
    case "usage/recorded": {
      const t = obj(d, "tokens") as TokenUsage | undefined;
      const cost = num(d, "cost");
      if (t) {
        model.totals.input += t.input ?? 0;
        model.totals.output += t.output ?? 0;
        model.totals.reasoning += t.reasoning ?? 0;
        model.totals.cacheRead += t.cacheRead ?? 0;
        model.totals.cacheWrite += t.cacheWrite ?? 0;
        const usageModel = (obj(d, "model") as ModelRef | undefined) ?? model.turn?.model;
        const usageHarness = str(d, "harnessId") ?? model.turn?.harnessId;
        // Auto may report no model at turn start; the concrete one arriving
        // with the turn's usage belongs to that turn's answers.
        const reportedModel = obj(d, "model") as ModelRef | undefined;
        if (reportedModel && model.turn && !model.turn.model) {
          model.turn.model = reportedModel;
          for (const msg of model.messages) {
            if (msg.kind === "assistant" && !msg.model && msg.turnStartedAt === model.turn.startedAt) msg.model = reportedModel;
          }
        }
        // Overwrite (not accumulate): each request re-sends the whole
        // conversation, so the newest sample already reflects the full live
        // context. Summing would double-count history every turn. A sample
        // that sums several requests describes no single context at all.
        if (d.aggregate !== true) model.contextUsage = {
          inputTokens: Math.max(0, t.input ?? 0),
          cacheReadTokens: Math.max(0, t.cacheRead ?? 0),
          cacheWriteTokens: Math.max(0, t.cacheWrite ?? 0),
          ...(usageModel ? { model: usageModel } : model.contextUsage?.model ? { model: model.contextUsage.model } : {}),
          ...(usageHarness ? { harnessId: usageHarness } : {}),
        };
      }
      if (cost !== undefined) model.totals.cost += cost;
      // Per-turn usage, kept apart from lifetime totals: a forked child's
      // footer must reflect its own terminal turn, never inherited sums.
      if (model.turn && !model.keepAliveTurn && (t || cost !== undefined)) {
        const u = model.turn.usage ?? { tokens: { input: 0, output: 0 }, cost: 0 };
        if (t) {
          u.tokens = {
            input: (u.tokens.input ?? 0) + (t.input ?? 0),
            output: (u.tokens.output ?? 0) + (t.output ?? 0),
            reasoning: (u.tokens.reasoning ?? 0) + (t.reasoning ?? 0),
            cacheRead: (u.tokens.cacheRead ?? 0) + (t.cacheRead ?? 0),
            cacheWrite: (u.tokens.cacheWrite ?? 0) + (t.cacheWrite ?? 0),
          };
        }
        if (cost !== undefined) u.cost += cost;
        model.turn.usage = u;
      }
      break;
    }
  }
  return model;
}
