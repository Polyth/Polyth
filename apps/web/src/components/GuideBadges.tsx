// "New" marks packages pin to the interface (`host.onboarding.badge`). Each
// follows the first visible match of its anchors: a dot on a small control
// (a rail icon) so the icon stays readable, a "New" tag on a wide one (a
// navigator row). Activating the marked control counts as meeting it. The
// marks are decorative: What's new is where the same news is read.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { OnboardingBadge } from "@polyth/web-sdk";
import { getGuideBadges, seeGuideBadge, subscribeGuideBadges } from "../guideSpotlight.ts";
import { resolveIntroAnchor } from "../shellIntro.ts";
import { tr } from "../i18n/index.ts";
import "./GuideBadges.css";

const REMEASURE_MS = 500;
/** Narrower anchors get the dot, wider ones the "New" tag. */
const TAG_MIN_WIDTH = 96;

interface Placed { id: string; left: number; top: number; tag: boolean; label: string; title?: string }

function place(badges: readonly OnboardingBadge[]): { placed: Placed[]; anchors: Map<string, HTMLElement> } {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const placed: Placed[] = [];
  const anchors = new Map<string, HTMLElement>();
  for (const badge of badges) {
    const element = resolveIntroAnchor(badge.anchors, document, viewport);
    if (!element) continue;
    anchors.set(badge.id, element);
    const rect = element.getBoundingClientRect();
    const tag = rect.width >= TAG_MIN_WIDTH;
    const rtl = document.documentElement.dir === "rtl";
    placed.push({
      id: badge.id,
      left: Math.round(tag ? (rtl ? rect.left + 8 : rect.right - 8) : (rtl ? rect.left + 4 : rect.right - 4)),
      top: Math.round(tag ? rect.top + rect.height / 2 : rect.top + 4),
      tag,
      label: badge.label ?? tr("guidebadges.new"),
      ...(badge.title ? { title: badge.title } : {}),
    });
  }
  return { placed, anchors };
}

const samePlaced = (a: Placed[], b: Placed[]): boolean =>
  a.length === b.length && a.every((p, i) => p.id === b[i]!.id && p.left === b[i]!.left && p.top === b[i]!.top && p.tag === b[i]!.tag && p.label === b[i]!.label);

export default function GuideBadges() {
  const badges = useSyncExternalStore(subscribeGuideBadges, getGuideBadges);
  const [placed, setPlaced] = useState<Placed[]>([]);

  useEffect(() => {
    if (!badges.length) { setPlaced([]); return; }
    let anchors = new Map<string, HTMLElement>();
    const measure = () => {
      const next = place(badges);
      anchors = next.anchors;
      setPlaced((current) => samePlaced(current, next.placed) ? current : next.placed);
    };
    // Capture: the control's own handler may move focus or unmount it.
    const onActivate = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      for (const [id, element] of anchors) if (element.contains(target)) seeGuideBadge(id);
    };
    measure();
    const timer = window.setInterval(measure, REMEASURE_MS);
    window.addEventListener("resize", measure);
    document.addEventListener("click", onActivate, true);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", measure);
      document.removeEventListener("click", onActivate, true);
    };
  }, [badges]);

  if (!placed.length) return null;
  return (
    <div className="guide-badges" aria-hidden="true">
      {placed.map((p) => (
        <span
          key={p.id}
          className={p.tag ? "guide-badge guide-badge--tag" : "guide-badge guide-badge--dot"}
          data-guide-badge={p.id}
          style={{ left: p.left, top: p.top }}
          title={p.title}
        >
          {p.tag ? p.label : null}
        </span>
      ))}
    </div>
  );
}
