import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { en } from "../src/i18n/locales/en.ts";

const source = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("the wizard keeps a person apart before it grants Space membership, and withholds access when that fails", async () => {
  const wizard = await source("../src/components/settings/AddUserWizard.tsx");
  const apart = wizard.indexOf("setAccountLimits(account.id, limits, current.revision)");
  const grant = wizard.indexOf("await grantSpaceMember(");
  assert.ok(apart > 0 && grant > apart, "limits are written before the membership grant");
  assert.match(wizard, /separated: true as const/);
  assert.match(wizard, /\.\.\.\(current\.limits \?\? \{\}\)/);
  assert.match(wizard, /tr\("settings\.users\.createdSeparateFailed", \{/);
  assert.match(wizard, /if \(plan\.role && spaceAccess && guarded && kept\)/);
  assert.match(wizard, /<Toggle on=\{separated\}/);
  assert.match(wizard, /hint=\{separatedHint\}/);
});

test("the hint promises closed files only where the server says it sandboxes", async () => {
  const hook = await source("../src/components/settings/useSeparatedHint.ts");
  assert.match(hook, /info\.peopleSeparation === "files"/);
  assert.match(hook, /tr\(files \? "settings\.users\.separatedHintFiles" : "settings\.users\.separatedHint"\)/);
  assert.match(hook, /useState\(false\)/, "the narrower promise until the server has answered");
});

test("a person's limits page edits the same flag through the limits draft", async () => {
  const detail = await source("../src/components/settings/UserDetail.tsx");
  const limits = detail.slice(detail.indexOf('{tab === "limits"'), detail.indexOf('{tab === "account"'));
  assert.match(limits, /label=\{tr\("settings\.users\.separated"\)\} hint=\{separatedHint\}/);
  assert.match(detail, /const separatedHint = useSeparatedHint\(\);/);
  assert.match(limits, /on=\{limitsDraft\.separated\}/);
  assert.match(limits, /updateLimits\(\{ separated \}\)/);
});

test("the separation strings exist with their placeholders in every locale", async () => {
  assert.equal(en["settings.users.separatedSummary"], "kept apart");
  for (const locale of ["ar", "bg", "de", "en", "es", "fr", "it", "pl", "pt-BR", "pt", "uk", "zh-CN"]) {
    const catalog = (await import(`../src/i18n/locales/${locale}.ts`))[locale.replace("-", "")] as Record<string, string> | undefined;
    const table = catalog ?? Object.values(await import(`../src/i18n/locales/${locale}.ts`)).find((v) => typeof v === "object") as Record<string, string>;
    for (const key of ["separated", "separatedHint", "separatedHintFiles", "separatedSummary", "createdSeparateFailed"]) {
      assert.ok(table[`settings.users.${key}`]?.trim(), `${locale}:${key}`);
    }
    assert.match(table["settings.users.createdSeparateFailed"]!, /\{name\}/, locale);
    assert.match(table["settings.users.createdSeparateFailed"]!, /\{reason\}/, locale);
  }
});
