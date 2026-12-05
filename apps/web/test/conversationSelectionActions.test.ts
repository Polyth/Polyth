// The two generic seams packages use on a conversation between people: an extra
// action on the message selection bar, and the prefilled start-session dialog.
import test from "node:test";
import assert from "node:assert/strict";
import {
  beginConversationSelection,
  clearConversationStartRequest,
  conversationSelection,
  conversationSelectionActions,
  conversationStartRequest,
  endConversationSelection,
  registerConversationSelectionAction,
  requestConversationStart,
} from "../src/conversationSelection.ts";

const action = (id: string, order?: number) => ({
  id, label: () => id, ...(order === undefined ? {} : { order }), run: () => {},
});

test("selection actions are ordered, unique and removable", () => {
  const offLater = registerConversationSelectionAction(action("b.later", 20));
  const offFirst = registerConversationSelectionAction(action("a.first", 5));
  assert.deepEqual(conversationSelectionActions().map((item) => item.id), ["a.first", "b.later"]);
  const stable = conversationSelectionActions();
  assert.equal(conversationSelectionActions(), stable);
  assert.throws(() => registerConversationSelectionAction(action("a.first")), /already registered/);
  offFirst();
  offFirst();
  assert.deepEqual(conversationSelectionActions().map((item) => item.id), ["b.later"]);
  offLater();
  assert.deepEqual(conversationSelectionActions(), []);
});

test("a requested start is separate from the person's own choice", () => {
  beginConversationSelection("chat", 4);
  const seqs = [2, 3];
  assert.equal(requestConversationStart({
    sessionId: "chat", sourceSeqs: seqs, title: "T", prompt: "P", participants: "none", clientOperationId: "op-1",
  }), true);
  assert.deepEqual(
    [conversationStartRequest()?.participants, conversationStartRequest()?.clientOperationId],
    ["none", "op-1"],
  );
  seqs.push(9);
  assert.deepEqual(conversationStartRequest()?.sourceSeqs, [2, 3]);
  assert.deepEqual(conversationSelection().seqs, [4]);
  assert.equal(conversationSelection().dialogOpen, false);
  clearConversationStartRequest();
  assert.equal(conversationStartRequest(), null);
  assert.deepEqual(conversationSelection().seqs, [4]);
  endConversationSelection();
  assert.equal(requestConversationStart({ sessionId: "chat", sourceSeqs: [] }), false);
  assert.equal(requestConversationStart({ sessionId: "", sourceSeqs: [1] }), false);
  assert.equal(conversationStartRequest(), null);
});
