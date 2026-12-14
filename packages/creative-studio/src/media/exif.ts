// JPEG EXIF orientation, owned. FFmpeg 4.4 does not apply it, so ingest reads
// the tag and maps it to a filter chain. Pure (bytes in, number out).

/** EXIF Orientation (1..8) from the head of a JPEG, or 1 when absent/unreadable. */
export function exifOrientation(head: Uint8Array): number {
  if (head.length < 12 || head[0] !== 0xff || head[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 <= head.length) {
    if (head[offset] !== 0xff) return 1;
    const marker = head[offset + 1]!;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
    if (marker === 0xda || marker === 0xd9) return 1;
    const length = (head[offset + 2]! << 8) | head[offset + 3]!;
    if (length < 2) return 1;
    if (marker === 0xe1 && offset + 4 + 6 <= head.length
      && head[offset + 4] === 0x45 && head[offset + 5] === 0x78 && head[offset + 6] === 0x69 && head[offset + 7] === 0x66) {
      return tiffOrientation(head, offset + 10, Math.min(head.length, offset + 2 + length));
    }
    offset += 2 + length;
  }
  return 1;
}

function tiffOrientation(bytes: Uint8Array, tiff: number, end: number): number {
  if (tiff + 8 > end) return 1;
  const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  if (!little && !(bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d)) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);
  if (u16(tiff + 2) !== 42) return 1;
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const count = Math.min(u16(ifd), 256);
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > end) return 1;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** FFmpeg filters that upright an image with this EXIF orientation. */
export function orientationFilters(orientation: number): string[] {
  switch (orientation) {
    case 2: return ["hflip"];
    case 3: return ["hflip", "vflip"];
    case 4: return ["vflip"];
    case 5: return ["transpose=0"];
    case 6: return ["transpose=1"];
    case 7: return ["transpose=3"];
    case 8: return ["transpose=2"];
    default: return [];
  }
}

/** True when the orientation swaps width and height. */
export const orientationSwapsAxes = (orientation: number): boolean => orientation >= 5 && orientation <= 8;
