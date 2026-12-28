// Where the person writes, in the conversation and on the page of a matter: the
// composer of an ordinary chat when the owner asks for it (`StandingField.chat`),
// one plain field otherwise.
import LeanComposer from "../../../apps/web/src/components/LeanComposer.tsx";
import ThreadComposer, { type ThreadComposerProps } from "../../../apps/web/src/components/ThreadComposer.tsx";
import { useStanding } from "./context.ts";

export function StandingComposer({ config, stop = null, ...words }: ThreadComposerProps) {
  return useStanding().chatField ? <ThreadComposer {...words} config={config} stop={stop} voice /> : <LeanComposer {...words} voice />;
}
