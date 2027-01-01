// The sign of a big work in its chat's corner: the way to its page. Only a chat
// that handed something out has one.
import { BranchIcon, IconButton } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import type { WebPackageHost } from "@polyth/web-sdk";
import { isHelper } from "../src/work.ts";
import { left, openWork } from "./places.ts";
import { useWork } from "./workStore.ts";

/** The chat's id when it stands at the head of a work of its own, else null. */
export function useMainChat(sessionId: string | undefined): string | null {
  return useStore(({ sessions }) => {
    const chat = sessions.find(({ id }) => id === sessionId);
    return chat && !isHelper(chat) ? chat.id : null;
  });
}

export default function WorkSign({ host, sessionId }: { host: WebPackageHost; sessionId: string | undefined }) {
  const id = useMainChat(sessionId);
  const { brief } = useWork(id);
  const waits = useStore(({ sessions }) => {
    const attention = sessions.find((chat) => chat.id === id)?.attention;
    return (attention?.questions ?? 0) + (attention?.permissions ?? 0) > 0;
  });
  if (!id || !brief?.total || !host.navigation.openPage) return null;
  return (
    <IconButton
      icon={BranchIcon} size="lg" className="work-sign" data-waits={waits || undefined}
      label={tr(waits ? "workprogress.signWaits" : "workprogress.title")}
      onClick={() => {
        left.delete(id);
        openWork(host, id);
      }}
    />
  );
}
