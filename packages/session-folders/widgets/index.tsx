import "./styles.css";
import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { connectFolders } from "./client.ts";
import { folderContainers } from "./containers.ts";
import { BulkFolderMenu, ContainerActions, SessionFolderMenu, callback } from "./RowActions.tsx";
import { NewFolderButton, NewFolderRow } from "./NewFolderRow.tsx";
import { FolderDialogsLayer } from "./FolderDialogs.tsx";
import type { MoveReport } from "./dialogs.ts";

export default defineWebPackage((host) => () => {
  const disconnect = connectFolders();
  const friendly = (cause: unknown) => host.errors.friendly(tr("sessionfolders.error.load"), cause);
  const off = [
    host.slots.register({
      slot: "sidebar.project.create",
      id: "session-folders.new",
      order: 10,
      render: ({ projectId, placement, closeMenu, openList }) => {
        if (typeof projectId !== "string") return null;
        const close = callback(closeMenu);
        return createElement(NewFolderButton, {
          projectId,
          ...(placement === "menu" ? { placement: "menu" as const } : {}),
          ...(close ? { closeMenu: close } : {}),
          openList: callback(openList) ?? (() => {}),
        });
      },
    }),
    host.slots.register({
      slot: "sidebar.project.leading",
      id: "session-folders.compose",
      order: 10,
      render: ({ projectId }) => typeof projectId === "string"
        ? createElement(NewFolderRow, { projectId, friendly })
        : null,
    }),
    host.slots.register({
      slot: "sidebar.container.actions",
      id: "session-folders.actions",
      order: 10,
      render: ({ projectId, containerKey, surface, expand }) =>
        typeof projectId === "string" && typeof containerKey === "string"
          ? createElement(ContainerActions, {
            host,
            projectId,
            containerKey,
            surface: surface === "phone" ? "phone" : "desktop",
            expand: callback(expand) ?? (() => {}),
          })
          : null,
    }),
    host.slots.register({
      slot: "sidebar.session.actions",
      id: "session-folders.move",
      // After the other package actions, so the host's own entries stay together.
      order: 90,
      render: ({ sessionId, closeMenu }) => typeof sessionId === "string"
        ? createElement(SessionFolderMenu, {
          key: sessionId,
          host,
          sessionId,
          closeMenu: callback(closeMenu),
        })
        : null,
    }),
    host.slots.register({
      slot: "sidebar.sessions.bulk.actions",
      id: "session-folders.bulk",
      order: 90,
      render: ({ sessionIds, closeMenu, done, report }) => Array.isArray(sessionIds) && sessionIds.length > 0
        ? createElement(BulkFolderMenu, {
          host,
          sessionIds: sessionIds.filter((id): id is string => typeof id === "string"),
          closeMenu: callback(closeMenu),
          done: callback(done),
          ...(typeof report === "function" ? { report: { report: report as MoveReport["report"] } } : {}),
        })
        : null,
    }),
    host.slots.register({
      slot: "app.layers",
      id: "session-folders.dialog",
      render: () => createElement(FolderDialogsLayer, { host }),
    }),
    host.sessions.registerContainers?.(folderContainers(host.sessions)) ?? (() => {}),
  ];
  return () => {
    for (const dispose of off.toReversed()) dispose();
    disconnect();
  };
});
