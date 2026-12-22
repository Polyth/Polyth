// The two marks the coach's own set and the host's lack. Lucide path data (ISC).
import type { ReactNode } from "react";
import type { WebIconGlyphProps } from "@polyth/web-sdk";

const drawn = (paths: readonly string[]) => ({ size = 16, strokeWidth = 1.75, className }: WebIconGlyphProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    {paths.map((d) => <path key={d} d={d} />)}
  </svg>
);
const SPEAKER = "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z";
export const SoundGlyph = drawn([SPEAKER, "M16 9a5 5 0 0 1 0 6", "M19.364 18.364a9 9 0 0 0 0-12.728"]);
export const MutedGlyph = drawn([SPEAKER, "m22 9-6 6", "m16 9 6 6"]);
