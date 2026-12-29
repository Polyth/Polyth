import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const iosApp = fileURLToPath(new URL("../ios/App/", import.meta.url));
const linkWords = fileURLToPath(new URL("../../../packages/tunnel/src/i18n/", import.meta.url));

/** CLDR cardinal forms of every language the watch app speaks. */
const FORMS: Record<string, string[]> = {
  en: ["one", "other"],
  uk: ["one", "few", "many", "other"],
  de: ["one", "other"],
  bg: ["one", "other"],
  fr: ["one", "many", "other"],
  es: ["one", "many", "other"],
  it: ["one", "many", "other"],
  "pt-PT": ["one", "many", "other"],
  "pt-BR": ["one", "many", "other"],
  pl: ["one", "few", "many", "other"],
  ar: ["zero", "one", "two", "few", "many", "other"],
  "zh-Hans": ["other"],
};
const LANGUAGES = Object.keys(FORMS).sort();
/** Where the Link page's catalogs use another code. */
const LINK_CODE: Record<string, string> = { "pt-PT": "pt", "zh-Hans": "zh-CN" };

type Unit = { stringUnit: { value: string } };
type Localization = Unit | { variations: { plural: Record<string, Unit> } };
type Entry = { localizations: Record<string, Localization> };

async function catalog(): Promise<Record<string, Entry>> {
  return JSON.parse(await readFile(`${iosApp}PolythWatchShared/Localizable.xcstrings`, "utf8")).strings;
}

function values(localization: Localization): string[] {
  return "stringUnit" in localization
    ? [localization.stringUnit.value]
    : Object.values(localization.variations.plural).map((unit) => unit.stringUnit.value);
}

/** Every key the Swift sources of the watch targets ask for. */
async function sourceKeys(): Promise<Set<string>> {
  const found = new Set<string>();
  const folders = (await readdir(iosApp)).filter((name) => name.startsWith("PolythWatch"));
  for (const folder of folders) {
    for (const file of (await readdir(`${iosApp}${folder}`)).filter((name) => name.endsWith(".swift"))) {
      const source = await readFile(`${iosApp}${folder}/${file}`, "utf8");
      for (const match of source.matchAll(/\btr\(\s*"((?:[^"\\]|\\.)*)"/g)) found.add(JSON.parse(`"${match[1]}"`));
      if (folder !== "PolythWatch" || file !== "Intents.swift") continue;
      for (const pattern of [/LocalizedStringResource = "([^"]*)"/g, /IntentDescription\("([^"]*)"\)/g, /shortTitle: "([^"]*)"/g]) {
        for (const match of source.matchAll(pattern)) found.add(match[1]);
      }
    }
  }
  return found;
}

/** The argument types a format string takes, in argument order. */
function placeholders(text: string): string[] {
  const types: string[] = [];
  let next = 0;
  const rest = text.replace(/%(?:(\d+)\$)?(lld|@)/g, (_, position: string | undefined, type: string) => {
    const index = position ? Number(position) - 1 : next++;
    assert.ok(types[index] === undefined || types[index] === type, `argument ${index + 1} has two types in "${text}"`);
    types[index] = type;
    return "";
  });
  assert.doesNotMatch(rest, /%(?:\d|\$|@|l|d|s)/, `unknown placeholder in "${text}"`);
  return Array.from(types, (type) => type ?? "missing");
}

function checkPlaceholders(key: string, entry: Entry): void {
  const wanted = placeholders(key);
  for (const [language, localization] of Object.entries(entry.localizations)) {
    for (const value of values(localization)) {
      assert.deepEqual(placeholders(value), wanted, `${language}: "${key}" -> "${value}"`);
    }
  }
}

test("the watch catalog holds exactly the words of the sources, in every language", async () => {
  const strings = await catalog();
  const used = await sourceKeys();
  assert.ok(used.size > 0);
  assert.deepEqual(Object.keys(strings).sort(), [...used].sort());
  for (const [key, entry] of Object.entries(strings)) {
    assert.deepEqual(Object.keys(entry.localizations).sort(), LANGUAGES, key);
  }
});

test("every translation keeps the placeholders of its key", async () => {
  for (const [key, entry] of Object.entries(await catalog())) checkPlaceholders(key, entry);

  const unit = (value: string): Unit => ({ stringUnit: { value } });
  const made = (localization: Localization) => () => checkPlaceholders("%lld of %@", { localizations: { de: localization } });
  assert.doesNotThrow(made(unit("%2$@: %1$lld")));
  assert.throws(made(unit("%lld")), /de:/);
  assert.throws(made(unit("%@ %lld")), /de:/);
  assert.throws(made({ variations: { plural: { one: unit("one of %@"), other: unit("%lld %@") } } }), /de:/);
});

test("plural entries have exactly the forms of their language", async () => {
  for (const [key, entry] of Object.entries(await catalog())) {
    const plural = "variations" in entry.localizations.en;
    for (const [language, localization] of Object.entries(entry.localizations)) {
      assert.equal("variations" in localization, plural, `${language}: "${key}"`);
      if (!("variations" in localization)) continue;
      assert.deepEqual(Object.keys(localization.variations.plural).sort(), [...FORMS[language]].sort(), `${language}: "${key}"`);
    }
  }
});

test("the connect button is named as on the Link page", async () => {
  const entry = (await catalog())["Connect with a code"];
  for (const language of LANGUAGES) {
    const page = await readFile(`${linkWords}${LINK_CODE[language] ?? language}.ts`, "utf8");
    const named = /"tunnel\.watch\.connect":\s*("(?:[^"\\]|\\.)*")/.exec(page);
    assert.ok(named, `${language}: no tunnel.watch.connect`);
    assert.deepEqual(values(entry.localizations[language]), [JSON.parse(named[1])], language);
  }
});

test("no translation is empty or left in English", async () => {
  const strings = await catalog();
  const sentences = new Set(Object.keys(strings).filter((key) => key.split(/\s+/).length > 3));
  for (const [key, entry] of Object.entries(strings)) {
    for (const [language, localization] of Object.entries(entry.localizations)) {
      for (const value of values(localization)) {
        assert.notEqual(value.trim(), "", `${language}: "${key}"`);
        if (language !== "en") assert.ok(!sentences.has(value), `${language}: "${key}" is not translated`);
      }
    }
  }
});
