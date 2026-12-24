// A frozen page snapshot: one screenshot and the elements on it, taken
// together. A person's draft artifact: nothing here is a session event.
import {
  BROWSER_SNAPSHOT_MAX_ELEMENTS,
  type BrowserContextBounds,
  type BrowserElementState,
  type BrowserPageSnapshot,
  type BrowserSessionDto,
  type BrowserSnapshotElement,
} from "@polyth/contracts";
import type { BrowserArtifactStore } from "./artifacts.ts";
import { err } from "./context.ts";
import type { DriverPage } from "./driver.ts";
import { redactObservationText, redactUrl } from "./redact.ts";

const TAG_RE = /^[a-z][a-z0-9-]{0,39}$/;
const SNAPSHOT_JPEG_QUALITY = 88;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const boundsIn = (value: unknown, viewport: { width: number; height: number }): BrowserContextBounds | null => {
  const rect = record(value);
  if (!rect) return null;
  const { x, y, width, height } = rect;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return null;
  const clamp = (n: number, max: number) => Math.round(Math.max(0, Math.min(max, n)));
  const left = clamp(x, viewport.width);
  const top = clamp(y, viewport.height);
  const right = clamp(x + width, viewport.width);
  const bottom = clamp(y + height, viewport.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
};

export async function captureBrowserSnapshot(args: {
  id: string;
  session: BrowserSessionDto;
  page: DriverPage;
  artifacts: BrowserArtifactStore;
  secrets?: ReadonlyArray<string>;
  strictSecrets?: ReadonlyArray<string>;
  allowScreenshot: boolean;
}): Promise<BrowserPageSnapshot> {
  const { id, session, page, artifacts, allowScreenshot } = args;
  if (typeof id !== "string" || !id || id.length > 100) throw err("invalid-input", "browser snapshot id required");
  // The page script collapses whitespace, so a secret holding line breaks or
  // runs of spaces is also looked for in that form.
  const withCollapsed = (values: ReadonlyArray<string>) =>
    [...new Set(values.flatMap((value) => [value, value.replace(/\s+/g, " ").trim()]))].filter(Boolean);
  const secrets = withCollapsed(args.secrets ?? []);
  const strictSecrets = withCollapsed(args.strictSecrets ?? []);
  const viewport = { width: session.viewport.width, height: session.viewport.height };

  // Redact the whole string first: cutting first could leave half a secret.
  const clean = (value: unknown, cap: number): string | undefined => typeof value === "string" && value
    ? redactObservationText(value, { secrets, strictSecrets, maxChars: Number.MAX_SAFE_INTEGER }).slice(0, cap) || undefined
    : undefined;

  const stateOf = (raw: unknown): BrowserElementState | undefined => {
    const entry = record(raw);
    if (!entry) return undefined;
    const state: BrowserElementState = {};
    if (typeof entry.checked === "boolean" || entry.checked === "mixed") state.checked = entry.checked;
    for (const key of ["expanded", "disabled", "required", "invalid"] as const) {
      if (typeof entry[key] === "boolean") state[key] = entry[key];
    }
    if (entry.value === "filled" || entry.value === "empty") state.value = entry.value;
    const selected = clean(entry.selected, 120);
    if (selected) state.selected = selected;
    return Object.keys(state).length ? state : undefined;
  };

  const elementOf = (raw: unknown): BrowserSnapshotElement | null => {
    const entry = record(raw);
    if (!entry || typeof entry.tag !== "string" || !TAG_RE.test(entry.tag)) return null;
    // A secret that matches a pattern but is not a tag name cannot be a tag.
    if (clean(entry.tag, 40) !== entry.tag) return null;
    const bounds = boundsIn(entry.bounds, viewport);
    if (!bounds) return null;
    // A selector escapes punctuation, which would hide a secret from redaction.
    const unescaped = typeof entry.selector === "string" ? entry.selector.replace(/\\(.)/g, "$1") : "";
    const escapedSecret = [...secrets, ...strictSecrets]
      .some((secret) => secret.length >= 4 && unescaped.includes(secret) && !(entry.selector as string).includes(secret));
    const selector = escapedSecret ? undefined : clean(entry.selector, 300);
    const role = clean(entry.role, 40);
    const name = clean(entry.name, 120);
    const text = clean(entry.text, 120);
    const state = stateOf(entry.state);
    return {
      ...(selector ? { selector } : {}),
      tag: entry.tag,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(text ? { text } : {}),
      ...(state ? { state } : {}),
      bounds,
    };
  };

  const scrollOf = (value: unknown): { x: number; y: number } => {
    const point = record(value);
    return {
      x: finite(point?.x) ? Math.round(point.x) : 0,
      y: finite(point?.y) ? Math.round(point.y) : 0,
    };
  };

  const take = async () => {
    const listed = await page.elements?.(BROWSER_SNAPSHOT_MAX_ELEMENTS);
    const scroll = scrollOf(listed?.scroll);
    // A tab that may not be captured as pixels is not photographed at all.
    // A person marks this picture and reads it at full size: keep the text
    // on it crisp.
    const shot = allowScreenshot ? await page.screenshot({ quality: SNAPSHOT_JPEG_QUALITY }) : null;
    const after = scrollOf((await page.elements?.(0))?.scroll);
    return { listed, scroll, shot, moved: after.x !== scroll.x || after.y !== scroll.y };
  };
  let taken = await take();
  if (taken.moved) taken = await take();

  const elements: BrowserSnapshotElement[] = [];
  for (const raw of Array.isArray(taken.listed?.elements) ? taken.listed.elements : []) {
    if (elements.length >= BROWSER_SNAPSHOT_MAX_ELEMENTS) break;
    const element = elementOf(raw);
    if (element) elements.push(element);
  }

  const nav = page.current();
  const stored = taken.shot
    ? await artifacts.write(taken.shot.data, taken.shot.mime, `${id}-snapshot`)
    : undefined;
  return {
    id,
    browserSessionId: session.id,
    projectId: session.projectId,
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    frameRevision: session.revision,
    url: redactObservationText(redactUrl(nav.url), { secrets, strictSecrets, maxChars: 2_000 }),
    title: redactObservationText(nav.title, { secrets, strictSecrets, maxChars: 500 }),
    viewport,
    scroll: taken.scroll,
    capturedAt: new Date().toISOString(),
    // The server-side path stays server-side.
    ...(stored ? { screenshot: { id: stored.id, mime: stored.mime, size: stored.size } } : {}),
    elements,
  };
}
