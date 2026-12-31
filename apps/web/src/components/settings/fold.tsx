// The one fold of the Settings window: a closed group that names what it holds
// and opens in place. A page-end group ("Advanced", "For desktop") and a quiet
// one inside a section ("Set each size", technical details) are the same
// control. Contract: docs/dev/ui.md §4.5 "Folds and advanced settings".
import {
  createContext, Fragment, useContext, useId, useState, type ReactNode,
} from "react";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import Icon from "../ui/Icon.tsx";
import { ChevronDownIcon } from "../ui/icons.ts";
import { useUiSettings } from "../../uiPrefs.ts";
import { tr } from "../../i18n/index.ts";

/** The row this visit was routed to by a search hit or a deep link. Settings
 *  provides it, so a fold opens itself for a row it holds and no page passes
 *  the target down. A new object asks again, also for the same row. */
export const SettingsTargetContext = createContext<SettingsNavigationTarget | undefined>(undefined);

/** Heading level of a `Section` title. A fold that holds whole sections sets 4,
 *  so its sections sit under its own heading. */
export const SectionHeadingLevel = createContext<3 | 4>(3);

export interface FoldProps {
  title: ReactNode;
  /** What the closed fold holds, in the words of its rows. */
  labels?: readonly string[];
  /** `data-settings-item` ids inside: a search hit or deep link on one opens
   *  the fold. */
  items?: readonly string[];
  /** Open on arrival. */
  defaultOpen?: boolean;
  /** A group of the page with its own heading, for whole sections. Without it
   *  the fold is a quiet line inside a section. */
  section?: boolean;
  /** Marks a page-end group for its device (`OtherDevicesSection`). */
  device?: string;
  children: ReactNode;
}

/** Closed, it renders none of its settings. Only a press animates: a fold
 *  opened for a search hit lands settled, so the row is found in its place. */
export function Fold({ title, labels = [], items, defaultOpen = false, section = false, device, children }: FoldProps) {
  const target = useContext(SettingsTargetContext);
  const targeted = target?.itemId !== undefined && items?.includes(target.itemId) === true;
  const [open, setOpen] = useState(defaultOpen || targeted);
  const [pressed, setPressed] = useState(false);
  // In the same render, so a page that asked for the row finds it on commit.
  const [asked, setAsked] = useState(target);
  if (asked !== target) {
    setAsked(target);
    if (targeted) {
      setOpen(true);
      setPressed(false);
    }
  }
  const titleId = useId();
  const bodyId = useId();
  const Box = section ? "section" : "div";
  const Heading = section ? "h3" : "div";
  return (
    <Box
      className={`settings-fold${section ? " is-section settings-section" : ""}`}
      data-open={open ? "true" : undefined}
      {...(section ? { "aria-labelledby": titleId } : {})}
      {...(device ? { "data-device": device } : {})}
    >
      <Heading className="settings-fold-heading">
        <button
          type="button"
          className="settings-fold-toggle"
          aria-expanded={open}
          {...(open ? { "aria-controls": bodyId } : {})}
          onClick={() => { setPressed(true); setOpen(!open); }}
        >
          {/* The chevron follows the title, so a wide pane does not leave it a
              window's width away. */}
          <span className="settings-fold-title">
            <span id={titleId} {...(section ? { className: "settings-section-title" } : {})}>{title}</span>
            <span className="settings-fold-chevron" aria-hidden="true"><Icon icon={ChevronDownIcon} size="sm" /></span>
          </span>
          {/* Open, the settings say it themselves. A narrow screen wraps
              between labels, never inside one. */}
          {!open && labels.length > 0 && (
            <span className="settings-fold-labels ui-meta">
              {labels.map((label, index) => (
                <Fragment key={index}>{index > 0 && " · "}<span>{label}</span></Fragment>
              ))}
            </span>
          )}
        </button>
      </Heading>
      {open && (
        <div id={bodyId} className="settings-fold-body" data-motion={pressed ? "opening" : undefined}>
          {section ? <SectionHeadingLevel.Provider value={4}>{children}</SectionHeadingLevel.Provider> : children}
        </div>
      )}
    </Box>
  );
}

/** What most people never need on a page: technical, rarely changed, or a
 *  detail of a choice made above. One group at the end of the page, closed for
 *  everyone until "Show advanced" in the settings menu keeps it open on every
 *  page. Everything inside stays reachable from search either way. `inline` is
 *  the same group for one item of a list, as a quiet line under its rows. */
export function AdvancedSettings({ labels, items, inline = false, children }: Pick<FoldProps, "labels" | "items" | "children"> & { inline?: boolean }) {
  const { advancedSettings } = useUiSettings();
  return (
    <Fold
      key={String(advancedSettings)}
      section={!inline}
      title={tr("settings.advanced.title")}
      defaultOpen={advancedSettings}
      {...(labels ? { labels } : {})}
      {...(items ? { items } : {})}
    >
      {children}
    </Fold>
  );
}
