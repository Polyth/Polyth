import { useEffect, useState } from "react";
import type { HarnessSnapshot } from "@polyth/contracts";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { contextStrings } from "./strings.ts";

const api = createApiTransport();
const HARNESS_ID = "claude";

/** Where the connectors this page does not count are switched off. Shown only
 *  when Claude Code, the one harness that loads them, is installed. */
export default function ClaudeConnectorsRow({ host }: { host: WebPackageHost }) {
  const t = contextStrings(host.ui.locale.get());
  const { Button } = host.ui.components;
  const [installed, setInstalled] = useState(false);
  useEffect(() => {
    let live = true;
    void api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?harnessId=${HARNESS_ID}`)
      .then((rows) => { if (live) setInstalled(rows.some((row) => row.identity.id === HARNESS_ID && row.availability.installed)); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  if (!installed) return null;
  return (
    <Row label={t.connectors} hint={t.connectorsHint}>
      <Button size="sm" onClick={() => host.navigation.openSettingsPage("harnesses", { itemId: HARNESS_ID })}>{t.connectorsOpen}</Button>
    </Row>
  );
}
