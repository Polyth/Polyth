// How large a picture shows, read from the first bytes of its file: enough to
// reserve its box long before the picture itself is downloaded. Covers what
// agents and phones write (PNG, JPEG, WebP, GIF); anything else is unknown.

export interface ImageSize {
  width: number;
  height: number;
}

const ascii = (view: DataView, at: number, length: number): string => {
  let text = "";
  for (let i = at; i < at + length; i += 1) text += String.fromCharCode(view.getUint8(i));
  return text;
};
const u24 = (view: DataView, at: number): number => view.getUint16(at, true) | view.getUint8(at + 2) << 16;

/** Whether the EXIF block at `at` turns the picture on its side: a phone keeps
 *  a portrait photo as landscape pixels plus this flag. */
function exifQuarterTurn(view: DataView, at: number, end: number): boolean {
  if (end - at < 14 || ascii(view, at, 4) !== "Exif") return false;
  const tiff = at + 6;
  const little = view.getUint16(tiff) === 0x4949;
  const directory = tiff + view.getUint32(tiff + 4, little);
  if (directory + 2 > end) return false;
  const entries = view.getUint16(directory, little);
  for (let i = 0; i < entries; i += 1) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > end) return false;
    if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little) >= 5;
  }
  return false;
}

function jpegSize(view: DataView): ImageSize | "more" | null {
  let turned = false;
  let at = 2;
  while (at + 4 <= view.byteLength) {
    if (view.getUint8(at) !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) { at += 1; continue; }
    const length = view.getUint16(at + 2);
    // SOF0…SOF15, less the tables that share the range (DHT, JPG, DAC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > view.byteLength) return "more";
      const [height, width] = [view.getUint16(at + 5), view.getUint16(at + 7)];
      return turned ? { width: height, height: width } : { width, height };
    }
    if (marker === 0xda || length < 2) return null;
    const end = at + 2 + length;
    if (marker === 0xe1) {
      if (end > view.byteLength) return "more";
      turned ||= exifQuarterTurn(view, at + 4, end);
    }
    at = end;
  }
  return "more";
}

function webpSize(view: DataView): ImageSize | null {
  const kind = ascii(view, 12, 4);
  if (kind === "VP8X") return { width: u24(view, 24) + 1, height: u24(view, 27) + 1 };
  if (kind === "VP8L") {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: (bits >>> 14 & 0x3fff) + 1 };
  }
  if (kind === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  return null;
}

/** The size of the picture `bytes` begins, as it is shown. `"more"`: a JPEG
 *  whose size stands further into the file. Null: not a format read here. */
export function imageHeaderSize(bytes: Uint8Array): ImageSize | "more" | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 30) return null;
  const found = view.getUint32(0) === 0x89504e47 && ascii(view, 12, 4) === "IHDR"
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : view.getUint16(0) === 0xffd8 ? jpegSize(view)
      : ascii(view, 0, 4) === "GIF8" ? { width: view.getUint16(6, true), height: view.getUint16(8, true) }
        : ascii(view, 0, 4) === "RIFF" && ascii(view, 8, 4) === "WEBP" ? webpSize(view)
          : null;
  if (found === null || found === "more") return found;
  return found.width > 0 && found.height > 0 ? found : null;
}
