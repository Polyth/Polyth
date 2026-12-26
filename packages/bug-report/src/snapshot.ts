// What the feedback sheet adds to a feedback from the page: an
// allowlist of interface settings, what the window showed, the viewport and
// the tab's recent error notices. Allowlists, never denylists: a setting
// that is not named here never leaves the computer, whatever it holds.
// Pure and browser-safe, so it is unit-tested without a DOM.

import {
  BUG_REPORT_LIMITS,
  BUG_REPORT_MAX_AGE_MS,
  type BugReportError,
  type BugReportPackage,
  type BugReportSettingValue,
  type BugReportWeb,
} from "@polyth/contracts/bug-report";
import { isFeedbackContact } from "@polyth/contracts/feedback";

/** Interface settings worth knowing to reproduce a layout or theme bug.
 *  Free text the person wrote (product name, prompts, branch templates) is
 *  deliberately absent. */
export const UI_SETTING_KEYS = [
  "theme",
  "appearanceMode",
  "themeStyle",
  "accentColor",
  "density",
  "fontSize",
  "chatFontSize",
  "textScale",
  "fontFamily",
  "relativeTime",
  "sendOnEnter",
  "desktopSendShortcut",
  "compactionDefault",
  "showArchived",
  "defaultVisibleSessionCount",
  "defaultModel",
  // Shell appearance: enum tokens and switches that decide how the window looks.
  "shellLook",
  "shellLayout",
  "shellBarStyle",
  "floatingColumns",
  "shellToolsDock",
  "shellActionsDock",
  "shellBarActionsDock",
  "shellTitle",
  "topRailSurface",
  "statusBar",
  "chatWidth",
] as const;

/** Root `data-*` flags the shell sets for look and input mode. */
export const ROOT_FLAGS = ["appearance", "reduceAnimations", "inputModality", "locale", "desktopApp"] as const;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const TOKEN = /^[A-Za-z0-9_-]{1,40}$/;

function settingValue(value: unknown): BugReportSettingValue | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.length <= BUG_REPORT_LIMITS.settingValueChars && !CONTROL.test(value)) return value;
  return undefined;
}

export interface PageFacts {
  /** `document.documentElement.dataset`. */
  rootFlags: Readonly<Record<string, string | undefined>>;
  prefersReducedMotion: boolean;
  prefersDark: boolean;
  /** `navigator.language`. */
  language: string;
}

/** `ui.*` settings: the allowlisted shell settings plus page facts. */
export function uiSettings(settings: Readonly<Record<string, unknown>>, page: PageFacts): Record<string, BugReportSettingValue> {
  const out: Record<string, BugReportSettingValue> = {};
  for (const key of UI_SETTING_KEYS) {
    const value = settingValue(settings[key]);
    if (value !== undefined) out[`ui.${key}`] = value;
  }
  for (const flag of ROOT_FLAGS) {
    const value = page.rootFlags[flag];
    if (typeof value === "string" && TOKEN.test(value)) out[`ui.root.${flag}`] = value;
  }
  out["ui.prefersReducedMotion"] = page.prefersReducedMotion;
  out["ui.prefersDark"] = page.prefersDark;
  const language = page.language.replace(/[^A-Za-z0-9-]/g, "").slice(0, 35);
  if (language) out["ui.language"] = language;
  return out;
}

export interface ViewFacts {
  activeView: string;
  overlay: string | null;
  activePage?: { pageId: string } | null;
}

/** A view or page id: never a session, project or resource. */
export function viewName(facts: ViewFacts): string {
  const raw = facts.overlay ? `overlay:${facts.overlay}`
    : facts.activePage?.pageId ? `page:${facts.activePage.pageId}`
      : facts.activeView;
  return raw.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 64);
}

export function viewport(width: number, height: number, devicePixelRatio: number): BugReportWeb["viewport"] {
  const clamp = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(Number.isFinite(value) ? value : 0)));
  const scale = Number.isFinite(devicePixelRatio) ? Math.min(8, Math.max(0.25, Math.round(devicePixelRatio * 100) / 100)) : 1;
  return { width: clamp(width, 20_000), height: clamp(height, 20_000), scale };
}

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-nightly)?$/;
const BUILD = /^[A-Za-z0-9._-]{0,64}$/;

export function webFacts(input: { build: unknown; serverVersion: unknown; view: string; viewport: BugReportWeb["viewport"] }): BugReportWeb {
  return {
    build: typeof input.build === "string" && BUILD.test(input.build) ? input.build : "",
    serverVersion: typeof input.serverVersion === "string" && VERSION.test(input.serverVersion) ? input.serverVersion : "",
    view: input.view,
    viewport: input.viewport,
  };
}

