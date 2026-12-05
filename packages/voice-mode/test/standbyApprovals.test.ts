// The pieces under standby, spoken approvals and "status" that need no
// microphone: preferences, the wake-phrase rules, where a route keeps its
// audio, how a request is read, which words answer it, and the brief.
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultCommandPhrases, matchVoiceCommand } from "../src/commands.ts";
import { parseVoiceModePrefs } from "../src/prefs.ts";
import {
  addWakeVariant,
  matchWakePhrase,
  parseWakePhrases,
  standbyAvailability,
  standbyPlace,
} from "../src/standby.ts";
import {
  classifyRequest,
  cutForReading,
  defaultApprovalPhrases,
  matchApprovalPhrase,
  parseApprovalPhraseList,
  resolveApprovalPhrases,
} from "../src/approvals.ts";
import { briefOutcome } from "../widgets/briefClient.ts";

test("new preferences default off, and older stored values read as the defaults", () => {
  const fresh = parseVoiceModePrefs(null);
  assert.deepEqual([fresh.standby, fresh.wakePhrases, fresh.standbyAfter, fresh.approvals, fresh.approvalPhrases],
    ["off", [], 20, "screen", {}]);
  const older = parseVoiceModePrefs(JSON.stringify({ turnTaking: "manual", defaultsVersion: 2 }));
  assert.deepEqual([older.standby, older.wakePhrases, older.standbyAfter, older.approvals], ["off", [], 20, "screen"]);
  const odd = parseVoiceModePrefs(JSON.stringify({ standby: "always", standbyAfter: 15, approvals: "always", wakePhrases: "hey" }));
  assert.deepEqual([odd.standby, odd.standbyAfter, odd.approvals, odd.wakePhrases], ["off", 20, "screen", []]);
  const unknown = parseVoiceModePrefs(JSON.stringify({ futureKey: 1, standbyAfter: 60 })) as unknown as Record<string, unknown>;
  assert.equal(unknown.futureKey, 1, "unknown keys are carried through");
  assert.equal(unknown.standbyAfter, 60);
});

test("standby cannot be on without a phrase; stored phrases are normalized, short and at most twelve", () => {
  assert.equal(parseVoiceModePrefs(JSON.stringify({ standby: "wake", wakePhrases: [] })).standby, "off");
  const prefs = parseVoiceModePrefs(JSON.stringify({
    standby: "wake",
    wakePhrases: ["Hey, Polyth!", "hey polyth", "  ГЕЙ   Політ ", "one two three four five six seven", 7, ""],
  }));
  assert.equal(prefs.standby, "wake");
  assert.deepEqual(prefs.wakePhrases, ["hey polyth", "гей політ"]);
  const many = parseWakePhrases(Array.from({ length: 20 }, (_, index) => `phrase ${index}`));
  assert.equal(many.length, 12);
  const approvals = parseVoiceModePrefs(JSON.stringify({ approvals: "voice", approvalPhrases: { allow: ["go ahead", "yes please do it now"], deny: "no" } }));
  assert.deepEqual(approvals.approvalPhrases, { allow: ["go ahead"] }, "answers are three words at most");
});

test("teaching stores each heard variant normalized, once", () => {
  let list: string[] = [];
  for (const heard of ["Hey Polyth.", "hey, polyth", "Hey Polly!"]) list = addWakeVariant(list, heard) ?? list;
  assert.deepEqual(list, ["hey polyth", "hey polly"]);
  assert.equal(addWakeVariant(list, ""), null, "nothing heard is not a phrase");
  assert.equal(addWakeVariant(list, "this is far too long to be a wake phrase"), null);
  assert.equal(addWakeVariant(Array.from({ length: 12 }, (_, index) => `p ${index}`), "new one"), null, "a full list takes no more");
});

