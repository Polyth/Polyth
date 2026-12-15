import {
  SERVER_ACCOUNT_REMOVAL_BUS,
  SERVER_JOINED_SPACES,
  SERVER_JOINED_TRANSPORTS,
  SERVER_PERSON_NOTICES,
  localOnlyRemoteAccess,
  packageDataDir,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { createJoinedSpaces } from "./joinedSpaces.ts";
import { joinedRoutes } from "./joinedRoutes.ts";
import { createAddressTransport } from "./addressTransport.ts";

/** Spaces joined on other Polyth servers. The core lives here; a transport
 *  (Polyth Link today) contributes how each connection is reached. */
export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const joined = createJoinedSpaces({
    rootDir: () => packageDataDir(host),
    // The chosen server name only: the host name is not the other server's business.
    deviceLabel: () => joined.serverName() || "Polyth server",
    notices: () => host.services.get(SERVER_PERSON_NOTICES),
  });
  host.services.provide(SERVER_JOINED_SPACES, { ...joined.service, serverName: () => joined.serverName() });
  host.services.provide(SERVER_JOINED_TRANSPORTS, joined.transports);

  const handle = joinedRoutes(joined);
  // This package's own transport: another server by its HTTPS address.
  const address = createAddressTransport({ rootDir: () => packageDataDir(host) });
  let addressRegistration: { dispose(): void } | undefined;
  let accountRemoval: { dispose(): void } | undefined;
  return {
    // No remote rules: a paired device never acts on a person's joined servers.
    remoteAccess: localOnlyRemoteAccess(["joined-servers"]),
    routes: async (request) => await handle(request),
    onEnable() {
      accountRemoval?.dispose();
      accountRemoval = host.services.get(SERVER_ACCOUNT_REMOVAL_BUS)?.subscribe(({ userId }) => joined.removeAccount(userId));
      addressRegistration?.dispose();
      addressRegistration = joined.transports.contribute(address);
      joined.start();
    },
    async onDisable() {
      accountRemoval?.dispose();
      accountRemoval = undefined;
      addressRegistration?.dispose();
      addressRegistration = undefined;
      await address.closeAll();
      await joined.stop();
    },
    stopIngress() {
      void joined.stop();
    },
  };
}
