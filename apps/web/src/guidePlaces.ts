// The places of the shell itself that a guide step can open first (`step.place`,
// guideSpotlight.ts): the chat with its composer, and the phone composer while
// one of its two looks is being arranged. Packages register their own through
// `host.onboarding.guidePlace`.
import { requestMobileRailEdit, type MobileRailView } from "./composer/mobileRail.ts";
import { registerGuidePlace } from "./guideSpotlight.ts";
import { getShellMode } from "./responsiveShell.ts";
import { closePackageWindow, closePage } from "./store.ts";

function showChat(): boolean {
  closePackageWindow();
  closePage();
  return true;
}

function arrange(view: MobileRailView): boolean {
  if (getShellMode() !== "phone") return false;
  showChat();
  // A composer that was behind a page listens once it is on screen.
  requestAnimationFrame(() => requestAnimationFrame(() => requestMobileRailEdit(view)));
  return true;
}

export function installGuidePlaces(): () => void {
  const offs = [
    registerGuidePlace("chat/composer", showChat),
    registerGuidePlace("composer/compact", () => arrange("compact")),
    registerGuidePlace("composer/full", () => arrange("full")),
  ];
  return () => { for (const off of offs) off(); };
}
