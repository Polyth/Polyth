export const en = {
  "keepWarm.label": "Keep warm",
  "keepWarm.hint": "Sends a hidden keep-alive just before the prompt cache expires, only while the chat is idle. Each reads the cached prompt at about a tenth of the input price; a cold cache is re-written at 1.25×.",
  "keepWarm.active": "Warm until {time} · keep-alives: {count}",
  "keepWarm.activeAuto": "Warm until {time} · automatic · keep-alives: {count}",
  "keepWarm.estimate": "≈{count} keep-alives",
  "keepWarm.cold": "Cache went cold; keep-alives resume after the next reply",
  "keepWarm.stop": "Stop",
  "keepWarm.unavailable": "No cache with a known lifetime to keep warm yet",
  "keepWarm.ended": "Kept warm until the period ended",
  "keepWarm.missed": "Stopped: keep-alives did not reach the cache",
  "keepWarm.failed": "Stopped: a keep-alive could not be sent",
  "keepWarm.error": "Keep warm could not be changed",
  "keepWarm.pageBlurb": "Keeps a chat's prompt cache warm between your messages, so the next reply reads it instead of re-writing it.",
  "keepWarm.autoLabel": "Automatic keep-warm",
  "keepWarm.autoHint": "After each of your turns, Polyth sends hidden keep-alives just before the cache expires, for this long. Claude caches for an hour, so 2 h costs at most one keep-alive per pause; 5-minute caches are kept warm for at most 10 minutes.",
  "keepWarm.optionOff": "Off",
  "keepWarm.optionMinutes": "{count} min",
  "keepWarm.optionHours": "{count} h",
  "keepWarm.recommended": "recommended",
  "keepWarm.loading": "Loading…",
  "keepWarm.loadFailed": "Keep warm settings could not be loaded",
} as const;

export type KeepWarmMessages = { [K in keyof typeof en]: string };
export type KeepWarmMessageKey = keyof KeepWarmMessages;
