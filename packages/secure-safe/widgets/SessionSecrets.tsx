// The credential form of one chosen session, for a page that shows its requests
// outside the session's timeline (`session.secret.requests`). It is the form
// every chat shows: the value goes to the vault and never through the page.
import { useSessionRequests } from "../../../apps/web/src/sessionRequests.ts";
import CredentialVaultCard from "./CredentialVaultCard.tsx";

export default function SessionSecrets({ sessionId, requestIds = [] }: {
  sessionId: string;
  /** Which of them; without any, all that are open. */
  requestIds?: readonly string[];
}) {
  const { secrets } = useSessionRequests(sessionId, requestIds, (model) => model.secrets);
  return (
    <CredentialVaultCard
      secrets={secrets.filter(({ requestId, status }) => status === "pending" && (!requestIds.length || requestIds.includes(requestId)))}
    />
  );
}
