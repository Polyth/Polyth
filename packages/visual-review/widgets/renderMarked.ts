// A marked copy of an image: the picture with every mark and its number drawn
// on it, which is what the agent looks at next to `review.md`.
import { shapeAnchor, type ReviewMark, type ReviewShape, type ReviewSource } from "../src/shared.ts";

export const REVIEW_MARK_COLOR = "#f0365a";
const OUTLINE = "#ffffff";
const MAX_EDGE = 4096;

export interface MarkItem {
  shape: ReviewShape;
  number: number;
}

/** The part of a 2D canvas context the drawing uses (a fake one tests it). */
export interface MarkContext {
  lineWidth: number;
  lineJoin: string;
  lineCap: string;
  strokeStyle: unknown;
  fillStyle: unknown;
  font: string;
  textAlign: string;
  textBaseline: string;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, start: number, end: number): void;
  stroke(): void;
  fill(): void;
  fillText(text: string, x: number, y: number): void;
}

/** Stroke widths and the number disc grow with the picture, so a mark reads
 *  the same on a phone screenshot and on a 4K one. */
export const markMetrics = (width: number): { line: number; radius: number } => ({
  line: Math.max(2, width / 450),
  radius: Math.max(11, width / 95),
});

function trace(ctx: MarkContext, shape: ReviewShape, width: number, height: number): void {
  ctx.beginPath();
  if (shape.kind === "rect") {
    const x = shape.x * width;
    const y = shape.y * height;
    const w = shape.w * width;
    const h = shape.h * height;
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
  } else if (shape.kind === "ellipse") {
    ctx.ellipse((shape.x + shape.w / 2) * width, (shape.y + shape.h / 2) * height, (shape.w / 2) * width, (shape.h / 2) * height, 0, 0, Math.PI * 2);
  } else if (shape.kind === "polygon") {
    shape.points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(point.x * width, point.y * height);
      else ctx.lineTo(point.x * width, point.y * height);
    });
    ctx.closePath();
  }
}

/** Draw marks over a picture of `width` by `height` pixels: outlines first,
 *  numbers last, so a number is never under a neighbour's outline. */
export function drawMarks(ctx: MarkContext, width: number, height: number, items: readonly MarkItem[]): void {
  const { line, radius } = markMetrics(width);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const { shape } of items) {
    if (shape.kind === "pin") continue;
    trace(ctx, shape, width, height);
    ctx.lineWidth = line * 2.2;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    trace(ctx, shape, width, height);
    ctx.lineWidth = line;
    ctx.strokeStyle = REVIEW_MARK_COLOR;
    ctx.stroke();
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const { shape, number } of items) {
    const anchor = shapeAnchor(shape);
    // Kept inside the picture: a number on the edge would be cut in half.
    const x = Math.min(Math.max(anchor.x * width, radius + line), Math.max(radius + line, width - radius - line));
    const y = Math.min(Math.max(anchor.y * height, radius + line), Math.max(radius + line, height - radius - line));
    ctx.beginPath();
    ctx.arc(x, y, radius + line, 0, Math.PI * 2);
    ctx.fillStyle = OUTLINE;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = REVIEW_MARK_COLOR;
    ctx.fill();
    ctx.fillStyle = OUTLINE;
    ctx.font = `650 ${Math.round(radius * (number > 9 ? 0.95 : 1.15))}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.fillText(String(number), x, y + radius * 0.04);
  }
}

/** `shot.final.png` → `review-shot.final.png`. */
export function markedName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60);
  return `review-${base || "image"}.png`;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    // A picture from another origin can be drawn only when its server allows
    // it; without this the canvas could never be read back.
    try {
      if (new URL(url, location.href).origin !== location.origin) image.crossOrigin = "anonymous";
    } catch {
      // A relative or odd URL is same-origin or fails to load below.
    }
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The image could not be loaded."));
    image.src = url;
  });
}

/** The natural pixel size of an image, or null when it cannot be read. */
export async function imageSize(url: string): Promise<{ width: number; height: number } | null> {
  try {
    const image = await loadImage(url);
    return image.naturalWidth > 0 && image.naturalHeight > 0 ? { width: image.naturalWidth, height: image.naturalHeight } : null;
  } catch {
    return null;
  }
}

/** Render the marked copy of one image as a PNG file. Rejects with a reason a
 *  person can read when the picture cannot be read or drawn. */
export async function renderMarkedImage(
  source: ReviewSource,
  marks: readonly ReviewMark[],
  numberOf: (mark: ReviewMark) => number,
): Promise<File> {
  if (!source.url) throw new Error("The image has no address.");
  const image = await loadImage(source.url);
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  if (!(naturalWidth > 0 && naturalHeight > 0)) throw new Error("The image is empty.");
  const scale = Math.min(1, MAX_EDGE / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot draw the marked copy.");
  ctx.drawImage(image, 0, 0, width, height);
  drawMarks(ctx, width, height, marks.flatMap((mark) => (mark.shape ? [{ shape: mark.shape, number: numberOf(mark) }] : [])));
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    try {
      canvas.toBlob(resolve, "image/png");
    } catch (error) {
      // A picture from another origin that did not allow reading.
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  if (!blob) throw new Error("The marked copy could not be made.");
  return new File([blob], markedName(source.name), { type: "image/png" });
}
