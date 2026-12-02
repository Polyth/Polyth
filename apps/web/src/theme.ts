// Themes: a JSON token schema (surface/line/ink/brand/signal/syntax roles)
// resolved to CSS custom properties at one apply point. Bundled presets plus
// custom themes pasted as JSON (localStorage cache mirrored by account sync).
// Style (the design language), palette (the colour scheme), accent and
// light/dark appearance are independent settings. Pure parts (validation,
// adaptation, resolution, CSS-var mapping) are DOM-free.
import { tr } from "./i18n/index.ts";

export interface ThemeTokens {
  /* surfaces */
  bg: string; panel: string; elevated: string; raised: string; sunken: string; inputBg: string;
  /* lines */
  border: string; borderSoft: string;
  /* ink */
  text: string; textDim: string; muted: string; faint: string;
  /* brand */
  accent: string; accentInk: string; accentHi: string;
  /* signals */
  green: string; amber: string; red: string; blue: string; purple: string;
}

/** Optional syntax-role overrides; defaults derive from the signal tokens. */
export interface ThemeSyntax { kw?: string; str?: string; cmt?: string; num?: string; punc?: string }

/** Host-owned geometry and material recipe a palette is drawn with. Absent
 *  means Polyth's own Quiet Glass; `fluent` is the Windows 11 recipe in
 *  fluentTheme.css, `macos` the macOS Big Sur recipe in macosTheme.css and
 *  `liquid-glass` the macOS 27 recipe in liquidGlassTheme.css (published as
 *  html[data-theme-style]). On a palette it names the style the palette was
 *  authored for; the user's style setting decides what is drawn. */
export type ThemeStyle = "fluent" | "macos" | "liquid-glass";
export const THEME_STYLES: ReadonlyArray<ThemeStyle> = ["fluent", "macos", "liquid-glass"];

/** The style setting, independent of the colour scheme: a recipe, `classic`
 *  (Quiet Glass, no recipe) or `auto`, which draws each palette in the style
 *  it was authored for (records saved before style and colours split). */
export type ThemeStyleChoice = "auto" | "classic" | ThemeStyle;
/** Settings order: macOS 27 (the base), Polyth, Big Sur, Classic. */
export const THEME_STYLE_CHOICES: ReadonlyArray<Exclude<ThemeStyleChoice, "auto">> = ["liquid-glass", "fluent", "macos", "classic"];

/** The concrete style a palette is drawn in under a style setting. */
export function effectiveThemeStyle(palette: Pick<ThemeSpec, "style">, choice: ThemeStyleChoice = "auto"): Exclude<ThemeStyleChoice, "auto"> {
  return choice === "auto" ? palette.style ?? "classic" : choice;
}

export type AccentSwatchId = "blue" | "purple" | "pink" | "red" | "orange" | "yellow" | "green" | "graphite" | "teal";
export interface AccentSwatch { id: AccentSwatchId; source: string }

/** Accent colours each style offers, as the platform names them: Apple's
 *  accent colours for both macOS styles, the Windows accent palette for
 *  Fluent, and an even-hue set for Classic. A swatch is a source colour;
 *  `accentRoles` derives what is drawn. */
export const ACCENT_SWATCHES: Readonly<Record<Exclude<ThemeStyleChoice, "auto">, ReadonlyArray<AccentSwatch>>> = (() => {
  const apple: AccentSwatch[] = [
    { id: "blue", source: "#007aff" }, { id: "purple", source: "#a550a7" }, { id: "pink", source: "#f74f9e" },
    { id: "red", source: "#ff5257" }, { id: "orange", source: "#f7821b" }, { id: "yellow", source: "#ffc600" },
    { id: "green", source: "#62ba46" }, { id: "graphite", source: "#8c8c8c" },
  ];
  return {
    "liquid-glass": apple,
    macos: apple,
    fluent: [
      { id: "blue", source: "#0078d4" }, { id: "purple", source: "#8764b8" }, { id: "pink", source: "#e3008c" },
      { id: "red", source: "#e81123" }, { id: "orange", source: "#f7630c" }, { id: "yellow", source: "#ffb900" },
      { id: "green", source: "#10893e" }, { id: "teal", source: "#038387" },
    ],
    classic: [
      { id: "blue", source: "#0090ff" }, { id: "purple", source: "#6e56cf" }, { id: "pink", source: "#d6409f" },
      { id: "red", source: "#e5484d" }, { id: "orange", source: "#f76b15" }, { id: "yellow", source: "#ffc53d" },
      { id: "green", source: "#46a758" }, { id: "teal", source: "#12a594" },
    ],
  };
})();

/** Hand-authored tokens for the appearance a theme was not authored in. */
export interface ThemeVariant { tokens: ThemeTokens; syntax?: ThemeSyntax; ansi?: string[] }

export interface ThemeSpec {
  id: string;
  name: string;
  appearance: "dark" | "light";
  tokens: ThemeTokens;
  syntax?: ThemeSyntax;
  /** Optional 16-slot terminal ANSI palette (normal 0-7, bright 8-15) that
   *  replaces the derived one. Only valid for the appearance it was authored for. */
  ansi?: string[];
  style?: ThemeStyle;
  /** Opposite-appearance tokens used instead of the generated adaptation. */
  counterpart?: ThemeVariant;
}

export type AppearanceMode = "system" | "dark" | "light";

export const TOKEN_KEYS: ReadonlyArray<keyof ThemeTokens> = [
  "bg", "panel", "elevated", "raised", "sunken", "inputBg",
  "border", "borderSoft",
  "text", "textDim", "muted", "faint",
  "accent", "accentInk", "accentHi",
  "green", "amber", "red", "blue", "purple",
];

const SYNTAX_KEYS: ReadonlyArray<keyof ThemeSyntax> = ["kw", "str", "cmt", "num", "punc"];

// ---- presets -----------------------------------------------------------------

interface PresetPalette {
  bg: string;
  panel: string;
  elevated: string;
  raised: string;
  sunken: string;
  inputBg: string;
  border: string;
  borderSoft: string;
  accent: string;
  accentHi: string;
}

const darkPreset = (id: string, name: string, palette: PresetPalette): ThemeSpec => ({
  id,
  name,
  appearance: "dark",
  tokens: {
    ...palette,
    text: "#f2f4f7",
    textDim: "#d0d5dc",
    muted: "#aab2bd",
    faint: "#a0a9b5",
    accentInk: "#101216",
    green: "#8ecf78",
    amber: "#e5bd68",
    red: "#f1847b",
    blue: "#82bdf2",
    purple: "#c2a7eb",
  },
});

const lightPreset = (id: string, name: string, palette: PresetPalette): ThemeSpec => ({
  id,
  name,
  appearance: "light",
  tokens: {
    ...palette,
    text: "#202832",
    textDim: "#39434f",
    muted: "#46505c",
    faint: "#525c68",
    accentInk: "#ffffff",
    green: "#245f2b",
    amber: "#684900",
    red: "#b83d37",
    blue: "#28679f",
    purple: "#704aa2",
  },
});

