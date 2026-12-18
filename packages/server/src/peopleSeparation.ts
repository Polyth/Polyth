// People separation (Spaces §14.7): the instance owner may keep a person apart
// (`AccountLimits.separated`, set when the account is created or later on the
// person's page). A process Polyth starts for such a person (a harness, a
// terminal, a bounded shell run) takes its Git, GitHub, GnuPG and SSH identity
// from that person's private home instead of the host account the server runs
// under.
//
//   <dataDir>/people/<userId>/home/          the person's private home (0700)
//
// One person is separated and another is not on the same server; nobody is by
// default. This is a default for well-behaved tools, not containment; the
// kernel sandbox builds on the same decision.
import { ensurePersonHome } from "./people.ts";

export interface PeopleSeparation {
  /**
   * The private home a process started for this person takes its identity
   * from. Undefined for a person the owner does not keep apart, for the
   * instance owner, and for anything that is not a person (system work, an
   * unknown or missing id): those keep the host environment.
   */
  homeFor(userId: string | undefined, spaceId: string | undefined): string | undefined;
}

interface PeopleSeparationOptions {
  dataDir: string;
  /** Canonical instance ownership; true on a pre-canonical single-person installation. */
  isInstanceOwner(userId: string, spaceId: string | undefined): boolean;
  /** The owner's choice for this account. A corrupt stored row reads as
   *  separated (the limits store fails closed), never as open. */
  separated(userId: string): boolean;
}

// Same shape as the people store's ids: `system:*` principals are not people.
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function createPeopleSeparation(opts: PeopleSeparationOptions): PeopleSeparation {
  return {
    homeFor(userId, spaceId) {
      if (typeof userId !== "string" || !PERSON_ID.test(userId)) return undefined;
      // An owner has no limits; asked first so a stale row can never bind them.
      if (opts.isInstanceOwner(userId, spaceId)) return undefined;
      if (!opts.separated(userId)) return undefined;
      return ensurePersonHome(opts.dataDir, userId);
    },
  };
}
