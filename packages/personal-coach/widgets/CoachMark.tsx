// The coach's mark: a ring and a core. The core breathes, slower than anyone
// at rest; `coach.css` holds it still under reduced motion.
export const CoachMark = ({ working, small }: { working: boolean; small?: boolean }) => (
  <span className="standing-mark" data-working={working || undefined} data-small={small || undefined} aria-hidden="true">
    <svg viewBox="0 0 18 18" focusable="false">
      <circle cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle className="coach-core" cx="9" cy="9" r="3.4" fill="currentColor" />
    </svg>
  </span>
);
