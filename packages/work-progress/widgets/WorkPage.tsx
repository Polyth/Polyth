// The page of a big work, in place of its chat: how it goes, and a page under
// it with what it cost. It keeps the chat's column and the chat's signs, so
// going between the two moves nothing but what is read.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { resolveModelPresentation } from "@polyth/contracts/model-presentation";
import ProviderLogo from "@polyth/models/provider-logo";
import { useBackStep } from "@polyth/standing-chat/widgets/back-step";
import type { WebPackageHost } from "@polyth/web-sdk";
import ChatPageHeader from "../../../apps/web/src/components/mobile/ChatPageHeader.tsx";
import {
  BranchIcon, Button, ChatIcon, EmptyState, Icon, IconButton, SessionBackButton, Spinner,
} from "../../../apps/web/src/components/ui/index.ts";
import { displaySessionTitle } from "../../../apps/web/src/format.ts";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { setUiError, useStore } from "../../../apps/web/src/store.ts";
import { left, openWork, placeOf } from "./places.ts";
import WorkSpend from "./WorkSpend.tsx";
import { readWork, useWork } from "./workStore.ts";
import WorkThread from "./WorkThread.tsx";

/** Entries read at first; the rest come when asked for. */
const ENTRIES = 60;

/** The mark of the model that leads the work. */
function Lead({ chat }: { chat: SessionProjection | undefined }) {
  const models = useStore((state) => state.models);
  const descriptor = chat?.model && resolveModelPresentation(chat.model, models, chat.resolvedHarnessId).descriptor;
  return (
    <ProviderLogo
      providerID={descriptor?.providerID ?? chat?.model?.providerID}
      providerName={descriptor?.providerName}
      harnessId={descriptor?.harnessId ?? chat?.resolvedHarnessId}
    />
  );
}

export default function WorkPage({ host, resource }: { host: WebPackageHost; resource: string | null }) {
  const { id, spend } = placeOf(resource);
  const phone = useShellMode() === "phone";
  const chat = useStore(({ sessions }) => sessions.find((one) => one.id === id));
  const before = useRef(left.get(id));
  const [entries, setEntries] = useState(before.current?.entries ?? ENTRIES);
  const { whole: work, failed, brief } = useWork(id, entries);

  // The rest of the entries: on their way, or not read.
  const short = !!work && entries > work.entries.length;
  const all = work ? work.entries.length + work.earlier : entries;
  const showAll = (): void => { if (entries === all) void readWork(id, all); else setEntries(all); };
  useEffect(() => { if (short && failed) setUiError(tr("workprogress.loadFailed")); }, [short, failed]);

  // Steps back close the page; on the way to a chat they only leave the history,
  // and the page stays for that chat to lead back to.
  const leaving = useRef(false);
  const toThread = (): void => { if (!leaving.current) openWork(host, id); };
  const fromPage = useBackStep(true, () => { if (!leaving.current) void host.conversation.openSession(id); });
  const fromSpend = useBackStep(spend, toThread);
  const leave = (then: () => void): void => {
    leaving.current = true;
    fromSpend(() => fromPage(then));
  };
  const openHelper = (helper: string): void => {
    left.set(id, { top: top.current, entries });
    leave(() => { void host.conversation.openSession(helper, { back: true }); });
  };
  const openChat = (seq?: number): void => leave(() => {
    void host.conversation.openSession(id).then(() => { if (seq !== undefined) void host.conversation.revealEvent?.(id, seq); });
  });

  // The thread stands where it was when the person comes back to it.
  const scroll = useRef<HTMLDivElement>(null);
  const top = useRef(before.current?.top ?? 0);
  useLayoutEffect(() => {
    left.delete(id);
    if (scroll.current) scroll.current.scrollTop = spend ? 0 : top.current;
  }, [id, spend]);

  // What was pressed is gone with the view it was in: reading goes on from the
  // name of this one, or from the sum that led to the page under it.
  const page = useRef<HTMLDivElement>(null);
  const shown = useRef(false);
  useEffect(() => {
    const from = shown.current && !spend ? ".work-sum" : "h1";
    shown.current = true;
    if (document.activeElement === document.body) page.current?.querySelector<HTMLElement>(from)?.focus({ preventScroll: true });
  }, [spend]);

  const title = displaySessionTitle(chat?.title ?? brief?.title ?? "", id);
  const signs = <>
    <IconButton icon={ChatIcon} size="lg" label={tr("statusbar.chat")} onClick={() => openChat()} />
    <IconButton icon={BranchIcon} size="lg" className="work-here" label={tr("workprogress.title")} aria-current={spend ? "true" : "page"} onClick={() => { if (spend) fromSpend(toThread); }} />
  </>;
  const back = spend ? { label: tr("workprogress.title"), onBack: () => fromSpend(toThread) } : undefined;

  return (
    <div ref={page} className="work" data-phone={phone || undefined}>
      {phone ? <ChatPageHeader session={chat} back={back}>{signs}</ChatPageHeader> : (
        <header className="work-head" data-under={spend || undefined}>
          {back ? <SessionBackButton {...back} /> : (
            <div className="work-who">
              <Lead chat={chat} />
              <div>
                <h1 tabIndex={-1} dir="auto" title={title}>{title}</h1>
                <p>{tr("workprogress.title")}</p>
              </div>
            </div>
          )}
          <div className="work-signs">{signs}</div>
        </header>
      )}
      <div ref={scroll} className="work-scroll" onScroll={(event) => { if (!spend) top.current = event.currentTarget.scrollTop; }}>
        {phone && !spend && <h1 tabIndex={-1} className="sr-only">{`${title}: ${tr("workprogress.title")}`}</h1>}
        {work && !work.total ? (
          <EmptyState mark={<Icon icon={BranchIcon} size="xl" />} title={tr("workprogress.emptyTitle")} description={tr("workprogress.emptyBody")} />
        ) : work ? (spend
          ? <WorkSpend work={work} onChat={() => openChat()} onHelper={openHelper} />
          : <WorkThread
              work={work} now={Date.now()} mark={<Lead chat={chat} />}
              onChat={openChat} onHelper={openHelper} onSpend={() => openWork(host, id, "spend")}
              more={work.earlier > 0 && (
                <Button size="sm" variant="ghost" className="work-more" busy={short && !failed} onClick={showAll}>
                  {tr("workprogress.earlier", { count: formatNumber(work.earlier) })}
                </Button>
              )}
            />
        ) : failed ? (
          <EmptyState mark={<Icon icon={BranchIcon} size="xl" />} title={tr("workprogress.loadFailed")} actionLabel={tr("common.retry")} onAction={() => void readWork(id, entries)} />
        ) : <div className="work-wait"><Spinner label={tr("common.loading")} /></div>}
      </div>
    </div>
  );
}
