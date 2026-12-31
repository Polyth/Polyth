import {
  COMPACTION_CUSTOM_MAX_PERCENT,
  COMPACTION_CUSTOM_MIN_PERCENT,
  COMPACTION_CUSTOM_STEP_PERCENT,
  COMPACTION_EARLIER_PERCENT,
  COMPACTION_REMINDER_PERCENT,
  compactionLatestTokens,
  type CompactionMode,
} from "@polyth/contracts/compaction-policy";
import { fmtTokens } from "../../format.ts";
import { tr } from "../../i18n/index.ts";
import { updateSettings, useStore } from "../../store.ts";
import { Badge } from "../ui/index.ts";
import { ChoiceList, Row, Section, SizeStepper } from "./parts.tsx";
import "./ChatMemorySection.css";

const CUSTOM_DEFAULT_PERCENT = 75;
/** "Automatic" acts near the end (measured on Claude Code), for the small picture only. */
const AUTO_PICTURE_PERCENT = 95;
const RESERVE_EXAMPLES = [
  { tokens: 32_000, label: "chatmemory.exampleLocal" },
  { tokens: 200_000, label: "chatmemory.exampleRegular" },
  { tokens: 1_000_000, label: "chatmemory.exampleLarge" },
] as const;

type Preference = { mode: CompactionMode; percent?: number };

const ownLevel = (preference: Preference): number =>
  (preference.mode === "custom" ? preference.percent : undefined) ?? CUSTOM_DEFAULT_PERCENT;

/** A level of one's own, named with the level it stands at. */
export const ownLevelLabel = (preference: Preference): string =>
  tr("chatmemory.settingsCustom", { percent: `${ownLevel(preference)}%` });

/** A person's default for when their chats are compacted. Each choice carries a
 *  small picture of where on the bar it acts, so the difference shows before
 *  the description is read. A level of one's own is set in the page's Advanced
 *  group; while it is in force it is listed here as the choice it is. */
export default function ChatMemorySection() {
  const preference = useStore((s) => s.settings.compactionDefault);
  const picture = (percent: number, reminder = false) => (
    <span className="chat-memory-picture" aria-hidden="true">
      <i data-reminder={reminder ? "true" : undefined} style={{ insetInlineStart: `${percent}%` }} />
    </span>
  );
  return (
    <Section title={tr("chatmemory.settingsTitle")} hint={tr("chatmemory.settingsHint")} itemId="sessions.chatMemory">
      <ChoiceList<CompactionMode>
        label={tr("chatmemory.settingsTitle")}
        value={preference.mode}
        onChange={(mode) => { if (mode !== "custom") updateSettings({ compactionDefault: { mode } }); }}
        options={[
          {
            value: "earlier",
            label: tr("chatmemory.settingsEarlier"),
            hint: tr("chatmemory.settingsEarlierHint", { percent: `${COMPACTION_EARLIER_PERCENT}%` }),
            picture: picture(COMPACTION_EARLIER_PERCENT),
          },
          {
            value: "auto",
            label: <>{tr("chatmemory.settingsAuto")}<Badge tone="accent">{tr("chatmemory.settingsRecommended")}</Badge></>,
            hint: tr("chatmemory.settingsAutoHint"),
            picture: picture(AUTO_PICTURE_PERCENT),
          },
          {
            value: "manual",
            label: tr("chatmemory.settingsManual"),
            hint: tr("chatmemory.settingsManualHint", { percent: `${COMPACTION_REMINDER_PERCENT}%` }),
            picture: picture(COMPACTION_REMINDER_PERCENT, true),
          },
          ...(preference.mode === "custom" ? [{
            value: preference.mode,
            label: ownLevelLabel(preference),
            picture: picture(ownLevel(preference)),
          }] : []),
        ]}
      />
      <p className="chat-memory-note ui-meta">{tr("chatmemory.settingsScope")}</p>
    </Section>
  );
}

/** The exact level, for people who count tokens. Setting it chooses it. */
export function ChatMemoryOwnLevel() {
  const preference = useStore((s) => s.settings.compactionDefault);
  const percent = ownLevel(preference);
  const label = ownLevelLabel(preference);
  return (
    <Row
      label={label}
      hint={<>
        {tr("chatmemory.settingsReserve")}{" "}
        {RESERVE_EXAMPLES.map((example) => `${tr(example.label, { tokens: fmtTokens(example.tokens) })}: ${Math.round(((compactionLatestTokens(example.tokens) ?? 0) / example.tokens) * 100)}%`).join(" · ")}
      </>}
    >
      <SizeStepper
        value={percent}
        min={COMPACTION_CUSTOM_MIN_PERCENT}
        max={COMPACTION_CUSTOM_MAX_PERCENT}
        step={COMPACTION_CUSTOM_STEP_PERCENT}
        label={label}
        unit="%"
        onChange={(next) => updateSettings({ compactionDefault: { mode: "custom", percent: next } })}
      />
    </Row>
  );
}
