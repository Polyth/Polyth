import type { ComponentProps } from "react";
import AttachmentPills from "../AttachmentPills.tsx";
import type { useAttachmentTray } from "../../composer/attachmentTray.ts";

/** The next message's files: a row of the card between the model line and the
 *  editor (composer/attachmentTray.ts, composerAdaptive.css "Attachment tray"). */
export default function AttachmentTray({ tray, attachments, removed, onRemove, onRestore }: {
  tray: ReturnType<typeof useAttachmentTray>;
  attachments: ComponentProps<typeof AttachmentPills>["attachments"];
  removed: ComponentProps<typeof AttachmentPills>["removed"];
  onRemove: ComponentProps<typeof AttachmentPills>["onRemove"];
  onRestore: ComponentProps<typeof AttachmentPills>["onRestore"];
}) {
  return (
    <div
      ref={tray.ref}
      className="composer-tray"
      data-motion={tray.motion ?? undefined}
      inert={tray.motion === "close" ? true : undefined}
      onAnimationEnd={tray.settle}
    >
      <AttachmentPills
        attachments={attachments}
        removed={removed}
        onRemove={onRemove}
        onRestore={onRestore}
      />
    </div>
  );
}
