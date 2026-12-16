// One-time notice in this computer's own shell: servers saved before other
// servers became joined Spaces (apps/desktop/src/servers.ts `pendingMigrations`).
// An address can be added as a Space (the join dialog opens prefilled with its
// origin); a Link server needs a fresh pairing link, because joining is a new
// pairing. Each entry can instead stay "Open in window", or be removed. Every
// choice is saved per entry in the main process, so the notice leaves once the
// last entry is handled. "Later" only hides it until the next launch.
import { useEffect, useState } from "react";
import { desktopBridge, type DesktopServerMigrationAction, type DesktopServerMigrationEntry } from "../desktopBridge.ts";
import { tr } from "../i18n/index.ts";
import { Button, CloseIcon, GlobeIcon, Icon, IconButton, LinkIcon, Notice } from "./ui/index.ts";
import "./DesktopServerMigrationNotice.css";

/** Only this computer's own page, and only where the window stays on this server. */
const migrationApi = () => {
  const bridge = desktopBridge();
  const servers = bridge?.servers;
  if (bridge?.surface !== "local" || bridge.joinsServers !== true) return null;
  return servers?.migration && servers.resolveMigration && servers.join ? servers : null;
};

export default function DesktopServerMigrationNotice() {
  const servers = migrationApi();
  const [entries, setEntries] = useState<DesktopServerMigrationEntry[]>([]);
  const [later, setLater] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!servers?.migration) return undefined;
    let live = true;
    void servers.migration().then((next) => { if (live) setEntries(next); }).catch(() => undefined);
    return () => { live = false; };
  }, [servers]);

  if (!servers || later || entries.length === 0) return null;

  const resolve = async (entry: DesktopServerMigrationEntry, action: DesktopServerMigrationAction): Promise<void> => {
    setBusy(true);
    try {
      setEntries(await servers.resolveMigration!(entry.key, action));
      // The dialog opens after the choice is saved: the entry is handled even
      // if the person closes the dialog without joining.
      if (action === "added") await servers.join!(entry.url);
    } catch { /* the entry stays; the person can try again */ } finally {
      setBusy(false);
    }
  };

  return (
    <Notice
      className="desktop-migration"
      role="region"
      aria-label={tr("desktop.migration.title")}
      heading={tr("desktop.migration.title")}
      actions={<IconButton icon={CloseIcon} size="sm" label={tr("desktop.migration.later")} onClick={() => setLater(true)} />}
    >
      <p className="desktop-migration-intro">{tr("desktop.migration.body")}</p>
      <ul className="desktop-migration-list">
        {entries.map((entry) => (
          <li key={entry.key} className="desktop-migration-row">
            <span className="desktop-migration-name">
              <Icon icon={entry.kind === "link" ? LinkIcon : GlobeIcon} size="sm" />
              <span dir="auto" className="ui-ellipsis">{entry.label}</span>
            </span>
            <span className="desktop-migration-hint ui-meta">
              {entry.kind === "link" ? tr("desktop.migration.linkHint") : tr("desktop.migration.addressHint")}
            </span>
            <span className="desktop-migration-actions">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void resolve(entry, "added")}>
                {entry.kind === "link" ? tr("desktop.migration.pairAgain") : tr("desktop.migration.addAsSpace")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void resolve(entry, "keep")}>{tr("desktop.servers.openInWindow")}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void resolve(entry, "remove")}>{tr("desktop.migration.remove")}</Button>
            </span>
          </li>
        ))}
      </ul>
    </Notice>
  );
}
