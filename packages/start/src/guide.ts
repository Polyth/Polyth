// The handbook packages contribute (PACKAGE_GUIDES) and what Start makes of
// it: guide/ and news/ files for the agent, and news items for the
// interface's What's new modal, "New" marks and spotlights.
import type { Disposable } from "@polyth/contracts";
import {
  guideText,
  type GuideNewsItem,
  type PackageGuideContribution,
  type PackageGuideRegistry,
} from "@polyth/plugins";

/** Longest page the agent is handed; the rest is cut with a note. */
export const GUIDE_PAGE_MAX_CHARS = 6_000;
const MAX_NEWS_PER_PACKAGE = 12;
const MAX_SPOTLIGHT_STEPS = 6;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PLACE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
const NAME = /^[a-z][a-z-]{0,31}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function createGuideRegistry(onChange: () => void): PackageGuideRegistry {
  const entries = new Map<string, PackageGuideContribution>();
  return {
    register(contribution): Disposable {
      if (!ID.test(contribution.packageId)) throw Object.assign(new Error("invalid package id"), { code: "invalid-input" });
      entries.set(contribution.packageId, contribution);
      onChange();
      return {
        dispose: () => {
          if (entries.get(contribution.packageId) !== contribution) return;
          entries.delete(contribution.packageId);
          onChange();
        },
      };
    },
    list: () => [...entries.values()].sort((a, b) => a.packageId.localeCompare(b.packageId)),
  };
}

/** Stable key of one news item across packages. */
export const newsKey = (packageId: string, id: string): string => `${packageId}/${id}`;

/** A news item as the interface shows it: translated, validated. */
export interface StartNewsItem {
  key: string;
  packageId: string;
  date: string;
  title: string;
  body: string;
  media?: GuideNewsItem["media"];
  icon?: string;
  where?: string;
  device?: "phone" | "desktop";
  badge?: string[];
  spotlight?: Array<{ anchors: string[]; title: string; body: string; prefer?: "right" | "left" | "bottom" | "top"; place?: string }>;
  seen: boolean;
}

const selectors = (list: unknown): string[] | undefined => {
  if (!Array.isArray(list)) return undefined;
  const out = list.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 200).slice(0, 6);
  return out.length ? out : undefined;
};

const mediaOf = (media: GuideNewsItem["media"]): GuideNewsItem["media"] | undefined => {
  if (!media) return undefined;
  if (media.kind === "pattern" && /^[a-z-]{1,32}$/.test(media.pattern)) return media;
  // Only same-origin paths or https pictures: a modal never loads http or data from a package.
  if (media.kind === "image" && (/^\/[^/]/.test(media.src) || /^https:\/\//.test(media.src))) return media;
  return undefined;
};

/** Every valid news item, newest first, translated for `locale`. */
export function newsItems(contributions: readonly PackageGuideContribution[], locale: string, seen: ReadonlySet<string>): StartNewsItem[] {
  const out: StartNewsItem[] = [];
  for (const contribution of contributions) {
    for (const item of (contribution.news ?? []).slice(0, MAX_NEWS_PER_PACKAGE)) {
      if (!ID.test(item.id) || !DATE.test(item.date)) continue;
      const key = newsKey(contribution.packageId, item.id);
      const media = mediaOf(item.media);
      const badge = selectors(item.badge);
      const spotlight = (item.spotlight ?? []).slice(0, MAX_SPOTLIGHT_STEPS).flatMap((step) => {
        const anchors = selectors(step.anchors) ?? [];
        return [{
          anchors,
          title: guideText(step.title, locale).slice(0, 120),
          body: guideText(step.body, locale).slice(0, 400),
          ...(step.prefer ? { prefer: step.prefer } : {}),
          ...(step.place && PLACE.test(step.place) ? { place: step.place } : {}),
        }];
      });
      out.push({
        key,
        packageId: contribution.packageId,
        date: item.date,
        title: guideText(item.title, locale).slice(0, 120),
        body: guideText(item.body, locale).slice(0, 600),
        ...(media ? { media } : {}),
        ...(item.icon && NAME.test(item.icon) ? { icon: item.icon } : {}),
        ...(item.where ? { where: guideText(item.where, locale).slice(0, 80) } : {}),
        ...(item.device === "phone" || item.device === "desktop" ? { device: item.device } : {}),
        ...(badge ? { badge } : {}),
        ...(spotlight.length ? { spotlight } : {}),
        seen: seen.has(key),
      });
    }
  }
  // Packages come by id and their items as listed; the sort is stable.
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** guide/ and news/ files (paths under START_DIR) for one person. */
export function guideFiles(
  contributions: readonly PackageGuideContribution[],
  locale: string,
  seen: ReadonlySet<string>,
): Record<string, string> {
  const files: Record<string, string> = {};
  const index = ["# Handbook index", "One line per area. Read only the page you need.", ""];
  for (const contribution of contributions) {
    const title = oneLine(guideText(contribution.title, locale));
    const summary = oneLine(guideText(contribution.summary, locale));
    const keywords = (contribution.keywords ?? []).slice(0, 12).map(oneLine).join(", ");
    index.push(`- guide/${contribution.packageId}.md: ${title}: ${summary}${keywords ? ` [${keywords}]` : ""}`);
    let page = guideText(contribution.page, locale).trim();
    if (page.length > GUIDE_PAGE_MAX_CHARS) page = `${page.slice(0, GUIDE_PAGE_MAX_CHARS)}\n\n(cut: the rest is in the interface)`;
    files[`guide/${contribution.packageId}.md`] = `# ${title}\n\n${page}\n`;
  }
  files["guide/_index.md"] = `${index.join("\n")}\n`;
  const news = newsItems(contributions, locale, seen);
  const lines = ["# What's new", "Newest first. [new] = the person has not opened it yet. guide = link that opens its visual guide.", ""];
  for (const item of news.slice(0, 40)) {
    lines.push(`- ${item.seen ? "" : "[new] "}${item.date} ${item.key}: ${oneLine(item.title)}. ${oneLine(item.body)}${item.device ? ` (${item.device} only)` : ""}${item.spotlight ? ` (guide: polyth://guide/${item.key})` : ""}`);
  }
  if (!news.length) lines.push("Nothing announced yet.");
  files["news/_index.md"] = `${lines.join("\n")}\n`;
  return files;
}
