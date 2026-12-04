// The voice window's engine line: plain text where this device cannot change
// the server, otherwise a quiet button opening the ready listening choices.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button, ChevronDownIcon, CloudIcon, Icon, Menu, MonitorIcon, SmartphoneIcon,
  type LucideIcon, type MenuEntry,
} from "@polyth/web/ui";
import type { VoiceGuideView } from "@polyth/dictation";
import type { VoiceDeviceFacts } from "@polyth/dictation/voice-runtime";
import { formatVoiceString, type VoiceModeStrings } from "../src/strings.ts";
import type { VoiceModeController, VoiceModeSnapshot } from "./controller.ts";
import {
  engineChoices, engineInUse, engineLineText,
  type EngineChoice, type EngineInUse, type EnginePlace, type VoiceEngineSource,
} from "./engine.ts";

const PLACE_ICON: Record<EnginePlace, LucideIcon> = {
  computer: MonitorIcon,
  device: SmartphoneIcon,
  online: CloudIcon,
};

export interface VoiceEngineState {
  engine: EngineInUse;
  /** Null on a device that cannot change the server's settings. */
  choices: EngineChoice[] | null;
  refresh(): void;
  choose(offer: string): void;
  openSettings(): void;
}

interface Read {
  view: VoiceGuideView;
  canConfigure: boolean;
  device: VoiceDeviceFacts;
}

/** Reads the guide while the voice window is on screen. Null until it can be
 *  read, and again when it no longer can: nothing is shown rather than a guess. */
export function useVoiceEngine(
  source: VoiceEngineSource | undefined,
  controller: VoiceModeController,
  snapshot: VoiceModeSnapshot,
  strings: VoiceModeStrings,
  active: boolean,
): VoiceEngineState | null {
  const [read, setRead] = useState<Read | null>(null);
  const reads = useRef(0);
  const switching = useRef(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const available = !!source;

  const refresh = useCallback(() => {
    const current = sourceRef.current;
    if (!current) return;
    const id = ++reads.current;
    void Promise.all([current.load(), current.canConfigure(), current.device()])
      .then(([view, canConfigure, device]) => {
        if (id === reads.current) setRead(view?.selection && view.catalog ? { view, canConfigure, device } : null);
      })
      .catch(() => { if (id === reads.current) setRead(null); });
  }, []);

  // A new route usually means the server's answer moved too.
  useEffect(() => {
    if (active && available) refresh();
  }, [active, available, snapshot.route, refresh]);
  useEffect(() => {
    if (!active) setRead(null);
    return () => { reads.current++; };
  }, [active]);

  if (!active || !source || !read) return null;
  const facts = {
    ...read,
    recognition: source.recognition(),
    route: snapshot.route,
    routeOnDevice: snapshot.routeOnDevice === true,
    onDeviceSpeech: source.onDeviceSpeech(),
  };
  const engine = engineInUse(facts, strings);
  if (!engine) return null;
  const needs = source.needs();
  const choices = read.canConfigure ? engineChoices(facts, needs, engine.offer, strings) : null;
  return {
    engine,
    choices,
    refresh,
    openSettings: () => source.openSettings(),
    choose: (offer) => {
      const name = choices?.find((choice) => choice.offer === offer)?.label ?? offer;
      if (switching.current || offer === engine.offer) return;
      switching.current = true;
      const id = ++reads.current;
      void source.apply(offer, needs.languages)
        .then((view) => {
          source.switched();
          controller.refreshRoutes();
          if (id === reads.current) setRead({ ...read, view });
        })
        .catch(() => {
          controller.notice(formatVoiceString(strings.engineSwitchFailed, { engine: name }));
          refresh();
        })
        .finally(() => { switching.current = false; });
    },
  };
}

export default function EngineLine({ state, strings }: { state: VoiceEngineState; strings: VoiceModeStrings }) {
  const { engine, choices } = state;
  const text = engineLineText(engine, strings);
  const icon = engine.place ? PLACE_ICON[engine.place] : null;
  if (!choices) {
    return (
      <p className="voice-engine ui-meta voice-engine--text">
        {icon && <Icon icon={icon} size="sm" />}
        <span className="voice-engine-text">{text}</span>
      </p>
    );
  }
  const entries: MenuEntry[] = [
    { heading: strings.engineMenu },
    ...choices.map((choice): MenuEntry => ({
      id: choice.offer,
      label: choice.label,
      detail: choice.detail,
      kind: "radio",
      checked: choice.checked,
      onSelect: () => state.choose(choice.offer),
    })),
    "separator",
    { id: "voice-settings", label: strings.engineSettings, onSelect: state.openSettings },
  ];
  return (
    <Menu
      label={strings.engineMenu}
      entries={entries}
      className="voice-engine-menu"
      onOpenChange={(open) => { if (open) state.refresh(); }}
    >
      {(trigger) => (
        <Button
          {...trigger}
          variant="ghost"
          size="sm"
          className="voice-engine ui-meta"
          {...(icon ? { iconStart: icon } : {})}
          iconEnd={ChevronDownIcon}
        >
          {text}
        </Button>
      )}
    </Menu>
  );
}
