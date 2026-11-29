// Voice mode's part of Settings → Voice (`settings.voice.sections`). The page
// mounts the slot once per part, so this draws only for its own section: the
// line on the landing, or the page under the Voice heading.
import { useId, type ReactNode } from "react";
import { Button, VoiceModeIcon } from "@polyth/web/ui";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import { RoleLine } from "@polyth/dictation/voice-runtime";
import type { VoiceModePrefs } from "../src/prefs.ts";
import type { VoiceModeStrings } from "../src/strings.ts";
import { useVoiceModePrefs } from "./prefsStore.ts";

export const CONVERSATION_SECTION_ID = "conversation";

/** How turns are taken, and the three things a person most wants to know
 *  about a conversation before they start one. */
export function conversationSummary(prefs: VoiceModePrefs, strings: VoiceModeStrings, locale?: string): { pick: string; facts: string } {
  const narrates = prefs.feedback !== "silent" && (prefs.actions || prefs.thoughts !== "off");
  const facts = [
    prefs.feedback === "silent" ? strings.conversationRepliesSilent : strings.conversationRepliesSpoken,
    narrates ? strings.conversationNarrationOn : strings.conversationNarrationOff,
    prefs.commands ? strings.conversationCommandsOn : strings.conversationCommandsOff,
  ].join(" · ");
  // A fact line starts like a sentence, as the other lines of the page do.
  const shown = facts.charAt(0).toLocaleUpperCase(locale) + facts.slice(1);
  return { pick: prefs.turnTaking === "manual" ? strings.conversationPickManual : strings.conversationPickAuto, facts: shown };
}

function ConversationLine({ strings, open }: { strings: VoiceModeStrings; open: () => void }) {
  const prefs = useVoiceModePrefs();
  const factsId = useId();
  const { pick, facts } = conversationSummary(prefs, strings);
  return (
    <RoleLine
      role="conversation"
      icon={VoiceModeIcon}
      kicker={strings.conversation}
      title={pick}
      facts={facts}
      factsId={factsId}
      trailing={(
        <Button variant="ghost" size="sm" aria-label={strings.conversationOpenLabel} aria-describedby={factsId} onClick={open}>
          {strings.conversationOpen}
        </Button>
      )}
    />
  );
}

/** The slot's render: `null` for any other part of the page. */
export function renderConversationSection(
  context: Record<string, unknown> | undefined,
  strings: VoiceModeStrings,
  page: (target: SettingsNavigationTarget | undefined) => ReactNode,
): ReactNode {
  if (context?.sectionId !== CONVERSATION_SECTION_ID) return null;
  if (context.part === "line" && typeof context.open === "function") {
    return <ConversationLine strings={strings} open={context.open as () => void} />;
  }
  if (context.part === "page") return page(context.settingsTarget as SettingsNavigationTarget | undefined);
  return null;
}