test("a wake phrase matches at the start of the utterance, as whole words, in any language", () => {
  const variants = ["hey polyth", "привіт політ", "你好助手"];
  assert.deepEqual(matchWakePhrase("Hey, Polyth!", variants), { phrase: "hey polyth", rest: "" });
  assert.deepEqual(matchWakePhrase("Hey Polyth, fix the test.", variants), { phrase: "hey polyth", rest: "fix the test" });
  assert.deepEqual(matchWakePhrase("Привіт, Політ! Перевір логи", variants), { phrase: "привіт політ", rest: "Перевір логи" });
  assert.deepEqual(matchWakePhrase("你好助手，运行测试", variants), { phrase: "你好助手", rest: "运行测试" });
  assert.deepEqual(matchWakePhrase("hey polyth please", variants), { phrase: "hey polyth", rest: "" }, "one stray word is no message");
  assert.equal(matchWakePhrase("hey polythene bags", variants), null, "whole words only");
  assert.equal(matchWakePhrase("well hey polyth", variants), null, "only at the start");
  assert.equal(matchWakePhrase("", variants), null);
  assert.deepEqual(matchWakePhrase("Co-pilot, run the build", ["co pilot"]), { phrase: "co pilot", rest: "run the build" });
});

test("only a local server model or the on-device recognizer keeps audio private", () => {
  assert.equal(standbyPlace({ kind: "server", provider: "local-nemotron" }), "computer");
  assert.equal(standbyPlace({ kind: "server", provider: "local-parakeet" }), "computer");
  assert.equal(standbyPlace({ kind: "server", provider: "speechmatics" }), null);
  assert.equal(standbyPlace({ kind: "server" }), null, "a server that did not name its engine cannot be told");
  assert.equal(standbyPlace({ kind: "direct" }), null);
  assert.equal(standbyPlace({ kind: "browser", onDevice: true }), "device");
  assert.equal(standbyPlace({ kind: "browser", onDevice: false }), null);
  const local = { provider: "local-nemotron", placement: "computer", ready: true };
  assert.equal(standbyAvailability({ recognition: "dictation", selected: local, deviceRecognizerLocal: false }), "computer");
  assert.equal(standbyAvailability({ recognition: "dictation", selected: { ...local, ready: false }, deviceRecognizerLocal: false }), null);
  assert.equal(standbyAvailability({ recognition: "dictation", selected: { provider: "speechmatics", placement: "cloud", ready: true }, deviceRecognizerLocal: true }), null);
  assert.equal(standbyAvailability({ recognition: "dictation", selected: null, deviceRecognizerLocal: true }), null);
  assert.equal(standbyAvailability({ recognition: "browser", selected: local, deviceRecognizerLocal: true }), "device");
  assert.equal(standbyAvailability({ recognition: "browser", selected: local, deviceRecognizerLocal: false }), null);
});

