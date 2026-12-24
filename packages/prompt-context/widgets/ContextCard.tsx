import { useEffect, useState } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { approxTokens, CONTEXT_REPORT_PATH, FULL_PROFILE_ID, type ContextPolicySnapshot, type ContextReport } from "../src/types.ts";
import { CONTEXT_POLICY_PATH } from "../src/types.ts";
import { compactCount, contextStrings, fill } from "./strings.ts";

const api = createApiTransport();

/** One line in the composer's context card: how much of this chat's first
 *  prompt is Polyth's, and the way to the settings that change it. */
export function ContextCard({ host, sessionId, projectId, onOpen }: {
  host: WebPackageHost;
  sessionId: string | null;
  projectId: string | null;
  onOpen: () => void;
}) {
  const t = contextStrings(host.ui.locale.get());
  const [report, setReport] = useState<ContextReport | null>(null);
  const [profileName, setProfileName] = useState<string | null>(null);
  const harnessId = sessionId ? host.sessions.get(sessionId)?.resolvedHarnessId ?? null : null;

  useEffect(() => {
    let live = true;
    const query = new URLSearchParams();
    if (projectId) query.set("projectId", projectId);
    if (harnessId) query.set("harnessId", harnessId);
    if (sessionId) query.set("sessionId", sessionId);
    setReport(null);
    void api.get<ContextReport>(`${CONTEXT_REPORT_PATH}?${query}`).then(async (answer) => {
      if (!live) return;
      setReport(answer);
      if (answer.profileId === FULL_PROFILE_ID) return setProfileName(null);
      const snapshot = await api.get<ContextPolicySnapshot>(CONTEXT_POLICY_PATH);
      if (live) setProfileName(snapshot.policy.profiles.find((profile) => profile.id === answer.profileId)?.name ?? null);
    }).catch(() => {
      // The card is an aside: without an answer it shows nothing.
    });
    return () => { live = false; };
  }, [sessionId, projectId, harnessId]);

  if (!report) return null;
  const own = approxTokens(report.totals.chars);
  const measured = report.measured?.firstRequestTokens;
  return (
    <div className="context-card ui-meta">
      <strong>{t.cardTitle}</strong>
      {measured ? (
        <>
          <span>{fill(t.cardMeasured, { count: compactCount(measured) })}</span>
          <span>{fill(t.cardShare, { count: compactCount(own), percent: Math.min(100, Math.round((own / measured) * 100)) })}</span>
        </>
      ) : (
        <span>{fill(t.cardEstimate, { count: compactCount(own) })}</span>
      )}
      {profileName ? <span>{fill(t.cardProfile, { profile: profileName })}</span> : null}
      <button type="button" className="context-card__open" onClick={onOpen}>{t.cardOpen}</button>
    </div>
  );
}

/** Polyth's own part, for a chat whose agent reports only the total. The line
 *  keeps its place while the number loads. */
export function ContextShare({ host, sessionId, projectId }: { host: WebPackageHost; sessionId: string | null; projectId: string | null }) {
  const t = contextStrings(host.ui.locale.get());
  const [own, setOwn] = useState<number | null | undefined>(undefined);
  const harnessId = sessionId ? host.sessions.get(sessionId)?.resolvedHarnessId ?? null : null;
  useEffect(() => {
    let live = true;
    const query = new URLSearchParams();
    if (projectId) query.set("projectId", projectId);
    if (harnessId) query.set("harnessId", harnessId);
    if (sessionId) query.set("sessionId", sessionId);
    setOwn(undefined);
    void api.get<ContextReport>(`${CONTEXT_REPORT_PATH}?${query}`)
      .then((report) => { if (live) setOwn(approxTokens(report.totals.chars)); })
      .catch(() => { if (live) setOwn(null); });
    return () => { live = false; };
  }, [sessionId, projectId, harnessId]);
  if (own === null) return null;
  return (
    <div className="context-share" aria-busy={own === undefined || undefined}>
      <span>{t.cardOwn}</span>
      <b>{own === undefined ? "…" : `≈ ${compactCount(own)}`}</b>
    </div>
  );
}