/** ids "dark" and "light" are the legacy settings values and must stay stable. */
export const PRESET_THEMES: ThemeSpec[] = [
  // Faint (and in light themes `muted`) labels
  // meaningful status metadata (sidebar status/time, header subtitle), so
  // every bundled value holds ≥4.5:1 against its worst-case surface — the
  // accent-wash selected row over the panel.
  {
    id: "dark", name: "Ember", appearance: "dark",
    tokens: {
      bg: "#121110", panel: "#191816", elevated: "#221f1c", raised: "#2a2724", sunken: "#0e0d0c", inputBg: "#161513",
      border: "#35322c", borderSoft: "#2a2723",
      text: "#f0eee8", textDim: "#cbc6bc", muted: "#9c9890", faint: "#96928a",
      accent: "#f49b5b", accentInk: "#1c1109", accentHi: "#f8a869",
      green: "#8bcf6b", amber: "#e4bb62", red: "#f07c71", blue: "#82bff4", purple: "#c4a7ee",
    },
  },
  {
    id: "midnight", name: "Midnight", appearance: "dark",
    tokens: {
      bg: "#0f1115", panel: "#14171d", elevated: "#1a1e26", raised: "#222732", sunken: "#0a0c10", inputBg: "#12151b",
      border: "#2c3240", borderSoft: "#232837",
      text: "#e8eaf0", textDim: "#c2c7d4", muted: "#8f96a8", faint: "#8990a1",
      accent: "#7aa2f7", accentInk: "#0a0f1a", accentHi: "#8fb3ff",
      green: "#9ece6a", amber: "#e0af68", red: "#f7768e", blue: "#7dcfff", purple: "#bb9af7",
    },
  },
  {
    id: "forest", name: "Forest", appearance: "dark",
    tokens: {
      bg: "#0e1310", panel: "#131a15", elevated: "#19241c", raised: "#223027", sunken: "#0a0e0b", inputBg: "#111812",
      border: "#2b3a30", borderSoft: "#223028",
      text: "#e6efe7", textDim: "#c3d2c6", muted: "#8fa396", faint: "#889a8e",
      accent: "#7fd08a", accentInk: "#0b130d", accentHi: "#93e09e",
      green: "#8bcf6b", amber: "#dcbb6a", red: "#ec8074", blue: "#7fb8e6", purple: "#b8a3e6",
    },
  },
  {
    // White action ink matches the light shell and reaches ≥4.5:1 over both
    // accessible orange gradient endpoints.
    id: "light", name: "Parchment", appearance: "light",
    tokens: {
      bg: "#faf8f4", panel: "#f1ede6", elevated: "#ffffff", raised: "#f3efe8", sunken: "#e9e4da", inputBg: "#ffffff",
      border: "#d5cec1", borderSoft: "#e2dcd2",
      text: "#2a2620", textDim: "#4d473e", muted: "#5b564e", faint: "#6a6357",
      accent: "#b54d00", accentInk: "#ffffff", accentHi: "#bd5700",
      green: "#347426", amber: "#7d5900", red: "#c4453a", blue: "#2f6fae", purple: "#7a53b8",
    },
  },
  {
    // Mid-tone blues fail 4.5:1 against both black and white, so the
    // accents darken until the near-white ink passes both gradient endpoints
    // (5.65 vs accent, 4.77 vs accentHi).
    id: "mist", name: "Mist", appearance: "light",
    tokens: {
      bg: "#f4f6f8", panel: "#e9edf1", elevated: "#ffffff", raised: "#eef1f5", sunken: "#dde3e9", inputBg: "#ffffff",
      border: "#c6cfd8", borderSoft: "#d8dfe6",
      text: "#24292f", textDim: "#454c54", muted: "#4d535a", faint: "#57616c",
      accent: "#2d64ae", accentInk: "#f7fafc", accentHi: "#3870bb",
      green: "#2f7428", amber: "#785400", red: "#c03d33", blue: "#2f6fae", purple: "#7a53b8",
    },
  },
  {
    // AccentInk is Solarized base03 so Send/primary-action text
    // reaches ≥4.5:1 over both endpoints (4.75 vs accent, 5.85 vs accentHi).
    id: "solar", name: "Solar", appearance: "light",
    tokens: {
      bg: "#fdf6e3", panel: "#f3ecd9", elevated: "#fffdf5", raised: "#f5eeda", sunken: "#e9e2cd", inputBg: "#fffdf5",
      border: "#d5cdb4", borderSoft: "#e2dbc4",
      text: "#3b4a51", textDim: "#4f646b", muted: "#4b575c", faint: "#56656b",
      accent: "#2aa198", accentInk: "#002b36", accentHi: "#35b3aa",
      green: "#586b00", amber: "#765900", red: "#dc322f", blue: "#268bd2", purple: "#6c71c4",
    },
  },
  darkPreset("ocean", "Deep Ocean", {
    bg: "#091419", panel: "#0e1c22", elevated: "#14262e", raised: "#1b3039", sunken: "#061014", inputBg: "#0b181e",
    border: "#29414a", borderSoft: "#20343d", accent: "#69c8d4", accentHi: "#80d7e1",
  }),
  darkPreset("violet", "Velvet Violet", {
    bg: "#15111c", panel: "#1c1725", elevated: "#261f31", raised: "#30273d", sunken: "#100c16", inputBg: "#191320",
    border: "#443653", borderSoft: "#372c45", accent: "#c3a6ff", accentHi: "#d0b8ff",
  }),
  darkPreset("graphite", "Graphite", {
    bg: "#111315", panel: "#181a1d", elevated: "#202328", raised: "#292d32", sunken: "#0c0e10", inputBg: "#15171a",
    border: "#393e45", borderSoft: "#2e3339", accent: "#d0d4dc", accentHi: "#e1e4ea",
  }),
  darkPreset("nord", "Nord", {
    bg: "#171c24", panel: "#1d2430", elevated: "#252e3b", raised: "#2c3745", sunken: "#11161d", inputBg: "#1a202a",
    border: "#3c495a", borderSoft: "#303b49", accent: "#88c0d0", accentHi: "#9acbd8",
  }),
  darkPreset("contrast-dark", "High Contrast Ember", {
    bg: "#050505", panel: "#0c0c0c", elevated: "#151515", raised: "#202020", sunken: "#000000", inputBg: "#090909",
    border: "#4b4b4b", borderSoft: "#323232", accent: "#ffd447", accentHi: "#ffe074",
  }),
  darkPreset("oled", "OLED", {
    bg: "#000000", panel: "#050505", elevated: "#0d0d0d", raised: "#181818", sunken: "#000000", inputBg: "#080808",
    border: "#3f3f3f", borderSoft: "#292929", accent: "#f49b5b", accentHi: "#f8a869",
  }),
  darkPreset("rose-night", "Rose", {
    bg: "#180f14", panel: "#21151c", elevated: "#2b1d25", raised: "#36252e", sunken: "#10090d", inputBg: "#1d1118",
    border: "#49333d", borderSoft: "#3a2932", accent: "#f19ab2", accentHi: "#f6aec2",
  }),
  darkPreset("copper", "Copper Forge", {
    bg: "#17110d", panel: "#201813", elevated: "#2a211a", raised: "#352a21", sunken: "#100b08", inputBg: "#1b140f",
    border: "#493a2e", borderSoft: "#3a2e25", accent: "#e9a66f", accentHi: "#f1b884",
  }),
  darkPreset("aurora", "Aurora", {
    bg: "#071615", panel: "#0d201e", elevated: "#142b28", raised: "#1c3733", sunken: "#04100f", inputBg: "#091b19",
    border: "#2c4b46", borderSoft: "#203c38", accent: "#75dfca", accentHi: "#91ead8",
  }),
  darkPreset("obsidian", "Obsidian Gold", {
    bg: "#0d0d0f", panel: "#151519", elevated: "#1d1d23", raised: "#28272e", sunken: "#08080a", inputBg: "#111114",
    border: "#3a3942", borderSoft: "#2c2b33", accent: "#eac66d", accentHi: "#f0d487",
  }),
  darkPreset("blackberry", "Blackberry", {
    bg: "#160d18", panel: "#201324", elevated: "#2a1a30", raised: "#35223d", sunken: "#0f0811", inputBg: "#1b0f1e",
    border: "#4a3152", borderSoft: "#3b2742", accent: "#dba2ed", accentHi: "#e5b6f2",
  }),
  darkPreset("tokyo", "Tokyo", {
    bg: "#10131c", panel: "#171b28", elevated: "#1e2433", raised: "#283044", sunken: "#0a0d14", inputBg: "#131725",
    border: "#39435b", borderSoft: "#2c3448", accent: "#8aadf4", accentHi: "#9bb8fa",
  }),
  darkPreset("plum", "Electric Plum", {
    bg: "#160f1c", panel: "#201628", elevated: "#2a1e34", raised: "#352641", sunken: "#100a15", inputBg: "#1a121f",
    border: "#4b3659", borderSoft: "#3a2a46", accent: "#d5a6ff", accentHi: "#e0b8ff",
  }),
  // Garnet, Reef, Linen and Mint are authored in both appearances on one hue
  // pair each, with inks tinted to the surfaces, and every role already holds
  // the reading-surface contract (readableThemeTokens moves none of them).
  {
    // Wine surfaces with a ruby accent: an analogous red pair.
    id: "garnet", name: "Garnet", appearance: "dark",
    tokens: {
      bg: "#160d10", panel: "#1e1216", elevated: "#28181e", raised: "#322027", sunken: "#0f080b", inputBg: "#1a0f13",
      border: "#4b2f39", borderSoft: "#3a242c",
      text: "#f6eef0", textDim: "#d9c6cb", muted: "#b49ba2", faint: "#ae959c",
      accent: "#ff8fa0", accentInk: "#1f0a10", accentHi: "#ffa4b2",
      green: "#8fd18b", amber: "#ecc074", red: "#ff8a7a", blue: "#8cc3f5", purple: "#d4a8f0",
    },
    counterpart: {
      tokens: {
        bg: "#fcf7f8", panel: "#f5ebee", elevated: "#ffffff", raised: "#f7eef1", sunken: "#ecdde2", inputBg: "#ffffff",
        border: "#d9c2ca", borderSoft: "#e8d8de",
        text: "#2b1f23", textDim: "#4d3b41", muted: "#59464c", faint: "#614e54",
        accent: "#9e2843", accentInk: "#ffffff", accentHi: "#ab3450",
        green: "#2b682f", amber: "#704f00", red: "#a8352e", blue: "#2a5899", purple: "#6a47a2",
      },
    },
  },
  {
    // Deep sea-slate surfaces with a coral accent: a complementary pair.
    id: "reef", name: "Reef", appearance: "dark",
    tokens: {
      bg: "#0b1519", panel: "#101d22", elevated: "#16272e", raised: "#1d3139", sunken: "#071013", inputBg: "#0d191e",
      border: "#2c4651", borderSoft: "#223841",
      text: "#e8f2f4", textDim: "#c2d4d8", muted: "#93adb4", faint: "#8ca6ad",
      accent: "#ff9f80", accentInk: "#1d0d07", accentHi: "#ffb197",
      green: "#86d6a0", amber: "#f0c674", red: "#ff8b85", blue: "#7cc8f0", purple: "#c3a8f2",
    },
    counterpart: {
      tokens: {
        bg: "#f4f9fa", panel: "#e8f1f3", elevated: "#ffffff", raised: "#ecf4f6", sunken: "#d9e7eb", inputBg: "#ffffff",
        border: "#bcd1d7", borderSoft: "#d2e2e6",
        text: "#1c2a2f", textDim: "#36494f", muted: "#3f5258", faint: "#475a60",
        accent: "#a6402a", accentInk: "#ffffff", accentHi: "#b24c35",
        green: "#21633a", amber: "#684a00", red: "#a3302c", blue: "#1f5a84", purple: "#644298",
      },
    },
  },
  lightPreset("cloud", "Cloud", {
    bg: "#f9fbfd", panel: "#f1f4f7", elevated: "#ffffff", raised: "#eef1f4", sunken: "#e2e7ec", inputBg: "#ffffff",
    border: "#c9d1d9", borderSoft: "#dbe1e7", accent: "#285b91", accentHi: "#326ba6",
  }),
  lightPreset("sage", "Soft Sage", {
    bg: "#f5f8f4", panel: "#ebf1e9", elevated: "#ffffff", raised: "#edf3eb", sunken: "#dfe8dc", inputBg: "#ffffff",
    border: "#c4d0c0", borderSoft: "#d7e0d4", accent: "#2f6f52", accentHi: "#3b7b5f",
  }),
  lightPreset("lavender", "Lavender", {
    bg: "#f8f7fb", panel: "#efedf5", elevated: "#ffffff", raised: "#eceaf2", sunken: "#dfdce8", inputBg: "#ffffff",
    border: "#ccc7d8", borderSoft: "#dedbe6", accent: "#68449a", accentHi: "#7654a7",
  }),
  lightPreset("sand", "Warm Sand", {
    bg: "#fbf8f1", panel: "#f2ece0", elevated: "#fffefa", raised: "#f4eee3", sunken: "#e8dfcf", inputBg: "#fffefa",
    border: "#d2c6b2", borderSoft: "#e1d8c8", accent: "#81551d", accentHi: "#936528",
  }),
  lightPreset("contrast-light", "High Contrast Paper", {
    bg: "#ffffff", panel: "#f4f4f4", elevated: "#ffffff", raised: "#ececec", sunken: "#dedede", inputBg: "#ffffff",
    border: "#9c9c9c", borderSoft: "#c8c8c8", accent: "#111111", accentHi: "#282828",
  }),
  lightPreset("rosewater", "Rosewater", {
    bg: "#fff8fa", panel: "#f7ecef", elevated: "#ffffff", raised: "#f8eef1", sunken: "#eadde1", inputBg: "#ffffff",
    border: "#d8c3ca", borderSoft: "#e7d8dd", accent: "#8c3d5b", accentHi: "#9a4967",
  }),
  lightPreset("glacier", "Glacier", {
    bg: "#f4fafb", panel: "#e8f2f4", elevated: "#ffffff", raised: "#eaf4f5", sunken: "#d9e8eb", inputBg: "#ffffff",
    border: "#bdd0d5", borderSoft: "#d3e0e3", accent: "#176675", accentHi: "#257382",
  }),
  lightPreset("citrus", "Citrus Grove", {
    bg: "#fbfaef", panel: "#f1f0d9", elevated: "#fffef8", raised: "#f4f3df", sunken: "#e5e4c9", inputBg: "#fffef8",
    border: "#cfceb0", borderSoft: "#dfdec6", accent: "#526d12", accentHi: "#617d1d",
  }),
  lightPreset("terracotta", "Terracotta", {
    bg: "#fcf7f3", panel: "#f4e9e2", elevated: "#ffffff", raised: "#f7ece6", sunken: "#eadbd2", inputBg: "#ffffff",
    border: "#d5beb1", borderSoft: "#e5d5cc", accent: "#934225", accentHi: "#a34f30",
  }),
  lightPreset("lilac-haze", "Lilac Haze", {
    bg: "#faf7fc", panel: "#f1eaf5", elevated: "#ffffff", raised: "#f3edf7", sunken: "#e5daeb", inputBg: "#ffffff",
    border: "#cfc0d7", borderSoft: "#dfd4e5", accent: "#704187", accentHi: "#805095",
  }),
  lightPreset("paper", "Clean Paper", {
    bg: "#fbfbfa", panel: "#f0f0ed", elevated: "#ffffff", raised: "#f3f3f0", sunken: "#e5e5e0", inputBg: "#ffffff",
    border: "#c9c9c2", borderSoft: "#ddddd7", accent: "#315b89", accentHi: "#3b6796",
  }),
  lightPreset("peach", "Soft Peach", {
    bg: "#fff9f5", panel: "#f7ede6", elevated: "#ffffff", raised: "#f8eee8", sunken: "#ebddd3", inputBg: "#ffffff",
    border: "#d7c3b6", borderSoft: "#e7d8ce", accent: "#7c4328", accentHi: "#8b5033",
  }),
  {
    // Warm linen surfaces with an indigo accent: warm ground, cool ink.
    id: "linen", name: "Linen", appearance: "light",
    tokens: {
      bg: "#faf7f1", panel: "#f2ede3", elevated: "#fffdf9", raised: "#f4efe6", sunken: "#e9e2d5", inputBg: "#fffdf9",
      border: "#d4cab8", borderSoft: "#e3dbcd",
      text: "#29261f", textDim: "#49443a", muted: "#554f44", faint: "#5d564a",
      accent: "#3d4a9e", accentInk: "#ffffff", accentHi: "#4855ab",
      green: "#2b682f", amber: "#704f00", red: "#a8352e", blue: "#2a5899", purple: "#6a47a2",
    },
    counterpart: {
      tokens: {
        bg: "#15130f", panel: "#1c1915", elevated: "#25211c", raised: "#2e2a23", sunken: "#0f0d0a", inputBg: "#191612",
        border: "#3e382e", borderSoft: "#302b24",
        text: "#f3efe7", textDim: "#d4cdbf", muted: "#aba395", faint: "#a49c8e",
        accent: "#a3acf0", accentInk: "#10142e", accentHi: "#b4bcf5",
        green: "#92cf86", amber: "#e6bf6e", red: "#f08a7c", blue: "#8ec0f2", purple: "#c6abee",
      },
    },
  },
  {
    // Pale mint surfaces with a plum accent: a complementary pair.
    id: "mint", name: "Mint", appearance: "light",
    tokens: {
      bg: "#f5faf7", panel: "#eaf3ee", elevated: "#ffffff", raised: "#edf5f0", sunken: "#dce9e2", inputBg: "#ffffff",
      border: "#bfd3c8", borderSoft: "#d4e3db",
      text: "#1f2a25", textDim: "#3c4a43", muted: "#44524b", faint: "#4c5a53",
      accent: "#7b3a6f", accentInk: "#ffffff", accentHi: "#884679",
      green: "#215f35", amber: "#664a00", red: "#a3333a", blue: "#225a92", purple: "#6a3f97",
    },
    counterpart: {
      tokens: {
        bg: "#0d1411", panel: "#121b17", elevated: "#18241f", raised: "#202e28", sunken: "#09100d", inputBg: "#101814",
        border: "#2d3f37", borderSoft: "#23332c",
        text: "#eaf3ee", textDim: "#c6d6cd", muted: "#97ada1", faint: "#90a59a",
        accent: "#e3a3d6", accentInk: "#200d1c", accentHi: "#ebb6e0",
        green: "#8bd49c", amber: "#e6c06f", red: "#f2877f", blue: "#85c1ec", purple: "#cfa9ef",
      },
    },
  },
  {
    // Windows 11. Both appearances are authored from the WinUI 3 theme
    // resources rather than generated: panel is the Mica base, bg the content
    // layer over it, elevated the acrylic flyout tint, sunken the secondary
    // solid fill, accent the default Windows blue (Dark1 / Light2). Secondary
    // ink is darkened (lightened) from Fluent's tertiary text until it holds
    // 4.5:1 on every surface. Geometry and materials: fluentTheme.css.
    // Named Polyth; the id stays "fluent" so saved settings and exported skins
    // keep resolving to the same palette.
    id: "fluent", name: "Polyth", appearance: "light", style: "fluent",
    tokens: {
      bg: "#f9f9f9", panel: "#f3f3f3", elevated: "#ffffff", raised: "#f5f5f5", sunken: "#eeeeee", inputBg: "#ffffff",
      border: "#e0e0e0", borderSoft: "#ebebeb",
      text: "#1a1a1a", textDim: "#5c5c5c", muted: "#5c5c5c", faint: "#666666",
      accent: "#005fb8", accentInk: "#ffffff", accentHi: "#1a6fbf",
      green: "#0f7b0f", amber: "#9d5d00", red: "#c42b1c", blue: "#0067c0", purple: "#7f54b3",
    },
    counterpart: {
      tokens: {
        bg: "#272727", panel: "#202020", elevated: "#2c2c2c", raised: "#333333", sunken: "#1c1c1c", inputBg: "#2d2d2d",
        border: "#3d3d3d", borderSoft: "#323232",
        text: "#ffffff", textDim: "#d0d0d0", muted: "#ababab", faint: "#a0a0a0",
        accent: "#60cdff", accentInk: "#000000", accentHi: "#7fd6ff",
        green: "#6ccb5f", amber: "#fce100", red: "#ff99a4", blue: "#60cdff", purple: "#c9a6ff",
      },
    },
  },
  {
    // macOS Big Sur. Both appearances are authored from the AppKit dynamic
    // colours of the Big Sur UI kit styleguide: bg is the text background,
    // panel the sidebar / toolbar (alternating content light, window
    // background dark), elevated the alert surface, sunken the window
    // background (grid colour dark), border the unemphasized selection and
    // borderSoft the separator over the text background. text is labelColor
    // (85%); secondary ink is darkened (lightened) from secondaryLabelColor
    // until it holds 4.5:1 on every surface. accent is the fill macOS sets
    // white text on (selectedContentBackgroundColor light, the Apple blue
    // that still holds 4.5:1 under white dark); links take linkColor through
    // `blue`. Signals are the Increased Contrast system colours, so they read
    // as text. Geometry and materials: macosTheme.css.
    id: "big-sur", name: "Big Sur", appearance: "light", style: "macos",
    tokens: {
      bg: "#ffffff", panel: "#f4f5f5", elevated: "#ffffff", raised: "#f2f2f2", sunken: "#ececec", inputBg: "#ffffff",
      border: "#dcdcdc", borderSoft: "#e6e6e6",
      text: "#262626", textDim: "#5e5e5e", muted: "#666666", faint: "#6a6a6a",
      accent: "#0063e1", accentInk: "#ffffff", accentHi: "#0a6cf0",
      green: "#1f813a", amber: "#b25000", red: "#d70015", blue: "#0068da", purple: "#8944ab",
    },
    counterpart: {
      tokens: {
        bg: "#1e1e1e", panel: "#2b2b2b", elevated: "#2e2e2e", raised: "#3a3a3a", sunken: "#181818", inputBg: "#282828",
        border: "#464646", borderSoft: "#383838",
        text: "#dddddd", textDim: "#b0b0b0", muted: "#aaaaaa", faint: "#a5a5a5",
        accent: "#0071e3", accentInk: "#ffffff", accentHi: "#0a74e6",
        green: "#30db5b", amber: "#ffb340", red: "#ff756e", blue: "#419cff", purple: "#da8fff",
      },
    },
  },
  {
    // macOS 27, the base theme every user customization layers on. Both
    // appearances are authored from the macOS 27 Apple Design Resources kit:
    // bg is the window / content background, panel the sidebar tint, raised
    // the grouped-form card, sunken the window well, borderSoft the form row
    // separator. text is labelColor (85%); secondary ink is darkened
    // (lightened) from secondaryLabelColor until it holds 4.5:1 on every
    // surface. accent is the kit's menu and selection highlight (#0069f9 in
    // both appearances; the brighter system blue #0088ff holds only 3.5:1
    // under white) and accentHi its emphasized list selection. Signals are the
    // kit's system colours with the lightness moved just enough to read as
    // text on every surface. Geometry and materials: liquidGlassTheme.css.
    id: "liquid-glass", name: "macOS 27", appearance: "light", style: "liquid-glass",
    tokens: {
      bg: "#ffffff", panel: "#f2f2f2", elevated: "#ffffff", raised: "#f7f7f7", sunken: "#ececec", inputBg: "#ffffff",
      border: "#dedede", borderSoft: "#ebebeb",
      text: "#262626", textDim: "#5e5e5e", muted: "#666666", faint: "#6a6a6a",
      accent: "#0069f9", accentInk: "#ffffff", accentHi: "#0065e2",
      green: "#207a37", amber: "#aa5000", red: "#d60004", blue: "#006bc9", purple: "#b31ec7",
    },
    counterpart: {
      tokens: {
        bg: "#1e1e1e", panel: "#2a2a2a", elevated: "#2c2c2c", raised: "#252525", sunken: "#161616", inputBg: "#232323",
        border: "#3d3d3d", borderSoft: "#2e2e2e",
        text: "#dfdfdf", textDim: "#b0b0b0", muted: "#a8a8a8", faint: "#a3a3a3",
        accent: "#0069f9", accentInk: "#ffffff", accentHi: "#0065e2",
        green: "#30d158", amber: "#ff9230", red: "#ff7476", blue: "#0d96ff", purple: "#e156f4",
      },
    },
  },
];

