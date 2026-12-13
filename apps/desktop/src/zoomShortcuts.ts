// Page-zoom shortcuts the View menu adds beside Electron's zoom roles.
//
// The zoomIn role's own accelerator, CommandOrControl+Plus, registers as
// Ctrl+Shift+= on Windows and Linux: plain Ctrl+= did nothing while Ctrl+-
// zoomed out. The numeric keypad's +, - and 0 are separate keys that no role
// registers at all. Hidden menu items still fire their accelerators on those
// platforms, so these give both rows their usual meaning. macOS keeps its own
// key-equivalent handling and gets none of them.

export type ZoomRole = "zoomIn" | "zoomOut" | "resetZoom";

export interface ZoomShortcutItem {
  role: ZoomRole;
  accelerator: string;
  visible: false;
}

export function extraZoomShortcuts(platform: NodeJS.Platform): ZoomShortcutItem[] {
  if (platform === "darwin") return [];
  return [
    { role: "zoomIn", accelerator: "CommandOrControl+=", visible: false },
    { role: "zoomIn", accelerator: "CommandOrControl+numadd", visible: false },
    { role: "zoomOut", accelerator: "CommandOrControl+numsub", visible: false },
    { role: "resetZoom", accelerator: "CommandOrControl+num0", visible: false },
  ];
}
