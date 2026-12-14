import { PackageIcon } from "../ui/icons.ts";
import { PACKAGE_ICONS } from "./packageIconKeys.ts";
import ProviderLogo, { isProviderMarkKey } from "../../../../../packages/models/widgets/ProviderLogo.tsx";

/** Package manifests carry semantic keys, never display glyphs. Unknown or
 * third-party keys deliberately fall back to the same neutral package SVG.
 * A key that is exactly a canonical provider mark (harness identity) renders
 * the shared brand logo so harness packages match the harness picker. */
export function PackageGlyph({
  icon,
  size = 28,
  strokeWidth = 1.7,
}: {
  icon?: string;
  size?: number;
  strokeWidth?: number;
}) {
  if (isProviderMarkKey(icon)) return <ProviderLogo providerID={icon} size={size <= 16 ? "compact" : "regular"} />;
  const Glyph = (icon && PACKAGE_ICONS[icon]) || PackageIcon;
  return <Glyph size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
}
