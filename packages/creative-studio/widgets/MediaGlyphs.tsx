// Marks for the photo/footage surfaces on the shared icon geometry (24 grid,
// round caps). The studio's own glyph set stays in glyphs.tsx.
import type { SVGProps } from "react";

type Props = Omit<SVGProps<SVGSVGElement>, "children">;
const Svg = ({ children, ...props }: Props & { children: React.ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>{children}</svg>
);

export const PhotoGlyph = (props: Props = {}) => (
  <Svg {...props}><rect x="3" y="4.5" width="18" height="15" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.6" /><path d="m21 16-4.8-4.8a1.5 1.5 0 0 0-2.1 0L5 20" /></Svg>
);
export const VideoGlyph = (props: Props = {}) => (
  <Svg {...props}><rect x="3" y="6" width="13" height="12" rx="2.5" /><path d="m16 10.5 4.6-2.6a.8.8 0 0 1 1.2.7v6.8a.8.8 0 0 1-1.2.7L16 13.5" /></Svg>
);
export const MediaLibraryGlyph = (props: Props = {}) => (
  <Svg {...props}><rect x="3" y="7" width="14" height="13" rx="2.5" /><path d="M7 4h12a2 2 0 0 1 2 2v10" /><path d="m3 16 4-4 4 4 2.5-2.5L17 17" /></Svg>
);
export const TrashGlyph = (props: Props = {}) => (
  <Svg {...props}><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7" /><path d="M10 11v5M14 11v5" /></Svg>
);
