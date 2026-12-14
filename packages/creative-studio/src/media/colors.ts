// Small owned palette extraction and the one-line summary words. Pure and
// deterministic: the same pixels always give the same colours.

const hex = (value: number) => Math.round(value).toString(16).padStart(2, "0");

/** Median-cut palette (≤ `count` hex colours, most populous first) of packed rgb24 pixels. */
export function dominantColors(rgb: Uint8Array, count = 5): string[] {
  const total = Math.floor(rgb.length / 3);
  if (!total) return [];
  const pixels: number[] = [];
  for (let index = 0; index < total; index++) pixels.push(index);
  const channel = (pixel: number, c: number) => rgb[pixel * 3 + c]!;
  const boxes: number[][] = [pixels];
  while (boxes.length < count) {
    // Split the box with the widest channel range (ties → more pixels, then first).
    let best = -1;
    let bestRange = 0;
    let bestChannel = 0;
    boxes.forEach((box, index) => {
      if (box.length < 2) return;
      for (let c = 0; c < 3; c++) {
        let low = 255;
        let high = 0;
        for (const pixel of box) { const v = channel(pixel, c); if (v < low) low = v; if (v > high) high = v; }
        const range = high - low;
        if (range > bestRange || (range === bestRange && range > 0 && best >= 0 && box.length > boxes[best]!.length)) { best = index; bestRange = range; bestChannel = c; }
      }
    });
    if (best < 0 || bestRange < 12) break;
    const box = boxes[best]!;
    box.sort((a, b) => channel(a, bestChannel) - channel(b, bestChannel) || a - b);
    const middle = box.length >> 1;
    boxes.splice(best, 1, box.slice(0, middle), box.slice(middle));
  }
  // Boxes split at the median pixel can cut one flat colour in two: merge near-identical averages.
  const entries = boxes
    .filter((box) => box.length)
    .map((box) => {
      const sum = [0, 0, 0];
      for (const pixel of box) for (let c = 0; c < 3; c++) sum[c]! += channel(pixel, c);
      return { rgb: sum.map((value) => value / box.length), count: box.length };
    })
    .sort((a, b) => b.count - a.count);
  const merged: typeof entries = [];
  for (const entry of entries) {
    const near = merged.find((other) => other.rgb.reduce((total, value, c) => total + (value - entry.rgb[c]!) ** 2, 0) < 24 * 24);
    if (near) {
      const count = near.count + entry.count;
      near.rgb = near.rgb.map((value, c) => (value * near.count + entry.rgb[c]! * entry.count) / count);
      near.count = count;
    } else merged.push({ rgb: [...entry.rgb], count: entry.count });
  }
  return merged
    .sort((a, b) => b.count - a.count)
    .map((entry) => `#${hex(entry.rgb[0]!)}${hex(entry.rgb[1]!)}${hex(entry.rgb[2]!)}`)
    .slice(0, count);
}

export interface SummaryInput {
  kind: "video" | "image";
  shots: number;
  luma: number;
  motion: number;
  speechShare?: number;
  hasAudio?: boolean;
  width?: number;
  height?: number;
}

/** "3 shots · bright · fast motion · speech" — server-written facts, not a description. */
export function summaryWords(input: SummaryInput): string {
  const words: string[] = [];
  if (input.kind === "video") words.push(`${input.shots} shot${input.shots === 1 ? "" : "s"}`);
  else if (input.width && input.height) words.push(input.width >= input.height ? "landscape photo" : "portrait photo");
  else words.push("photo");
  if (input.luma >= 0.62) words.push("bright");
  else if (input.luma <= 0.25) words.push("dark");
  if (input.kind === "video") {
    if (input.motion >= 0.4) words.push("fast motion");
    else if (input.motion >= 0.12) words.push("moving");
    else words.push("static");
    if (input.hasAudio) words.push((input.speechShare ?? 0) >= 0.15 ? "voice-like sound (estimate)" : "sound");
    else words.push("silent");
  }
  return words.join(" · ");
}
