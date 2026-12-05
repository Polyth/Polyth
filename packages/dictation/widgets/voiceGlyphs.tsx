// The head of one engine line: its name, which opens a detail card on hover,
// focus or tap, and a row of quiet glyphs for what a person decides by. The
// glyphs are one tab stop (arrows move between them); each says its few words
// on hover or focus. On touch the card opens as a sheet.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { VoiceOffer, VoiceStep, VoiceUsageView } from "../src/browser.ts";
import { loadVoiceUsage } from "./voiceGuideClient.ts";
import { offerCard, offerGlyphs, usageText, type Glyph, type GlyphMark, type OfferCard } from "./voiceDetails.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  ClockIcon, CloudIcon, DownloadIcon, GlobeIcon, Icon, KeyIcon, LanguageIcon, MonitorIcon, ShieldAlertIcon,
  ShieldEmptyIcon, ShieldIcon, Sheet, SmartphoneIcon, TagIcon, Tooltip, ZapIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import type { LucideIcon } from "../../../apps/web/src/components/ui/icons.ts";

const MARK_ICON: Record<GlyphMark, LucideIcon> = {
  device: SmartphoneIcon,
  computer: MonitorIcon,
  cloud: CloudIcon,
  cost: TagIcon,
  private: ShieldIcon,
  exposed: ShieldAlertIcon,
  unknown: ShieldEmptyIcon,
  live: ZapIcon,
  turns: ClockIcon,
  languages: LanguageIcon,
  key: KeyIcon,
  region: GlobeIcon,
  download: DownloadIcon,
};

// What is left of an allowance, asked once per vendor while a page is open.
// The server caches the vendor's answer for ten minutes as well.
const USAGE_TTL_MS = 5 * 60_000;
const usageCache = new Map<string, { at: number; value: Promise<VoiceUsageView | null> }>();

/** Test seam: forget what was read. */
export function clearVoiceUsageCache(): void {
  usageCache.clear();
}

function readUsage(vendor: string): Promise<VoiceUsageView | null> {
  const cached = usageCache.get(vendor);
  if (cached && Date.now() - cached.at < USAGE_TTL_MS) return cached.value;
  const value = loadVoiceUsage(vendor).catch(() => null);
  usageCache.set(vendor, { at: Date.now(), value });
  return value;
}

/** Null until known, and for every answer without numbers. `enabled` is
 *  false where the vendor has no reader or this device may not configure. */
export function useVoiceUsage(vendor: string | undefined, enabled: boolean): VoiceUsageView | null {
  const [usage, setUsage] = useState<VoiceUsageView | null>(null);
  useEffect(() => {
    if (!vendor || !enabled) { setUsage(null); return; }
    let live = true;
    void readUsage(vendor).then((value) => { if (live) setUsage(value); });
    return () => { live = false; };
  }, [vendor, enabled]);
  return usage;
}

const glyphName = (glyph: Glyph): string =>
  !glyph.word || glyph.label.startsWith(glyph.word) ? glyph.label : `${glyph.word}: ${glyph.label}`;

