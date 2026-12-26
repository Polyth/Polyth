import assert from "node:assert/strict";
import test from "node:test";

import { BUG_REPORT_LIMITS, parseBugReport } from "@polyth/contracts/bug-report";

import { SESSION_START_FAILED_EVENT } from "@polyth/contracts";

import {
  agentFailureNotice, contactName, enabledPackages, recentErrors, START_FAILED_EVENT, startFailureNotice, uiSettings, viewName, viewport,
  webFacts, withoutHomePaths,
} from "../src/snapshot.ts";
import { reportBridge } from "../widgets/bridge.ts";
import { en } from "../src/i18n/en.ts";
import { bugReportLocales } from "../src/i18n/index.ts";

const page = { rootFlags: { appearance: "dark", reduceAnimations: "true", sessionReveal: "abc123", locale: "uk" }, prefersReducedMotion: false, prefersDark: true, language: "uk-UA" };

test("only allowlisted interface settings leave, and free text never does", () => {
  const settings = uiSettings({
    theme: "midnight", density: "compact", fontSize: 15, sendOnEnter: true, defaultModel: "anthropic/opus",
    productName: "Ann's private studio", branchTemplate: "ann/{slug}", conflictAgentPrompt: "secret prompt",
    accentColor: "#ff00aa", showArchived: false, compactionDefault: { mode: "auto" }, chatFontSize: Number.NaN,
    shellLook: "paper", shellLayout: "columns", shellBarStyle: "island", floatingColumns: false,
    shellToolsDock: "end", shellActionsDock: "start", shellTitle: "chat", topRailSurface: "flat",
    statusBar: "workflows", chatWidth: "wide",
  }, page);
  assert.deepEqual(settings, {
    "ui.theme": "midnight",
    "ui.accentColor": "#ff00aa",
    "ui.density": "compact",
    "ui.fontSize": 15,
    "ui.sendOnEnter": true,
    "ui.showArchived": false,
    "ui.defaultModel": "anthropic/opus",
    "ui.shellLook": "paper",
    "ui.shellLayout": "columns",
    "ui.shellBarStyle": "island",
    "ui.floatingColumns": false,
    "ui.shellToolsDock": "end",
    "ui.shellActionsDock": "start",
    "ui.shellTitle": "chat",
    "ui.topRailSurface": "flat",
    "ui.statusBar": "workflows",
    "ui.chatWidth": "wide",
    "ui.root.appearance": "dark",
    "ui.root.reduceAnimations": "true",
    "ui.root.locale": "uk",
    "ui.prefersReducedMotion": false,
    "ui.prefersDark": true,
    "ui.language": "uk-UA",
  });
  assert.ok(!JSON.stringify(settings).includes("Ann"));
});

test("the view names a view or page, never a session or a path", () => {
  assert.equal(viewName({ activeView: "chat", overlay: null }), "chat");
  assert.equal(viewName({ activeView: "chat", overlay: "settings" }), "overlay:settings");
  assert.equal(viewName({ activeView: "chat", overlay: null, activePage: { pageId: "agents" } }), "page:agents");
  assert.equal(viewName({ activeView: "/projects/x y?z", overlay: null }), "projectsxyz");
});

test("viewport and web facts stay inside the wire's ranges", () => {
  assert.deepEqual(viewport(1440.4, 899.6, 2), { width: 1440, height: 900, scale: 2 });
  assert.deepEqual(viewport(Number.NaN, -5, 0.1), { width: 0, height: 0, scale: 0.25 });
  assert.deepEqual(webFacts({ build: "abc 123", serverVersion: "dev", view: "chat", viewport: viewport(1, 1, 1) }).build, "");
  assert.equal(webFacts({ build: "abc123", serverVersion: "1.2.357-nightly", view: "chat", viewport: viewport(1, 1, 1) }).serverVersion, "1.2.357-nightly");
});

test("recent errors keep their report, lose home folders and stray control characters", () => {
  const errors = recentErrors([
    { time: "bad", text: "dropped" },
    { time: "2026-11-19T11:00:00.000Z", text: "Polyth error report\nError: ENOENT /Users/ann/projects/x\u0007" },
    { time: "2026-11-19T11:01:00.000Z", text: "C:\\Users\\ann\\AppData failed" },
    { time: "2026-11-19T11:02:00.000Z", text: "   " },
  ]);
  assert.deepEqual(errors, [
    { time: "2026-11-19T11:00:00.000Z", text: "Polyth error report\nError: ENOENT ~/projects/x" },
    { time: "2026-11-19T11:01:00.000Z", text: "~\\AppData failed" },
  ]);
  assert.equal(recentErrors(Array.from({ length: 14 }, (_, index) => ({ time: "2026-11-19T11:00:00.000Z", text: `e${index}` }))).at(0)?.text, "e4");
  assert.equal(withoutHomePaths("/home/ann/.config and /home/bob"), "~/.config and ~");
});

