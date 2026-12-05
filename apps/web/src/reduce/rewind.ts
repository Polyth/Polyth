// reduceEvent family: session/rewound, session/rewind-cleared, session/forked
import type {
  AttachmentRef,
  SessionEvent,
} from "@polyth/contracts";
import { normalizeQuestions, questionAnswerDraft, type AnswerMap } from "../questionSerializers.ts";
import type { ReduceContext } from "./context.ts";
import { rewindMarkerFiles, str, num, obj, touch } from "./helpers.ts";
import type {
  QuestionMsg,
  SeedDraft,
  UserMsg,
  RenderModel,
} from "./types.ts";

export function reduceRewind(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "session/rewound": {
      const atSeq = num(d, "atSeq");
      if (atSeq === undefined || !Number.isSafeInteger(atSeq) || atSeq <= 0) break;
      // Replay-derived composer seed: the target user/message already owns the
      // raw text and attachments — new markers never duplicate them (spec).
      const target = model.messages.find(
        (message): message is UserMsg => message.kind === "user" && message.eventSeq === atSeq,
      );
      // A rewound answer keeps its question in the conversation; only the
      // reply leaves, and returns to the composer as the editable draft.
      const answered = target ? undefined : model.messages.find(
        (message): message is QuestionMsg => message.kind === "question" && message.answeredSeq === atSeq,
      );
      for (const message of model.messages) {
        if (!message.undone && message.eventSeq >= atSeq) {
          message.undone = true;
          message.rewindMarkerSeq = ev.seq;
          touch(message);
        } else if (message.kind === "question" && !message.undone && message.answeredSeq !== undefined
          && message.answeredSeq >= atSeq && message.answerRewindMarkerSeq === undefined) {
          message.answerRewindMarkerSeq = ev.seq;
          touch(message);
        }
      }
      const restoredText = str(d, "restoredText"); // legacy markers only
      const draft: SeedDraft | undefined = target
        ? {
            text: target.raw ?? target.text,
            ...(target.attachments && target.attachments.length > 0
              ? { attachments: target.attachments }
              : {}),
          }
        : answered?.answers
          ? { text: questionAnswerDraft(normalizeQuestions(answered.questions), answered.answers as AnswerMap) }
          : restoredText !== undefined
            ? { text: restoredText }
            : undefined;
      const files = rewindMarkerFiles(d.files);
      model.rewind = {
        markerSeq: ev.seq,
        atSeq,
        ...(restoredText !== undefined ? { restoredText } : {}),
        ...(draft ? { draft } : {}),
        ...(files ? { files } : {}),
      };
      break;
    }
    case "session/rewind-cleared": {
      const rewindSeq = num(d, "rewindSeq");
      if (!model.rewind || (rewindSeq !== undefined && rewindSeq !== model.rewind.markerSeq)) break;
      if (d.replaced !== true) {
        for (const message of model.messages) {
          if (message.rewindMarkerSeq === model.rewind.markerSeq) {
            delete message.undone;
            delete message.rewindMarkerSeq;
            touch(message);
          } else if (message.kind === "question" && message.answerRewindMarkerSeq === model.rewind.markerSeq) {
            delete message.answerRewindMarkerSeq;
            touch(message);
          }
        }
      } else {
        for (const message of model.messages) {
          if (message.kind === "question" && message.answerRewindMarkerSeq === model.rewind.markerSeq) {
            message.answerReplaced = true;
            touch(message);
          }
        }
      }
      model.rewind = null;
      break;
    }
    case "session/forked": {
      // Ignorable lineage marker on the CHILD log (per-message forks carry the
      // excluded prompt as an editable, never model-visible, draft).
      const fromSessionId = str(d, "fromSessionId");
      if (fromSessionId === undefined) break;
      const rawDraft = obj(d, "draft");
      let draft: SeedDraft | undefined;
      if (rawDraft && typeof rawDraft.text === "string") {
        const atts = (rawDraft as { attachments?: unknown }).attachments;
        draft = {
          text: rawDraft.text,
          ...(Array.isArray(atts) && atts.length > 0 ? { attachments: atts as AttachmentRef[] } : {}),
        };
      }
      const sourceAtSeq = num(d, "sourceAtSeq");
      model.fork = {
        fromSessionId,
        markerSeq: ev.seq,
        ...(sourceAtSeq !== undefined ? { sourceAtSeq } : {}),
        ...(draft ? { draft } : {}),
        seedConsumed: false,
      };
      break;
    }
  }
  return model;
}
