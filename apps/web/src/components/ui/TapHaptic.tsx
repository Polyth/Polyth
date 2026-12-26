// The one haptic an iOS browser or Home Screen web app can play: the system
// tick of a native switch (`<input type="checkbox" switch>`). WebKit plays it
// only for the finger's own tap on the switch or on its label (iOS 26.5 closed
// every scripted way), so a control that should be felt carries this
// transparent label as its last child, over its whole face.
//
// The finger's click lands on the label. It is kept from the control until the
// switch has toggled, because the action may unmount the control (a menu that
// closes, a mode that ends) and WebKit drops the tick with it. Then the control
// gets an ordinary click. Everywhere else this renders nothing and
// `haptics.ts` plays the feedback from the handler.
import { useCallback, useSyncExternalStore } from "react";
import { subscribeHapticsMode, tapHapticWanted } from "../../haptics.ts";

/** An engine that never toggles the switch must not cost the tap. */
const TOGGLE_WAIT_MS = 40;

function carryTap(label: HTMLLabelElement): () => void {
  const input = label.querySelector("input")!;
  let tap: MouseEvent | null = null;
  let wait: ReturnType<typeof setTimeout> | undefined;
  const pass = () => {
    clearTimeout(wait);
    const from = tap;
    tap = null;
    if (!from) return;
    label.parentElement?.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, view: window, detail: from.detail || 1, clientX: from.clientX, clientY: from.clientY,
    }));
  };
  const onLabel = (event: MouseEvent) => {
    event.stopPropagation();
    // The label's own click on the switch comes through here too.
    if (event.target === input) return;
    tap = event;
    clearTimeout(wait);
    wait = setTimeout(pass, TOGGLE_WAIT_MS);
  };
  const onChange = (event: Event) => {
    event.stopPropagation();
    pass();
  };
  label.addEventListener("click", onLabel);
  input.addEventListener("change", onChange);
  return () => {
    clearTimeout(wait);
    label.removeEventListener("click", onLabel);
    input.removeEventListener("change", onChange);
  };
}

/** `type` and the non-standard `switch` attribute of WebKit's native switch. */
const SWITCH = { type: "checkbox", switch: "" };

/** Last child of a `<button>`. Leave it out while the button is disabled. */
export default function TapHaptic() {
  const wanted = useSyncExternalStore(subscribeHapticsMode, tapHapticWanted, () => false);
  const attach = useCallback((label: HTMLLabelElement | null) => (label ? carryTap(label) : undefined), []);
  if (!wanted) return null;
  return <label ref={attach} className="tap-haptic" aria-hidden="true"><input {...SWITCH} tabIndex={-1} /></label>;
}
