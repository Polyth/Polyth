// reduceEvent family: user/message, person/message, person/access-resolved,
// person/chat-request-resolved, …
import type {
  AttachmentRef,
  SessionEvent,
} from "@polyth/contracts";
import { normalizeSessionPerson, normalizeSessionSeed } from "@polyth/contracts";
import { stripRecoveryContextBlocks } from "../recoveryDisplay.ts";
import type { ReduceContext } from "./context.ts";
import { PERSON_MESSAGE_GROUP_MS, PERSON_MESSAGE_BREAK_MS, sameLocalDay, str, num, personAccessRequest, personChatRequest, touch } from "./helpers.ts";
import type {
  PersonMessageMsg,
  UserMsg,
  RenderMessage,
  RenderModel,
} from "./types.ts";

/** Where a person message stands after `previous`: sets its time divider or
 *  marks it a continuation of the same author's run. True when it continues
 *  `previous`, which the caller then marks `continued`. */
export function placePersonMessage(msg: PersonMessageMsg, previous: RenderMessage | undefined): boolean {
  // Dividers mark time between people's messages only; a person message
  // after agent work reads in that work's flow.
  if (!previous || ((previous.kind === "person-message" || previous.kind === "conversation-started")
    && (msg.time - previous.time >= PERSON_MESSAGE_BREAK_MS || !sameLocalDay(previous.time, msg.time)))) {
    msg.timeBreak = true;
    return false;
  }
  if (previous.kind === "person-message" && msg.author && previous.author?.userId === msg.author.userId
    && msg.time - previous.time >= 0 && msg.time - previous.time < PERSON_MESSAGE_GROUP_MS) {
    msg.continuation = true;
    return true;
  }
  return false;
}

