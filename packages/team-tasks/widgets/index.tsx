import "./styles.css";
import { createElement } from "react";
import type { SessionEvent } from "@polyth/contracts";
import { defineWebPackage, type TimelineEventCovers } from "@polyth/web-sdk";
import { TEAM_TASK_CREATED_EVENT } from "../src/model.ts";
import { connectTasks } from "./client.ts";
import { closeNewTask, openNewTask } from "./dialogStore.ts";
import { canMakeTask, coveredSeqs } from "./logic.ts";
import NewTaskLayer from "./NewTaskDialog.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import TaskBlock from "./TaskBlock.tsx";
import { TaskHeaderLine, TaskRowStage } from "./TaskMarks.tsx";

export default defineWebPackage((host) => () => {
  const disconnect = connectTasks(host);
  const off = [
    host.conversation.registerSelectionAction?.({
      id: "team-tasks.make",
      label: () => tr("teamtasks.make"),
      order: 20,
      enabled: canMakeTask,
      run: ({ sessionId, seqs, done }) => openNewTask({ conversationId: sessionId, seqs, done }),
    }) ?? (() => {}),
    host.slots.register({
      slot: "app.layers",
      id: "team-tasks.dialog",
      render: () => createElement(NewTaskLayer, { host }),
    }),
    host.slots.register({
      slot: "session.timeline.event",
      id: "team-tasks.timeline",
      order: 20,
      // The block says the title and opens the task's chat, so the message
      // that announced it and the host's "started a session" link fold into it.
      meta: { eventTypes: [TEAM_TASK_CREATED_EVENT], covers: coveredSeqs satisfies TimelineEventCovers },
      render: (props) => {
        const event = props.event as SessionEvent;
        return event.type === TEAM_TASK_CREATED_EVENT
          ? createElement(TaskBlock, { key: event.id, host, event })
          : null;
      },
    }),
    host.slots.register({
      slot: "session.header.status",
      id: "team-tasks.header",
      order: 15,
      // A phrase, not a glyph: on the phone it takes the line under the title.
      meta: { form: "words" },
      render: ({ sessionId }) => typeof sessionId === "string"
        ? createElement(TaskHeaderLine, { key: sessionId, host, sessionId })
        : null,
    }),
    host.slots.register({
      slot: "session.list.badges",
      id: "team-tasks.row",
      order: 15,
      render: ({ sessionId }) => typeof sessionId === "string"
        ? createElement(TaskRowStage, { sessionId })
        : null,
    }),
  ];
  return () => {
    for (const dispose of off.toReversed()) dispose();
    closeNewTask();
    disconnect();
  };
});
