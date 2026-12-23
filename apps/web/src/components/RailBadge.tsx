/** From this count on the launcher shows a dot instead of digits: a
 *  three-digit pill is wider than the icon tile and the rail clips it. */
export const RAIL_DOT_THRESHOLD = 100;

/** The change count on a rail launcher (`.strip-badge` / `.strip-dot`).
 *  Shared by the right rail and the top rail so both draw the same count the
 *  same way. Under the threshold the exact number stays in the corner pill;
 *  from it on a dot marks "has changes" and the launcher's title carries the
 *  exact count on hover. */
export default function RailBadge({ n }: { n: number }) {
  if (n <= 0) return null;
  if (n >= RAIL_DOT_THRESHOLD) return <span className="strip-dot" aria-hidden="true" />;
  return <span className="strip-badge"><bdi>{n}</bdi></span>;
}
