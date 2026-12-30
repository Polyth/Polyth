// What stands around the phone composer's rail while its buttons are arranged
// (MobileComposerRail.tsx owns the arrangement and the gestures): the bar that
// takes the model line's place, and the tray of buttons the look being
// arranged does not carry.
import type { PointerEvent, ReactNode, RefObject } from "react";
import type { MobileRailView } from "../../composer/mobileRail.ts";
import { tr } from "../../i18n/index.ts";
import { Button, IconButton, UndoIcon } from "../ui/index.ts";
import TapHaptic from "../ui/TapHaptic.tsx";

const VIEWS: readonly MobileRailView[] = ["compact", "full"];

/** Which look is arranged · Undo · Done. */
export function ComposerEditBar({ view, onView, onUndo, onDone }: {
  view: MobileRailView;
  onView: (view: MobileRailView) => void;
  /** Absent until something changed; its place stays, so nothing shifts. */
  onUndo?: () => void;
  onDone: () => void;
}) {
  return <div className="mobile-composer-edit-bar">
    <div className="mobile-composer-views" role="group" aria-label={tr("composer.mobileRailViews")} data-view={view}>
      {VIEWS.map((option) => <button key={option} type="button" aria-pressed={option === view} data-guide={`composer:view-${option}`} onClick={() => onView(option)}>
        <span>{option === "compact" ? tr("composer.mobileRailViewCompact") : tr("composer.mobileRailViewFull")}</span>
        {option !== view && <TapHaptic />}
      </button>)}
    </div>
    <IconButton className="mobile-composer-undo" icon={UndoIcon} label={tr("composer.mobileRailUndo")} disabled={!onUndo} haptic onClick={onUndo} />
    <Button size="sm" variant="primary" className="mobile-composer-done" haptic onClick={onDone}>{tr("common.done")}</Button>
  </div>;
}

export interface TrayEntry {
  id: string;
  title: string;
  /** Tells two buttons with one name apart. */
  detail: string | null;
  icon: ReactNode;
  /** Under the finger right now: its tile stays as an empty place. */
  carried: boolean;
}

/** The buttons in reserve: a tap adds one, a pull up carries it to its place. */
export function ComposerEditTray({ boxRef, entries, note, full, receiving, onReset, onAdd, onPress, handlers }: {
  boxRef: RefObject<HTMLDivElement | null>;
  entries: readonly TrayEntry[];
  note: string;
  /** The resting row has no room: the tiles say so and add nothing. */
  full: boolean;
  /** A button from the rail is over the tray: letting go removes it. */
  receiving: boolean;
  /** Absent while there is nothing to reset. */
  onReset?: () => void;
  onAdd: (entry: TrayEntry, tile: HTMLElement) => void;
  onPress: (entry: TrayEntry, event: PointerEvent<HTMLElement>, tile: HTMLElement) => void;
  handlers: {
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  };
}) {
  const tileOf = (button: HTMLElement) => button.querySelector<HTMLElement>(".mobile-composer-tile") ?? button;
  return <div ref={boxRef} className="mobile-composer-edit-tray" data-receiving={receiving || undefined} {...handlers}>
    <div className="mobile-composer-note">
      <p aria-live="polite">{note}</p>
      {onReset && <Button size="sm" variant="ghost" className="mobile-composer-reset" haptic onClick={onReset}>{tr("composer.mobileRailReset")}</Button>}
    </div>
    {entries.length > 0 && <section className="mobile-composer-tray" aria-label={tr("composer.mobileRailAdd")} data-full={full || undefined}>
      {entries.map((entry) => <button key={entry.id} type="button" className="mobile-composer-tray-item" data-carried={entry.carried || undefined}
        aria-label={tr("composer.mobileRailAddNamed", { name: entry.detail ? `${entry.title}, ${entry.detail}` : entry.title })}
        aria-disabled={full || undefined}
        onPointerDown={(event) => onPress(entry, event, tileOf(event.currentTarget))}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => onAdd(entry, tileOf(event.currentTarget))}>
        <span className="mobile-composer-tile">{entry.icon}</span>
        <span className="mobile-composer-tray-label" aria-hidden="true">
          <span className="mobile-composer-tray-name">{entry.title}</span>
          {entry.detail && <small>{entry.detail}</small>}
        </span>
        {!full && <TapHaptic />}
      </button>)}
    </section>}
  </div>;
}
