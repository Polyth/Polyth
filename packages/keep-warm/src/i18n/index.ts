import type { LocaleBundle } from "@polyth/contracts";
import { en, type KeepWarmMessageKey, type KeepWarmMessages } from "./en.ts";
import { uk } from "./uk.ts";
import { de } from "./de.ts";
import { fr } from "./fr.ts";
import { pl } from "./pl.ts";
import { ptBR } from "./pt-BR.ts";
import { it } from "./it.ts";
import { es } from "./es.ts";
import { zhCN } from "./zh-CN.ts";
import { bg } from "./bg.ts";
import { ar } from "./ar.ts";
import { pt } from "./pt.ts";

export type { KeepWarmMessageKey, KeepWarmMessages };

export const keepWarmLocales: LocaleBundle<KeepWarmMessageKey> = {
  en: en,
  uk: uk,
  de: de,
  fr: fr,
  pl: pl,
  "pt-BR": ptBR,
  it: it,
  es: es,
  "zh-CN": zhCN,
  bg: bg,
  ar: ar,
  pt: pt,
};
