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
export const HeartPulseGlyph = make([
  ["path", { d: "M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" }],
  ["path", { d: "M3.22 13H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27" }],
]);
export const BellGlyph = make([
  ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0" }],
  ["path", { d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" }],
]);
export const MessageGlyph = make([
  ["path", { d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" }],
]);
export const CircleCheckGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["path", { d: "m9 12 2 2 4-4" }],
]);
export const TargetGlyph = make([
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["circle", { cx: "12", cy: "12", r: "6" }],
  ["circle", { cx: "12", cy: "12", r: "2" }],
]);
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
export const StartGlyph = make([
  ["path", { d: "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" }],
]);
export const BookmarkGlyph = make([
  ["path", { d: "M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z" }],
]);
export const HistoryGlyph = make([
  ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }],
  ["path", { d: "M3 3v5h5" }],
  ["path", { d: "M12 7v5l4 2" }],
]);
export const PersonGlyph = make([
  ["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" }],
  ["circle", { cx: "12", cy: "7", r: "4" }],
]);
