// reduceEvent family: isolation/merged, isolation/discarded, isolation/started, …
import type {
  SessionEvent,
} from "@polyth/contracts";
import { normalizeSessionPerson } from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str, num, touch } from "./helpers.ts";
import type {
  RenderModel,
} from "./types.ts";

export function reduceNotices(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "isolation/merged": {
      const branch = str(d, "targetBranch") ?? "";
      const commit = (str(d, "commit") ?? "").slice(0, 7);
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "isolation-merged",
        ...(branch ? { branch } : {}),
        ...(commit ? { commit } : {}),
        time: ev.time,
      });
      break;
    }
    case "isolation/discarded": {
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "isolation-discarded",
        ...(str(d, "targetBranch") ? { branch: str(d, "targetBranch") } : {}),
        ...(d.returned === true ? { returned: true } : {}),
        time: ev.time,
      });
      break;
    }
    case "isolation/started": {
      const uncommitted = num(d, "originUncommitted");
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "isolation-started",
        ...(str(d, "targetBranch") ? { branch: str(d, "targetBranch") } : {}),
        ...(uncommitted !== undefined && Number.isSafeInteger(uncommitted) && uncommitted > 0 ? { uncommitted } : {}),
        time: ev.time,
      });
      break;
    }
    case "session/project-moved": {
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "project-moved",
        ...(str(d, "fromProjectName") ? { fromProject: str(d, "fromProjectName") } : {}),
        ...(str(d, "toProjectName") ? { toProject: str(d, "toProjectName") } : {}),
        time: ev.time,
      });
      break;
    }
    case "turn/incomplete": {
      // Ignorable and maybe from a newer server: only a known kind renders,
      // and fields this client does not know are left alone.
      const kind = str(d, "kind");
      if (kind !== "empty" && kind !== "length") break;
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "turn-incomplete",
        incompleteKind: kind,
        autoContinued: d.autoContinued === true,
        time: ev.time,
      });
      break;
    }
    case "person/left": {
      const person = normalizeSessionPerson((d as { person?: unknown }).person);
      if (!person) break;
      model.messages.push({
        kind: "notice",
        id: ev.id,
        eventSeq: ev.seq,
        topic: "person-left",
        person: person.name?.trim() || person.userId,
        time: ev.time,
      });
      break;
    }
    case "github/conflict-resolution-started": {
      const prNumber = num(d, "prNumber");
      if (prNumber === undefined || !Number.isSafeInteger(prNumber) || prNumber <= 0) break;
      model.messages.push({
        kind: "github-conflict",
        id: ev.id,
        eventSeq: ev.seq,
        prNumber,
        title: str(d, "title") ?? "",
        url: str(d, "url") ?? "",
        baseRefName: str(d, "baseRefName") ?? "",
        headRefName: str(d, "headRefName") ?? "",
        time: ev.time,
      });
      break;
    }
    case "mutation/uncertainty-recorded":
    case "mutation/fenced": {
      if (str(d, "mutationKind") !== "turn-submit" || model.lastUserMessageHidden) break;
      for (let i = model.messages.length - 1; i >= 0; i -= 1) {
        const msg = model.messages[i];
        if (msg?.kind === "user" && !msg.uncertain) {
          msg.uncertain = true;
          touch(msg);
          break;
        }
      }
      break;
    }
  }
  return model;
}
