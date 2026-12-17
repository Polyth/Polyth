// The Browser start page: what a person sees before a page is open.
//
// It stays quiet. Two shelves are one click away and closed by default: the
// addresses this person opened recently, and the web servers running on the
// machine that hosts Polyth (the Browser runs there too, so they open right
// here from any device). Only one shelf is open at a time.
import { useEffect, useId, useRef, useState } from "react";
import { api, type BrowserHistoryEntryDto, type BrowserLocalServerDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button,
  ClockIcon,
  CloseIcon,
  EmptyState,
  GlobeIcon,
  Icon,
  IconButton,
  RefreshIcon,
  ServerIcon,
  Spinner,
} from "../../../apps/web/src/components/ui/index.ts";
import { compactPageIdentity } from "./browserPreview.ts";

type Shelf = "recent" | "servers";
type ServersState =
  | { status: "idle" | "loading" | "failed" }
  | { status: "ready"; servers: BrowserLocalServerDto[] };

/** Rows shown before "Show more". */
const COLLAPSED_ROWS = 6;

/** The letter that stands for a site in its row. */
export function siteInitial(title: string, url: string): string {
  const fromTitle = title.trim().match(/[\p{L}\p{N}]/u)?.[0];
  if (fromTitle) return fromTitle.toLocaleUpperCase();
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return (host.match(/[\p{L}\p{N}]/u)?.[0] ?? "·").toLocaleUpperCase();
  } catch {
    return "·";
  }
}

