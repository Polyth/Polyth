import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Voice mode",
  about: "Hands-free talk with an agent: turns, commands, what is said aloud.",
  documents: [accountSettings({
    turnTaking: { type: "choice", title: "Send my message", options: { auto: "When I pause", manual: "When I tap" }, default: "auto" },
    pause: { type: "choice", title: "Pause length", options: { quick: "Short", normal: "Normal", patient: "Long" }, default: "normal", about: "How much silence ends your turn" },
    bargeIn: { type: "choice", title: "Interrupt by speaking", options: { auto: "Automatic", on: "On", off: "Off" }, default: "auto", about: "Automatic keeps it off on iPhone and iPad" },
    recognition: { type: "choice", title: "Speech recognition", options: { dictation: "Same as Listening", browser: "Browser (free)" }, default: "dictation" },
    presentation: { type: "choice", title: "Layout", options: { compact: "Compact", immersive: "Full screen" }, default: "compact" },
    captions: { type: "switch", title: "Captions", default: true },
    sounds: { type: "switch", title: "Sounds", default: true },
    feedback: { type: "choice", title: "Replies", options: { voice: "Spoken", silent: "Silent" }, default: "voice", about: "Spoken hears replies; silent only takes voice input" },
    commands: { type: "switch", title: "Spoken commands", default: true },
    commandPhrases: {
      type: "json", title: "Spoken commands", default: {},
      example: { stop: ["halt"] },
      about: "Per spoken command (stop, sendNow, send, cancel, status), a list of phrases; a missing command uses the language defaults and an empty list turns it off",
    },
    thoughts: { type: "choice", title: "Read its thoughts", options: ["off", "brief", "full"], default: "off", about: "Brief reads each thought's headline; full reads all" },
    actions: { type: "switch", title: "Say its actions", default: true },
    narrationCadence: { type: "choice", title: "How often", options: { key: "Key moments", every: "Every step" }, default: "key" },
    narrator: {
      type: "choice", title: "How to say it", options: { templates: "Simple phrases", model: "Small model" }, default: "templates",
      risks: ["sends", "spends"],
    },
    corrections: { type: "choice", title: "When I talk over it", options: { auto: "Decide by what I said", off: "Always wait for it to finish" }, default: "auto", about: "The small model decides whether words join running work" },
    acknowledge: { type: "switch", title: "Confirm I was heard", default: true },
    standby: { type: "choice", title: "When it goes quiet", options: { off: "Stay open", wake: "Wait for my phrase" }, default: "off" },
    wakePhrases: {
      type: "list", title: "Wake phrase", max: 12, default: [], example: "hey polly",
      pattern: /^\S+(?: \S+){0,5}$/,
      about: "Short phrases (at most six words) as the listening engine hears them; needed for standby",
    },
    standbyAfter: { type: "choice", title: "Quiet before standby", options: [10, 20, 60], default: 20, about: "Seconds before an idle conversation waits for the wake phrase" },
    approvals: {
      type: "choice", title: "Permission requests",
      options: { screen: "Answer on screen", voice: "Answer by voice too" }, default: "screen",
      about: "Voice answers allow or deny after the request is read in full",
    },
    approvalPhrases: {
      type: "json", title: "Permission requests", default: {},
      example: { allow: ["yes"], deny: ["no"], repeat: ["again"] },
      about: "Per approval answer (allow, deny, repeat), a list of whole short phrases; a missing one uses the defaults",
    },
  }, "preferences/package.voice-mode")],
};
