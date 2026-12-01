// Snapshots of live web pages a browser surface handed over: the frozen
// picture is reviewed like any image, and the element list taken with it lets
// a click name the element under it without asking the live page again.
// Elements live in memory only; a snapshot met again after a reload is a plain
// picture that still takes pins and areas.
import type { WebMediaItem, WebPageElement, WebPageSnapshot } from "@polyth/web-sdk";
import type { ReviewElementRef, ReviewPoint, ReviewShape, ReviewSource } from "../src/shared.ts";

export interface KnownWebPage {
  source: ReviewSource;
  viewport: { width: number; height: number };
  elements: readonly WebPageElement[];
}

/** By image URL, which is also the source id of the snapshot. */
const pages = new Map<string, KnownWebPage>();
const MAX_KNOWN_PAGES = 12;

/** An element this large is a layout container: a click on it means the spot,
 *  not the container. */
const CONTAINER_SHARE = 0.5;

const usable = (element: WebPageElement, viewport: { width: number; height: number }): boolean => {
  const { x, y, width, height } = element.rect;
  return [x, y, width, height].every(Number.isFinite) && width >= 1 && height >= 1
    && x < viewport.width && y < viewport.height && x + width > 0 && y + height > 0;
};

/** The review source and the viewer item of a snapshot; null when it has no
 *  picture to mark. */
export function rememberWebPage(snapshot: WebPageSnapshot): WebMediaItem | null {
  if (!snapshot.image) return null;
  const viewport = { width: Math.max(1, snapshot.viewport.width), height: Math.max(1, snapshot.viewport.height) };
  const name = snapshot.title.trim().slice(0, 120) || snapshot.url.slice(0, 120) || "page";
  const source: ReviewSource = {
    id: snapshot.image.url,
    kind: "image",
    name,
    url: snapshot.image.url,
    web: {
      url: snapshot.url,
      viewport,
      scroll: { x: Math.max(0, snapshot.scroll.x), y: Math.max(0, snapshot.scroll.y) },
      tabId: snapshot.tabId,
      capturedAt: snapshot.capturedAt,
    },
  };
  pages.delete(source.id);
  pages.set(source.id, { source, viewport, elements: snapshot.elements.filter((element) => usable(element, viewport)) });
  while (pages.size > MAX_KNOWN_PAGES) pages.delete(pages.keys().next().value!);
  return { id: source.id, name, url: snapshot.image.url, mime: "image/jpeg" };
}

export const webPageOf = (sourceId: string): KnownWebPage | null => pages.get(sourceId) ?? null;

export const forgetWebPages = (): void => pages.clear();

/** The element a person means by a point of the picture (both axes 0..1): the
 *  smallest one under it that is not a layout container. */
export function elementAtPoint(page: KnownWebPage, point: ReviewPoint): WebPageElement | null {
  const x = point.x * page.viewport.width;
  const y = point.y * page.viewport.height;
  const limit = page.viewport.width * page.viewport.height * CONTAINER_SHARE;
  let best: WebPageElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const element of page.elements) {
    const { rect } = element;
    if (x < rect.x || y < rect.y || x > rect.x + rect.width || y > rect.y + rect.height) continue;
    const area = rect.width * rect.height;
    if (area > limit || area >= bestArea) continue;
    best = element;
    bestArea = area;
  }
  return best;
}

/** An element's box as a fraction of the picture, the part inside it. */
export function elementBox(page: KnownWebPage, element: WebPageElement): { x: number; y: number; w: number; h: number } {
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  const x1 = unit(element.rect.x / page.viewport.width);
  const y1 = unit(element.rect.y / page.viewport.height);
  const x2 = unit((element.rect.x + element.rect.width) / page.viewport.width);
  const y2 = unit((element.rect.y + element.rect.height) / page.viewport.height);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export const elementShape = (page: KnownWebPage, element: WebPageElement): ReviewShape => ({ kind: "rect", ...elementBox(page, element) });

const short = (text: string | undefined, max: number): string => (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** How a mark remembers the element: its selector when the page gave one,
 *  and the name a person would call it by. */
export function elementRefOf(element: WebPageElement): ReviewElementRef {
  const tag = /^[a-z][a-z0-9-]{0,39}$/.test(element.tag) ? element.tag : "element";
  const ref: ReviewElementRef = { path: short(element.selector, 300) || tag, tag };
  const role = short(element.role, 40);
  const text = short(element.name, 120) || short(element.text, 120);
  if (role) ref.role = role;
  if (text) ref.text = text;
  return ref;
}
