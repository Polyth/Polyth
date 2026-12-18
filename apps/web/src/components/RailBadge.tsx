/** The change count on a rail launcher (`.strip-badge`). Shared by the right
 *  rail and the top rail so both draw the same count the same way. */
export default function RailBadge({ n }: { n: number }) {
  if (n <= 0) return null;
  // The whole count: only past three digits would it cover the icon.
  return <span className="strip-badge"><bdi>{n > 999 ? "999+" : n}</bdi></span>;
}
