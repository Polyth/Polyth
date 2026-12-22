import type { ComponentProps } from "react";
import type { StandingAct } from "@polyth/standing-chat/widgets";
import { BellGlyph, BookmarkGlyph, CheckGlyph, CircleCheckGlyph, PlusGlyph } from "./glyphs.tsx";

/** The shared pieces draw any icon with a size, but name the app's own icon type, which a package may not import. */
type PieceIcon = NonNullable<ComponentProps<typeof StandingAct>["icon"]>;
const piece = (glyph: typeof PlusGlyph): PieceIcon => glyph as unknown as PieceIcon;
export const PlusIcon = piece(PlusGlyph);
export const DoneIcon = piece(CircleCheckGlyph);
export const CheckIcon = piece(CheckGlyph);
export const BellIcon = piece(BellGlyph);
export const BookmarkIcon = piece(BookmarkGlyph);