test("the open chat's start failure travels as a notice: code and message only", () => {
  assert.equal(START_FAILED_EVENT, SESSION_START_FAILED_EVENT);
  const now = Date.parse("2026-12-07T08:20:00.000Z");
  const failed = {
    type: SESSION_START_FAILED_EVENT,
    time: Date.parse("2026-12-07T08:09:30.000Z"),
    data: {
      code: "outcome-unknown",
      message: "runtime operation 3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b exceeded 60000ms\nfor ann@example.com in /Users/ann/work",
      text: "my private prompt",
      attachments: [{ id: "a1", name: "secret.pdf" }],
    },
  };
  const notice = startFailureNotice([{ type: "session/created", time: failed.time - 5 }, failed], now);
  assert.deepEqual(notice, {
    time: "2026-12-07T08:09:30.000Z",
    text: "Chat start failed (outcome-unknown): runtime operation [id] exceeded 60000ms for [email] in /Users/ann/work",
  });
  // The prompt and its attachments are never read.
  assert.doesNotMatch(JSON.stringify(notice), /private prompt|secret\.pdf/);

  // A malformed event still says the chat did not start, and nothing else.
  assert.deepEqual(
    startFailureNotice([{ type: SESSION_START_FAILED_EVENT, time: failed.time, data: { code: "bad code\n", message: 7 } }], now),
    { time: "2026-12-07T08:09:30.000Z", text: "Chat start failed (start-failed)" },
  );
  // A later prompt replaced the failure, as in the chat itself.
  assert.equal(startFailureNotice([failed, { type: "user/message", time: failed.time + 1 }], now), undefined);
  // The latest failure wins.
  assert.match(
    startFailureNotice([failed, { ...failed, time: failed.time + 60_000, data: { code: "process-restarted", message: "" } }], now)?.text ?? "",
    /^Chat start failed \(process-restarted\)$/,
  );
  // Older than a report may wait, or from the future: the intake would refuse the whole report.
  assert.equal(startFailureNotice([{ ...failed, time: now - 8 * 86_400_000 }], now), undefined);
  assert.equal(startFailureNotice([{ ...failed, time: now + 2 * 86_400_000 }], now), undefined);
  assert.equal(startFailureNotice([], now), undefined);
});

test("a start failure keeps its slot among the recent errors, in time order, and the report still parses", () => {
  const now = Date.parse("2026-12-07T08:20:00.000Z");
  const notice = startFailureNotice([{
    type: SESSION_START_FAILED_EVENT,
    time: Date.parse("2026-12-07T08:09:30.000Z"),
    data: { code: "outcome-unknown", message: "spawn /Users/ann/bin/claude failed" },
  }], now)!;
  const toasts = Array.from({ length: 14 }, (_, index) => ({
    time: `2026-12-07T08:${String(index).padStart(2, "0")}:00.000Z`, text: `e${index}`,
  }));
  const errors = recentErrors(toasts, notice);
  assert.equal(errors.length, 10);
  // Nine newest notices (e5..e13) and the failure between 08:09 and 08:10.
  assert.deepEqual(errors.map((entry) => entry.text), [
    "e5", "e6", "e7", "e8", "e9", "Chat start failed (outcome-unknown): spawn ~/bin/claude failed", "e10", "e11", "e12", "e13",
  ]);
  assert.deepEqual(recentErrors([], notice).map((entry) => entry.time), ["2026-12-07T08:09:30.000Z"]);
  assert.equal(recentErrors(toasts).length, 10);

  const payload = {
    version: 1,
    reportId: "11111111-2222-4333-8444-555555555555",
    install: "0123456789abcdef0123456789abcdef",
    createdAt: "2026-12-07T08:20:00.000Z",
    app: {
      version: "1.2.397-nightly", channel: "nightly", edition: "workstation", platform: "darwin", arch: "arm64",
      osVersion: "26.7.1", electron: "45.6.1", chromium: "156.0.8078.129", packaged: true, locale: "en-GB",
    },
    web: webFacts({ build: "", serverVersion: "1.2.397-nightly", view: "session", viewport: viewport(1877, 1177, 2.19) }),
    settings: {},
    packages: [],
    errors,
    text: "",
    contact: "",
    screenshot: null,
  };
  assert.deepEqual(parseBugReport(payload, now)?.errors, errors);
});