export const DEFAULT_THEME: ThemeSpec = PRESET_THEMES.find((theme) => theme.id === "liquid-glass")!;

/** The schemes Settings offers as a row (Appearance → Color → Scheme); every
 *  other bundled scheme stays one press away under "All schemes". A scheme
 *  earns its place by holding its contrast in every theme's controls, light
 *  and dark (featuredSchemes.test.ts), and by reading well in each theme's
 *  interface style. Order: the two neutrals a theme ships with, two dark
 *  classics, then the four authored on one hue in both appearances. */
export const FEATURED_SCHEME_IDS: readonly string[] = [
  "fluent", "liquid-glass", "graphite", "nord", "garnet", "reef", "linen", "mint",
];

// ---- validation ---------------------------------------------------------------

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export type ThemeValidation = { ok: true; theme: ThemeSpec } | { ok: false; error: string };

/** Validate untrusted theme JSON; failures carry the reason (validated). */
export function validateTheme(raw: unknown, opts: { allowPresetIds?: boolean } = {}): ThemeValidation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: tr("theme.mustBeJsonObject") };
  }
  const t = raw as Partial<ThemeSpec>;
  if (typeof t.id !== "string" || !ID_RE.test(t.id)) {
    return { ok: false, error: tr("theme.idMustBeLowercaseSlug") };
  }
  if (!opts.allowPresetIds && PRESET_THEMES.some((p) => p.id === t.id)) {
    return { ok: false, error: tr("theme.idReserved", { id: t.id }) };
  }
  if (typeof t.name !== "string" || !t.name.trim() || t.name.length > 40) {
    return { ok: false, error: tr("theme.nameMustBeNonEmpty") };
  }
  if (t.appearance !== "dark" && t.appearance !== "light") {
    return { ok: false, error: tr("theme.appearanceMustBeDarkOrLight") };
  }
  const native = validateVariant(raw as Record<string, unknown>);
  if (!native.ok) return native;
  const extra = raw as { style?: unknown; counterpart?: unknown };
  // An unknown style is a newer skin read by an older build: keep the palette.
  const style = THEME_STYLES.find((candidate) => candidate === extra.style);
  let counterpart: ThemeVariant | undefined;
  if (extra.counterpart !== undefined) {
    if (typeof extra.counterpart !== "object" || extra.counterpart === null) {
      return { ok: false, error: tr("theme.tokensMustBeObject") };
    }
    const res = validateVariant(extra.counterpart as Record<string, unknown>, "counterpart");
    if (!res.ok) return res;
    counterpart = res.variant;
  }
  return {
    ok: true,
    theme: {
      id: t.id, name: t.name.trim(), appearance: t.appearance, ...native.variant,
      ...(style ? { style } : {}),
      ...(counterpart ? { counterpart } : {}),
    },
  };
}

