// The one question the limit asks: it is spent, a helper was not started for it
// and everyone else is done. Asked above the chat's composer and on the page.
import { useState } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { Button, DockCard, Icon, PauseIcon } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { friendlyError } from "../../../apps/web/src/settings.ts";
import { setUiError } from "../../../apps/web/src/store.ts";
import { raisedLimit, type WorkBrief } from "../src/work.ts";
import { openWork } from "./places.ts";
import { useMainChat } from "./WorkSign.tsx";
import { finishWork, setWorkLimit, useWork } from "./workStore.ts";
import { money } from "./workWords.ts";

/** What goes to the chat in the person's name once there is room again. */
export const goOnWords = (limit: number | null, spent: number): string =>
  limit === null ? tr("workprogress.sayNoLimit") : tr("workprogress.sayGoOn", { limit: money(limit), spent: money(spent) });

export const limitTitle = ({ cost, limit }: WorkBrief): string =>
  tr("workprogress.askTitle", { spent: money(cost), limit: money(limit!.cost) });

/** Wrap up, or go on with a round sum more. */
export function LimitAnswers({ work }: { work: WorkBrief }) {
  const [busy, setBusy] = useState<"finish" | "add" | null>(null);
  const limit = work.limit!.cost;
  const next = raisedLimit(limit, work.cost);
  const answer = async (kind: "finish" | "add"): Promise<void> => {
    setBusy(kind);
    try {
      await (kind === "add"
        ? setWorkLimit(work.sessionId, next, goOnWords(next, work.cost))
        : finishWork(work.sessionId, tr("workprogress.sayFinish")));
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    } finally {
      setBusy(null);
    }
  };
  return <>
    <Button size="sm" busy={busy === "finish"} disabled={!!busy} onClick={() => void answer("finish")}>{tr("workprogress.askFinish")}</Button>
    {next > limit && (
      <Button size="sm" variant="primary" className="ui-dock-card-lead" busy={busy === "add"} disabled={!!busy} onClick={() => void answer("add")}>
        {tr("workprogress.askAdd", { amount: money(next - limit) })}
      </Button>
    )}
  </>;
}

/** Above the composer of the work's main chat. */
export default function LimitQuestion({ host, sessionId }: { host: WebPackageHost; sessionId: string | undefined }) {
  const { brief } = useWork(useMainChat(sessionId));
  if (!brief?.limit?.ask) return null;
  return (
    <DockCard
      tone="warning"
      className="work-limit-card"
      role="status"
      glyph={<Icon icon={PauseIcon} size="sm" />}
      title={limitTitle(brief)}
      meta={tr("workprogress.askNote")}
      actions={brief.editable ? <>
        {host.navigation.openPage && (
          <Button size="sm" variant="ghost" onClick={() => openWork(host, brief.sessionId, "spend")}>{tr("workprogress.spendTitle")}</Button>
        )}
        <LimitAnswers work={brief} />
      </> : undefined}
    />
  );
}