test("the newest failed agent run travels as a notice, from either response shape", () => {
  const now = Date.parse("2026-12-26T10:00:00.000Z");
  const minute = 60_000;
  const ignored: unknown[] = [
    { status: "completed", startedAt: now - 2 * minute, finishedAt: now - minute },
    { status: "failed", startedAt: now - 3 * minute, finishedAt: now - 2 * minute, stopped: true, error: "stopped by the person" },
    { status: "running", startedAt: now - minute, error: "not finished" },
    { status: "failed", startedAt: now - 9 * 1440 * minute, error: "too old" },
    { status: "failed", startedAt: now + 2 * 1440 * minute, error: "from the future" },
    { status: "failed", startedAt: Number.NaN, error: "no time" },
    { status: "failed", startedAt: "2026-12-26", error: "text time" },
    { status: "failed" }, null, "failed", 7,
  ];
  const tasks: unknown[] = [
    { id: "t1", history: [
      { status: "failed", startedAt: now - 30 * minute, finishedAt: now - 29 * minute, cause: "error", error: "older" },
      ...ignored,
    ] },
    { id: "t2", history: [
      // Started before the next one but finished after it: the finish decides.
      { status: "failed", startedAt: now - 20 * minute, finishedAt: now - 5 * minute, cause: "start", error: "spawn failed" },
      { status: "failed", startedAt: now - 10 * minute, cause: "route", error: "no route" },
    ] },
    { id: "t3", history: "none" }, { id: "t4" }, null, 7,
  ];
  const wanted = { time: "2026-12-26T09:55:00.000Z", text: "Agent run failed (start): spawn failed" };
  assert.deepEqual(agentFailureNotice(tasks, now), wanted);
  assert.deepEqual(agentFailureNotice({ tasks, loopErrors: [] }, now), wanted);
  // Without a finish time the start time counts.
  assert.deepEqual(
    agentFailureNotice([{ history: [{ status: "failed", startedAt: now - 10 * minute, cause: "route", error: "no route" }] }], now),
    { time: "2026-12-26T09:50:00.000Z", text: "Agent run failed (route): no route" },
  );
  // Nothing usable on its own gives no notice.
  for (const run of ignored) {
    assert.equal(agentFailureNotice([{ history: [run] }], now), undefined, JSON.stringify(run));
  }
  for (const body of [undefined, null, "", 7, {}, [], { tasks: null }, { tasks: {} }, { tasks: [] }]) {
    assert.equal(agentFailureNotice(body, now), undefined);
  }
});

test("an agent failure carries only its cause and masked error", () => {
  const now = Date.parse("2026-12-26T10:00:00.000Z");
  const text = (run: Record<string, unknown>) =>
    agentFailureNotice([{ history: [{ status: "failed", startedAt: now, ...run }] }], now)?.text;
  assert.equal(text({}), "Agent run failed");
  assert.equal(text({ cause: "start" }), "Agent run failed (start)");
  assert.equal(text({ cause: "start", error: " \n " }), "Agent run failed (start)");
  assert.equal(text({ cause: "bad cause\n", error: "boom" }), "Agent run failed: boom");
  assert.equal(text({ cause: 7, error: { message: "boom" } }), "Agent run failed");
  assert.equal(
    text({ cause: "error", error: "op 3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b\n\tfor ann@example.com in /Users/ann/work and C:\\Users\\ann\\x\u0007" }),
    "Agent run failed (error): op [id]\n\tfor [email] in ~/work and ~\\x",
  );
  // A control character cannot split an id or an address past its mask.
  assert.equal(
    text({ error: "3f2b8c1e-5a4d-\u00004e6f-9a1b-2c3d4e5f6a7b ann@exam\u0000ple.com" }),
    "Agent run failed: [id] [email]",
  );
  assert.equal(text({ error: "x".repeat(BUG_REPORT_LIMITS.errorChars * 2) })?.length, BUG_REPORT_LIMITS.errorChars);

  const notice = agentFailureNotice({ tasks: [{
    id: "private-task", title: "private-title", name: "private-name", prompt: "private-prompt",
    history: [{
      runId: "private-run", taskId: "private-task", sessionId: "private-session", status: "failed", startedAt: now,
      cause: "start", error: "boom", summary: "private-summary", input: "private-input",
      attachments: [{ name: "private-file.pdf" }],
    }],
  }] }, now);
  assert.deepEqual(notice, { time: "2026-12-26T10:00:00.000Z", text: "Agent run failed (start): boom" });
});

