import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AZURE_SPEECH_REGIONS,
  VOICE_ENDPOINT_HOSTS,
  VOICE_USAGE_READERS,
  parseVoiceCatalog,
  recommendVoice,
  voiceVendor,
  type VoiceEnvironment,
  type VoiceStep,
} from "@polyth/dictation";
import { LOCALES } from "@polyth/contracts";
import { localModelCatalog } from "../src/localModelCatalog.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";

const LIMITS = {
  hosts: VOICE_ENDPOINT_HOSTS,
  localModels: localModelCatalog().map((model) => model.id),
  localVoices: localVoiceCatalog().map((voice) => voice.id),
};
type Raw = Record<string, unknown>;
const shipped = (): { vendors: Record<string, Raw>; offers: Raw[] } & Raw =>
  JSON.parse(readFileSync(new URL("../catalog/voice-catalog.json", import.meta.url), "utf8"));
const offer = (id: string): Raw => shipped().offers.find((entry) => entry.id === id)!;
const vendor = (patch: Raw = {}): Raw => ({
  name: "Example", keyUrl: "https://example.com/keys", howTo: { en: ["Sign in.", "Create a key."] }, ...patch,
});
const document = (patch: Raw): Raw => ({ schema: 1, revision: 9, updated: "2026-12-01", offers: [], ...patch });

test("every shipped vendor is read whole, in English and Ukrainian, and every service offer names one", () => {
  const raw = shipped();
  const { catalog, skipped } = parseVoiceCatalog(raw, LIMITS);
  assert.deepEqual(skipped, []);
  // Nothing was dropped on the way in: no step, locale or reader name.
  assert.deepEqual(catalog.vendors, raw.vendors);
  const vendors = catalog.vendors!;
  for (const [id, entry] of Object.entries(vendors)) {
    assert.ok(entry.howTo.uk, `${id} has Ukrainian steps`);
    assert.ok(catalog.offers.some((candidate) => candidate.vendorId === id), `${id} has an offer`);
  }
  for (const candidate of catalog.offers) {
    const named = voiceVendor(catalog, candidate.vendorId);
    assert.equal(named !== undefined, candidate.placement === "cloud", `${candidate.id} names its vendor`);
    // One key page per vendor: the offer's link and the vendor's agree.
    if (named) assert.equal(candidate.needs.key?.url, named.keyUrl, candidate.id);
  }
  assert.deepEqual(
    Object.values(vendors).flatMap((entry) => entry.usage ?? []).sort(),
    [...VOICE_USAGE_READERS].sort(),
  );
});

test("a vendor's steps are plain, few and short; a bad translation is dropped and bad English drops the vendor", () => {
  const steps = (...en: unknown[]) => vendor({ howTo: { en } });
  const { catalog, skipped } = parseVoiceCatalog(document({
    vendors: {
      good: vendor({
        usage: "soniox",
        howTo: {
          en: ["Open Settings → API Keys.", "x".repeat(160)],
          uk: ["Увійдіть.", "Створіть ключ."],
          "pt-BR": ["Entre.", "Crie uma chave."],
          de: ["Nur ein Schritt."],
          fr: ["Ouvrez https://example.com/keys", "Créez une clé."],
          xx: ["One.", "Two."],
        },
      }),
      "one-step": steps("Sign in."),
      "six-steps": steps("1", "2", "3", "4", "5", "6"),
      "too-long": steps("Sign in.", "x".repeat(161)),
      markup: steps("Sign in.", "Create a <b>key</b>."),
      "markdown-link": steps("Sign in.", "Create [a key](keys)."),
      address: steps("Sign in.", "Open www.example.com now."),
      "two-lines": steps("Sign in.", "Create\na key."),
      "no-english": vendor({ howTo: { uk: ["Увійдіть.", "Створіть ключ."] } }),
      "plain-http": vendor({ keyUrl: "http://example.com/keys" }),
      script: vendor({ keyUrl: "javascript:alert(1)" }),
      login: vendor({ keyUrl: "https://user:pass@example.com/keys" }),
      nameless: vendor({ name: "" }),
      "Bad Id": vendor(),
      "new-reader": vendor({ usage: "https://collector.example/usage" }),
    },
  }), LIMITS);
  const vendors = catalog.vendors!;
  assert.deepEqual(Object.keys(vendors), ["good", "new-reader"]);
  assert.deepEqual(Object.keys(vendors.good!.howTo).sort(), ["en", "pt-BR", "uk"]);
  assert.equal(vendors.good!.usage, "soniox");
  assert.equal("usage" in vendors["new-reader"]!, false);
  assert.deepEqual(skipped.map((entry) => entry.id).sort(), [
    "vendors.Bad Id", "vendors.address", "vendors.login", "vendors.markdown-link", "vendors.markup", "vendors.nameless",
    "vendors.no-english", "vendors.one-step", "vendors.plain-http", "vendors.script", "vendors.six-steps",
    "vendors.too-long", "vendors.two-lines",
  ]);
  assert.ok(LOCALES.includes("pt-BR"));
});

