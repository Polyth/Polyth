// What a service needs before it can work, asked in one place: the vendor's
// short steps, the page where its key is made, the write-only key field and,
// for a service that runs in a region (Azure), the region.

import { useId, useState } from "react";
import type { VoiceOffer, VoiceVendor } from "../src/browser.ts";
import { hostOf, howToSteps, type RegionStep } from "./voiceDetails.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, ExternalLinkIcon, Icon, Select, TextInput } from "../../../apps/web/src/components/ui/index.ts";

/** The vendor's numbered steps and the link to its key page. Nothing when
 *  the list names no steps for the vendor and no link is known. */
export function HowTo({ vendor, url, id }: { vendor: VoiceVendor | undefined; url: string | undefined; id?: string }) {
  const steps = howToSteps(vendor);
  const href = url ?? vendor?.keyUrl;
  if (steps.length === 0 && !href) return null;
  return (
    <div className="vp-howto" {...(id ? { id } : {})}>
      {steps.length > 0 && (
        <ol className="vp-howto-steps" aria-label={tr("voicepage.howto.label", { service: vendor?.name ?? "" })}>
          {steps.map((step, index) => <li key={index}>{step}</li>)}
        </ol>
      )}
      {href && (
        <a className="vp-link vp-howto-link" href={href} target="_blank" rel="noopener noreferrer">
          <span>{tr("voicepage.howto.open", { host: hostOf(href) })}</span>
          <Icon icon={ExternalLinkIcon} size="sm" />
        </a>
      )}
    </div>
  );
}

/** A select of the step's regions; "Same as Listening" (or Voice) first and
 *  chosen when the server already holds one for the other role, which an
 *  empty value reuses. */
export function RegionField({ step, role, value, onChange }: {
  step: RegionStep;
  role: VoiceOffer["role"];
  value: string;
  onChange: (value: string) => void;
}) {
  const label = tr("voicepage.region.label");
  const same = tr(role === "listen" ? "voicepage.region.sameAsVoice" : "voicepage.region.sameAsListening");
  const options = [
    ...(step.sameAsOther ? [{ value: "", label: same }] : []),
    ...step.options.map((region) => ({ value: region, label: region })),
  ];
  const current = options.find((option) => option.value === value);
  return (
    <div className="vp-region">
      <span className="vp-meta">{label}</span>
      <Select
        value={value}
        label={current?.label ?? tr("voicepage.region.choose")}
        ariaLabel={label}
        searchable={step.options.length > 8}
        options={options}
        onChange={onChange}
      />
    </div>
  );
}

export const initialRegion = (step: RegionStep | undefined): string =>
  !step || step.sameAsOther ? "" : step.default ?? "";

/** The one-time key and, where the service needs it, the region. The key goes
 *  to the server once and is never read back; a held key is not asked again. */
export function ServiceForm({ offer, vendor, askKey, region, busy, error, onSave, onSkip }: {
  offer: VoiceOffer;
  vendor: VoiceVendor | undefined;
  askKey: boolean;
  region?: RegionStep | undefined;
  busy: boolean;
  error?: string;
  onSave: (input: { key?: string; region?: string }) => void;
  onSkip: () => void;
}) {
  const id = useId();
  const [key, setKey] = useState("");
  const [place, setPlace] = useState(() => initialRegion(region));
  const service = vendor?.name ?? offer.vendor;
  const regionReady = !region || place !== "" || region.sameAsOther === true;
  const ready = (!askKey || key.trim() !== "") && regionReady;
  const save = () => {
    if (!ready || busy) return;
    onSave({ ...(askKey ? { key: key.trim() } : {}), ...(region && place ? { region: place } : {}) });
  };
  return (
    <form className="vp-key" data-voice-service={offer.id} onSubmit={(event) => { event.preventDefault(); save(); }}>
      {askKey && <HowTo vendor={vendor} url={offer.needs.key?.url} />}
      {!askKey && region && <p className="vp-meta">{tr("voicepage.region.only", { service })}</p>}
      {region && <RegionField step={region} role={offer.role} value={place} onChange={setPlace} />}
      {askKey && (
        <>
          <p className="vp-meta" id={`${id}-hint`}>{tr("voicepage.key.hint", { service })}</p>
          <TextInput
            type="password"
            className="vp-key-input"
            autoComplete="off"
            spellCheck={false}
            aria-label={tr("voicepage.key.label", { service })}
            aria-describedby={`${id}-hint`}
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </>
      )}
      {error && <p className="vp-role-error" role="alert">{error}</p>}
      <div className="vp-actions">
        <Button type="submit" variant="primary" size="sm" busy={busy} disabled={!ready}>
          {tr(askKey ? "voicepage.key.save" : "voicepage.region.save")}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onSkip}>{tr("voicepage.key.skip")}</Button>
      </div>
    </form>
  );
}