test("a chat and an agent failure both keep their slots, in time order, and the report still parses", () => {
  const now = Date.parse("2026-12-26T10:00:00.000Z");
  const chat = startFailureNotice([{
    type: SESSION_START_FAILED_EVENT, time: Date.parse("2026-12-26T09:09:30.000Z"), data: { code: "spawn", message: "" },
  }], now);
  const agent = agentFailureNotice([{ history: [{
    status: "failed", startedAt: Date.parse("2026-12-26T09:01:30.000Z"), cause: "start", error: "boom",
  }] }], now);
  const toasts = Array.from({ length: 14 }, (_, index) => ({
    time: `2026-12-26T09:${String(index).padStart(2, "0")}:00.000Z`, text: `e${index}`,
  }));
  const errors = recentErrors(toasts, [chat, agent]);
  // Eight newest notices and both failures, however old those are.
  assert.deepEqual(errors.map((entry) => entry.text), [
    "Agent run failed (start): boom", "e6", "e7", "e8", "e9", "Chat start failed (spawn)", "e10", "e11", "e12", "e13",
  ]);
  assert.deepEqual(recentErrors(toasts.slice(0, 3), [undefined, agent]).map((entry) => entry.text), [
    "e0", "e1", "Agent run failed (start): boom", "e2",
  ]);
  assert.deepEqual(recentErrors(toasts, [undefined, undefined]), recentErrors(toasts));
  assert.deepEqual(recentErrors(toasts, agent), recentErrors(toasts, [agent]));
  // More failures than the report holds: the newest stay.
  assert.deepEqual(recentErrors([{ time: "2026-12-26T09:59:00.000Z", text: "toast" }], toasts).map((entry) => entry.text),
    toasts.slice(4).map((entry) => entry.text));

  const report = {
    version: 1,
    reportId: "11111111-2222-4333-8444-555555555555",
    install: "0123456789abcdef0123456789abcdef",
    createdAt: "2026-12-26T10:00:00.000Z",
    app: {
      version: "1.2.426-nightly", channel: "nightly", edition: "standard", platform: "win32", arch: "x64",
      osVersion: "10.0.26100", electron: "45.6.1", chromium: "156.0.8078.129", packaged: true, locale: "uk",
    },
    web: webFacts({ build: "", serverVersion: "1.2.426-nightly", view: "page:agents", viewport: viewport(1280, 800, 1) }),
    settings: {},
    packages: [],
    errors,
    text: "",
    contact: "",
    screenshot: null,
  };
  assert.deepEqual(parseBugReport(report, now)?.errors, errors);
});

test("enabled packages come from the package list, bounded and sorted", () => {
  assert.deepEqual(enabledPackages({ packages: [
    { id: "voice-mode", enabled: true, status: "ready" },
    { id: "agents", enabled: true },
    { id: "glance", enabled: false },
    { id: "recap", enabled: true, status: "disabled" },
    { id: "../escape", enabled: true },
  ] }), [{ id: "agents", version: "bundled" }, { id: "voice-mode", version: "bundled" }]);
  assert.deepEqual(enabledPackages(null), []);
});

test("a contact is a GitHub username or nothing", () => {
  assert.equal(contactName(" @octo-cat "), "octo-cat");
  assert.equal(contactName("ann@example.com"), "");
  assert.equal(contactName(""), "");
});

test("the page's part of a report passes the shared wire validation", () => {
  const now = Date.parse("2026-11-19T12:00:00.000Z");
  const report = {
    version: 1,
    reportId: "6f1c2b9e-4d3a-4c1b-9a8e-0123456789ab",
    install: "0123456789abcdef0123456789abcdef",
    createdAt: "2026-11-19T12:00:00.000Z",
    app: { version: "1.2.357-nightly", channel: "nightly", edition: "standard", platform: "linux", arch: "x64", osVersion: "6.8.0", electron: "39.2.1", chromium: "142.0.1", packaged: true, locale: "en-US" },
    web: webFacts({ build: "abc123", serverVersion: "1.2.357-nightly", view: viewName({ activeView: "chat", overlay: null }), viewport: viewport(1280, 800, 1) }),
    settings: uiSettings({ theme: "midnight" }, page),
    packages: enabledPackages({ packages: [{ id: "agents", enabled: true }] }),
    errors: recentErrors([{ time: "2026-11-19T11:00:00.000Z", text: "Polyth error report\nCode: E1" }]),
    text: "",
    contact: contactName("octocat"),
    screenshot: null,
  };
  assert.ok(parseBugReport(report, now));
});

test("the desktop bridge is recognised only when complete", () => {
  const fn = async () => ({});
  assert.equal(reportBridge(undefined), null);
  assert.equal(reportBridge({ polythDesktop: {} }), null);
  assert.equal(reportBridge({ polythDesktop: { bugReport: { state: fn, capture: fn } } }), null);
  assert.ok(reportBridge({ polythDesktop: { bugReport: { state: fn, capture: fn, send: fn } } }));
});

test("every locale has exactly the English keys and keeps placeholders", () => {
  const keys = Object.keys(en).sort();
  for (const [locale, messages] of Object.entries(bugReportLocales)) {
    assert.deepEqual(Object.keys(messages).sort(), keys, locale);
    for (const key of keys) {
      const wanted = (en[key as keyof typeof en].match(/\{\w+\}/g) ?? []).sort();
      const got = (messages[key as keyof typeof en].match(/\{\w+\}/g) ?? []).sort();
      assert.deepEqual(got, wanted, `${locale} ${key}`);
    }
  }
});
