import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { withSurfaceContent } from "@polyth/web-sdk/surface-content";
import { CREATIVE_STUDIO_PACKAGE_ID, CREATIVE_STUDIO_PURPOSE } from "../src/index.ts";
import ReturnToStudio from "./ReturnToStudio.tsx";
import { startStudioChat } from "./start.ts";
import StudioView from "./StudioView.tsx";
import { studioStrings } from "./strings.ts";
import "./styles.css";

export default defineWebPackage((host) => () => {
  const t = studioStrings(host.ui.locale.get());
  const off = [
    host.surfaces.register({
      id: CREATIVE_STUDIO_PACKAGE_ID,
      title: t.title,
      shortLabel: t.shortLabel,
      description: t.surfaceDescription,
      capabilityId: CREATIVE_STUDIO_PACKAGE_ID,
      order: 7,
      component: (props) => createElement(StudioView, { ...props, host }),
      presentation: withSurfaceContent({
        kind: "workspace",
        defaultRatio: 0.6,
        minWidth: 380,
        minHeight: 320,
        preferredMaxWidth: 1400,
        keepAlive: true,
        escape: "close",
      }, "workspace"),
    }),
    // Each video is a chat of its own kind: it lists among every other chat
    // with the clapperboard, and opening it opens the studio over it (the
    // studio talks to that chat and reveals it on request). Older hosts
    // without kinds still open the studio as a window.
    ...(host.sessions.registerKind ? [host.sessions.registerKind({
      purpose: CREATIVE_STUDIO_PURPOSE,
      label: t.kindLabel,
      icon: "clapperboard",
      surface: CREATIVE_STUDIO_PACKAGE_ID,
    })] : []),
    host.slots.register({
      slot: "session.composer.before",
      id: `${CREATIVE_STUDIO_PACKAGE_ID}.return`,
      order: -20,
      render: (props) => createElement(ReturnToStudio, { host, sessionId: typeof props.sessionId === "string" ? props.sessionId : null }),
    }),
    host.capabilities.register({
      id: CREATIVE_STUDIO_PACKAGE_ID,
      label: t.title,
      plainDescription: t.capabilityDescription,
      keywords: ["video", "music video", "clip", "animation", "storyboard", "three.js", "canvas", "svg", "ffmpeg", "кліп", "відео"],
      standardTier: "more",
      standardRank: 6,
      open: () => startStudioChat(host),
      available: () => true,
    }),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
