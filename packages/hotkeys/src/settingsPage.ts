// Shortcuts' settings page for agents: the same routes and limits as the page.
import { accountSettings, type SettingsArea } from "@polyth/plugins";
import { DEFAULT_KEYMAP, HOTKEY_ACTIONS } from "./index.ts";

export const settingsPage: SettingsArea = {
  title: "Shortcuts",
  about: "Keyboard shortcuts, such as mod+k; mod is Ctrl, or Command on a Mac.",
  words: "keyboard hotkey keybinding shortcut keys combos",
  documents: [accountSettings(Object.fromEntries(HOTKEY_ACTIONS.map(({ id, label }) => [id, {
    type: "text", title: label, max: 64, default: DEFAULT_KEYMAP[id], example: DEFAULT_KEYMAP[id],
  }])), "preferences/package.hotkeys")],
};