export function reduceMessages(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "user/message": {
      // Every prompt carries the people messages queued for the agent.
      for (let index = model.messages.length - 1; index >= 0; index -= 1) {
        const earlier = model.messages[index]!;
        if (earlier.kind !== "person-message" || !earlier.carryToAgent) continue;
        if (earlier.delivered) break;
        earlier.delivered = true;
        touch(earlier);
      }
      // A prompt shown as other words (an agent's composed wake shows only the
      // person's input) renders those; an empty display text is not shown.
      const displayText = str(d, "displayText");
      const text = stripRecoveryContextBlocks(displayText ?? str(d, "text") ?? "");
      const rawValue = displayText === undefined ? str(d, "raw") : undefined;
      const raw = rawValue === undefined ? undefined : stripRecoveryContextBlocks(rawValue);
      const hiddenUserMessage = d.githubConflictResolution === true
        || d.hiddenUserMessage === true
        || d.autoResume === true
        || displayText === "";
      model.lastUserMessageHidden = hiddenUserMessage;
      if (hiddenUserMessage) model.hiddenPromptAt = ev.time;
      else delete model.hiddenPromptAt;
      const pressure = Number((d as { contextPressure?: { level?: unknown } }).contextPressure?.level);
      if (Number.isFinite(pressure)) model.contextPressureLevel = pressure;
      if (!hiddenUserMessage) {
        const msg: UserMsg = { kind: "user", id: ev.id, eventSeq: ev.seq, text, time: ev.time };
        if (raw !== undefined && raw !== text) msg.raw = raw;
        const author = normalizeSessionPerson((d as { author?: unknown }).author);
        if (author) msg.author = author;
        // Attachment pills on the message: keep only well-formed refs.
        const atts = (d as { attachments?: unknown }).attachments;
        if (Array.isArray(atts)) {
          const refs = atts.filter((a): a is AttachmentRef =>
            typeof a === "object" && a !== null
            && typeof (a as { name?: unknown }).name === "string"
            && typeof (a as { mime?: unknown }).mime === "string");
          if (refs.length > 0) msg.attachments = refs;
        }
        model.messages.push(msg);
      }
      model.changedFiles = [];
      // A child-origin prompt after the fork marker proves the seed was sent
      // (or replaced) — reload must not re-seed the composer.
      if (model.fork && !model.fork.seedConsumed && ev.seq > model.fork.markerSeq) {
        model.fork.seedConsumed = true;
      }
      break;
    }
    case "person/message": {
      const text = str(d, "text");
      if (typeof text !== "string") break;
      const author = normalizeSessionPerson((d as { author?: unknown }).author);
      const mentionsValue = (d as { mentions?: unknown }).mentions;
      const mentions = Array.isArray(mentionsValue)
        ? mentionsValue.flatMap((value) => {
          const person = normalizeSessionPerson(value);
          return person ? [person] : [];
        })
        : [];
      const msg: PersonMessageMsg = {
        kind: "person-message",
        id: ev.id,
        eventSeq: ev.seq,
        text,
        mentions,
        time: ev.time,
      };
      if (author) msg.author = author;
      // Attachment pills on a person's message: keep only well-formed refs.
      const attachmentsValue = (d as { attachments?: unknown }).attachments;
      if (Array.isArray(attachmentsValue)) {
        const refs = attachmentsValue.filter((attachment): attachment is AttachmentRef =>
          typeof attachment === "object" && attachment !== null
          && typeof (attachment as { name?: unknown }).name === "string"
          && typeof (attachment as { mime?: unknown }).mime === "string");
        if (refs.length > 0) msg.attachments = refs;
      }
      if (d.carryToAgent === true) msg.carryToAgent = true;
      const accessRequest = personAccessRequest((d as { accessRequest?: unknown }).accessRequest);
      if (accessRequest) msg.accessRequest = accessRequest;
      const chatRequest = personChatRequest((d as { chatRequest?: unknown }).chatRequest);
      if (chatRequest) msg.chatRequest = chatRequest;
      const replyToSeq = num(d, "replyToSeq");
      if (replyToSeq !== undefined) msg.replyToSeq = replyToSeq;
      const operation = str(d, "clientOperationId");
      if (typeof operation === "string") msg.clientOperationId = operation;
      const previous = model.messages[model.messages.length - 1];
      if (placePersonMessage(msg, previous) && previous?.kind === "person-message") {
        previous.continued = true;
        touch(previous);
      }
      model.messages.push(msg);
      break;
    }
    case "person/access-resolved": {
      // The message may be outside the loaded page; it then reads as it was.
      const messageSeq = num(d, "messageSeq");
      const outcome = str(d, "outcome");
      if (messageSeq === undefined || (outcome !== "shared" && outcome !== "declined")) break;
      for (let index = model.messages.length - 1; index >= 0; index -= 1) {
        const message = model.messages[index]!;
        if (message.kind !== "person-message" || message.eventSeq !== messageSeq) continue;
        if (!message.accessRequest) break;
        message.accessRequest = { ...message.accessRequest, outcome };
        if (outcome === "shared") {
          // They can read it now, so their name reads as a mention like any other.
          const peopleValue = (d as { people?: unknown }).people;
          const people = (Array.isArray(peopleValue) ? peopleValue : []).flatMap((value) => {
            const person = normalizeSessionPerson(value);
            return person ? [person] : [];
          });
          const named = new Set(message.mentions.map((mention) => mention.userId));
          message.mentions = [...message.mentions, ...people.filter((person) => !named.has(person.userId))];
        }
        touch(message);
        break;
      }
      break;
    }
    case "person/chat-request-resolved": {
      // As for access: a message outside the loaded page reads as it was.
      const messageSeq = num(d, "messageSeq");
      const outcome = str(d, "outcome");
      if (messageSeq === undefined || (outcome !== "archived" && outcome !== "declined")) break;
      const by = normalizeSessionPerson((d as { by?: unknown }).by);
      for (let index = model.messages.length - 1; index >= 0; index -= 1) {
        const message = model.messages[index]!;
        if (message.kind !== "person-message" || message.eventSeq !== messageSeq) continue;
        if (!message.chatRequest) break;
        message.chatRequest = { ...message.chatRequest, outcome, ...(by ? { by } : {}) };
        touch(message);
        break;
      }
      break;
    }
    case "conversation/session-started": {
      const sessionId = str(d, "sessionId");
      if (!sessionId) break;
      const startedBy = normalizeSessionPerson((d as { startedBy?: unknown }).startedBy);
      const sourceValue = (d as { sourceSeqs?: unknown }).sourceSeqs;
      const sourceSeqs = Array.isArray(sourceValue)
        ? sourceValue.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
        : [];
      model.messages.push({
        kind: "conversation-started",
        id: ev.id,
        eventSeq: ev.seq,
        sessionId,
        title: str(d, "title") ?? "",
        sourceSeqs,
        ...(startedBy ? { startedBy } : {}),
        time: ev.time,
      });
      break;
    }
    case "session/seed": {
      const seed = normalizeSessionSeed(d);
      // One per chat; a repeat (an older server's resend) changes nothing.
      if (!seed || model.messages.some((message) => message.kind === "seed")) break;
      model.messages.push({
        kind: "seed",
        id: ev.id,
        eventSeq: ev.seq,
        role: seed.role,
        text: seed.text,
        time: ev.time,
      });
      break;
    }
  }
  return model;
}
