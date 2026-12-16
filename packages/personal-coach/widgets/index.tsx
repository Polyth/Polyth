import { defineWebPackage } from "@polyth/web-sdk";
import coachEntry from "./main.tsx";

export * from "./main.tsx";

/** Canonical package entry. Coach is a project template (`main.tsx` registers
 * it, its page and the surfaces); there is no project-context seed, because the
 * Coach view and its widgets only make sense inside a Coach project, which the
 * template already starts on its page. */
export default defineWebPackage((host) => coachEntry(host));
