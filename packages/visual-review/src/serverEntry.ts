// Visual review lives in the browser: marks are drawn there and leave as
// ordinary attachments of a message. The server side only makes the package
// known (its descriptor, its on/off switch); it has no routes and no data.
import { localOnlyRemoteAccess, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";

export default function registerPackage(_host: ServerPackageHost): ServerPackage {
  return { remoteAccess: localOnlyRemoteAccess(["visual-review"]) };
}
