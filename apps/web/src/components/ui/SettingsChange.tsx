// A change an agent asks to make to Polyth, as the person reads it before
// they allow it: where, each setting with what it was and becomes, and what
// that opens up. One part for every card that asks for one.
import { settingsChangeParts, settingsValueText, type JsonValue, type SettingsChangeCard, type SettingsChangePart, type SettingsChangeRow } from "@polyth/contracts";
import { getCapability } from "../../capabilities.ts";
import { localText, tr } from "../../i18n/index.ts";
import { settingsPageIcon, settingsText } from "../../packages/settingsPage.ts";
import { PackageGlyph } from "../settings/packageIcons.tsx";
import Icon from "./Icon.tsx";
import { WarningIcon } from "./icons.ts";
import "./DockCard.css";
import "./SettingsChange.css";

/** A setting's values in the person's words. */
const wordsFor = ({ names = {} }: SettingsChangeRow, area: string) => function words(value: JsonValue): string {
  if (typeof value === "boolean") return tr(value ? "common.on" : "common.off");
  if (Array.isArray(value)) return value.length ? value.map(words).join(", ") : tr("common.none");
  const name = typeof value === "object" ? undefined : names[value];
  if (name) return settingsText(name, area);
  return value === null || value === "" ? tr("common.notSet") : settingsValueText(value);
};

const COLOR = /^#[0-9a-f]{6}$/i;

const Value = ({ value, words }: { value: JsonValue; words: (value: JsonValue) => string }) => (
  <bdi>
    {typeof value === "string" && COLOR.test(value) && <i style={{ background: value }} aria-hidden="true" />}
    {words(value)}
  </bdi>
);

const Part = ({ part: { sign, name, before, after }, words }: { part: SettingsChangePart; words: (value: JsonValue) => string }) => (
  <dd>
    {name && <span>{name}</span>}
    {sign && <span aria-hidden="true">{sign}</span>}
    {before !== undefined && <del><Value value={before} words={words} /></del>}
    {before !== undefined && after !== undefined && <span className="ui-settings-change-to">→</span>}
    {after !== undefined && <ins><Value value={after} words={words} /></ins>}
  </dd>
);

/** What these cards ask for, as the line above them. The number also tells of
 *  the settings a short screen leaves below. */
export function settingsChangeTitle(cards: readonly SettingsChangeCard[]): string {
  const count = cards.flatMap(({ rows }) => rows).length;
  return tr(count > 1 ? "settingschange.asksSeveral" : "settingschange.asks", { count });
}

export default function SettingsChange({ card: { area, page, list, item, rows } }: { card: SettingsChangeCard }) {
  const warnings = new Set(rows.flatMap(({ risks = [], notice }) =>
    [...risks.map((risk) => tr(`settingschange.${risk}`)), ...(notice ? [localText(notice)] : [])]));
  // An item may be a button, which has a name of its own.
  const where = [settingsText(page, area), list && settingsText(list, area), item && (getCapability(item)?.label ?? item)].filter(Boolean).join(" · ");
  return (
    <section className="ui-settings-change">
      <p className="ui-settings-change-where"><PackageGlyph icon={settingsPageIcon(area)} size={16} strokeWidth={1.8} /><span dir="auto">{where}</span></p>
      <dl className="ui-dock-card-well">
        {rows.map((row, index) => (
          <div key={index}>
            <dt dir="auto">{settingsText(row.title, area)}</dt>
            {settingsChangeParts(row).map((part, at) => <Part key={at} part={part} words={wordsFor(row, area)} />)}
          </div>
        ))}
      </dl>
      {[...warnings].map((warning) => <p key={warning} className="ui-settings-change-risk"><Icon icon={WarningIcon} size="sm" /><span dir="auto">{warning}</span></p>)}
    </section>
  );
}