export default function BrowserStart({
  onOpen,
  disabled = false,
  overlay = false,
}: {
  /** Open this address in the Browser. */
  onOpen: (url: string) => void;
  /** An open or a navigation is already running. */
  disabled?: boolean;
  /** Cover a blank tab instead of filling an empty stage. */
  overlay?: boolean;
}) {
  const baseId = useId();
  const [history, setHistory] = useState<BrowserHistoryEntryDto[]>([]);
  const [serversAllowed, setServersAllowed] = useState(false);
  const [chosen, setChosen] = useState<Shelf | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [servers, setServers] = useState<ServersState>({ status: "idle" });
  const alive = useRef(true);
  const serversRequest = useRef(0);

  useEffect(() => {
    alive.current = true;
    void api.browserStart().then((start) => {
      if (!alive.current) return;
      setHistory(start.history);
      setServersAllowed(start.localServers);
    });
    return () => {
      alive.current = false;
    };
  }, []);

  const loadServers = () => {
    const request = ++serversRequest.current;
    setServers({ status: "loading" });
    api.browserLocalServers().then(
      ({ servers: found }) => {
        if (alive.current && request === serversRequest.current) setServers({ status: "ready", servers: found });
      },
      () => {
        if (alive.current && request === serversRequest.current) setServers({ status: "failed" });
      },
    );
  };

  const hasRecent = history.length > 0;
  // An emptied history has no shelf to show.
  const shelf = chosen === "recent" && !hasRecent ? null : chosen;

  const toggle = (next: Shelf) => {
    setExpanded(false);
    if (shelf === next) {
      setChosen(null);
      return;
    }
    setChosen(next);
    // Servers come and go: look again every time the shelf opens.
    if (next === "servers") loadServers();
  };

  const forget = (url?: string) => {
    const before = history;
    const after = url === undefined ? [] : history.filter((entry) => entry.url !== url);
    setHistory(after);
    api.browserForgetHistory(url).then(
      (result) => {
        if (alive.current) setHistory(result.history);
      },
      () => {
        if (alive.current) setHistory(before);
      },
    );
  };

  const recentRows = expanded ? history : history.slice(0, COLLAPSED_ROWS);
  const serverList = servers.status === "ready" ? servers.servers : [];
  const serverRows = expanded ? serverList : serverList.slice(0, COLLAPSED_ROWS);
  const hiddenCount = (shelf === "recent" ? history.length : serverList.length) - COLLAPSED_ROWS;
  const panelId = `${baseId}-shelf`;

  return (
    <div className={`browser-start${overlay ? " is-overlay" : ""}`}>
      <EmptyState
        title={tr("previewview.internalBrowser")}
        description={tr("previewview.enterAnHttpSAddressAbove")}
        mark={<Icon icon={GlobeIcon} size="lg" />}
      />
      {(hasRecent || serversAllowed) && (
        <div className="browser-start-shelves">
          <div className="browser-start-switch">
            {hasRecent && (
              <Button
                variant="ghost"
                size="sm"
                iconStart={ClockIcon}
                className="browser-start-toggle"
                aria-expanded={shelf === "recent"}
                aria-controls={panelId}
                onClick={() => toggle("recent")}
              >{tr("browser.start.recent")}</Button>
            )}
            {serversAllowed && (
              <Button
                variant="ghost"
                size="sm"
                iconStart={ServerIcon}
                className="browser-start-toggle"
                aria-expanded={shelf === "servers"}
                aria-controls={panelId}
                onClick={() => toggle("servers")}
              >{tr("browser.start.localServers")}</Button>
            )}
          </div>

          {shelf && (
            <section
              id={panelId}
              key={shelf}
              className="browser-start-panel"
              aria-label={shelf === "recent" ? tr("browser.start.recent") : tr("browser.start.localServers")}
            >
              {shelf === "servers" && (
                <p className="browser-start-note">
                  <span>{tr("browser.start.localServersHint")}</span>
                  <IconButton
                    icon={RefreshIcon}
                    size="sm"
                    variant="ghost"
                    label={tr("browser.start.checkAgain")}
                    disabled={servers.status === "loading"}
                    onClick={loadServers}
                  />
                </p>
              )}

              {shelf === "recent" && (
                <ul className="browser-start-list">
                  {recentRows.map((entry) => {
                    const address = compactPageIdentity(entry.url);
                    const name = entry.title || address;
                    return (
                      <li key={entry.url} className="browser-start-row">
                        <button
                          type="button"
                          className="browser-start-open"
                          disabled={disabled}
                          title={entry.url}
                          onClick={() => onOpen(entry.url)}
                        >
                          <span className="browser-start-mark" aria-hidden>{siteInitial(entry.title, entry.url)}</span>
                          <span className="browser-start-name">{name}</span>
                          {entry.title && <span className="browser-start-address">{address}</span>}
                        </button>
                        <IconButton
                          icon={CloseIcon}
                          size="sm"
                          variant="ghost"
                          className="browser-start-forget"
                          label={tr("browser.start.removeFromHistory", { title: name })}
                          onClick={() => forget(entry.url)}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}

              {shelf === "servers" && servers.status === "loading" && (
                <p className="browser-start-status">
                  <Spinner size="sm" label={tr("browser.start.lookingForServers")} />
                  <span aria-hidden>{tr("browser.start.lookingForServers")}</span>
                </p>
              )}
              {shelf === "servers" && servers.status === "failed" && (
                <p className="browser-start-status" role="alert">{tr("browser.start.localServersFailed")}</p>
              )}
              {shelf === "servers" && servers.status === "ready" && !serverList.length && (
                <p className="browser-start-status">{tr("browser.start.localServersEmpty")}</p>
              )}
              {shelf === "servers" && serverRows.length > 0 && (
                <ul className="browser-start-list">
                  {serverRows.map((server) => (
                    <li key={server.port} className="browser-start-row">
                      <button
                        type="button"
                        className="browser-start-open"
                        disabled={disabled}
                        title={server.url}
                        onClick={() => onOpen(server.url)}
                      >
                        <span className="browser-start-mark is-live" aria-hidden />
                        <span className="browser-start-name">{server.title || `localhost:${server.port}`}</span>
                        <span className="browser-start-address">{server.title ? `localhost:${server.port}` : ""}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {(hiddenCount > 0 || shelf === "recent") && (
                <div className="browser-start-foot">
                  {hiddenCount > 0 && (
                    <button type="button" className="browser-start-link" onClick={() => setExpanded((value) => !value)}>
                      {expanded ? tr("browser.start.showFewer") : tr("browser.start.showMore", { count: hiddenCount })}
                    </button>
                  )}
                  {shelf === "recent" && (
                    <button type="button" className="browser-start-link is-end" onClick={() => forget()}>
                      {tr("browser.start.clearHistory")}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
