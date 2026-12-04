// What the server says about whether the engine in use can run right now. The
// fields are read optionally: an older server does not send them, and then the
// guide's own readiness decides as before.

import type { VoiceGuideView } from "../src/browser.ts";
import type { VoiceIssue } from "../src/voiceGuide.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";

export type { VoiceIssue };

/** What the server found when it tried the engine in use (absent on an older server). */
export const healthOf = (view: Pick<VoiceGuideView, "selection">): VoiceGuideView["selection"] => view.selection;

/** The state in plain words, naming the vendor; null for a download (its own
 *  progress says it) and for no issue. */
export function issueSentence(issue: VoiceIssue | undefined, vendor: string): string | null {
  switch (issue) {
    case "needs-key": return tr("voicepage.state.vendorKey", { vendor });
    case "key-rejected": return tr("voicepage.state.rejected", { vendor });
    case "unreachable": return tr("voicepage.state.unreachable", { vendor });
    case "needs-region": return tr("voicepage.state.region");
    default: return null;
  }
}