/** Home folders name the person: `/Users/ann/x` → `~/x`. */
export function withoutHomePaths(text: string): string {
  return text
    .replace(/\/(?:Users|home)\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/gi, "~");
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** `SESSION_START_FAILED_EVENT` of `@polyth/contracts`, named here so this
 *  module stays free of the contracts root (the test holds the two equal). */
export const START_FAILED_EVENT = "session/start-failed";

const DAY = 86_400_000;
const FAILURE_CODE = /^[A-Za-z0-9._:-]{1,64}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL = /[^\s@<>"'`()[\]]+@[^\s@<>"'`()[\]]+\.[A-Za-z]{2,}/g;

/** Why the chat on screen never started, as one more error notice: its latest
 *  `session/start-failed`, unless a later prompt replaced it (the chat then no
 *  longer shows it either). Only the failure's code and message travel, with
 *  ids and email addresses masked. The prompt the event returned to the draft
 *  and its attachments are never read. Left out when the event is older than
 *  a report may wait, because the intake refuses a notice that old. */
export function startFailureNotice(
  events: ReadonlyArray<{ type: string; time: number; data?: unknown }>,
  now: number,
): { time: string; text: string } | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "user/message") return undefined;
    if (event.type !== START_FAILED_EVENT) continue;
    if (!Number.isFinite(event.time) || event.time < now - BUG_REPORT_MAX_AGE_MS || event.time > now + DAY) return undefined;
    const data = typeof event.data === "object" && event.data !== null ? event.data as { code?: unknown; message?: unknown } : {};
    const code = typeof data.code === "string" && FAILURE_CODE.test(data.code) ? data.code : "start-failed";
    const message = typeof data.message === "string"
      ? data.message.replace(UUID, "[id]").replace(EMAIL, "[email]").replace(/\s+/g, " ").trim()
      : "";
    return {
      time: new Date(event.time).toISOString(),
      text: `Chat start failed (${code})${message ? `: ${message}` : ""}`,
    };
  }
  return undefined;
}

type Notice = { time: string; text: string };

/** Lines and tabs survive; other control characters would refuse the report. */
// eslint-disable-next-line no-control-regex
const withoutControls = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : {};

/** Why an agent's newest failed run failed, as one more error notice, from
 *  `GET /api/schedule` (a task list, bare or as `tasks`). The Agents page shows
 *  only that a run failed; the reason stays in the run's record. Only the
 *  run's cause and error travel, masked like any other notice: the agent's
 *  name, prompt, summary and chat are never read. A run the person stopped is
 *  not a failure. */
export function agentFailureNotice(schedule: unknown, now: number): Notice | undefined {
  const tasks = Array.isArray(schedule) ? schedule : record(schedule).tasks;
  if (!Array.isArray(tasks)) return undefined;
  let newest: { time: number; run: Record<string, unknown> } | undefined;
  for (const task of tasks) {
    const history = record(task).history;
    if (!Array.isArray(history)) continue;
    for (const entry of history) {
      const run = record(entry);
      if (run.status !== "failed" || run.stopped === true) continue;
      const time = run.finishedAt ?? run.startedAt;
      if (typeof time !== "number" || !Number.isFinite(time)) continue;
      if (time < now - BUG_REPORT_MAX_AGE_MS || time > now + DAY) continue;
      if (!newest || time > newest.time) newest = { time, run };
    }
  }
  if (!newest) return undefined;
  const { cause, error } = newest.run;
  const code = typeof cause === "string" && FAILURE_CODE.test(cause) ? ` (${cause})` : "";
  // Controls go first, so none can split an id or an address past its mask.
  const reason = typeof error === "string"
    ? withoutHomePaths(withoutControls(error)).replace(UUID, "[id]").replace(EMAIL, "[email]").trim()
    : "";
  return {
    time: new Date(newest.time).toISOString(),
    text: `Agent run failed${code}${reason ? `: ${reason}` : ""}`.slice(0, BUG_REPORT_LIMITS.errorChars),
  };
}

/** The tab's recent error notices as the wire carries them (newest kept),
 *  with the failures read elsewhere (the open chat's start, an agent's run),
 *  when there are any, in their place in time. Those always keep their slots. */
export function recentErrors(
  entries: ReadonlyArray<Notice>,
  failures?: Notice | ReadonlyArray<Notice | undefined>,
): BugReportError[] {
  const valid = (entry: Notice | undefined): entry is Notice =>
    entry !== undefined && ISO.test(entry.time) && typeof entry.text === "string" && entry.text.trim() !== "";
  const kept = [failures].flat()
    .filter(valid)
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
    .slice(-BUG_REPORT_LIMITS.errors);
  const room = BUG_REPORT_LIMITS.errors - kept.length;
  const notices = room > 0 ? entries.filter(valid).slice(-room) : [];
  for (const failure of kept) {
    const at = Date.parse(failure.time);
    const after = notices.findIndex((entry) => Date.parse(entry.time) > at);
    notices.splice(after < 0 ? notices.length : after, 0, failure);
  }
  return notices.map((entry) => ({
    time: entry.time,
    text: withoutControls(withoutHomePaths(entry.text)).slice(0, BUG_REPORT_LIMITS.errorChars),
  }));
}

const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Enabled packages from `GET /api/packages`. Workspace packages ship with
 *  the build and carry no version of their own, hence `bundled`. */
export function enabledPackages(body: unknown): BugReportPackage[] {
  const list = typeof body === "object" && body !== null && Array.isArray((body as { packages?: unknown }).packages)
    ? (body as { packages: unknown[] }).packages
    : [];
  const out: BugReportPackage[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const { id, enabled, status } = item as { id?: unknown; enabled?: unknown; status?: unknown };
    if (typeof id !== "string" || !PACKAGE_ID.test(id)) continue;
    if (status === "disabled" || (status === undefined && enabled !== true)) continue;
    out.push({ id, version: "bundled" });
    if (out.length >= BUG_REPORT_LIMITS.packages) break;
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** A GitHub username as typed: `@` and spaces dropped; "" when not one. */
export function contactName(raw: string): string {
  const name = raw.trim().replace(/^@/, "");
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(name) ? name : "";
}

/** A contact as typed: an email or a short handle, trimmed; "" when it is not
 *  one the intake takes (so nothing half-typed travels). */
export function feedbackContact(raw: string): string {
  const value = raw.trim();
  return isFeedbackContact(value) ? value : "";
}
