// A visit: one place at one time. The hour is drawn as the clock there shows
// it and is never moved. The address leaves only when the person presses the
// way there, and the number only when they call.
import { useEffect, useState } from "react";
import type { JsonObject } from "@polyth/contracts";
import { getLocale, tr } from "../../../../apps/web/src/i18n/index.ts";
import { primaryPointerIsFine } from "../../../../apps/web/src/responsiveShell.ts";
import { copyText } from "../../../../apps/web/src/utils.ts";
import { Checkbox, CheckIcon, CopyIcon, ExternalLinkIcon, Icon, MapPinIcon, PhoneIcon, type LucideIcon } from "../../../../apps/web/src/components/ui/index.ts";
import { civilDate } from "../../src/days.ts";
import { phoneNumber, visitAt, webLink } from "../../src/resultKinds.ts";
import { together } from "../../src/together.ts";
import { useStandingOptional } from "../context.ts";
import { StandingAct } from "../pieces.tsx";
import { keepTicks, ticksOf } from "./ticks.ts";
import type { ResultViewProps } from "./views.tsx";

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const things = (value: unknown): Array<{ id: string; name: string }> => (Array.isArray(value) ? value as Array<{ id: string; name: string }> : []);

/** The way there, as a search on a map: the address is one value of it, whatever it holds. */
export const mapLink = (address: string): string => `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: address })}`;
export const telLink = (phone: string): string | null => {
  const number = phoneNumber(phone);
  return number && `tel:${number}`;
};

/** 45 -> "45 хвилин", 90 -> "1 година 30 хвилин". */
export function lengthOf(minutes: number): string {
  const unit = (count: number, name: "hour" | "minute"): string => new Intl.NumberFormat(getLocale(), { style: "unit", unit: name, unitDisplay: "long" }).format(count);
  const hours = Math.floor(minutes / 60);
  return [hours ? unit(hours, "hour") : "", minutes % 60 ? unit(minutes % 60, "minute") : ""].filter(Boolean).join(" ");
}

/** For the eye only: a number is not parted from its unit. */
export const joined = (text: string): string => text.replace(/(\d) /g, "$1\u00a0");

/** Civil parts of its moment, formatted in UTC so that no zone can move them. */
function whenOfVisit(value: JsonObject): { day: string; date: Date; time?: string; say(options: Intl.DateTimeFormatOptions): string; month: string } | null {
  const at = visitAt(value.at);
  if (!at) return null;
  const date = civilDate(at.day);
  const say = (options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(getLocale(), { ...options, timeZone: "UTC" }).format(date);
  const month = new Intl.DateTimeFormat(getLocale(), { day: "numeric", month: "long", timeZone: "UTC" }).formatToParts(date).find(({ type }) => type === "month")?.value ?? "";
  const time = at.time && new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(`${at.day}T${at.time}:00Z`));
  return { day: at.day, date, say, month, ...(time ? { time } : {}) };
}

/** "Кабінет «Рух», чт 24 грудня, 11:00", with the address when it is asked for. */
export function visitWords(value: JsonObject, address = false): string {
  const when = whenOfVisit(value);
  const year = when && when.day.slice(0, 4) !== String(new Date().getFullYear()) ? { year: "numeric" as const } : {};
  return [str(value.title), when && `${when.say({ weekday: "short" })} ${when.say({ day: "numeric", month: "long", ...year })}`, when?.time, address && str(value.address)].filter(Boolean).join(", ");
}

/** The same zone may have two names. */
const zoneOf = (timeZone: string): string => { try { return new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone; } catch { return timeZone; } };
const cityOf = (timeZone: string): string => timeZone.split("/").at(-1)!.replace(/_/g, " ");

const Way = ({ href, icon, children }: { href: string; icon: LucideIcon; children: string }) => (
  <a className="standing-act" href={href} {...(href.startsWith("tel:") ? {} : { target: "_blank", rel: "noopener noreferrer", referrerPolicy: "no-referrer" as const })}><Icon icon={icon} size="sm" /><span>{children}</span></a>
);

