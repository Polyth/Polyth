// Copy a picture itself (not its address) to the system clipboard. Clipboards
// take PNG only, so any other format is drawn once and written as PNG; a
// moving picture is copied as its first frame.
import { setUiError } from "./store.ts";
import { tr } from "./i18n/index.ts";

const COPYABLE_IMAGE = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;

export const isCopyableImagePath = (path: string): boolean => COPYABLE_IMAGE.test(path);

/** Whether this page may write a picture: a secure origin in a browser that
 *  has the asynchronous clipboard. Hide the action elsewhere. */
export function canCopyImage(): boolean {
  return globalThis.isSecureContext === true
    && typeof navigator !== "undefined"
    && typeof navigator.clipboard?.write === "function"
    && typeof ClipboardItem === "function";
}

async function drawnPng(url: string): Promise<Blob> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context || canvas.width === 0 || canvas.height === 0) throw new Error("the picture has no pixels to copy");
  context.drawImage(image, 0, 0);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the picture could not be converted"))), "image/png");
  });
}

async function pngOf(url: string): Promise<Blob> {
  // The page's policy does not let it fetch a data: address, only draw one.
  if (!url.startsWith("data:")) {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (blob.type === "image/png") return blob;
  }
  return await drawnPng(url);
}

/** Resolves to whether the picture is on the clipboard. Call it straight from
 *  the click: the write starts there and the browser waits for the pixels, so
 *  looking up the address and loading the file do not outlive the gesture. */
export function copyImage(source: string | (() => Promise<string>)): Promise<boolean> {
  if (!canCopyImage()) return Promise.resolve(false);
  const png = (typeof source === "string" ? Promise.resolve(source) : source()).then(pngOf);
  // `write` reports a failed load; this only keeps it from being reported twice.
  png.catch(() => {});
  try {
    return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Copy from a menu, which is gone by the time there is a result to show. */
export async function copyImageFromMenu(source: string | (() => Promise<string>)): Promise<void> {
  const copied = await copyImage(source);
  setUiError(tr(copied ? "attachmentpills.imageCopied" : "attachmentpills.copyImageFailed"), null, undefined, copied ? "info" : "warning");
}
