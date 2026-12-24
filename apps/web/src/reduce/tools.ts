// reduceEvent family: tool/call, tool/started, tool/result, …
import type {
  SessionEvent,
} from "@polyth/contracts";
import { extractChangedFiles } from "../pendingChanges.ts";
import type { ReduceContext } from "./context.ts";
import { str, obj, findTool, pushTool, markFirstOutput, touch } from "./helpers.ts";
import type {
  RenderModel,
} from "./types.ts";

export function reduceTools(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "tool/call": {
      if (ev.producerPlugin !== "composer-shell") markFirstOutput(model, ev.time);
      const callId = str(d, "callId") ?? "";
      const lifecycleStatus = str(d, "status");
      const status = lifecycleStatus === "pending" ? "pending" : "running";
      const existing = lifecycleStatus ? findTool(model, callId) : undefined;
      if (existing) {
        if (existing.status === "pending" && status === "running") {
          existing.status = "running";
          existing.time = ev.time;
        }
        const input = obj(d, "input");
        if (input && Object.keys(input).length > 0) existing.input = input;
        touch(existing);
      } else {
        pushTool(model, {
          kind: "tool",
          id: callId,
          callId,
          eventSeq: ev.seq,
          tool: str(d, "tool") ?? "",
          input: obj(d, "input") ?? {},
          status,
          time: ev.time,
          ...(ev.producerPlugin === "composer-shell" ? { composerShell: true } : {}),
        });
      }
      break;
    }
    case "tool/started": {
      const callId = str(d, "callId") ?? "";
      const existing = findTool(model, callId);
      if (existing) {
        if (existing.status === "pending") {
          existing.status = "running";
          existing.time = ev.time;
        }
        const input = obj(d, "input");
        if (input && Object.keys(input).length > 0) existing.input = input;
        touch(existing);
      } else {
        pushTool(model, {
          kind: "tool",
          id: callId,
          callId,
          eventSeq: ev.seq,
          tool: str(d, "tool") ?? "",
          input: obj(d, "input") ?? {},
          status: "running",
          time: ev.time,
        });
      }
      break;
    }
    case "tool/result": {
      const t = findTool(model, str(d, "callId") ?? "");
      if (t) {
        // Late results after turn/stopped interrupt still win — clear any
        // display-only orphan reason so the real output is what the UI shows.
        t.status = "done";
        t.output = str(d, "output") ?? "";
        delete t.error;
        const title = str(d, "title");
        if (title !== undefined) t.title = title;
        const metadata = obj(d, "metadata");
        if (metadata !== undefined) t.metadata = metadata;
        const lateInput = obj(d, "input");
        if (lateInput && Object.keys(lateInput).length > 0) {
          t.input = { ...t.input, ...lateInput };
        }
        const changedFiles = extractChangedFiles(t.tool, lateInput ?? t.input, obj(d, "metadata"));
        if (changedFiles.length > 0) {
          t.changedFiles = changedFiles;
          model.changedFiles = [...new Set([...model.changedFiles, ...changedFiles])];
        }
        t.finishTime = ev.time;
        touch(t);
      }
      break;
    }
    case "tool/keep-running": {
      // Polyth-originated, not model-visible; an unknown call is ignored.
      // One more window after a process check is not a keep: the pulse line
      // reads it from the events (toolAwaiting.ts).
      const t = findTool(model, str(d, "callId") ?? "");
      if (t && !t.keptRunning && d.via !== "activity") {
        t.keptRunning = true;
        if (d.via === "judge") t.keptBy = "judge";
        touch(t);
      }
      break;
    }
    case "tool/error": {
      const callId = str(d, "callId") ?? "";
      const t = findTool(model, callId);
      if (t) {
        t.status = "error";
        t.error = str(d, "error") ?? "";
        t.finishTime = ev.time;
        touch(t);
      } else {
        pushTool(model, {
          kind: "tool",
          id: callId,
          callId,
          eventSeq: ev.seq,
          tool: str(d, "tool") ?? "",
          input: {},
          status: "error",
          error: str(d, "error") ?? "",
          time: ev.time,
          finishTime: ev.time,
        });
      }
      break;
    }
  }
  return model;
}
