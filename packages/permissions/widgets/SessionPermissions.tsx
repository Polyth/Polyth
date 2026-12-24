// The permission card of one chosen session, for a page that shows its requests
// outside the session's timeline (`session.permission.requests`). It is the card
// every chat shows, read from the session's canonical events, so a decision and
// what it offers cannot differ from the chat's.
import { useSessionRequests } from "../../../apps/web/src/sessionRequests.ts";
import PermissionBanner, { type PermissionNotesSlot } from "./PermissionBanner.tsx";

export default function SessionPermissions({ sessionId, requestIds = [], Slot }: {
  sessionId: string;
  requestIds?: readonly string[];
  Slot?: PermissionNotesSlot;
}) {
  const { permissions } = useSessionRequests(sessionId, requestIds, (model) => model.permissions);
  const pending = permissions.filter((request) => request.status === "pending");
  return <PermissionBanner permissions={pending} {...(Slot ? { Slot } : {})} />;
}
