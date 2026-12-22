// What the coach knows, put in the order a person looks for it, and as a note for a doctor.
import { dayOf } from "@polyth/standing-chat";
import type { CoachAboutDto, CoachAboutFactDto, CoachAboutTopic } from "./aboutApi.ts";
import { currentLocale, t } from "./strings.ts";

/** What bounds the plan most comes first; the rest as a person tells it. */
export const ABOUT_ORDER: readonly CoachAboutTopic[] = [
  "limits", "injuries", "conditions", "medicines", "allergies", "sleep", "energy", "food", "mind", "routine", "experience", "resources",
];

export interface AboutParts {
  /** Every fact that bounds the plan, and what is respected while it waits for an answer. */
  kept: CoachAboutFactDto[];
  topics: Array<{ topic: CoachAboutTopic; facts: CoachAboutFactDto[] }>;
  past: CoachAboutFactDto[];
  /** Not talked about yet. */
  untold: CoachAboutTopic[];
  /** Closed by the person. */
  closed: Array<{ topic: CoachAboutTopic; state: "nothing" | "never" }>;
}

export function aboutParts(about: CoachAboutDto): AboutParts {
  const parts: AboutParts = { kept: [], topics: [], past: [], untold: [], closed: [] };
  for (const topic of ABOUT_ORDER) {
    const own = about.topics.find((item) => item.topic === topic);
    if (!own) continue;
    const asked = own.facts.filter(({ state }) => state === "asked");
    const facts = [...asked, ...own.facts.filter(({ state }) => state === "now")];
    if (own.guard) parts.kept.push(...facts);
    else if (facts.length) parts.topics.push({ topic, facts });
    parts.past.push(...own.facts.filter(({ state }) => state === "past"));
    if (own.state === "nothing" || own.state === "never") parts.closed.push({ topic, state: own.state });
    else if (!own.facts.length) parts.untold.push(topic);
  }
  return parts;
}

const bare = (text: string): string => text.trim().replace(/[.;,…]+$/, "");
/** "Праве коліно болить при стрибках, давно": since when only if it was told. */
export const factWords = ({ text, since }: Pick<CoachAboutFactDto, "text" | "since">): string => (since?.trim() ? `${bare(text)}, ${since.trim()}` : text.trim());

/** Only what was said has a message to go back to; what was written here by hand has none. */
export const wasSaid = ({ source, sessionId }: Pick<CoachAboutFactDto, "source" | "sessionId">): boolean => source === "talk" || (source === "start" && !!sessionId);

/** What a doctor reads first stands first. Equipment and free evenings are left out. */
const DOCTOR_ORDER: readonly CoachAboutTopic[] = ["allergies", "medicines", "conditions", "injuries", "limits", "mind", "sleep", "energy", "food"];

export interface DoctorLabels {
  say(key: string, values?: Record<string, string>): string;
  /** A whole date: in a note that is read later, "yesterday" would be wrong. */
  date(day: string): string;
  timeZone: string;
}

export function doctorLabels(timeZone: string): DoctorLabels {
  const dates = new Intl.DateTimeFormat(currentLocale(), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return { say: (key, values) => t(key as Parameters<typeof t>[0], values), date: (day) => dates.format(new Date(`${day}T00:00:00Z`)), timeZone };
}

/**
 * Plain text to show or send to a doctor: only what the person said, with the
 * days it was noted. What the coach does because of it is the coach's own, so
 * it stays out. Empty when there is nothing to tell.
 */
export function doctorNote(about: CoachAboutDto, { name, today, labels }: { name?: string; today: string; labels: DoctorLabels }): string {
  const { say, date, timeZone } = labels;
  const line = (fact: CoachAboutFactDto): string => {
    const noted = say("coach.about.doctor.noted", { date: date(dayOf(fact.createdAt, timeZone)) });
    return `- ${bare(factWords(fact))} (${fact.state === "asked" ? `${noted}, ${say("coach.about.doctor.unsure")}` : noted})`;
  };
  const blocks: string[] = [];
  const past: string[] = [];
  for (const topic of DOCTOR_ORDER) {
    const own = about.topics.find((item) => item.topic === topic);
    if (!own) continue;
    const title = say(`coach.about.topic.${topic}`);
    const facts = own.facts.filter(({ state }) => state !== "past").sort((a, b) => a.createdAt - b.createdAt).map(line);
    if (facts.length) blocks.push([title, ...facts].join("\n"));
    else if (own.guard && own.state === "nothing") blocks.push(`${title}\n- ${say("coach.about.doctor.nothing")}`);
    past.push(...own.facts.filter(({ state }) => state === "past").map(line));
  }
  if (past.length) blocks.push([say("coach.about.past"), ...past].join("\n"));
  if (!blocks.length) return "";
  const who = name?.trim();
  const head = `${who ? `${who}, ` : ""}${who ? date(today) : say("coach.about.doctor.head", { date: date(today) })}`;
  return [head, say("coach.about.doctor.own"), ...blocks].join("\n\n");
}
