/**
 * A QR code for one short link: byte mode, error correction L, versions 1-5.
 * ponytail: 106 bytes at most (one block, no version field); past that this
 * returns null and the page shows the link alone. `qrModulesFromPayload` of
 * `@polyth/pairing-qr` is a drawing that no camera reads.
 */
const DATA = [19, 34, 55, 80, 108];
const CHECK = [7, 10, 15, 20, 26];
const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const multiply = (a: number, b: number): number => {
  let out = 0;
  for (let bit = 7; bit >= 0; bit--) out = ((out << 1) ^ ((out >> 7) * 0x11d)) ^ (((b >> bit) & 1) * a);
  return out;
};

/** Reed-Solomon check bytes of one block. */
function checkBytes(data: readonly number[], count: number): number[] {
  const divisor = Array<number>(count).fill(0);
  divisor[count - 1] = 1;
  for (let i = 0, root = 1; i < count; i++, root = multiply(root, 2)) {
    for (let j = 0; j < count; j++) divisor[j] = multiply(divisor[j]!, root) ^ (divisor[j + 1] ?? 0);
  }
  const rest = Array<number>(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    for (let j = 0; j < count; j++) rest[j]! ^= multiply(divisor[j]!, factor);
  }
  return rest;
}

/** Long runs, 2×2 blocks and imbalance make a code harder to read. */
function penalty(grid: boolean[][]): number {
  const size = grid.length;
  let score = 0, dark = 0;
  for (let a = 0; a < size; a++) {
    for (const at of [(b: number) => grid[a]![b]!, (b: number) => grid[b]![a]!]) {
      for (let b = 1, run = 1; b <= size; b++) {
        if (b < size && at(b) === at(b - 1)) { run += 1; continue; }
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    for (let b = 0; b < size; b++) {
      const one = grid[a]![b]!;
      if (one) dark += 1;
      if (a && b && grid[a - 1]![b] === one && grid[a]![b - 1] === one && grid[a - 1]![b - 1] === one) score += 3;
    }
  }
  return score + Math.floor(Math.abs(dark / (size * size) - 0.5) * 20) * 10;
}

function draw(bits: readonly number[], version: number, mask: number): boolean[][] {
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    grid[y]![x] = dark;
    fixed[y]![x] = true;
  };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
    }
  }
  if (version > 1) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(size - 7 + dx, size - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  const format = 0b01 << 3 | mask;
  let rest = format;
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
  const info = (format << 10 | rest) ^ 0x5412;
  const bit = (i: number): boolean => ((info >> i) & 1) === 1;
  for (let i = 0; i < 6; i++) { set(8, i, bit(i)); set(14 - i - 9, 8, bit(i + 9)); }
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);
  let next = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) for (const x of [right, right - 1]) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
      if (!fixed[y]![x]) grid[y]![x] = ((bits[next++] ?? 0) === 1) !== MASKS[mask]!(x, y);
    }
  }
  return grid;
}

/** Rows of modules, true for dark; null when the text is too long. `mask` is for tests: else the clearest is taken. */
export function qrModules(text: string, mask?: number): boolean[][] | null {
  const bytes = [...new TextEncoder().encode(text)];
  const index = DATA.findIndex((size) => bytes.length + 2 <= size);
  if (index < 0) return null;
  const bits: number[] = [];
  const push = (value: number, length: number): void => { for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const byte of bytes) push(byte, 8);
  push(0, 4);
  const data = Array.from({ length: bits.length / 8 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  for (let pad = 0xec; data.length < DATA[index]!; pad ^= 0xec ^ 0x11) data.push(pad);
  for (const byte of checkBytes(data, CHECK[index]!)) data.push(byte);
  const all = data.flatMap((byte) => Array.from({ length: 8 }, (_, i) => (byte >> (7 - i)) & 1));
  const drawn = (mask === undefined ? MASKS.map((_, i) => i) : [mask]).map((one) => draw(all, index + 1, one));
  return drawn.reduce((best, one) => (penalty(one) < penalty(best) ? one : best));
}
