import { useEffect, useId, useState } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { CoachApi, CoachProfileDto, CoachSettingsPatch } from "./api.ts";
import { RemindersForm, useReminders } from "./RemindersForm.tsx";
import type { CoachUi } from "./parts.tsx";
import type { CoachClient } from "./store.ts";
import { t } from "./strings.ts";

const profileDraft = (profile: CoachProfileDto): CoachSettingsPatch => ({
  tone: profile.tone,
  initiative: profile.initiative,
  timeZone: profile.timeZone,
  challengeAssumptions: profile.challengeAssumptions,
});

const setupStatus = (state: CoachProfileDto["onboardingState"]): string => {
  if (state === "complete") return t("coach.settings.setupStatus.complete");
  if (state === "started") return t("coach.settings.setupStatus.started");
  return t("coach.settings.setupStatus.new");
};

export default function CoachSettingsPage({
  api,
  client,
  ui,
  Dialog,
  friendlyError,
}: {
  api: CoachApi;
  client: CoachClient;
  ui: CoachUi;
  Dialog: WebPackageHost["ui"]["Dialog"];
  friendlyError(action: string, cause: unknown): string;
}) {
  const { Button, Select, TextInput } = ui;
  const Switch = ui.Switch;
  const challengeId = useId();
  const [complete, setComplete] = useState(false);
  const reminders = useReminders(api, friendlyError, complete);
  const [profile, setProfile] = useState<CoachProfileDto | null>(null);
  const [draft, setDraft] = useState<CoachSettingsPatch>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = async () => {
    setError("");
    try {
      const settings = await api.settings();
      setProfile(settings.profile);
      setDraft(profileDraft(settings.profile));
      setComplete(settings.profile.onboardingState === "complete");
    } catch (cause) {
      setError(friendlyError(t("coach.error.loadSettings"), cause));
    }
  };

  useEffect(() => { void load(); }, []);

  const save = async () => {
    if (!profile || busy) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const next = await api.updateSettings(draft);
      setProfile(next);
      setDraft(profileDraft(next));
      setComplete(next.onboardingState === "complete");
      setSaved(true);
      await client.refresh();
    } catch (cause) {
      setError(friendlyError(t("coach.error.saveSettings"), cause));
    } finally {
      setBusy(false);
    }
  };

  const resetState = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const result = await api.resetState();
      setProfile(result.profile);
      setDraft(profileDraft(result.profile));
      setComplete(result.profile.onboardingState === "complete");
      setConfirmReset(false);
      await client.refresh();
    } catch (cause) {
      setError(friendlyError(t("coach.error.resetSettings"), cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="personal-coach-root personal-coach-settings" data-settings-item="personal-coach-behavior">
      <header className="coach-settings-head">
        <h2>{t("coach.settings.title")}</h2>
        <p>{t("coach.settings.blurb")}</p>
      </header>

      {!profile && !error && <div role="status">{t("coach.settings.loading")}</div>}
      {error && <div className="form-error" role="alert">{error}</div>}

      {profile && (
        <>
          <div className="set-row">
            <div className="set-row-text">
              <div className="set-row-label">{t("coach.settings.style")}</div>
              <div className="set-row-hint">{t("coach.settings.styleHint")}</div>
            </div>
            <div className="set-row-control">
              <Select
                label={t("coach.settings.styleLabel")}
                ariaLabel={t("coach.settings.styleLabel")}
                value={draft.tone ?? profile.tone}
                onChange={(tone: string) => setDraft((current) => ({ ...current, tone: tone as CoachProfileDto["tone"] }))}
                options={[
                  { value: "supportive", label: t("coach.settings.style.supportive"), detail: t("coach.settings.style.supportiveDetail") },
                  { value: "balanced", label: t("coach.settings.style.balanced"), detail: t("coach.settings.style.balancedDetail") },
                  { value: "direct", label: t("coach.settings.style.direct"), detail: t("coach.settings.style.directDetail") },
                ]}
              />
            </div>
          </div>

          <div className="set-row">
            <div className="set-row-text">
              <div className="set-row-label">{t("coach.settings.initiative")}</div>
              <div className="set-row-hint">{t("coach.settings.initiativeHint")}</div>
            </div>
            <div className="set-row-control">
              <Select
                label={t("coach.settings.initiativeLabel")}
                ariaLabel={t("coach.settings.initiativeLabel")}
                value={draft.initiative ?? profile.initiative}
                onChange={(initiative: string) => setDraft((current) => ({ ...current, initiative: initiative as CoachProfileDto["initiative"] }))}
                options={[
                  { value: "reactive", label: t("coach.settings.initiative.reactive"), detail: t("coach.settings.initiative.reactiveDetail") },
                  { value: "balanced", label: t("coach.settings.initiative.balanced"), detail: t("coach.settings.initiative.balancedDetail") },
                  { value: "proactive", label: t("coach.settings.initiative.proactive"), detail: t("coach.settings.initiative.proactiveDetail") },
                ]}
              />
            </div>
          </div>

          <div className="set-row">
            <div className="set-row-text">
              <div className="set-row-label" id={challengeId}>{t("coach.settings.challenge")}</div>
              <div className="set-row-hint">{t("coach.settings.challengeHint")}</div>
            </div>
            <div className="set-row-control">
              {Switch && <Switch
                checked={draft.challengeAssumptions ?? profile.challengeAssumptions}
                labelledBy={challengeId}
                onChange={(challengeAssumptions: boolean) => setDraft((current) => ({ ...current, challengeAssumptions }))}
              />}
            </div>
          </div>

          <div className="set-row">
            <div className="set-row-text">
              <div className="set-row-label">{t("coach.settings.timeZone")}</div>
              <div className="set-row-hint">{t("coach.settings.timeZoneHint")}</div>
            </div>
            <div className="set-row-control">
              <TextInput
                aria-label={t("coach.settings.timeZoneLabel")}
                value={draft.timeZone ?? profile.timeZone}
                placeholder="Europe/Kyiv"
                onChange={(event) => setDraft((current) => ({ ...current, timeZone: event.target.value }))}
              />
            </div>
          </div>

          {profile.onboardingState === "complete" && (
            <div className="set-row coach-settings-reminders" data-settings-item="personal-coach-reminders">
              <div className="set-row-text">
                <div className="set-row-label">{t("coach.settings.scheduled")}</div>
                <div className="set-row-hint">{t("coach.reminders.settingsHint")}</div>
                <RemindersForm state={reminders} ui={ui} />
              </div>
            </div>
          )}

          <div className="set-row">
            <div className="set-row-text">
              <div className="set-row-label">{t("coach.settings.setup")}</div>
              <div className="set-row-hint">
                {profile.onboardingState === "complete" ? t("coach.settings.setupComplete") : t("coach.settings.setupPending")}
              </div>
            </div>
            <div className="set-row-control"><span className="coach-settings-value">{setupStatus(profile.onboardingState)}</span></div>
          </div>

          <div className="set-row" data-settings-item="personal-coach-data">
            <div className="set-row-text">
              <div className="set-row-label">{t("coach.settings.state")}</div>
              <div className="set-row-hint">{t("coach.settings.stateHint")}</div>
            </div>
            <div className="set-row-control">
              <Button variant="ghost" className="coach-settings-reset" disabled={busy} onClick={() => setConfirmReset(true)}>{t("coach.settings.reset")}</Button>
            </div>
          </div>

          <div className="set-add-form">
            <Button busy={busy} onClick={() => void save()}>{t("coach.settings.save")}</Button>
            {saved && <span className="set-row-hint" role="status">{t("coach.settings.saved")}</span>}
          </div>
        </>
      )}

      {confirmReset && (
        <Dialog title={t("coach.settings.resetTitle")} onClose={() => { if (!busy) setConfirmReset(false); }}>
          <div className="coach-settings-confirm">
            <p>{t("coach.settings.resetBody")}</p>
            <div className="coach-settings-confirm-actions">
              <Button variant="danger" busy={busy} onClick={() => void resetState()}>{t("coach.settings.resetConfirm")}</Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmReset(false)}>{t("coach.settings.resetCancel")}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