function GlyphRow({ glyphs, name, onOpen }: {
  glyphs: readonly Glyph[];
  /** The engine's name, for the row's accessible name. */
  name: string;
  /** A press on a glyph opens the detail card. */
  onOpen?: (touch: boolean) => void;
}) {
  const [active, setActive] = useState(0);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const touch = useRef(false);
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    const to = event.key === "Home" ? 0 : event.key === "End" ? glyphs.length - 1
      : step ? (index + step + glyphs.length) % glyphs.length : -1;
    if (to < 0) return;
    event.preventDefault();
    setActive(to);
    refs.current[to]?.focus();
  };
  return (
    <div className="vp-glyphs" role="toolbar" aria-label={tr("voicepage.glyph.group", { name })}>
      {glyphs.map((glyph, index) => (
        <Tooltip key={glyph.id} content={glyph.label} delayMs={250}>
          <button
            ref={(element) => { refs.current[index] = element; }}
            type="button"
            className="vp-glyph"
            data-glyph={glyph.id}
            data-mark={glyph.mark}
            aria-label={glyphName(glyph)}
            tabIndex={index === active ? 0 : -1}
            onFocus={() => setActive(index)}
            onKeyDown={(event) => move(event, index)}
            onPointerDown={(event) => { touch.current = event.pointerType === "touch"; }}
            onClick={() => onOpen?.(touch.current)}
          >
            <Icon icon={MARK_ICON[glyph.mark]} size="sm" />
            {glyph.word && <span className="vp-glyph-word">{glyph.word}</span>}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** The card's body, the same in the hover card and the sheet. */
function OfferCardBody({ card, usage }: { card: OfferCard; usage: string | null }) {
  return (
    <div className="vp-card-body">
      <ul className="vp-card-facts">
        {card.facts.map((fact) => <li key={fact}>{fact}</li>)}
      </ul>
      <dl className="vp-card-list">
        <dt>{tr("voicepage.card.cost")}</dt>
        <dd>
          <span>{card.cost}</span>
          {card.costNote && <span className="vp-card-meta">{card.costNote}</span>}
          {usage && <span className="vp-card-usage" data-voice-usage="">{usage}</span>}
        </dd>
        <dt>{tr("voicepage.card.privacy")}</dt>
        <dd>
          {card.privacy ? (
            <>
              <span>{tr("voicepage.card.keeps", { value: card.privacy.keeps })}</span>
              <span>{tr("voicepage.card.trains", { value: card.privacy.trains })}</span>
            </>
          ) : <span>{card.stays}</span>}
        </dd>
        <dt>{tr("voicepage.card.languages")}</dt>
        <dd>
          {card.mine.map((language) => (
            <span key={language.code} data-fit={language.fit}>
              {tr("voicepage.card.languageFit", { language: language.name, fit: language.word })}
            </span>
          ))}
          {card.others && <span className="vp-card-meta">{tr(card.mine.length > 0 ? "voicepage.card.alsoReads" : "voicepage.card.reads", { names: card.others })}</span>}
          {card.except && <span className="vp-card-meta">{tr("voicepage.card.except", { names: card.except })}</span>}
          {card.detects && <span className="vp-card-meta">{tr("voicepage.card.detects")}</span>}
        </dd>
        {card.needs.length > 0 && (
          <>
            <dt>{tr("voicepage.card.needs")}</dt>
            <dd>{card.needs.map((need) => <span key={need}>{need}</span>)}</dd>
          </>
        )}
      </dl>
      <p className="vp-card-meta vp-card-sources">
        {tr("voicepage.card.checked", { date: card.checked })}
        {card.sources.map((source) => (
          <a key={source.url} className="vp-card-source" href={source.url} target="_blank" rel="noopener noreferrer">{source.host}</a>
        ))}
      </p>
    </div>
  );
}

const HOVER_OPEN_MS = 350;
const HOVER_CLOSE_MS = 200;

/** Keyboard focus opens the card; a mouse press is handled by the click. */
function focusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

const finePointer = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
  && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

/** The name of a choice with its glyph row. Hovering or focusing the name
 *  opens the detail card; a tap on touch opens it as a sheet. `facts` is the
 *  whole line in words, kept as the description of the line's action. */
export function OfferHead({ offer, steps, mine, deviceListening, usageVendor, facts, factsId, title, glyphRow = true }: {
  offer: VoiceOffer;
  steps?: readonly VoiceStep[];
  mine?: readonly string[];
  deviceListening?: "device" | "cloud" | "none";
  /** The vendor whose allowance the card may show: set only where it has a
   *  reader and this device may configure. Read when the card opens. */
  usageVendor?: string;
  facts?: string;
  factsId?: string;
  title?: ReactNode;
  /** Draw the quiet glyph row under the name (the card is the same either way). */
  glyphRow?: boolean;
}) {
  const [open, setOpen] = useState<"card" | "sheet" | null>(null);
  const wrap = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touch = useRef(false);
  /** Opened by a click or a key: leaving with the mouse keeps it. */
  const pinned = useRef(false);
  const cardId = useId();
  const options = {
    ...(steps ? { steps } : {}),
    ...(mine ? { mine } : {}),
    ...(deviceListening ? { deviceListening } : {}),
  };
  const glyphs = offerGlyphs(offer, options);
  const usageLine = usageText(useVoiceUsage(usageVendor, open !== null));

  const later = (next: "card" | null, ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; setOpen((current) => current === "sheet" ? current : next); }, ms);
  };
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);

  const show = (asTouch: boolean) => { cancel(); pinned.current = true; setOpen(asTouch || !finePointer() ? "sheet" : "card"); };
  const close = (focusBack: boolean) => {
    cancel();
    pinned.current = false;
    setOpen(null);
    if (focusBack) trigger.current?.focus();
  };

  const card = open ? offerCard(offer, options) : null;
  return (
    <div
      ref={wrap}
      className="vp-offer"
      onMouseLeave={() => { if (open === "card" && !pinned.current) later(null, HOVER_CLOSE_MS); else if (open === null) cancel(); }}
      onMouseEnter={() => { if (open === "card") cancel(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open === "card") { event.stopPropagation(); close(true); }
      }}
      onBlur={(event) => {
        if (open === "card" && !wrap.current?.contains(event.relatedTarget as Node | null)) close(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="vp-role-pick vp-offer-name"
        aria-expanded={open !== null}
        aria-controls={open === "card" ? cardId : undefined}
        aria-label={tr("voicepage.card.open", { name: offer.label })}
        onMouseEnter={() => { if (finePointer() && open === null) later("card", HOVER_OPEN_MS); }}
        onMouseLeave={() => { if (open === null) cancel(); }}
        onFocus={(event) => {
          if (focusVisible(event.currentTarget) && open === null) { pinned.current = true; setOpen("card"); }
        }}
        onPointerDown={(event) => { touch.current = event.pointerType === "touch"; }}
        onClick={() => {
          if (open === "card" && !touch.current && pinned.current) close(false);
          else show(touch.current);
        }}
      >
        {title ?? offer.label}
      </button>
      {glyphRow && <GlyphRow glyphs={glyphs} name={offer.label} onOpen={show} />}
      {facts && <span id={factsId} hidden>{facts}</span>}
      {open === "card" && card && (
        <div className="vp-card" id={cardId} role="group" aria-label={offer.label} data-voice-card={offer.id}>
          <p className="vp-card-title">{card.title}<span className="vp-card-meta"> · {card.vendor}</span></p>
          <OfferCardBody card={card} usage={usageLine} />
        </div>
      )}
      {open === "sheet" && card && (
        <Sheet title={offer.label} onClose={() => close(true)} restoreFocusRef={trigger} className="pkg-dictation vp-card-sheet">
          <div data-voice-card={offer.id}>
            <OfferCardBody card={card} usage={usageLine} />
          </div>
        </Sheet>
      )}
    </div>
  );
}
