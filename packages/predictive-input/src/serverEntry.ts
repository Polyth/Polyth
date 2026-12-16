import type { ServerPackage, ServerPackageHost } from "@polyth/plugins";

// Predictive input runs in the browser: it reads the signed-in person's own
// prompts through the host's prompt-history route and keeps nothing on the
// server. This entry exists so the package is discovered and can be switched
// on and off like any other.
export default function registerPackage(_host: ServerPackageHost): ServerPackage {
  return {};
}
