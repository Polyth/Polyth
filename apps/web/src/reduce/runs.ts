// reduceEvent family: multirun/started, multirun/run-progress, multirun/completed, …
import type {
  FusionWeightDto,
  JsonObject,
  ModelRef,
  MultirunRunDto,
  SessionEvent,
  TokenUsage,
  WorkflowRunNodeDto,
  WorkflowRunOptionsDto,
} from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str, num, obj, strArr } from "./helpers.ts";
import type {
  RenderModel,
} from "./types.ts";

export function reduceRuns(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "multirun/started": {
      const runsRaw = Array.isArray(d.runs) ? d.runs : [];
      const runs: MultirunRunDto[] = runsRaw.map((raw) => {
        const r = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
        const modelRef = obj(r, "model") as ModelRef | undefined;
        return {
          id: str(r, "runId") ?? str(r, "id") ?? "",
          status: "pending",
          output: "",
          ...(modelRef ? { model: modelRef } : {}),
          ...(str(r, "agent") ? { agent: str(r, "agent") } : {}),
        };
      });
      model.multirun = {
        id: str(d, "multirunId") ?? "",
        prompt: str(d, "prompt") ?? "",
        runs,
      };
      break;
    }
    case "multirun/run-progress": {
      const mr = model.multirun;
      if (mr && mr.id === (str(d, "multirunId") ?? mr.id)) {
        const runId = str(d, "runId") ?? "";
        let run = mr.runs.find((x) => x.id === runId);
        if (!run) {
          run = { id: runId, status: "pending", output: "" };
          mr.runs.push(run);
        }
        const status = str(d, "status");
        if (status === "pending" || status === "running" || status === "completed" || status === "failed") {
          run.status = status;
        }
        const output = str(d, "output");
        if (output !== undefined) run.output = output;
        const tokens = obj(d, "tokens") as TokenUsage | undefined;
        if (tokens) run.tokens = tokens;
        const cost = num(d, "cost");
        if (cost !== undefined) run.cost = cost;
        const error = str(d, "error");
        if (error !== undefined) run.error = error;
        const startedAt = num(d, "startedAt");
        if (startedAt !== undefined) run.startedAt = startedAt;
        const finishedAt = num(d, "finishedAt");
        if (finishedAt !== undefined) run.finishedAt = finishedAt;
      }
      break;
    }
    case "multirun/completed": {
      // terminal marker — individual run statuses already applied
      break;
    }
    case "multirun/picked": {
      if (model.multirun && model.multirun.id === (str(d, "multirunId") ?? model.multirun.id)) {
        const runId = str(d, "runId");
        if (runId) model.multirun.pickedRunId = runId;
      }
      break;
    }
    case "workflow/run-started": {
      const nodes = Array.isArray(d.nodes)
        ? (d.nodes as unknown as WorkflowRunNodeDto[]).map((node) => ({ ...node }))
        : [];
      const layers = Array.isArray(d.layers)
        ? (d.layers as unknown[]).map((layer) =>
            Array.isArray(layer) ? layer.filter((id): id is string => typeof id === "string") : [])
        : [];
      model.workflowRun = {
        id: str(d, "runId") ?? "",
        workflowId: str(d, "workflowId") ?? "",
        ...(str(d, "projectId") ? { projectId: str(d, "projectId") } : {}),
        ...(str(d, "parentSessionId") ? { parentSessionId: str(d, "parentSessionId") } : {}),
        name: str(d, "name") ?? "",
        input: str(d, "input") ?? "",
        ...(str(d, "clientOperationId") ? { clientOperationId: str(d, "clientOperationId") } : {}),
        ...(str(d, "retryOf") ? { retryOf: str(d, "retryOf") } : {}),
        ...(obj(d, "context") ? { context: obj(d, "context") as unknown as import("@polyth/contracts").WorkflowRunContextDto } : {}),
        ...(obj(d, "definition") ? { definition: obj(d, "definition") as unknown as import("@polyth/contracts").WorkflowDto } : {}),
        ...(obj(d, "options")
          ? { options: obj(d, "options") as unknown as Required<WorkflowRunOptionsDto> }
          : {}),
        ...(d.wake === true ? { wake: true } : {}),
        status: "running",
        startedAt: num(d, "startedAt") ?? ev.time,
        layers,
        nodes,
      };
      model.workflowRunSeq = ev.seq;
      break;
    }
    case "workflow/node-progress": {
      const run = model.workflowRun;
      if (!run || run.id !== (str(d, "runId") ?? run.id)) break;
      const raw = obj(d, "node") as unknown as WorkflowRunNodeDto | undefined;
      const nodeId = str(d, "nodeId") ?? raw?.id;
      if (!raw || !nodeId) break;
      const index = run.nodes.findIndex((node) => node.id === nodeId);
      if (d.partial !== true) {
        // Legacy full snapshot: replace the node wholesale.
        if (index === -1) run.nodes.push({ ...raw });
        else run.nodes[index] = { ...raw };
        break;
      }
      // Partial progress: merge the changed fields over the known node, `null`
      // clears a field and `outputDelta` extends the streamed output.
      const current: Record<string, unknown> = index === -1 ? { id: nodeId, role: "" } : { ...run.nodes[index]! };
      for (const [key, value] of Object.entries(raw)) {
        if (value === null) delete current[key];
        else current[key] = value;
      }
      const delta = str(d, "outputDelta");
      if (delta !== undefined) {
        current.output = (typeof current.output === "string" ? current.output : "") + delta;
      }
      const merged = current as unknown as WorkflowRunNodeDto;
      if (index === -1) run.nodes.push(merged);
      else run.nodes[index] = merged;
      break;
    }
    case "workflow/run-completed": {
      const run = model.workflowRun;
      if (!run || run.id !== (str(d, "runId") ?? run.id)) break;
      const status = str(d, "status");
      if (status === "done" || status === "error" || status === "stopped") run.status = status;
      run.finishedAt = num(d, "finishedAt") ?? ev.time;
      if (typeof d.result === "string") run.result = d.result;
      if (typeof d.interrupted === "boolean") run.interrupted = d.interrupted;
      break;
    }
    case "workflow/run-outcome": {
      const run = model.workflowRun;
      if (!run || run.id !== (str(d, "runId") ?? run.id)) break;
      const raw = obj(d, "outcome");
      const value = raw ? str(raw, "value") : undefined;
      if (!raw || (value !== "accepted" && value !== "reworked" && value !== "discarded")) break;
      run.outcome = {
        value,
        ...(str(raw, "note") ? { note: str(raw, "note") } : {}),
        at: num(raw, "at") ?? ev.time,
        by: str(raw, "by") === "agent" ? "agent" : "person",
      };
      break;
    }
    case "fusion/started": {
      model.fusionPrompt = str(d, "prompt") ?? "";
      const models = strArr(d, "models");
      model.fusion = {
        id: str(d, "fusionId") ?? "",
        answer: "",
        weights: models.map((m) => ({ model: m, weight: 0 })),
        disagreements: [],
        sources: [],
        status: "running",
      };
      break;
    }
    case "fusion/completed": {
      const weightsRaw = Array.isArray(d.weights) ? d.weights : [];
      const weights: FusionWeightDto[] = weightsRaw
        .map((raw) => {
          const w = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
          return { model: str(w, "model") ?? "", weight: num(w, "weight") ?? 0 };
        })
        .filter((w) => w.model);
      const status = str(d, "status");
      const sourcesRaw = Array.isArray(d.sources) ? d.sources : [];
      const sources = sourcesRaw
        .map((raw) => {
          const source = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
          return { model: str(source, "model") ?? "", answer: str(source, "answer") ?? "" };
        })
        .filter((source) => source.model);
      model.fusion = {
        id: str(d, "fusionId") ?? model.fusion?.id ?? "",
        answer: str(d, "answer") ?? "",
        weights,
        disagreements: strArr(d, "disagreements"),
        sources,
        status: status === "failed" || status === "running" || status === "completed" ? status : "completed",
        ...(str(d, "error") ? { error: str(d, "error") } : {}),
      };
      break;
    }
  }
  return model;
}
