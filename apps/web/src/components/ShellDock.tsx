// Former top-bar controls hosted by a side column in the full-height window
// layouts (shellLayout.ts). The groups are the bar's own components — the top
// rail's tools, the header actions rail and the account menu — rendered once,
// wherever the layout puts them, so their order, drag targets and
// customisation stay the same in every layout.
//
// The account menu can also be one rail item (`shell.account`), dragged into
// the header, top, right or Project rail like Search. While a rail draws it,
// its layout home stands down (accountRailPresence.ts); taken off the rails,
// it goes back there.
import { useLayoutEffect } from "react";
import { useOpenPage, useStore, workspaceProjectId, workspaceSessionId } from "../store.ts";
import { ACCOUNT_WIDGET_ID, markAccountInRail, useAccountInRail } from "../accountRailPresence.ts";
import { tr } from "../i18n/index.ts";
import { useProfileAccount } from "../profileAccount.ts";
import { shellColumnGroups, useShellLayout, type ShellColumn } from "../shellLayout.ts";
import { defineWidgetPlugin, registerWidgetPlugin } from "../widgets/catalog.ts";
import { useWorkspaceMode } from "../widgets/workspaceMode.ts";
import { CapabilityNav, EditModeDone, HeaderActionsRail, UserMenu, type ShellGroupOrientation } from "./Header.tsx";

/** Whether `column` hosts any former top-bar group in the current layout. */
export function useShellColumnHosts(column: ShellColumn): { tools: boolean; actions: boolean; account: boolean; any: boolean } {
  const groups = shellColumnGroups(useShellLayout(), column);
  return { ...groups, any: groups.tools || groups.actions || groups.account };
}

/** One docked group. `orientation` follows the host: down a rail, along a
 *  row in the navigator's tree header and footer. */
export function ShellDock({ column, group, orientation = "vertical" }: {
  column: ShellColumn;
  group: "tools" | "actions";
  orientation?: ShellGroupOrientation;
}) {
  const hosts = useShellColumnHosts(column);
  const workspaceMode = useWorkspaceMode();
  const pageOpen = useOpenPage() !== null;
  const projectId = useStore((s) => workspaceProjectId(s));
  const sessionId = useStore((s) => (pageOpen ? null : workspaceSessionId(s)));
  if (!hosts[group]) return null;
  return (
    <div className={`shell-dock shell-dock--${group}`} data-shell-column={column} data-orientation={orientation}>
      {group === "tools"
        ? <CapabilityNav orientation={orientation} />
        : <HeaderActionsRail projectId={projectId} sessionId={sessionId} workspaceMode={workspaceMode} orientation={orientation} />}
    </div>
  );
}

/** The account menu at the foot of a column: the navigator's, or the
 *  launcher strip's when the header actions are docked there. Edit mode's
 *  Done follows it, since its menu holds the Edit mode switch: a row's end
 *  in the navigator foot, a check button under it in a narrow rail. */
export function ShellColumnAccount({ column = "start", orientation = "vertical" }: {
  column?: ShellColumn;
  orientation?: ShellGroupOrientation;
} = {}) {
  return useShellLayout().account === column ? <ColumnAccountMenu orientation={orientation} /> : null;
}

function ColumnAccountMenu({ orientation }: { orientation: ShellGroupOrientation }) {
  const projectId = useStore((s) => workspaceProjectId(s));
  const account = useProfileAccount(projectId ?? null);
  const editing = useWorkspaceMode() === "edit";
  const inRail = useAccountInRail();
  return (
    <>
      {!inRail && <UserMenu account={account} editing={editing} className="shell-column-account" railSource />}
      <EditModeDone iconOnly={orientation === "vertical"} />
    </>
  );
}

/** The account menu as a rail item. */
function RailAccountMenu() {
  const projectId = useStore((s) => workspaceProjectId(s));
  const account = useProfileAccount(projectId ?? null);
  const editing = useWorkspaceMode() === "edit";
  useLayoutEffect(() => markAccountInRail(), []);
  return <UserMenu account={account} editing={editing} className="rail-account" />;
}

const ACCOUNT_WIDGET_PLUGIN = defineWidgetPlugin({
  id: "shell-account",
  name: tr("header.userMenu"),
  widgets: [
    {
      id: ACCOUNT_WIDGET_ID,
      title: tr("header.userMenu"),
      description: tr("header.userAndSystem"),
      kind: "mini-widget",
      // Off every rail until the person puts it on one: the layout gives the
      // account its home (shellLayout.ts).
      defaultSlot: "app.header.actions",
      supportedSlots: ["app.header.actions", "app.header.center", "workspace.rail", "sidebar.rail"],
      defaultVisible: false,
      defaultSize: { w: 1, h: 1 },
      resizable: false,
      duplicatable: false,
      audience: "simple",
      order: 50,
      render: () => <RailAccountMenu />,
    },
  ],
});

let installed = false;
export function installAccountRailWidget(): void {
  if (installed) return;
  installed = true;
  registerWidgetPlugin(ACCOUNT_WIDGET_PLUGIN);
}

/** The tree navigator has no icon rail: docked tools head it, docked actions
 *  and the account close it, each as one row. */
export function ShellColumnHead() {
  const shell = useShellLayout();
  const tools = shell.tools === "start";
  if (!tools) return null;
  return (
    <div className="shell-column-head">
      <ShellDock column="start" group="tools" orientation="horizontal" />
    </div>
  );
}

export function ShellColumnFoot() {
  const shell = useShellLayout();
  const actions = shell.actions === "start";
  if (shell.account !== "start" && !actions) return null;
  return (
    <div className="shell-column-foot">
      {actions && <ShellDock column="start" group="actions" orientation="horizontal" />}
      <ShellColumnAccount orientation="horizontal" />
    </div>
  );
}
