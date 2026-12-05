import type { ComponentProps } from "react";
import ContextPie from "../ContextPie.tsx";

type PieProps = ComponentProps<typeof ContextPie>;

/** The context pie on the effort line; on a resting phone the line is hidden
 *  and only the pie stays, right after Add. Compaction is offered only where
 *  the runtime reports features (`onCompact` present). */
export default function ComposerContextPie({
  gauge, phone, sessionId, projectId, privateChat, pressureLevel, memory, compaction,
}: {
  gauge: PieProps["gauge"];
  phone: boolean;
  sessionId: string;
  projectId: string;
  privateChat: boolean | undefined;
  pressureLevel: number | undefined;
  memory: PieProps["memory"] | null;
  compaction: { pending: boolean; disabled: boolean; run: () => void } | null;
}) {
  return (
    <ContextPie
      gauge={gauge}
      phone={phone}
      sessionId={sessionId}
      projectId={projectId}
      privateChat={privateChat}
      pressureLevel={pressureLevel}
      {...(memory ? { memory } : {})}
      {...(compaction ? { compact: compaction } : {})}
    />
  );
}
