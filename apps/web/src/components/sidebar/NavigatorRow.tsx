// A row of a package's navigator section that opens a page
// (`host.ui.components.NavigatorRow`): a chat's row without its state mark. It
// is that row's own markup, so every interface style, look and density paints
// the page in sight as it paints the current chat, and the project's row above
// gives its own mark up to it.
import type { WebNavigatorRowProps } from "@polyth/web-sdk";

export default function NavigatorRow({ label, current = false, surface = "desktop", onClick }: WebNavigatorRowProps) {
  const phone = surface === "phone";
  const press = (
    <button
      type="button"
      className={phone ? "mobile-nav-session-main" : "session-btn"}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
    />
  );
  return phone ? (
    <div className={`mobile-nav-session-row${current ? " is-active" : ""}`} data-lead="empty">
      {press}
      <span className="mobile-nav-session-body" aria-hidden="true">
        <span className="mobile-nav-session-lead" />
        <span className="mobile-nav-session-heading">
          <span className="mobile-nav-session-title" dir="auto">{label}</span>
        </span>
      </span>
    </div>
  ) : (
    <div className={`session-row${current ? " active" : ""}`} data-lead="empty">
      {press}
      <span className="session-row-body" aria-hidden="true">
        <span className="session-title"><span className="session-title-text">{label}</span></span>
      </span>
    </div>
  );
}
