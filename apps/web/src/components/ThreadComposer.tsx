// The chat's composer for a thread that keeps its own words (an agent's
// conversation): the same card, model line, field, Add menu, rail and Send, in
// the same places and under the same class names, so whatever shapes the chat's
// composer shapes this one: every theme, the phone's resting line that opens
// into the card, a quote drawn as a quote. The full Composer is bound to the
// active chat (its session, draft and buses) and cannot stand here; what is
// about that chat alone (its queue, modes, slash commands, package buttons on
// the rail) has no place in another thread and is left out. Its few styles are
// in composerAdaptive.css: only packages draw it, and a style reached from no
// shell module is never loaded.
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { fitComposerEditor } from "../composerAutoGrow.ts";
import { composerLayoutState, composerStateClass } from "../composerLayout.ts";
import { useComposerMorph } from "../composerMorph.ts";
import { commitComposingWord, useComposerDisengage } from "../composer/composerTouch.ts";
import { attachSendPress } from "../composer/sendPress.ts";
import { tapFeedback } from "../haptics.ts";
import { Icon } from "../icons.tsx";
import { tr } from "../i18n/index.ts";
import { useViewportMetrics } from "../mobileViewport.ts";
import { modKeyLabel } from "../settings.ts";
import { listSlots } from "../slots.ts";
import ComposerAddMenu from "./ComposerAddMenu.tsx";
import { useThreadWords, type ThreadWordsProps } from "./composer/threadWords.ts";
import AdaptiveTextInput from "./input/AdaptiveTextInput.tsx";
import SlotHost, { useSlotVersion } from "./slots/SlotHost.ts";
import { CloseIcon, GlassDock, Icon as Glyph, type MenuAction } from "./ui/index.ts";

/** A click that began on Send may end on the Stop that took its place. */
const STOP_PRESS_MS = 1000;

export interface ThreadComposerProps extends ThreadWordsProps {
  /** The line over the words, where the chat says what answers: its model and effort. */
  config?: ReactNode;
  /** What answers is at work: with nothing written, Send is Stop. */
  stop?: (() => Promise<unknown> | void) | null;
}

