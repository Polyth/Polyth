// Header action on a shell code fence (`session.code.actions`). Opens the
// session's terminal and types the block; the person presses Enter.
import type { CodeBlockActionSlotContext, WebPackageHost } from "@polyth/web-sdk";
import { Button, TerminalIcon } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { requestTypeIntoTerminal, shellBlockFromFence } from "./typeIntoTerminal.ts";

export default function RunInTerminalAction({ host, context }: { host: WebPackageHost; context: CodeBlockActionSlotContext }) {
  const block = context.streaming || !context.sessionId ? null : shellBlockFromFence(context.lang, context.text);
  if (!block || !context.sessionId) return null;
  const sessionId = context.sessionId;
  return (
    <Button
      size="sm"
      variant="ghost"
      iconStart={TerminalIcon}
      title={tr(block.multiline ? "terminalview.runInTerminalHintMany" : "terminalview.runInTerminalHint")}
      onClick={() => {
        requestTypeIntoTerminal(sessionId, block, () => {
          host.notifications?.show({
            id: "terminal.run-in-terminal.refused",
            kind: "warning",
            title: tr("terminalview.runInTerminalRefused"),
            body: tr("terminalview.runInTerminalRefusedBody"),
          });
        });
        host.navigation.openWorkspacePane("terminal");
      }}
    >
      {tr("terminalview.runInTerminal")}
    </Button>
  );
}