test("a request is read from the fields the card shows; secrets and the unknown are screen-only", () => {
  assert.deepEqual(classifyRequest("permission/requested", { requestId: "r1", permission: "bash", patterns: ["npm test"] }),
    { kind: "permission", requestId: "r1", action: "bash", target: "npm test", voiceAnswerable: true });
  assert.deepEqual(classifyRequest("permission/requested", { requestId: "r1", permission: "edit", tool: "write", patterns: ["a"], preview: { title: "Edit file", lines: ["src/a.ts"] } }),
    { kind: "permission", requestId: "r1", action: "Edit file", target: "src/a.ts", voiceAnswerable: true });
  const high = classifyRequest("permission/requested", { requestId: "r1", permission: "bash", patterns: ["rm -rf /"], preview: { title: "bash", lines: ["rm -rf /"], risk: "high" } });
  assert.equal(high?.kind === "permission" && high.voiceAnswerable, false, "high risk is read, answered on screen");
  const noOnce = classifyRequest("permission/requested", { requestId: "r1", permission: "bash", patterns: ["x"], allowedScopes: ["session"] });
  assert.equal(noOnce?.kind === "permission" && noOnce.voiceAnswerable, false);
  const relayed = classifyRequest("permission/requested", { requestId: "r1", permission: "bash", patterns: ["x"], sourceSessionId: "child" });
  assert.equal(relayed?.kind === "permission" && relayed.voiceAnswerable, false);
  for (const data of [
    { requestId: "r1", permission: "package-tool", tool: "polyth_credential_vault_run", patterns: [] },
    { requestId: "r1", permission: "bash", patterns: ["echo $POLYTH_SAFE_NPM"] },
    { requestId: "r1", permission: "bash", patterns: ["deploy"], metadata: { envRef: "x" } },
    { requestId: "r1", permission: "bash", patterns: ["cat ~/.ssh/private_key"] },
    { requestId: "", permission: "bash", patterns: [] },
    { requestId: "r1", permission: "", patterns: [] },
  ]) assert.equal(classifyRequest("permission/requested", data)?.kind, "screen", JSON.stringify(data));
  assert.equal(classifyRequest("secret/requested", { requestId: "s", handle: "H", label: "l" })?.kind, "screen");
  assert.deepEqual(classifyRequest("question/asked", { requestId: "q", questions: [{ title: "Branch", prompt: "Which one?", options: [{ label: "main" }] }] }),
    { kind: "question", requestId: "q", text: "Branch: Which one? — main" });
  assert.equal(classifyRequest("question/asked", { requestId: "q", questions: [] })?.kind, "screen");
  assert.equal(classifyRequest("tool/call", {}), null);
});

test("long text is cut at a word boundary and says it was cut", () => {
  assert.deepEqual(cutForReading("short text"), { text: "short text", cut: false });
  const cut = cutForReading(`${"alpha ".repeat(60)}omega`, 50);
  assert.equal(cut.cut, true);
  assert.ok(cut.text.length <= 50);
  assert.match(cut.text, /alpha$/, "never inside a word");
});

test("only a whole short utterance answers; an ambiguous phrase answers nothing", () => {
  const phrases = defaultApprovalPhrases(["uk", "en"]);
  assert.equal(matchApprovalPhrase("Allow.", phrases), "allow");
  assert.equal(matchApprovalPhrase("Дозволяю!", phrases), "allow");
  assert.equal(matchApprovalPhrase("deny it", phrases), "deny");
  assert.equal(matchApprovalPhrase("repeat", phrases), "repeat");
  assert.equal(matchApprovalPhrase("allow it to run forever", phrases), null);
  assert.equal(matchApprovalPhrase("please allow", phrases), null);
  assert.equal(matchApprovalPhrase("always", phrases), null);
  const both = resolveApprovalPhrases({ allow: ["ok"], deny: ["ok", "no"] }, ["en"]);
  assert.equal(matchApprovalPhrase("ok", both), null);
  assert.equal(matchApprovalPhrase("no", both), "deny");
  assert.deepEqual(parseApprovalPhraseList("go, go ahead now please, fine"), ["go", "fine"]);
  for (const id of ["allow", "deny", "repeat"] as const) {
    assert.ok(phrases[id].every((phrase) => phrase.split(" ").length <= 3), `${id} defaults are short`);
  }
});

test("“status” is a command on its own only", () => {
  const phrases = defaultCommandPhrases(["uk", "en"]);
  assert.deepEqual(matchVoiceCommand("Status?", phrases), { command: "status", rest: "" });
  assert.deepEqual(matchVoiceCommand("Що там?", phrases), { command: "status", rest: "" });
  assert.deepEqual(matchVoiceCommand("what's happening", phrases), { command: "status", rest: "" });
  assert.equal(matchVoiceCommand("update the build status", phrases), null);
});

test("the brief's sentences are used as the server wrote them", () => {
  assert.deepEqual(briefOutcome({ brief: "A. B.", sentences: ["A.", " B. ", 3, ""] }), { kind: "brief", sentences: ["A.", "B."] });
  assert.deepEqual(briefOutcome({ brief: "All quiet." }), { kind: "brief", sentences: ["All quiet."] });
  assert.deepEqual(briefOutcome({}), { kind: "failed" });
});
