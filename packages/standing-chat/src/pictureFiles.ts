// The pictures of a result that are files of the project: looked at once, when
// they are brought. After that the page shows them through the files route,
// with the reader's own rights. Server only.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@polyth/contracts";

export const PICTURE_BYTES = 20 * 1024 * 1024;
const fail = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

/** What it is by its first bytes, whatever its name says. */
export function isPicture(data: Uint8Array): boolean {
  const bytes = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 4_096));
  const at = (from: number, to: number): string => bytes.toString("latin1", from, to);
  return at(0, 8) === "\x89PNG\r\n\x1a\n" || at(0, 3) === "\xff\xd8\xff" || /^GIF8[79]a/.test(at(0, 6))
    || (at(0, 4) === "RIFF" && at(8, 12) === "WEBP") || (at(4, 8) === "ftyp" && /^avi[fs]/.test(at(8, 12)))
    || isSvg(bytes.toString("utf8"));
}

/** `<svg` after any declaration, comments and doctype. Walked, not matched: one pattern
 *  for them all backtracks without end on a file made of comments. */
function isSvg(text: string): boolean {
  let rest = text.trimStart().replace(/^<\?xml[^>]*>/i, "");
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->", 4);
      if (end < 0) return false;
      rest = rest.slice(end + 3);
      continue;
    }
    const doctype = /^<!DOCTYPE svg[^>]*>/i.exec(rest);
    if (!doctype) return /^<svg[\s>]/i.test(rest);
    rest = rest.slice(doctype[0].length);
  }
}

/** Its content in short: tells whether the file is still what it was. */
async function sealOf(root: string, name: string): Promise<string> {
  const wanted = path.resolve(root, name);
  const real = await realpath(wanted).catch(() => { throw fail(`there is no file ${name} in this project`); });
  if (!real.startsWith(root + path.sep)) throw fail(`${name} leads out of the project`);
  // Opened as what was looked at: neither a link put there meanwhile nor a pipe that never ends.
  const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw fail(`${name} cannot be read`); });
  try {
    const { size } = await file.stat().then((stat) => (stat.isFile() ? stat : Promise.reject(fail(`${name} is not a file`))));
    if (size > PICTURE_BYTES) throw fail(`${name} is larger than ${PICTURE_BYTES / 1024 / 1024} MB`);
    const data = await file.readFile();
    if (!isPicture(data)) throw fail(`${name} is not a picture: PNG, JPEG, GIF, WebP, AVIF or SVG`);
    return createHash("sha256").update(data).digest("hex").slice(0, 16);
  } finally { await file.close(); }
}

/** The value with each file of it looked at. `before`: the versions already on
 *  the page; a file one of them shows may not have been drawn over. */
export async function sealPictures(value: JsonObject, cwd: string, before: readonly JsonObject[] = []): Promise<JsonObject> {
  const imagesOf = (one: JsonObject): JsonObject[] => (Array.isArray(one.images) ? one.images as JsonObject[] : []);
  if (!imagesOf(value).some((image) => image.path)) return value;
  if (!cwd || !path.isAbsolute(cwd)) throw fail("this chat has no project folder to take a file from");
  const root = await realpath(cwd);
  const images: JsonObject[] = [];
  for (const image of imagesOf(value)) {
    if (typeof image.path !== "string") { images.push(image); continue; }
    const seal = await sealOf(root, image.path);
    if (before.some((one) => imagesOf(one).some((was) => was.path === image.path && was.seal && was.seal !== seal))) {
      throw fail(`${image.path} was drawn over, and an earlier version on the page shows that file. Save the new picture under a new name and bring that one`);
    }
    images.push({ ...image, seal });
  }
  return { ...value, images };
}