/** A phone calls; a desktop has nothing to call with and takes the number along. */
function Call({ phone }: { phone: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const link = telLink(phone);
  if (!link) return null;
  if (!primaryPointerIsFine()) return <Way href={link} icon={PhoneIcon}>{tr("standing.visit.call")}</Way>;
  return (
    <StandingAct icon={copied ? CheckIcon : CopyIcon} onClick={() => { void copyText(link.slice(4)).then((done) => setCopied(done)); }}>
      <span aria-live="polite">{tr(copied ? "standing.visit.copied" : "standing.visit.copyPhone")}</span>
    </StandingAct>
  );
}

function Bring({ matter, items, over }: { matter: string; items: ReadonlyArray<{ id: string; name: string }>; over: boolean }) {
  // By its name: a new version may number the same things anew.
  const [ticks, setTicks] = useState(() => ticksOf(matter));
  const tick = (name: string, on: boolean): void => {
    const next = new Set(ticks);
    if (on) next.add(name); else next.delete(name);
    setTicks(next);
    keepTicks(matter, next);
  };
  return (
    <div className="matter-bring" role="group" aria-label={tr("standing.visit.bring")}>
      <p className="matter-card-part">{tr("standing.visit.bring")}</p>
      <ul>{items.map(({ id, name }) => (
        <li key={id}>{over ? <span dir="auto">{name}</span> : <Checkbox checked={ticks.has(name)} onChange={(on) => tick(name, on)} label={<span dir="auto">{name}</span>} />}</li>
      ))}</ul>
    </div>
  );
}

export function VisitView({ matter, value, state }: ResultViewProps) {
  const here = useStandingOptional()?.stream.getState();
  const when = whenOfVisit(value);
  const [address, price, phone, timeZone, title] = [str(value.address), str(value.price), str(value.phone), str(value.timeZone), str(value.title)];
  const url = webLink(value.url);
  const far = timeZone && zoneOf(timeZone) !== zoneOf(here?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone) ? cityOf(timeZone) : null;
  const over = state === "closed" || state === "done" || state === "nothing";
  const bring = things(value.bring);
  const facts = [[tr("standing.visit.address"), address], [tr("standing.visit.price"), together(price)], [tr("standing.visit.phone"), phone]].filter(([, fact]) => fact);
  const today = here?.today ?? new Date().toISOString().slice(0, 10);
  const year = when && when.day.slice(0, 4) !== today.slice(0, 4) ? when.day.slice(0, 4) : null;
  return (
    <>
      <div className="matter-card matter-visit" data-free={!value.booked || undefined}>
        <div className="matter-visit-when">
          {when && <time dateTime={str(value.at)} aria-hidden="true"><b>{when.date.getUTCDate()}</b><span>{when.month}</span>{year && <span>{year}</span>}</time>}
          <div>
            <h3 className="matter-card-title" dir="auto">{title}</h3>
            {when && (
              <p>
                <span className="sr-only">{when.say({ day: "numeric", month: "long", ...(year ? { year: "numeric" } : {}) })}, </span>
                <span className="matter-visit-day">{when.say({ weekday: "long" })}</span>
                {when.time && <>, <bdi>{when.time}</bdi></>}{typeof value.minutes === "number" && <>, <span>{joined(lengthOf(value.minutes))}</span></>}
              </p>
            )}
            {far && <p className="matter-visit-quiet">{tr("standing.visit.zone", { city: far })}</p>}
            {!value.booked && !over && <p className="matter-visit-quiet">{tr(when?.time ? "standing.visit.free" : "standing.visit.freeDay")}</p>}
          </div>
        </div>
        {facts.length > 0 && <dl className="matter-facts">{facts.map(([name, fact]) => <div key={name}><dt>{name}</dt><dd dir="auto">{name === tr("standing.visit.phone") ? <bdi dir="ltr">{fact}</bdi> : fact}</dd></div>)}</dl>}
        {(address || phone || url) && (
          <div className="matter-visit-ways">
            {address && <Way href={mapLink(address)} icon={MapPinIcon}>{tr("standing.visit.route")}</Way>}
            {phone && <Call phone={phone} />}
            {url && <Way href={url} icon={ExternalLinkIcon}>{tr("standing.visit.site")}</Way>}
          </div>
        )}
      </div>
      {bring.length > 0 && <Bring matter={matter} items={bring} over={over} />}
    </>
  );
}
