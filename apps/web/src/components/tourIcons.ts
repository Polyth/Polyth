// What an announcement card can carry, by the names a package writes in its
// news: the drawings (`media`, drawn by tourArt.tsx, which loads with the first
// card that needs one) and the glyphs (`icon`). A glyph is the one the control
// itself wears in the interface, so the card shows what to look for.
import {
  AlwaysIcon, AskIcon, ChatIcon, ClockIcon, CompassIcon, CpuIcon, EraserIcon, HeartbeatIcon, HistoryIcon, MailIcon,
  NotebookIcon, ScheduleIcon, ViewOptionsIcon,
} from "./ui/icons.ts";
import type { LucideIcon } from "./ui/iconBase.ts";

export const loadTourArt = () => import("./tourArt.tsx");

export const TOUR_ART_NAMES: ReadonlySet<string> = new Set([
  "talk", "facts", "forget", "handover", "planner", "always", "consent", "letter", "later",
  "composer-looks", "composer-model", "compass",
]);

export const TOUR_ICONS: Readonly<Record<string, LucideIcon>> = {
  always: AlwaysIcon,
  ask: AskIcon,
  chat: ChatIcon,
  clock: ClockIcon,
  compass: CompassIcon,
  eraser: EraserIcon,
  heartbeat: HeartbeatIcon,
  history: HistoryIcon,
  mail: MailIcon,
  model: CpuIcon,
  notebook: NotebookIcon,
  options: ViewOptionsIcon,
  schedule: ScheduleIcon,
};
