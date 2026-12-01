// Glyphs the host icon set does not carry: 24-unit line drawings that take
// the same props as a host icon, so they sit in host buttons unchanged.
import type { ReactNode } from "react";
import type { WebIconGlyphProps } from "@polyth/web-sdk";

const glyph = (children: ReactNode) => function Glyph({ size = 16, strokeWidth = 2, className, ...rest }: WebIconGlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
};

/** A speech bubble with a plus: add a comment. */
export const CommentGlyph = glyph(<><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="M12 7v6" /><path d="M9 10h6" /></>);
/** An area with a point beside it: the tool that makes pins and areas. */
export const MarkGlyph = glyph(<><rect x="3" y="3" width="13" height="13" rx="2" /><circle cx="19" cy="19" r="2" /></>);
export const EllipseGlyph = glyph(<ellipse cx="12" cy="12" rx="9.5" ry="6.5" />);
export const PolygonGlyph = glyph(<path d="M10.83 2.38a2 2 0 0 1 2.34 0l8 5.74a2 2 0 0 1 .73 2.25l-3.04 9.26a2 2 0 0 1-1.9 1.37H7.04a2 2 0 0 1-1.9-1.37L2.1 10.37a2 2 0 0 1 .73-2.25z" />);