export default function ThreadComposer(props: ThreadComposerProps) {
  const { files, voice, menu, chip, disabled, className, config, stop } = props;
  const root = useRef<HTMLFormElement | null>(null);
  const { field, input, heard, name, phone, shortcut, text, hasDraft, attached, focused, setFocused, blocked, sending, submit } = useThreadWords(props, root, true);
  const band = useViewportMetrics().height;
  useSlotVersion();

  // ---- the shape: the chat's own ----
  const state = composerLayoutState({ phoneLayout: phone, inputFocused: focused, shellMode: !!chip, hasDraft: hasDraft || attached.open });
  useComposerDisengage(root, focused, setFocused);
  // Before the morph: the card is measured as it will settle.
  useLayoutEffect(() => {
    const el = input.current?.element();
    if (!el) return;
    fitComposerEditor(el, root.current, { phone, visible: band || window.innerHeight });
    if (!heard.current) return;
    heard.current = false;
    el.scrollTop = el.scrollHeight;
  }, [text, focused, state, phone, band, attached.open]);
  const presented = useComposerMorph(root, state !== "phone-resting", state !== "desktop");

  // ---- Send and Stop ----
  const send = useRef(submit);
  send.current = submit;
  const sendRef = useCallback((button: HTMLButtonElement | null) => (button
    ? attachSendPress(button, { holdMs: () => 0, onSend: () => send.current(), onDraft: () => undefined })
    : undefined), []);
  const [stopping, setStopping] = useState(false);
  const stopPressed = useRef(0);
  const halt = (event: MouseEvent): void => {
    if (!stop || stopping) return;
    if (event.detail !== 0 && Date.now() - stopPressed.current > STOP_PRESS_MS) return;
    tapFeedback();
    setStopping(true);
    void Promise.resolve(stop()).catch(() => undefined).finally(() => setStopping(false));
  };
  const sendKey = shortcut === "none" ? `${modKeyLabel()}↵` : shortcut === "shift-enter" ? "⇧↵" : "↵";
  const primary = stop && !hasDraft ? (
    <button
      type="button"
      // The chat's classes, all three: the last one keeps the touch target to the button.
      className="stop composer-stop-primary context-liquid-host"
      title={tr("composer.stopTheCurrentResponse")}
      aria-label={tr("composer.stopTheCurrentResponse")}
      aria-busy={stopping || undefined}
      disabled={stopping}
      onPointerDown={() => { stopPressed.current = Date.now(); }}
      onClick={halt}
    >
      <Icon.stop /><span className="composer-action-label">{tr("common.stop")}</span>
    </button>
  ) : (
    <button
      type="button"
      className="send"
      ref={sendRef}
      title={`${tr("composer.sendMessage")} (${sendKey})`}
      aria-label={tr("composer.sendMessage")}
      aria-busy={sending || undefined}
      disabled={blocked}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className="send-plane" aria-hidden="true"><Icon.send /></span>
    </button>
  );

  // ---- the rail ----
  const ways = (menu?.entries ?? []).filter((entry): entry is MenuAction => typeof entry !== "string" && "onSelect" in entry);
  const add = (files || ways.length > 0) && (
    <ComposerAddMenu
      direction="up"
      own={ways}
      files={files && { busy: attached.busy, off: attached.off }}
      disabled={disabled}
      onUpload={() => attached.pick("files")}
      onChoosePhotos={() => attached.pick("photos")}
      onTakePhoto={() => attached.pick("camera")}
    />
  );
  const mic = voice && listSlots("composer.voice").length > 0 && <SlotHost slot="composer.voice" />;
  const cell = (id: string, resting: "add" | "quick", order: number, content: ReactNode) => (
    <div className="mobile-composer-cell" data-run="start" data-launcher-id={id} data-resting={resting} style={{ "--rest-order": order } as CSSProperties}>
      <div className="mobile-composer-launcher">{content}</div>
    </div>
  );

  return (
    <form
      ref={root}
      // A touch on any control here, or on a picker it opens, acts on the first
      // tap and leaves the software keyboard open (mobileViewport.ts).
      data-keep-keyboard=""
      data-guide="field"
      onPointerDownCapture={(event) => commitComposingWord(event, input.current)}
      style={phone && band > 0 ? { "--composer-band": `${band}px` } as CSSProperties : undefined}
      className={`composer composer-simple composer-focus-light thread-composer${composerStateClass(state, { presented, inputFocused: focused, hasDraft })}${className ? ` ${className}` : ""}`}
      aria-label={name}
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <GlassDock className={`composer-card${chip ? " is-composer-mode" : ""}`}>
        {attached.question}
        {config && <div className="composer-config composer-config-row" data-guide="field:controls">{config}</div>}
        {attached.tray}
        <div className="composer-input" data-private="">
          {chip && (
            <div className="composer-mode-chip-row">
              <span className="composer-mode-chip">
                <span className="composer-mode-chip-icon" aria-hidden="true"><Glyph icon={chip.icon} size="sm" /></span>
                <span className="composer-mode-chip-label ui-ellipsis">{chip.label}</span>
                <button
                  type="button"
                  className="composer-mode-chip-leave"
                  aria-label={chip.removeLabel}
                  title={chip.removeLabel}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { chip.onRemove(); input.current?.focus(); }}
                ><Glyph icon={CloseIcon} size="sm" /></button>
              </span>
            </div>
          )}
          <AdaptiveTextInput {...field} rows={3} className="composer-editor" />
        </div>
        {attached.inputs}
        {phone ? (
          <div className="composer-rail mobile-composer-rail" data-resting={!presented || undefined}>
            <div className="mobile-composer-launchers">
              <div className="mobile-composer-run" data-run-box="start">
                {add && cell("host:add", "add", 10, add)}
                {mic && cell("voice", "quick", 30, mic)}
              </div>
            </div>
            <div className="mobile-composer-primary"><span className="composer-primary">{primary}</span></div>
          </div>
        ) : (
          <div className="composer-rail">
            <span className="composer-leading-zone">
              {add}
              <span className="composer-extensions">{mic}</span>
            </span>
            <div className="composer-actions"><span className="composer-primary">{primary}</span></div>
          </div>
        )}
      </GlassDock>
    </form>
  );
}
