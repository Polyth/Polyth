import type { LocaleBundle } from "@polyth/contracts";
import { ar } from "./ar.ts";
import { bg } from "./bg.ts";
import { de } from "./de.ts";
import { es } from "./es.ts";
import { fr } from "./fr.ts";
import { it } from "./it.ts";
import { pl } from "./pl.ts";
import { pt } from "./pt.ts";
import { ptBR } from "./pt-BR.ts";
import { uk } from "./uk.ts";
import { zhCN } from "./zh-CN.ts";
import { en, type TeamTasksMessageKey, type TeamTasksMessages } from "./en.ts";

export type { TeamTasksMessageKey, TeamTasksMessages };

export const teamTasksLocales: LocaleBundle<TeamTasksMessageKey> = {
  en,
  ar,
  bg,
  de,
  es,
  fr,
  it,
  pl,
  pt,
  "pt-BR": ptBR,
  uk,
  "zh-CN": zhCN,
};