/** Tokens, syntax and ANSI of one appearance; `variant` names a non-native one in errors. */
function validateVariant(
  raw: Record<string, unknown>,
  variant?: string,
): { ok: true; variant: ThemeVariant } | { ok: false; error: string } {
  const t = raw as { tokens?: Record<string, unknown>; syntax?: Record<string, unknown>; ansi?: unknown };
  const label = (key: string) => variant ? `${key} (${variant})` : key;
  if (typeof t.tokens !== "object" || t.tokens === null) {
    return { ok: false, error: tr("theme.tokensMustBeObject") };
  }
  const tokens = {} as ThemeTokens;
  for (const key of TOKEN_KEYS) {
    const v = t.tokens[key];
    if (v === undefined) return { ok: false, error: tr("theme.tokenMissing", { key: label(key) }) };
    if (typeof v !== "string" || !HEX_RE.test(v)) {
      return { ok: false, error: tr("theme.tokenMustBeHex", { key: label(key) }) };
    }
    tokens[key] = v;
  }
  let syntax: ThemeSyntax | undefined;
  if (t.syntax !== undefined) {
    if (typeof t.syntax !== "object" || t.syntax === null) {
      return { ok: false, error: tr("theme.syntaxMustBeObject") };
    }
    syntax = {};
    for (const key of SYNTAX_KEYS) {
      const v = t.syntax[key];
      if (v === undefined) continue;
      if (typeof v !== "string" || !HEX_RE.test(v)) {
        return { ok: false, error: tr("theme.syntaxMustBeHex", { key: label(key) }) };
      }
      syntax[key] = v;
    }
  }
  let ansi: string[] | undefined;
  if (t.ansi !== undefined) {
    if (!Array.isArray(t.ansi) || t.ansi.length !== 16
      || !t.ansi.every((c) => typeof c === "string" && HEX_RE.test(c))) {
      return { ok: false, error: tr("theme.ansiMustBe16Hex") };
    }
    ansi = t.ansi as string[];
  }
  return { ok: true, variant: { tokens, ...(syntax ? { syntax } : {}), ...(ansi ? { ansi } : {}) } };
}

