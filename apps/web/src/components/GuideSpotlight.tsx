// A package's spotlight guide over the live shell ("Show me" in What's new):
// the same spotlight, hand-drawn arrow and caption card as the interface tour
// (ShellIntroTour, whose styles it shares), one step per control. It owns the
// store overlay ("onboarding") while open, so no other modal stacks with it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  closeGuideSpotlight,
  getGuideSpotlight,
  nextGuideSpotlightStep,
  setGuideSpotlightStep,
  subscribeGuideSpotlight,
} from "../guideSpotlight.ts";
import {
  introArrowPath,
  placeIntroCard,
  resolveIntroAnchor,
  type IntroArrow,
  type IntroCardPlacement,
  type IntroRect,
} from "../shellIntro.ts";
import { installGuidePlaces } from "../guidePlaces.ts";
import { getState, setOverlay, useStore } from "../store.ts";
import { tr } from "../i18n/index.ts";
import { Button } from "./ui/index.ts";
import { safeInsets } from "./ui/useAnchoredPosition.ts";
import { useModalSurface } from "./a11y/Dialog.tsx";
import "./ShellIntroTour.css";

const SPOTLIGHT_PAD = 6;
const REMEASURE_MS = 300;

interface Layout { target: IntroRect | null; card: IntroCardPlacement; arrow: IntroArrow | null }

const rectOf = (rect: DOMRect): IntroRect => ({
  left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height),
});

const same = (a: Layout | null, b: Layout): boolean =>
  !!a && a.card.side === b.card.side && a.card.left === b.card.left && a.card.top === b.card.top
  && a.arrow?.line === b.arrow?.line
  && (a.target === b.target || (!!a.target && !!b.target && a.target.left === b.target.left && a.target.top === b.target.top
    && a.target.width === b.target.width && a.target.height === b.target.height));

export default function GuideSpotlight() {
  const state = useSyncExternalStore(subscribeGuideSpotlight, getGuideSpotlight);
  const overlay = useStore((s) => s.overlay);
  const open = state !== null;
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const claimed = useRef(false);
  const openedPlaces = useRef(0);
  const [layout, setLayout] = useState<Layout | null>(null);
  useEffect(() => installGuidePlaces(), []);
  const step = state ? state.steps[state.step] : undefined;
  const index = state?.step ?? 0;
  const total = state?.steps.length ?? 0;
  const opened = state?.opened ?? 0;
  const last = index === total - 1;

  // One overlay at a time: another one taking over ends the guide.
  useEffect(() => {
    if (!open) {
      if (claimed.current && getState().overlay === "onboarding") setOverlay(null);
      claimed.current = false;
      openedPlaces.current = 0;
      return;
    }
    // The guide itself opened a place, which closed every overlay.
    const moved = opened !== openedPlaces.current;
    openedPlaces.current = opened;
    if (!claimed.current || moved) {
      claimed.current = true;
      if (overlay !== "onboarding") setOverlay("onboarding");
      return;
    }
    if (overlay !== "onboarding") {
      claimed.current = false;
      closeGuideSpotlight();
    }
  }, [open, opened, overlay]);

  useModalSurface({
    open,
    onClose: closeGuideSpotlight,
    containerRef: cardRef,
    isolationRootRef: rootRef,
    initialFocus: ".shell-intro-primary",
  });

  const measure = useCallback(() => {
    const card = cardRef.current;
    if (!card || !step) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const anchor = resolveIntroAnchor(step.anchors, document, viewport);
    const target = anchor ? rectOf(anchor.getBoundingClientRect()) : null;
    const size = { width: card.offsetWidth, height: card.offsetHeight };
    const placement = placeIntroCard(target, size, viewport, step.prefer ?? "bottom", safeInsets());
    const arrow = target ? introArrowPath({ left: placement.left, top: placement.top, ...size }, target) : null;
    const next: Layout = { target, card: placement, arrow };
    setLayout((current) => same(current, next) ? current : next);
  }, [step]);

  useLayoutEffect(() => {
    if (!open) { setLayout(null); return; }
    measure();
    window.addEventListener("resize", measure);
    const timer = window.setInterval(measure, REMEASURE_MS);
    return () => {
      window.removeEventListener("resize", measure);
      window.clearInterval(timer);
    };
  }, [open, measure]);

  if (!state || !step) return null;
  const target = layout?.target ?? null;
  const placement = layout?.card;
  const key = `${index}:${step.title}`;

  return (
    <div
      ref={rootRef}
      className="shell-intro guide-spotlight"
      data-placement={placement?.side ?? "center"}
      data-measured={layout ? "true" : undefined}
    >
      {target ? (
        <div
          className="shell-intro-spotlight"
          aria-hidden="true"
          style={{
            left: target.left - SPOTLIGHT_PAD,
            top: target.top - SPOTLIGHT_PAD,
            width: target.width + SPOTLIGHT_PAD * 2,
            height: target.height + SPOTLIGHT_PAD * 2,
          }}
        >
          <span key={key} className="shell-intro-ping" />
        </div>
      ) : <div className="shell-intro-scrim" aria-hidden="true" />}
      {layout?.arrow && (
        <svg className="shell-intro-arrow" aria-hidden="true" focusable="false">
          <g key={`${key}:${layout.card.side}`}>
            <path className="shell-intro-arrow-line" d={layout.arrow.line} pathLength={1} />
            <path className="shell-intro-arrow-head" d={layout.arrow.head} />
          </g>
        </svg>
      )}
      <div
        ref={cardRef}
        className="shell-intro-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-spotlight-title"
        aria-describedby="guide-spotlight-copy"
        tabIndex={-1}
        style={placement ? { left: placement.left, top: placement.top } : undefined}
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          const forward = (event.key === "ArrowRight") !== (document.documentElement.dir === "rtl");
          if (forward) { if (!last) setGuideSpotlightStep(index + 1); } else setGuideSpotlightStep(index - 1);
        }}
      >
        <div className="shell-intro-body" key={key}>
          {total > 1 && (
            <span className="shell-intro-kicker">
              <span className="shell-intro-count">{tr("shellintro.stepCount", { step: index + 1, total })}</span>
            </span>
          )}
          <h2 id="guide-spotlight-title">{step.title}</h2>
          <p className="shell-intro-copy" id="guide-spotlight-copy">{step.body}</p>
        </div>
        <div className="shell-intro-foot">
          <div className="shell-intro-dots" role="group" aria-label={tr("shellintro.steps")}>
            {total > 1 && state.steps.map((item, i) => (
              <button
                key={`${i}:${item.title}`}
                type="button"
                className={`shell-intro-dot${i === index ? " active" : ""}`}
                aria-label={tr("shellintro.goToStep", { step: i + 1, total })}
                aria-current={i === index ? "step" : undefined}
                onClick={() => setGuideSpotlightStep(i)}
              />
            ))}
          </div>
          <div className="shell-intro-actions">
            {index > 0
              ? <Button variant="ghost" onClick={() => setGuideSpotlightStep(index - 1)}>{tr("common.back")}</Button>
              : <Button variant="ghost" onClick={closeGuideSpotlight}>{tr("shellintro.skip")}</Button>}
            <Button variant="primary" className="shell-intro-primary" onClick={nextGuideSpotlightStep}>
              {last ? tr("common.done") : tr("common.next")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
