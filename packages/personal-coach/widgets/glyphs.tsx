// The few marks the web SDK's icon set lacks (repeat, calendar, heart-pulse, bell, sunrise, moon, practice,
// ellipsis, plus, send). Lucide path data (ISC), drawn with the host Icon's own
// stroke attributes so they sit beside host glyphs unnoticed.
import type { ReactNode } from "react";
import type { WebIconGlyphProps } from "@polyth/web-sdk";

type Node = ReadonlyArray<readonly [string, Record<string, string>]>;

function make(nodes: Node) {
  return function Glyph({ size = 16, strokeWidth = 1.75, className, ...aria }: WebIconGlyphProps): ReactNode {
    return <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...(className ? { className } : {})}
      {...(aria["aria-label"] ? { role: "img", "aria-label": aria["aria-label"] } : { "aria-hidden": true })}
    >
      {nodes.map(([tag, attrs], index) => {
        const Tag = tag as "path";
        return <Tag key={index} {...attrs} />;
      })}
    </svg>;
  };
}

export const CheckGlyph = make([["path", { d: "M20 6 9 17l-5-5" }]]);
export const PlusGlyph = make([["path", { d: "M5 12h14" }], ["path", { d: "M12 5v14" }]]);
export const ChevronRightGlyph = make([["path", { d: "m9 18 6-6-6-6" }]]);
export const ChevronDownGlyph = make([["path", { d: "m6 9 6 6 6-6" }]]);
export const EllipsisGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "1" }],
  ["circle", { cx: "19", cy: "12", r: "1" }],
  ["circle", { cx: "5", cy: "12", r: "1" }],
]);
export const RepeatGlyph = make([
  ["path", { d: "m17 2 4 4-4 4" }],
  ["path", { d: "M3 11v-1a4 4 0 0 1 4-4h14" }],
  ["path", { d: "m7 22-4-4 4-4" }],
  ["path", { d: "M21 13v1a4 4 0 0 1-4 4H3" }],
]);
export const CalendarGlyph = make([
  ["path", { d: "M8 2v3" }],
  ["path", { d: "M16 2v3" }],
  ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
  ["path", { d: "M3 9h18" }],
  ["path", { d: "M8 13h.01" }],
  ["path", { d: "M12 13h.01" }],
  ["path", { d: "M16 13h.01" }],
  ["path", { d: "M8 17h.01" }],
  ["path", { d: "M12 17h.01" }],
  ["path", { d: "M16 17h.01" }],
]);
export const HeartPulseGlyph = make([
  ["path", { d: "M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" }],
  ["path", { d: "M3.22 13H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27" }],
]);
export const BellGlyph = make([
  ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0" }],
  ["path", { d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" }],
]);
export const SendGlyph = make([
  ["path", { d: "M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" }],
  ["path", { d: "m21.854 2.147-10.94 10.939" }],
]);
export const MessageGlyph = make([
  ["path", { d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" }],
]);
export const BellOffGlyph = make([
  ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0" }],
  ["path", { d: "M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742" }],
  ["path", { d: "m2 2 20 20" }],
  ["path", { d: "M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05" }],
]);
export const CircleCheckGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["path", { d: "m9 12 2 2 4-4" }],
]);
export const ClockGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["path", { d: "M12 6v6l4 2" }],
]);
export const NotebookPenGlyph = make([
  ["path", { d: "M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4" }],
  ["path", { d: "M2 6h4M2 10h4M2 14h4M2 18h4" }],
  ["path", { d: "M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" }],
]);
export const TargetGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["circle", { cx: "12", cy: "12", r: "6" }],
  ["circle", { cx: "12", cy: "12", r: "2" }],
]);
export const ChevronLeftGlyph = make([["path", { d: "m15 18-6-6 6-6" }]]);
export const PracticeGlyph = make([
  ["path", { d: "M12 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6z" }],
  ["path", { d: "M4 22v-3a8 8 0 0 1 16 0v3" }],
  ["path", { d: "M12 11v4" }],
]);
export const SunriseGlyph = make([
  ["path", { d: "M12 2v8" }],
  ["path", { d: "m4.93 10.93 1.41 1.41" }],
  ["path", { d: "M2 18h2" }],
  ["path", { d: "M20 18h2" }],
  ["path", { d: "m19.07 10.93-1.41 1.41" }],
  ["path", { d: "M22 22H2" }],
  ["path", { d: "m8 6 4-4 4 4" }],
  ["path", { d: "M16 18a4 4 0 0 0-8 0" }],
]);
export const MoonGlyph = make([
  ["path", { d: "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" }],
]);
export const QuietGlyph = make([
  ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0" }],
  ["path", { d: "M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742" }],
  ["path", { d: "m2 2 20 20" }],
  ["path", { d: "M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05" }],
]);

// Area marks of the first intake step (Lucide shapes, ISC).
export const DumbbellGlyph = make([
  ["path", { d: "M6.5 6.5v11" }], ["path", { d: "M17.5 6.5v11" }], ["path", { d: "M3.5 9v6" }],
  ["path", { d: "M20.5 9v6" }], ["path", { d: "M6.5 12h11" }],
]);
export const BookOpenGlyph = make([
  ["path", { d: "M12 7v14" }],
  ["path", { d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" }],
]);
export const BriefcaseGlyph = make([
  ["rect", { x: "2", y: "7", width: "20", height: "14", rx: "2" }],
  ["path", { d: "M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" }],
]);
export const MusicGlyph = make([
  ["path", { d: "M9 18V5l12-2v13" }], ["circle", { cx: "6", cy: "18", r: "3" }], ["circle", { cx: "18", cy: "16", r: "3" }],
]);

// Run-view controls (Lucide shapes, ISC).
export const XGlyph = make([["path", { d: "M18 6 6 18" }], ["path", { d: "m6 6 12 12" }]]);
export const PlayGlyph = make([["path", { d: "M6 4v16l14-8z", fill: "currentColor" }]]);
export const PauseGlyph = make([
  ["rect", { x: "6", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor" }],
  ["rect", { x: "14", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor" }],
]);
export const SkipBackGlyph = make([["path", { d: "M19 20 9 12l10-8z" }], ["path", { d: "M5 19V5" }]]);
export const SkipForwardGlyph = make([["path", { d: "m5 4 10 8-10 8z" }], ["path", { d: "M19 5v14" }]]);