/** Serialise a theme as a shareable skin (stable key order, id/name overridable). */
export function exportThemeJson(spec: ThemeSpec, overrides: { id?: string; name?: string } = {}): string {
  const out: ThemeSpec = {
    id: overrides.id ?? spec.id,
    name: overrides.name ?? spec.name,
    appearance: spec.appearance,
    tokens: spec.tokens,
    ...(spec.syntax ? { syntax: spec.syntax } : {}),
    ...(spec.ansi ? { ansi: spec.ansi } : {}),
    ...(spec.style ? { style: spec.style } : {}),
    ...(spec.counterpart ? { counterpart: spec.counterpart } : {}),
  };
  return JSON.stringify(out, null, 2);
}

export interface ContrastIssue { pair: string; ratio: number; min: number }

/** Contrast report for an imported skin (advisory; import is not blocked). */
export function themeContrastIssues(spec: ThemeSpec): ContrastIssue[] {
  const t = spec.tokens;
  const checks: Array<[string, string, string, number]> = [
    ["text/bg", t.text, t.bg, 4.5],
    ["text/panel", t.text, t.panel, 4.5],
    ["textDim/panel", t.textDim, t.panel, 4.5],
    ["muted/panel", t.muted, t.panel, 4.5],
    ["faint/panel", t.faint, t.panel, 4.5],
    ["accentInk/accent", t.accentInk, t.accent, 4.5],
    ["accentInk/accentHi", t.accentInk, t.accentHi, 4.5],
  ];
  const issues: ContrastIssue[] = [];
  for (const [pair, fg, bg, min] of checks) {
    const ratio = contrastRatio(fg, bg);
    if (ratio < min) issues.push({ pair, ratio: Math.round(ratio * 100) / 100, min });
  }
  return issues;
}

/** Parse pasted theme JSON; JSON errors are reported with their reason. */
export function parseThemeJson(text: string): ThemeValidation {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      error: tr("theme.invalidJson", { reason: e instanceof Error ? e.message : String(e) }),
    };
  }
  return validateTheme(raw);
}

// ---- token → CSS variable mapping (pure) --------------------------------------

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.length === 4 ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}` : hex;
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

function rgbToHsl(hex: string): [number, number, number] {
  const [r8, g8, b8] = hexToRgb(hex);
  const [r, g, b] = [r8 / 255, g8 / 255, b8 / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  const hue = max === r
    ? ((g - b) / delta + (g < b ? 6 : 0)) / 6
    : max === g
      ? ((b - r) / delta + 2) / 6
      : ((r - g) / delta + 4) / 6;
  return [hue, saturation, lightness];
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const hueToRgb = (p: number, q: number, t0: number): number => {
    let t = t0;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = lightness < 0.5
    ? lightness * (1 + saturation)
    : lightness + saturation - lightness * saturation;
  const p = 2 * lightness - q;
  const channels = saturation === 0
    ? [lightness, lightness, lightness]
    : [hueToRgb(p, q, hue + 1 / 3), hueToRgb(p, q, hue), hueToRgb(p, q, hue - 1 / 3)];
  return `#${channels.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("")}`;
}

function withLightness(source: string, lightness: number, saturationCap = 1): string {
  const [hue, saturation] = rgbToHsl(source);
  return hslToHex(hue, Math.min(saturation, saturationCap), lightness);
}