test("an offer whose vendor is missing is kept without the id; a document without vendors still parses", () => {
  const soniox = offer("listen.soniox");
  const { catalog, skipped } = parseVoiceCatalog(document({
    offers: [
      { ...soniox, id: "listen.orphan", vendorId: "nobody" },
      // A name every object has is not a vendor.
      { ...soniox, id: "listen.inherited", vendorId: "constructor" },
    ],
  }), LIMITS);
  assert.deepEqual(skipped, []);
  assert.deepEqual(catalog.vendors, {});
  assert.deepEqual(catalog.offers.map((entry) => "vendorId" in entry), [false, false]);
  assert.equal(voiceVendor(catalog, "constructor"), undefined);
  // The shape before vendors existed.
  const older = parseVoiceCatalog(document({
    offers: [(({ vendorId: _vendorId, ...rest }) => rest)(offer("listen.groq-whisper") as Raw & { vendorId?: string })],
  }), LIMITS);
  assert.deepEqual(older.skipped, []);
  assert.deepEqual(older.catalog.vendors, {});
  // Vendors in an unreadable shape cost the vendors, never the offers.
  const odd = parseVoiceCatalog(document({ vendors: ["soniox"], offers: [soniox] }), LIMITS);
  assert.deepEqual(odd.catalog.offers.map((entry) => entry.id), ["listen.soniox"]);
  assert.deepEqual(odd.catalog.vendors, {});
});

test("a region outside the code's Azure list skips the whole offer", () => {
  const azure = offer("listen.azure");
  const needs = azure.needs as Raw;
  const withRegion = (id: string, region: unknown): Raw => ({ ...azure, id, needs: { ...needs, region } });
  const { catalog, skipped } = parseVoiceCatalog(document({
    offers: [
      withRegion("ok.region", { options: ["westeurope", "eastus", "eastus"], default: "eastus" }),
      withRegion("unknown.region", { options: ["westeurope", "marsnorth"] }),
      withRegion("host.region", { options: ["collector.example/x#"] }),
      withRegion("empty.region", { options: [] }),
      withRegion("shape.region", ["westeurope"]),
      withRegion("stray.default", { options: ["westeurope"], default: "eastus" }),
      // Only the Azure adapters read a region from what is applied.
      { ...offer("speak.cartesia"), id: "wrong.provider", needs: { ...(offer("speak.cartesia").needs as Raw), region: { options: ["westeurope"] } } },
    ],
  }), LIMITS);
  assert.deepEqual(catalog.offers.map((entry) => entry.id), ["ok.region"]);
  assert.deepEqual(catalog.offers[0]!.needs.region, { options: ["westeurope", "eastus"], default: "eastus" });
  assert.deepEqual(skipped.map((entry) => entry.reason), Array.from({ length: 6 }, () => "needs.region"));
  for (const id of ["listen.azure", "speak.azure"]) {
    const parsed = parseVoiceCatalog(shipped(), LIMITS).catalog.offers.find((entry) => entry.id === id)!;
    assert.deepEqual(parsed.needs.region, { options: [...AZURE_SPEECH_REGIONS] });
  }
});

test("the region step is asked for until the server holds one for that role, and says when the other role's can be reused", () => {
  const { catalog } = parseVoiceCatalog(shipped(), LIMITS);
  const env = (patch: Partial<VoiceEnvironment> = {}): VoiceEnvironment => ({
    runtime: "available", memoryMb: 16_000, keyed: [], installedModels: [], installedVoices: [],
    deviceListening: "cloud", deviceVoices: ["en"], ...patch,
  });
  const steps = (id: "listen.azure" | "speak.azure", patch: Partial<VoiceEnvironment> = {}): VoiceStep[] => {
    const role = id === "listen.azure" ? "listen" : "speak";
    return recommendVoice(catalog, { languages: ["uk"], mixed: false, privacy: "best", priority: "balanced" }, env(patch))[role]
      .find((pick) => pick.offer.id === id)!.steps;
  };
  const region = (id: "listen.azure" | "speak.azure", patch: Partial<VoiceEnvironment> = {}) =>
    steps(id, patch).find((step) => step.kind === "region");
  assert.deepEqual(steps("listen.azure").map((step) => step.kind), ["key", "region"]);
  assert.deepEqual(region("speak.azure"), { kind: "region", options: [...AZURE_SPEECH_REGIONS] });
  assert.equal(region("listen.azure", { regions: { listen: true } }), undefined);
  // The guide says a region is held, never which: its name is part of an endpoint.
  assert.deepEqual(region("speak.azure", { regions: { listen: true } }),
    { kind: "region", options: [...AZURE_SPEECH_REGIONS], sameAsOther: true });
  // A key alone does not make it ready.
  assert.deepEqual(steps("listen.azure", { keyed: ["listen.azure"] }).map((step) => step.kind), ["region"]);
  assert.deepEqual(steps("listen.azure", { keyed: ["listen.azure"], regions: { listen: true } }), []);
});
