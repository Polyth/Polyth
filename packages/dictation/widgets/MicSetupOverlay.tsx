// The popover on the composer mic (a bottom sheet on the phone) that says why
// pressing it cannot dictate yet and offers the one way forward.
import { useEffect, useRef, type RefObject } from "react";
import { Button, ResponsiveOverlay } from "@polyth/web/ui";
import { focusUnlessKeyboardHeld } from "../../../apps/web/src/mobileViewport.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import type { MicSetupAction, MicSetupContent } from "./micSetup.ts";

export default function MicSetupOverlay({ content, anchorRef, restoreFocusRef, onAction, onClose }: {
  content: MicSetupContent;
  anchorRef: RefObject<HTMLElement | null>;
  /** The mic button: focus goes back to it on every way out. */
  restoreFocusRef: RefObject<HTMLElement | null>;
  onAction(action: MicSetupAction): void;
  onClose(): void;
}) {
  // The sheet draws the title in its own header.
  const sheet = useShellMode() === "phone";
  // The anchored surface is hidden until it is placed, so the first button is
  // focused a frame later. A keyboard held by the composer keeps its focus.
  const primaryRef = useRef<HTMLButtonElement>(null);
  const primary = content.actions[0]?.id;
  useEffect(() => {
    const frame = requestAnimationFrame(() => focusUnlessKeyboardHeld(primaryRef.current));
    return () => cancelAnimationFrame(frame);
  }, [primary]);
  return (
    <ResponsiveOverlay
      open
      onClose={onClose}
      title={content.title}
      anchorRef={anchorRef}
      restoreFocusRef={restoreFocusRef}
      phone="sheet"
      side="up"
      className="mic-setup"
    >
      <div className="mic-setup-content">
        {!sheet && <h2 className="mic-setup-title">{content.title}</h2>}
        <p className="mic-setup-body">{content.body}</p>
        {content.note && <p className="mic-setup-note">{content.note}</p>}
        {content.actions.length > 0 && (
          <div className="mic-setup-actions">
            {content.actions.map((action, index) => (
              <Button
                key={action.id}
                variant={index === 0 ? "primary" : "ghost"}
                size="md"
                data-mic-setup={action.id}
                {...(index === 0 ? { ref: primaryRef, "data-sheet-focus": true } : {})}
                onClick={() => onAction(action.id)}
              >
                {action.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </ResponsiveOverlay>
  );
}