function relativeLuminance(hex: string): number {
  const channels = hexToRgb(hex).map((channel) => channel / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(a: string, b: string): number {
  const [lighter, darker] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (lighter! + 0.05) / (darker! + 0.05);
}

/** APCA (0.0.98G-4g) lightness contrast of text on a background, as |Lc|.
 *  WCAG 2 overrates a dark glyph on a mid-light colour; APCA tracks what a
 *  9px badge glyph actually needs. */
export function apcaContrast(text: string, background: string): number {
  const luminanceOf = (hex: string): number => {
    const [r, g, b] = hexToRgb(hex).map((channel) => (channel / 255) ** 2.4);
    const y = 0.2126729 * r! + 0.7151522 * g! + 0.072175 * b!;
    return y > 0.022 ? y : y + (0.022 - y) ** 1.414;
  };
  const yText = luminanceOf(text);
  const yBackground = luminanceOf(background);
  if (Math.abs(yBackground - yText) < 0.0005) return 0;
  if (yBackground > yText) {
    const s = (yBackground ** 0.56 - yText ** 0.57) * 1.14;
    return s < 0.1 ? 0 : (s - 0.027) * 100;
  }
  const s = (yBackground ** 0.65 - yText ** 0.62) * 1.14;
  return s > -0.1 ? 0 : Math.abs((s + 0.027) * 100);
}

/** The lightness contrast a seal's one-character glyph keeps in every theme. */
export const SEAL_MIN_CONTRAST = 76;
const SEAL_DARK_INK = "#0b0d12";
const SEAL_LIGHT_INK = "#ffffff";

/** A seal (a chat that waits on a person) is the most extreme mark of its
 *  scheme: the lightest thing on a dark theme, the deepest on a light one, so
 *  it never melts into the rail or a colourful project icon. A deep seal
 *  carries white ink, a light one near-black ink; the lightness walks from the
 *  most saturated end until the glyph reaches SEAL_MIN_CONTRAST, so any
 *  palette (custom ones too) lands on a readable tone of its own hue. */
function sealTone(source: string, deep: boolean): { tone: string; ink: string } {
  const ink = deep ? SEAL_LIGHT_INK : SEAL_DARK_INK;
  let lightness = deep ? 0.52 : 0.62;
  let tone = withLightness(source, lightness);
  while (apcaContrast(ink, tone) < SEAL_MIN_CONTRAST && lightness > 0.06 && lightness < 0.97) {
    lightness += deep ? -0.01 : 0.01;
    tone = withLightness(source, lightness);
  }
  return { tone, ink };
}

/** Seal colours for one appearance. Failure stays a deep red with white ink
 *  on both schemes: a pale red reads as pink, not as an error. */
export function sealCssVars(tokens: Pick<ThemeTokens, "amber" | "blue" | "red">, dark: boolean): Record<string, string> {
  const permission = sealTone(tokens.amber, !dark);
  const question = sealTone(tokens.blue, !dark);
  const failed = sealTone(tokens.red, true);
  return {
    "--seal-permission": permission.tone, "--seal-permission-ink": permission.ink,
    "--seal-question": question.tone, "--seal-question-ink": question.ink,
    "--seal-failed": failed.tone, "--seal-failed-ink": failed.ink,
    "--seal-sheen": `inset 0 0.5px 0 rgba(255, 255, 255, ${dark ? 0.35 : 0.3})`,
    "--seal-drop": dark ? "0 1px 2px rgba(0, 0, 0, 0.4)" : "0 1px 2px rgba(20, 30, 45, 0.22)",
  };
}

function readableInk(background: string): string {
  const darkInk = "#101216";
  const lightInk = "#ffffff";
  return contrastRatio(darkInk, background) >= contrastRatio(lightInk, background) ? darkInk : lightInk;
}

function accessibleColor(source: string, ink: string, start: number, lighten: boolean): string {
  let lightness = start;
  let color = withLightness(source, lightness);
  while (contrastRatio(color, ink) < 4.5 && lightness > 0.02 && lightness < 0.98) {
    lightness += lighten ? 0.01 : -0.01;
    color = withLightness(source, lightness);
  }
  return color;
}

/** Convert a palette's native preset to the requested appearance while keeping
 * its hue identity. Native variants stay byte-for-byte stable; a hand-authored
 * counterpart is used as is (and points back, so the swap is reversible);
 * generated variants use role-specific luminance and re-check primary-action
 * contrast. */
export function adaptThemeAppearance(spec: ThemeSpec, appearance: "dark" | "light"): ThemeSpec {
  if (spec.appearance === appearance) return spec;
  if (spec.counterpart) {
    const { tokens, syntax, ansi, counterpart, ...identity } = spec;
    return {
      ...identity,
      appearance,
      ...counterpart,
      counterpart: { tokens, ...(syntax ? { syntax } : {}), ...(ansi ? { ansi } : {}) },
    };
  }
  const source = spec.tokens;
  const dark = appearance === "dark";
  const accentInk = dark ? "#101216" : "#ffffff";
  const surface = (key: keyof ThemeTokens, darkL: number, lightL: number) =>
    withLightness(source[key], dark ? darkL : lightL, 0.22);
  const ink = (key: keyof ThemeTokens, darkL: number, lightL: number) =>
    withLightness(source[key], dark ? darkL : lightL, 0.14);
  const signal = (key: "green" | "amber" | "red" | "blue" | "purple") =>
    withLightness(source[key], dark ? 0.7 : 0.38);
  const syntax = spec.syntax
    ? Object.fromEntries(Object.entries(spec.syntax).map(([key, color]) => [
        key,
        withLightness(color, dark ? 0.7 : 0.38),
      ])) as ThemeSyntax
    : undefined;
  // The ANSI override was authored for the native appearance; adapted
  // variants derive their palette from the adapted tokens instead.
  const { ansi: _nativeAnsi, ...rest } = spec;
  return {
    ...rest,
    appearance,
    tokens: {
      bg: surface("bg", 0.055, 0.97),
      panel: surface("panel", 0.085, 0.93),
      elevated: surface("elevated", 0.12, 0.99),
      raised: surface("raised", 0.16, 0.95),
      sunken: surface("sunken", 0.035, 0.88),
      inputBg: surface("inputBg", 0.07, 0.99),
      border: surface("border", 0.23, 0.76),
      borderSoft: surface("borderSoft", 0.17, 0.85),
      text: ink("text", 0.94, 0.13),
      textDim: ink("textDim", 0.8, 0.24),
      muted: ink("muted", 0.7, 0.31),
      faint: ink("faint", 0.66, 0.35),
      accent: accessibleColor(source.accent, accentInk, dark ? 0.67 : 0.37, dark),
      accentInk,
      accentHi: accessibleColor(source.accentHi, accentInk, dark ? 0.73 : 0.41, dark),
      green: signal("green"),
      amber: signal("amber"),
      red: signal("red"),
      blue: signal("blue"),
      purple: signal("purple"),
    },
    ...(syntax ? { syntax } : {}),
  };
}

// ---- accent and style overrides (pure) -------------------------------------------

const WHITE_INK = "#ffffff";
/** How far a dark-appearance accent may darken under white ink and still be
 *  the colour the user picked; beyond it the ink turns dark instead. */
const WHITE_INK_DARK_SHIFT = 0.12;

// Inside the range accessibleColor walks, so a white or black source still moves.
const clampLightness = (value: number): number => Math.min(0.97, Math.max(0.03, value));

/** Accent roles for one appearance from a chosen source colour, held to the
 *  contract every bundled palette meets (accentInk ≥ 4.5:1 over accent and
 *  accentHi). A light appearance puts white ink on the source, deepened only
 *  as far as that needs, so the accent also reads as text on light surfaces.
 *  A dark one lifts the accent under near-black ink (Windows' Light2 accent,
 *  Classic's dark palettes); the macOS styles keep white ink as macOS does
 *  while the source survives nearly intact, and otherwise lift it too. */
export function accentRoles(
  source: string,
  appearance: "dark" | "light",
  style: Exclude<ThemeStyleChoice, "auto"> = "classic",
): Pick<ThemeTokens, "accent" | "accentInk" | "accentHi"> {
  const sourceLightness = rgbToHsl(source)[2];
  const whiteInk = () => {
    const accent = accessibleColor(source, WHITE_INK, clampLightness(sourceLightness), false);
    // A darker end keeps white ink above 4.5:1 across the gradient.
    const accentHi = withLightness(accent, clampLightness(rgbToHsl(accent)[2] - 0.04));
    return { accent, accentInk: WHITE_INK, accentHi };
  };
  if (appearance === "light") return whiteInk();
  if (style === "macos" || style === "liquid-glass") {
    const white = whiteInk();
    if (sourceLightness - rgbToHsl(white.accent)[2] <= WHITE_INK_DARK_SHIFT) return white;
  }
  const accentInk = style === "fluent" ? "#000000" : "#101216";
  const accent = accessibleColor(source, accentInk, clampLightness(Math.max(sourceLightness, 0.6)), true);
  const accentHi = withLightness(accent, clampLightness(rgbToHsl(accent)[2] + 0.05));
  return { accent, accentInk, accentHi };
}

/** Recolour a resolved theme with a user accent: its own appearance and the
 *  hand-authored counterpart, so an exported skin carries it in both. */
export function withAccent(spec: ThemeSpec, source: string): ThemeSpec {
  if (!HEX_RE.test(source)) return spec;
  const style = spec.style ?? "classic";
  const opposite = spec.appearance === "dark" ? "light" : "dark";
  return {
    ...spec,
    tokens: { ...spec.tokens, ...accentRoles(source, spec.appearance, style) },
    ...(spec.counterpart
      ? { counterpart: { ...spec.counterpart, tokens: { ...spec.counterpart.tokens, ...accentRoles(source, opposite, style) } } }
      : {}),
  };
}

/** Draw a palette in a style setting: `classic` drops the recipe, `auto`
 *  keeps the one the palette was authored for. */
export function withThemeStyle(spec: ThemeSpec, choice: ThemeStyleChoice = "auto"): ThemeSpec {
  const style = effectiveThemeStyle(spec, choice);
  if ((spec.style ?? "classic") === style) return spec;
  const { style: _authored, ...rest } = spec;
  return style === "classic" ? rest : { ...rest, style };
}

const rgba = (hex: string, alpha: number): string => {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

/** Opaque blend of fg over bg — used for the user-bubble surface so it tracks
 *  the theme's accent instead of a hardcoded brown. */
const blend = (fg: string, bg: string, amount: number): string => {
  const [fr, fg_, fb] = hexToRgb(fg);
  const [br, bg_, bb] = hexToRgb(bg);
  const mix = (a: number, b: number) => Math.round(b + (a - b) * amount);
  const to2 = (n: number) => n.toString(16).padStart(2, "0");
  return `#${to2(mix(fr, br))}${to2(mix(fg_, bg_))}${to2(mix(fb, bb))}`;
};

/** Signal (or accent) foreground adjusted against the real 18% wash on every
 *  given app surface. */
const signalOnWash = (signal: string, surfaces: string[], lighten: boolean): string => {
  let lightness = rgbToHsl(signal)[2];
  let color = signal;
  const backgrounds = surfaces.map((surface) => blend(signal, surface, 0.18));
  while (backgrounds.some((background) => contrastRatio(color, background) < 4.5)
    && lightness > 0.02 && lightness < 0.98) {
    lightness += lighten ? 0.01 : -0.01;
    color = withLightness(signal, lightness);
  }
  return color;
};

/** A colour as small text: its lightness moved, hue kept, only until it
 *  holds 4.5:1 on every given surface. A theme tunes --accent as a fill
 *  under --accent-ink, which can leave it unreadable as text (macOS 27's dark
 *  blue is 3.5:1 on its window colour) — and any accent colour is a choice. */
const textOnSurfaces = (color: string, surfaces: string[], lighten: boolean): string => {
  let lightness = rgbToHsl(color)[2];
  let text = color;
  while (surfaces.some((surface) => contrastRatio(text, surface) < 4.5) && lightness > 0.02 && lightness < 0.98) {
    lightness += lighten ? 0.01 : -0.01;
    text = withLightness(color, lightness);
  }
  return text;
};

/** Ink over elevated in the lightest card a style or interface look lays on
 *  the theme (Air's islands, a hovered or pressed row, a glass control). */
const LIFTED_CARD_INK = 0.08;
/** The accent wash of a selected row (13%/12%) and of a hovered one (18%). */
const SELECTED_WASH = 0.13;
const HOVER_WASH = 0.18;

/** Every surface the shell sets text and icons on, for one palette: the six
 *  theme surfaces, the lifted card and the selected row. Foreground roles are
 *  held to 4.5:1 on all of them. */
export function themeReadingSurfaces(t: ThemeTokens): string[] {
  return [
    t.bg, t.panel, t.elevated, t.raised, t.sunken, t.inputBg,
    blend(t.text, t.elevated, LIFTED_CARD_INK),
    blend(t.accent, t.panel, SELECTED_WASH),
  ];
}

/** The accent's own washes under the pointer, over the surfaces a wash is
 *  laid on: accent text and icons sit on them in selected and hovered rows. */
function accentWashSurfaces(t: ThemeTokens): string[] {
  return [t.bg, t.panel, t.elevated, blend(t.text, t.elevated, LIFTED_CARD_INK)]
    .map((surface) => blend(t.accent, surface, HOVER_WASH));
}

const INK_ROLES = ["text", "textDim", "muted", "faint", "green", "amber", "red", "blue", "purple"] as const;

/** The tokens as the shell draws them: every foreground role (the inks and
 *  the signals, which are set as text) moved in lightness, hue kept, only as
 *  far as 4.5:1 on every reading surface needs. A role that already holds is
 *  left byte for byte, so authored palettes keep their values; generated
 *  appearances, custom skins and accents cannot draw unreadable text. */
export function readableThemeTokens(spec: ThemeSpec): ThemeTokens {
  const t = spec.tokens;
  const surfaces = themeReadingSurfaces(t);
  const lighten = spec.appearance === "dark";
  const out = { ...t };
  for (const role of INK_ROLES) out[role] = textOnSurfaces(t[role], surfaces, lighten);
  return out;
}

/** The accent as text and icons (--accent-text): readable on every reading
 *  surface and on its own washes, so one token serves a label, a glyph, a
 *  selected row and a focus ring. */
export function accentTextColor(spec: ThemeSpec): string {
  const t = spec.tokens;
  return textOnSurfaces(t.accent, [...themeReadingSurfaces(t), ...accentWashSurfaces(t)], spec.appearance === "dark");
}

/** Theme-aware ANSI 16-color palette for the terminal: chromatic slots come
 *  from the theme's signal tokens (red/green/amber/blue/purple; cyan blends
 *  green+blue), monochrome slots from the ink/surface roles. Bright variants
 *  shift lightness toward the readable direction for the appearance. */
export function termAnsiPalette(spec: ThemeSpec): string[] {
  if (spec.ansi && spec.ansi.length === 16) return [...spec.ansi];
  const t = spec.tokens;
  const dark = spec.appearance === "dark";
  const bright = (hex: string): string => {
    const [, , lightness] = rgbToHsl(hex);
    return withLightness(hex, Math.max(0.06, Math.min(0.96, lightness + (dark ? 0.09 : -0.07))));
  };
  const cyan = blend(t.green, t.blue, 0.5);
  const black = dark ? blend(t.text, t.sunken, 0.32) : blend(t.text, t.sunken, 0.88);
  const brightBlack = dark ? blend(t.text, t.sunken, 0.5) : blend(t.text, t.sunken, 0.7);
  const white = dark ? t.textDim : blend(t.text, t.sunken, 0.35);
  const brightWhite = dark ? withLightness(t.text, 0.97) : withLightness(t.text, 0.08);
  return [
    black, t.red, t.green, t.amber, t.blue, t.purple, cyan, white,
    brightBlack, bright(t.red), bright(t.green), bright(t.amber), bright(t.blue), bright(t.purple), bright(cyan), brightWhite,
  ];
}

/** Resolve a theme to the CSS custom properties it sets. One place derives
 *  every wash/hairline/rgb variant so custom themes only supply base roles. */
export function themeCssVars(spec: ThemeSpec): Record<string, string> {
  const t = readableThemeTokens(spec);
  const dark = spec.appearance === "dark";
  const accentRgb = hexToRgb(t.accent).join(", ");
  const accentText = accentTextColor(spec);
  const ansi = termAnsiPalette({ ...spec, tokens: t });
  const termVars: Record<string, string> = {
    "--term-bg": t.sunken,
    "--term-fg": t.text,
    "--term-cursor": t.accent,
    "--term-sel": rgba(t.accent, dark ? 0.34 : 0.28),
    "--term-find": rgba(t.amber, dark ? 0.4 : 0.45),
    "--term-find-cur": rgba(t.accent, dark ? 0.55 : 0.4),
    "--term-link": t.blue,
  };
  for (let i = 0; i < 16; i++) termVars[`--term-a${i}`] = ansi[i]!;
  const amberRgb = hexToRgb(t.amber).join(", ");
  const surfaces = [t.bg, t.panel, t.elevated, t.raised, t.sunken, t.inputBg];
  // A skin's syntax colours are code text on the code surfaces.
  const syntaxInk = (color: string | undefined) => color && textOnSurfaces(color, surfaces, dark);
  return {
    "--bg": t.bg, "--panel": t.panel, "--elevated": t.elevated, "--raised": t.raised,
    "--sunken": t.sunken, "--input-bg": t.inputBg,
    "--border": t.border, "--border-soft": t.borderSoft,
    "--control-border": dark ? t.border : blend(t.text, t.elevated, 0.6),
    "--surface-divider": t.borderSoft,
    "--hair": rgba(t.text, dark ? 0.055 : 0.07),
    "--hair-strong": rgba(t.text, dark ? 0.09 : 0.12),
    "--hair-solid": blend(t.text, blend(t.elevated, t.panel, 0.88), dark ? 0.055 : 0.07),
    "--text": t.text, "--text-dim": t.textDim, "--muted": t.muted, "--faint": t.faint,
    "--accent": t.accent, "--accent-ink": t.accentInk, "--accent-hi": t.accentHi,
    // The accent as text, icons and marks. --accent stays the fill under
    // --accent-ink; drawn as a foreground it can sink into the surface.
    "--accent-text": accentText,
    // Kept for callers that name the wash: --accent-text already holds 4.5:1
    // on the accent's washes (13%/12% at rest, 18% under the pointer).
    "--accent-on-wash": accentText,
    "--accent-wash": rgba(t.accent, dark ? 0.13 : 0.12),
    "--accent-line": rgba(t.accent, dark ? 0.32 : 0.4),
    "--focus-wash": rgba(t.accent, 0.1),
    "--accent-rgb": accentRgb,
    "--green": t.green, "--amber": t.amber,
    "--green-on-wash": signalOnWash(t.green, surfaces, dark),
    "--amber-on-wash": signalOnWash(t.amber, surfaces, dark),
    "--amber-rgb": amberRgb,
    "--red": t.red, "--blue": t.blue, "--purple": t.purple,
    "--red-ink": readableInk(t.red),
    // Ink on a solid signal fill (a badge, a count): a signal is light on a
    // dark appearance, so a fixed white glyph sinks into it.
    "--green-ink": readableInk(t.green),
    "--amber-ink": readableInk(t.amber),
    "--blue-ink": readableInk(t.blue),
    "--purple-ink": readableInk(t.purple),
    // Red text (a removed-lines count) on a tinted or translucent surface:
    // the raw signal red falls under 4.5:1 there on dark themes.
    "--red-on-wash": signalOnWash(t.red, surfaces, dark),
    // Seals walk their own tone to readable from the authored hue.
    ...sealCssVars(spec.tokens, dark),
    "--surface-overlay": rgba(t.text, dark ? 0.022 : 0.025),
    "--surface-overlay-hover": rgba(t.text, dark ? 0.045 : 0.04),
    "--surface-overlay-strong": rgba(t.text, dark ? 0.09 : 0.08),
    "--green-wash": rgba(t.green, 0.18),
    "--amber-wash": rgba(t.amber, 0.18),
    "--red-wash": rgba(t.red, 0.18),
    "--blue-wash": rgba(t.blue, 0.18),
    "--purple-wash": rgba(t.purple, 0.18),
    "--scrim": dark ? "rgba(9, 8, 7, 0.62)" : "rgba(60, 50, 35, 0.4)",
    "--shadow-lg": dark
      ? "0 40px 90px -24px rgba(0, 0, 0, 0.72), 0 8px 28px -12px rgba(0, 0, 0, 0.6)"
      : "0 40px 90px -24px rgba(60, 45, 25, 0.35), 0 8px 28px -12px rgba(60, 45, 25, 0.25)",
    "--shadow-sm": dark
      ? "0 4px 14px -10px rgba(0, 0, 0, 0.55)"
      : "0 4px 14px -10px rgba(60, 45, 25, 0.28)",
    "--shadow-md": dark
      ? "0 14px 36px -22px rgba(0, 0, 0, 0.66)"
      : "0 14px 36px -22px rgba(60, 45, 25, 0.32)",
    "--inset-hi": dark ? "inset 0 1px 0 rgba(255, 255, 255, 0.045)" : "inset 0 1px 0 rgba(255, 255, 255, 0.6)",
    "--bubble-user-bg": blend(t.accent, t.panel, 0.13),
    "--bubble-user-line": blend(t.accent, t.panel, 0.33),
    "--syntax-kw": syntaxInk(spec.syntax?.kw) ?? t.purple,
    "--syntax-str": syntaxInk(spec.syntax?.str) ?? t.green,
    "--syntax-cmt": syntaxInk(spec.syntax?.cmt) ?? t.faint,
    "--syntax-num": syntaxInk(spec.syntax?.num) ?? t.amber,
    "--syntax-punc": syntaxInk(spec.syntax?.punc) ?? t.muted,
    ...termVars,
    ...(spec.style === "fluent" ? fluentCssVars(spec) : {}),
    ...(spec.style === "macos" ? macosCssVars(spec) : {}),
    ...(spec.style === "liquid-glass" ? liquidGlassCssVars(spec) : {}),
  };
}

/** Windows 11 values for the derived roles. Fluent draws strokes and subtle
 *  fills from pure black/white alphas (WinUI theme resources), its smoke is
 *  one neutral 30% black, and its elevation is a tight key shadow plus a
 *  soft ambient one: 2 for controls, 16 for flyouts, 64 for dialogs. */
function fluentCssVars(spec: ThemeSpec): Record<string, string> {
  const t = spec.tokens;
  const dark = spec.appearance === "dark";
  const ink = dark ? "#ffffff" : "#000000";
  return {
    "--hair": rgba(ink, dark ? 0.0706 : 0.0578),
    "--hair-strong": rgba(ink, dark ? 0.094 : 0.0803),
    "--hair-solid": blend(ink, blend(t.elevated, t.panel, 0.88), dark ? 0.0706 : 0.0578),
    "--surface-overlay": rgba(ink, dark ? 0.0326 : 0.0241),
    "--surface-overlay-hover": rgba(ink, dark ? 0.0605 : 0.0373),
    "--surface-overlay-strong": rgba(ink, dark ? 0.0837 : 0.0578),
    "--scrim": "rgba(0, 0, 0, 0.3)",
    "--shadow-sm": dark ? "0 1px 2px rgba(0, 0, 0, 0.26)" : "0 1px 2px rgba(0, 0, 0, 0.1)",
    "--shadow-md": dark
      ? "0 8px 16px rgba(0, 0, 0, 0.28), 0 0 2px rgba(0, 0, 0, 0.24)"
      : "0 8px 16px rgba(0, 0, 0, 0.14), 0 0 2px rgba(0, 0, 0, 0.12)",
    "--shadow-lg": dark
      ? "0 32px 64px rgba(0, 0, 0, 0.37), 0 2px 21px rgba(0, 0, 0, 0.29)"
      : "0 32px 64px rgba(0, 0, 0, 0.19), 0 2px 21px rgba(0, 0, 0, 0.15)",
    // Fluent has no inset sheen; the 1px elevation stroke carries the edge.
    "--inset-hi": "inset 0 0 0 0 transparent",
  };
}

/** macOS Big Sur values for the derived roles, from the UI kit styleguide.
 *  Separators are 10% label ink, a subtle fill steps up to the unemphasized
 *  selection (10% / 13%), and elevation is one soft drop shadow per level
 *  (extra small for controls, the menu shadow for popovers, the alert shadow
 *  for dialogs) in both appearances. Dark surfaces carry a light top edge. */
function macosCssVars(spec: ThemeSpec): Record<string, string> {
  const t = spec.tokens;
  const dark = spec.appearance === "dark";
  const ink = dark ? "#ffffff" : "#000000";
  return {
    "--hair": rgba(ink, 0.1),
    "--hair-strong": rgba(ink, dark ? 0.16 : 0.15),
    "--hair-solid": blend(ink, blend(t.elevated, t.panel, 0.88), 0.1),
    "--surface-overlay": rgba(ink, dark ? 0.04 : 0.03),
    "--surface-overlay-hover": rgba(ink, dark ? 0.07 : 0.05),
    "--surface-overlay-strong": rgba(ink, dark ? 0.13 : 0.1),
    "--scrim": dark ? "rgba(0, 0, 0, 0.4)" : "rgba(0, 0, 0, 0.2)",
    "--shadow-sm": "0 1px 2px rgba(0, 0, 0, 0.15)",
    "--shadow-md": "0 6px 8px rgba(0, 0, 0, 0.15)",
    "--shadow-lg": "0 20px 18px rgba(0, 0, 0, 0.24)",
    "--inset-hi": dark ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.12)" : "inset 0 0 0 0 transparent",
  };
}

/** macOS 27 values for the derived roles, from the Apple Design Resources
 *  kit. Separators are 8% label ink (the form row rule), the unemphasized
 *  selection of a sidebar is 8% (12%) ink, and elevation is a tight contact
 *  shadow under one wide, soft ambient shadow, the way Liquid Glass floats:
 *  controls, then menus and popovers, then alerts and sheets. Glass surfaces
 *  carry a light top edge in both appearances. */
function liquidGlassCssVars(spec: ThemeSpec): Record<string, string> {
  const t = spec.tokens;
  const dark = spec.appearance === "dark";
  const ink = dark ? "#ffffff" : "#000000";
  const shade = (light: number, deep: number) => `rgba(0, 0, 0, ${dark ? deep : light})`;
  return {
    "--hair": rgba(ink, 0.08),
    "--hair-strong": rgba(ink, dark ? 0.14 : 0.13),
    "--hair-solid": blend(ink, blend(t.elevated, t.panel, 0.88), 0.08),
    "--surface-overlay": rgba(ink, dark ? 0.04 : 0.03),
    "--surface-overlay-hover": rgba(ink, dark ? 0.07 : 0.05),
    "--surface-overlay-strong": rgba(ink, dark ? 0.12 : 0.08),
    "--scrim": dark ? "rgba(0, 0, 0, 0.42)" : "rgba(0, 0, 0, 0.18)",
    "--shadow-sm": `0 1px 2px ${shade(0.06, 0.3)}, 0 1px 6px ${shade(0.05, 0.2)}`,
    "--shadow-md": `0 2px 6px ${shade(0.06, 0.3)}, 0 10px 30px ${shade(0.12, 0.45)}`,
    "--shadow-lg": `0 4px 12px ${shade(0.08, 0.35)}, 0 28px 70px ${shade(0.2, 0.55)}`,
    "--inset-hi": dark ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.16)" : "inset 0 0.5px 0 rgba(255, 255, 255, 0.9)",
  };
}

// ---- custom theme store (localStorage polyth.customThemes) --------------------

export const CUSTOM_THEMES_KEY = "polyth.customThemes";
const MAX_CUSTOM_THEMES = 20;

export function parseCustomThemes(raw: string | null): ThemeSpec[] {
  try {
    const list = JSON.parse(raw ?? "") as unknown;
    if (!Array.isArray(list)) return [];
    const out: ThemeSpec[] = [];
    for (const entry of list) {
      const res = validateTheme(entry);
      if (res.ok && !out.some((t) => t.id === res.theme.id)) out.push(res.theme);
      if (out.length >= MAX_CUSTOM_THEMES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function loadCustomThemes(): ThemeSpec[] {
  try { return parseCustomThemes(localStorage.getItem(CUSTOM_THEMES_KEY)); } catch { return []; }
}

export function replaceCustomThemes(value: unknown): void {
  persistCustomThemes(parseCustomThemes(JSON.stringify(value)));
}

export function subscribeCustomThemes(listener: () => void): () => void {
  customThemeListeners.add(listener);
  return () => { customThemeListeners.delete(listener); };
}

const customThemeListeners = new Set<() => void>();

function persistCustomThemes(themes: ThemeSpec[]): void {
  try { localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(themes)); } catch { /* private mode */ }
  for (const listener of [...customThemeListeners]) listener();
}

/** Add or replace (by id); returns the new list. */
export function addCustomTheme(theme: ThemeSpec): ThemeSpec[] {
  const next = [...loadCustomThemes().filter((t) => t.id !== theme.id), theme].slice(-MAX_CUSTOM_THEMES);
  persistCustomThemes(next);
  return next;
}

export function removeCustomTheme(id: string): ThemeSpec[] {
  const next = loadCustomThemes().filter((t) => t.id !== id);
  persistCustomThemes(next);
  return next;
}

// ---- resolution + apply --------------------------------------------------------

/** The style and accent settings drawn over a colour scheme. */
export interface ThemeLook {
  /** Default `auto`: the style the palette was authored for. */
  style?: ThemeStyleChoice;
  /** A source colour (#rrggbb); empty keeps the scheme's own accent. */
  accent?: string;
}

/** The palette a persisted id names. Unknown ids (for example a deleted
 *  custom theme) fall back to the base theme. */
export function findPalette(paletteId: string, custom: ThemeSpec[] = []): ThemeSpec {
  return PRESET_THEMES.find((preset) => preset.id === paletteId)
    ?? custom.find((theme) => theme.id === paletteId)
    ?? DEFAULT_THEME;
}

/** Map a persisted palette, appearance mode, style and accent to one concrete
 * theme. Style, colours and accent are independent: any palette can be drawn
 * in any style, and the accent recolours whichever palette is chosen. */
export function resolveTheme(
  paletteId: string,
  appearanceMode: AppearanceMode,
  opts: { systemDark?: boolean; custom?: ThemeSpec[] } & ThemeLook = {},
): ThemeSpec {
  const palette = findPalette(paletteId, opts.custom);
  const appearance = appearanceMode === "system"
    ? (opts.systemDark !== false ? "dark" : "light")
    : appearanceMode;
  const styled = withThemeStyle(adaptThemeAppearance(palette, appearance), opts.style);
  return opts.accent ? withAccent(styled, opts.accent) : styled;
}

/** Apply a concrete theme to <html>: CSS variables, the .light class for
 *  legacy light-only rules, color-scheme, and a "polyth:theme" event so
 *  canvas-style consumers (Mermaid) can re-render. */
export function applyTheme(spec: ThemeSpec): void {
  if (typeof document === "undefined") return;
  const html = document.documentElement;
  for (const [name, value] of Object.entries(themeCssVars(spec))) html.style.setProperty(name, value);
  html.classList.toggle("light", spec.appearance === "light");
  html.dataset.theme = spec.id;
  html.dataset.appearance = spec.appearance;
  if (spec.style) html.dataset.themeStyle = spec.style;
  else delete html.dataset.themeStyle;
  html.style.colorScheme = spec.appearance;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
    ?.setAttribute("content", spec.tokens.bg);
  document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')
    // Keep standalone iOS web apps edge-to-edge in both light and dark
    // appearances. "default" makes WebKit reserve an opaque status-bar band,
    // which cuts the selected workspace background off at the safe-area edge.
    ?.setAttribute("content", "black-translucent");
  window.dispatchEvent(new Event("polyth:theme"));
}

let appliedSetting: { paletteId: string; appearanceMode: AppearanceMode; look: ThemeLook } | null = null;
let systemWatch: MediaQueryList | null = null;
let customWatch = false;

/** Apply persisted palette + mode + style + accent; System follows OS changes
 *  live, and a custom theme that arrives later (account sync) replaces the
 *  fallback. */
export function applyThemeSetting(paletteId: string, appearanceMode: AppearanceMode, look: ThemeLook = {}): void {
  if (typeof document === "undefined") return;
  appliedSetting = { paletteId, appearanceMode, look };
  if (!customWatch) {
    customWatch = true;
    subscribeCustomThemes(reapplyTheme);
  }
  if (systemWatch === null && typeof matchMedia === "function") {
    systemWatch = matchMedia("(prefers-color-scheme: dark)");
    systemWatch.addEventListener?.("change", () => {
      if (appliedSetting?.appearanceMode === "system") reapplyTheme();
    });
  }
  applyTheme(resolveTheme(paletteId, appearanceMode, {
    systemDark: systemWatch?.matches ?? true,
    custom: loadCustomThemes(),
    ...look,
  }));
}

/** Re-apply whatever setting is active (used to end a hover preview). */
export function reapplyTheme(): void {
  if (appliedSetting !== null) applyThemeSetting(appliedSetting.paletteId, appliedSetting.appearanceMode, appliedSetting.look);
}
