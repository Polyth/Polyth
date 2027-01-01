// A page for the work a chat hands out, its sign in the chat's corner, and the
// question its limit asks above the composer.
import "./work.css";
import { defineWebPackage } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { WORK_PAGE_ID } from "../src/work.ts";
import LimitQuestion from "./LimitQuestion.tsx";
import { placeOf } from "./places.ts";
import WorkPage from "./WorkPage.tsx";
import WorkSign from "./WorkSign.tsx";

const chatOf = (props: Record<string, unknown>): string | undefined => typeof props.sessionId === "string" ? props.sessionId : undefined;

export default defineWebPackage((host) => () => {
  const off = [
    ...(host.pages ? [host.pages.register({
      id: WORK_PAGE_ID,
      title: tr("workprogress.title"),
      component: ({ resource }) => <WorkPage key={placeOf(resource).id} host={host} resource={resource} />,
      chat: (resource) => placeOf(resource).id || null,
    })] : []),
    host.slots.register({
      slot: "session.header.corner",
      id: "work-progress.sign",
      order: 10,
      render: (props) => <WorkSign host={host} sessionId={chatOf(props)} />,
    }),
    host.slots.register({
      slot: "session.composer.before",
      id: "work-progress.limit",
      order: 12,
      render: (props) => <LimitQuestion host={host} sessionId={chatOf(props)} />,
    }),
  ];
  return () => { for (const dispose of off.toReversed()) dispose(); };
});
