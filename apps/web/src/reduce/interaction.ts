// reduceEvent family: permission/requested, permission/delegated, permission/resolved, …
import type {
  JsonObject,
  SessionEvent,
  SettingsChangeCard,
} from "@polyth/contracts";
import { foldPermissionHold } from "@polyth/session/permission-hold";
import type { ReduceContext } from "./context.ts";
import { findTool, str, obj, strArr, touch } from "./helpers.ts";
import type {
  QuestionMsg,
  RenderModel,
} from "./types.ts";

/** Stop closed a request nobody had answered. Its card leaves the dock, so the
 *  conversation keeps one line saying what was cancelled. A subagent's mirrored
 *  request is told in the subagent's own chat. */
function noteCancelled(model: RenderModel, ev: SessionEvent, reason: string | undefined, request: string): void {
  if (reason !== "turn-stopped") return;
  model.messages.push({
    kind: "notice", id: ev.id, eventSeq: ev.seq, topic: "request-cancelled",
    ...(request ? { request } : {}),
    time: ev.time,
  });
}

export function reduceInteraction(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "permission/requested": {
      const requestId = str(d, "requestId") ?? "";
      if (!model.permissions.some((p) => p.requestId === requestId)) {
        const rawPreview = obj(d, "preview") as { title?: unknown; lines?: unknown; risk?: unknown; reasons?: unknown; scopeCheck?: unknown } | undefined;
        const riskRaw = rawPreview?.risk;
        const risk: "low" | "medium" | "high" | undefined =
          riskRaw === "low" || riskRaw === "medium" || riskRaw === "high" ? riskRaw : undefined;
        const reasons = Array.isArray(rawPreview?.reasons)
          ? rawPreview.reasons.filter((reason): reason is string => typeof reason === "string")
          : [];
        // The held request's chance travels with the preview, so the card can
        // say "Outside the task · 86%" rather than only the reason.
        const scopeProbability = (rawPreview?.scopeCheck as { probability?: unknown } | undefined)?.probability;
        const scopeCheck = typeof scopeProbability === "number" && Number.isFinite(scopeProbability)
          && scopeProbability >= 0 && scopeProbability <= 1 ? { probability: scopeProbability } : undefined;
        const preview = rawPreview && typeof rawPreview.title === "string" && Array.isArray(rawPreview.lines)
          ? {
              title: rawPreview.title,
              lines: rawPreview.lines.filter((l): l is string => typeof l === "string"),
              ...(risk ? { risk } : {}),
              ...(reasons.length ? { reasons } : {}),
              ...(scopeCheck ? { scopeCheck } : {}),
            }
          : undefined;
        const change = obj(d, "change") as SettingsChangeCard | undefined;
        const scopes = strArr(d, "allowedScopes").filter(
          (s): s is "once" | "session" | "project" => s === "once" || s === "session" || s === "project",
        );
        model.permissions.push({
          sessionId: ev.sessionId,
          requestId,
          permission: str(d, "permission") ?? "",
          patterns: strArr(d, "patterns"),
          tool: str(d, "tool"),
          status: "pending",
          time: ev.time,
          ...(ev.producerPlugin === "composer-shell" || d.manual === true ? { manual: true } : {}),
          ...(preview ? { preview } : {}),
          ...(change ? { change } : {}),
          ...(scopes.length > 0 ? { allowedScopes: scopes } : {}),
          ...(obj(d, "outgoing") ? { outgoing: { undo: str(obj(d, "outgoing")!, "undo") === "later" ? "later" as const : "none" as const } } : {}),
          ...(str(d, "sourceSessionId") ? { sourceSessionId: str(d, "sourceSessionId") } : {}),
          ...(str(d, "revises") ? { revises: str(d, "revises") } : {}),
        });
      }
      break;
    }
    case "permission/edited": {
      const p = model.permissions.find((x) => x.requestId === str(d, "requestId"));
      if (p) p.edits = (p.edits ?? 0) + 1;
      break;
    }
    case "permission/delegated": {
      const p = model.permissions.find((x) => x.requestId === str(d, "requestId"));
      if (p) p.delegated = true;
      break;
    }
    case "permission/held":
    case "permission/hold-cancelled": {
      const p = model.permissions.find((x) => x.requestId === str(d, "requestId"));
      if (p?.status !== "pending") break;
      const held = foldPermissionHold(p.held, ev);
      if (held) { p.held = held; delete p.back; } else {
        delete p.held;
        const reason = str(d, "reason");
        p.back = reason === "late" || reason === "release-failed" || reason === "server-restarted" || reason === "changed" ? reason : "person";
      }
      break;
    }
    case "permission/resolved": {
      const requestId = str(d, "requestId") ?? "";
      const p = model.permissions.find((x) => x.requestId === requestId);
      if (p) {
        p.status = "resolved";
        if (p.outgoing) p.closedAt = ev.time;
        delete p.held;
        const reply = str(d, "reply");
        if (reply === "once" || reply === "always" || reply === "reject") p.reply = reply;
        if (str(d, "revise")) p.revise = str(d, "revise");
        if (d.auto === true) p.auto = true; // policy-approved, no human click
      }
      break;
    }
    // The runtime no longer holds it: nothing can answer it now.
    case "permission/expired": {
      const p = model.permissions.find((x) => x.requestId === str(d, "requestId"));
      if (p) {
        if (p.status === "pending" && !p.sourceSessionId) {
          // The preview is redacted by the server; raw patterns are not.
          noteCancelled(model, ev, str(d, "reason"), p.permission === "package-tool" && p.tool
            ? p.tool : p.preview?.lines[0] ?? p.preview?.title ?? p.permission);
        }
        // Runtimes name the call either as the request or as its tool.
        const call = p.status === "pending" && str(d, "reason") === "turn-stopped"
          ? findTool(model, p.requestId) ?? (p.tool ? findTool(model, p.tool) : undefined) : undefined;
        if (call) { call.neverRan = true; touch(call); }
        p.status = "resolved";
        if (p.outgoing) p.closedAt = ev.time;
        delete p.held;
      }
      break;
    }
    case "question/asked": {
      const requestId = str(d, "requestId") ?? "";
      if (!model.questions.some((q) => q.requestId === requestId)) {
        const questions = Array.isArray(d.questions) ? (d.questions as JsonObject[]) : [];
        model.questions.push({
          sessionId: ev.sessionId,
          requestId,
          questions,
          status: "pending",
          time: ev.time,
          ...(str(d, "sourceSessionId") && str(d, "sourceSessionId") !== ev.sessionId ? { sourceSessionId: str(d, "sourceSessionId") } : {}),
        });
        const sourceSessionId = str(d, "sourceSessionId");
        model.messages.push({
          kind: "question",
          id: `question-${requestId || ev.id}`,
          eventSeq: ev.seq,
          requestId,
          questions,
          status: "pending",
          ...(sourceSessionId && sourceSessionId !== ev.sessionId ? { sourceSessionId } : {}),
          time: ev.time,
        });
      }
      break;
    }
    case "question/answered":
    case "question/expired": {
      const requestId = str(d, "requestId") ?? "";
      const status = ev.type === "question/expired" || d.rejected === true ? "rejected" : "answered";
      const answers = obj(d, "answers");
      const q = model.questions.find((x) => x.requestId === requestId);
      if (q) {
        q.status = status;
        if (answers !== undefined) q.answers = answers;
      }
      const record = model.messages.find((message): message is QuestionMsg =>
        message.kind === "question" && message.requestId === requestId && message.status === "pending");
      if (record) {
        record.status = status;
        if (ev.type === "question/expired" && str(d, "reason") === "turn-stopped") record.cancelled = true;
        if (answers !== undefined) record.answers = answers;
        if (status === "answered") {
          record.answeredSeq = ev.seq;
          record.answeredAt = ev.time;
        }
        touch(record);
      }
      break;
    }
    case "ask/opened": {
      const requestId = str(d, "requestId");
      if (requestId && !model.asks?.includes(requestId)) model.asks = [...(model.asks ?? []), requestId];
      break;
    }
    case "ask/closed": {
      const left = model.asks?.filter((requestId) => requestId !== str(d, "requestId"));
      if (left?.length) model.asks = left;
      else delete model.asks;
      break;
    }
    case "secret/requested": {
      const requestId = str(d, "requestId") ?? "";
      if (!model.secrets.some((secret) => secret.requestId === requestId)) {
        model.secrets.push({
          sessionId: ev.sessionId,
          requestId,
          handle: str(d, "handle") ?? "",
          label: str(d, "label") ?? "",
          purpose: str(d, "purpose"),
          kind: str(d, "kind"),
          ...(d.existing === true ? { existing: true } : {}),
          status: "pending",
          time: ev.time,
        });
      }
      break;
    }
    case "secret/resolved":
    case "secret/expired": {
      // An expired form (its tool call ended) is closed, not saved: the card
      // leaves instead of accepting a value the server can no longer store.
      const requestId = str(d, "requestId") ?? "";
      const secret = model.secrets.find((item) => item.requestId === requestId);
      if (secret) {
        if (ev.type === "secret/expired" && secret.status === "pending") noteCancelled(model, ev, str(d, "reason"), secret.label);
        secret.status = "resolved";
        const action = ev.type === "secret/resolved" ? str(d, "action") : undefined;
        if (action === "saved" || action === "dismissed") secret.action = action;
      }
      break;
    }
    case "session/compacted":
    case "runtime/epoch-replaced": {
      model.contextUsage = null;
      model.contextEstimateAfterSeq = ev.seq;
      model.contextResetAt = ev.time;
      delete model.contextPressureLevel;
      if (model.turn) delete model.turn.contextFull;
      break;
    }
  }
  return model;
}
