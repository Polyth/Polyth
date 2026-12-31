// Settings that take effect only on another kind of screen wait behind one
// closed group per device at the end of their page, so a phone does not list
// desktop window options and a desktop does not list phone gestures. This
// device's settings stay open in their own place above. The others stay one
// click away: appearance can sync across devices, and a window can be resized
// into another shell. Contract: docs/dev/ui.md §4.5 "Settings for other devices".
import { Fragment, type ReactNode } from "react";
import { useShellMode, type ShellMode } from "../../responsiveShell.ts";
import { tr, type TranslationKey } from "../../i18n/index.ts";
import { Fold } from "./fold.tsx";

/** The kind of screen a setting works on, named after the shell it draws:
 *  wide is a desktop window, compact a tablet, phone a phone. */
export type SettingsDevice = "desktop" | "tablet" | "phone";

const DEVICE_OF_SHELL: Record<ShellMode, SettingsDevice> = { wide: "desktop", compact: "tablet", phone: "phone" };
/** Group order, largest screen first. */
const DEVICE_ORDER: readonly SettingsDevice[] = ["desktop", "tablet", "phone"];
const DEVICE_NAMES = {
  desktop: "settings.devices.desktop",
  tablet: "settings.devices.tablet",
  phone: "settings.devices.phone",
} as const satisfies Record<SettingsDevice, TranslationKey>;

/** This screen's device, following the shell as the window crosses a breakpoint. */
export function useSettingsDevice(): SettingsDevice {
  return DEVICE_OF_SHELL[useShellMode()];
}

/** Settings of a page that work on some devices only. */
export interface DeviceBlock {
  /** Devices these settings take effect on. */
  devices: readonly SettingsDevice[];
  /** What the closed group lists for this block. */
  labels: readonly string[];
  /** Settings items inside, so a search hit or deep link opens the group. */
  items: readonly string[];
  /** Whether `render` draws its own `Section`. Loose rows (the default) sit
   *  straight under the group's heading, so the group never repeats the
   *  title of a section still shown on the page. */
  ownSection?: boolean;
  render: () => ReactNode;
}

export function onDevice(block: DeviceBlock, device: SettingsDevice): boolean {
  return block.devices.includes(device);
}

/** The blocks that work on this device, keyed for their place on the page. */
export function blocksOnDevice(blocks: readonly DeviceBlock[], device: SettingsDevice): ReactNode[] {
  return blocks
    .filter((block) => onDevice(block, device))
    .map((block, index) => <Fragment key={index}>{block.render()}</Fragment>);
}

/** Hidden loose rows first, right under the group's heading, then the hidden
 *  sections in page order (the fold puts them one heading level down). */
function groupedForOtherDevices(hidden: readonly DeviceBlock[]): ReactNode {
  const rows = hidden.filter((block) => !block.ownSection);
  return (
    <>
      {rows.length > 0 && (
        <div className="settings-section-body settings-fold-rows">
          {rows.map((block, index) => <Fragment key={index}>{block.render()}</Fragment>)}
        </div>
      )}
      {hidden.filter((block) => block.ownSection).map((block, index) => <Fragment key={index}>{block.render()}</Fragment>)}
    </>
  );
}

/** The page's closing groups of settings for other devices: one `Fold` per
 *  device, largest screen first. A block that works on several hidden devices
 *  sits in each of their groups, so every group is that device's whole list; a
 *  setting found in two groups opens the first. Renders nothing when every
 *  block works here. */
export function OtherDevicesSection({ device, blocks }: {
  device: SettingsDevice;
  blocks: readonly DeviceBlock[];
}) {
  const claimed = new Set<string>();
  return (
    <>
      {DEVICE_ORDER.filter((other) => other !== device).map((other) => {
        const own = blocks.filter((block) => !onDevice(block, device) && onDevice(block, other));
        if (own.length === 0) return null;
        const items = own.flatMap((block) => block.items).filter((item) => !claimed.has(item));
        for (const item of items) claimed.add(item);
        return (
          <Fold
            key={other}
            section
            device={other}
            title={tr("settings.devices.title", { devices: tr(DEVICE_NAMES[other]) })}
            labels={own.flatMap((block) => block.labels)}
            items={items}
          >
            {groupedForOtherDevices(own)}
          </Fold>
        );
      })}
    </>
  );
}
