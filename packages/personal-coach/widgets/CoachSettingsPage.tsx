import { useEffect, useId, useState } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { CoachApi, CoachProfileDto } from "./api.ts";
import { RemindersForm, useReminders } from "./RemindersForm.tsx";
import type { CoachUi } from "./parts.tsx";
import { RematchConnect } from "./RematchConnect.tsx";
import type { CoachClient } from "./store.ts";
import { t } from "./strings.ts";

type Preference = "tone" | "initiative" | "challengeAssumptions" | "timeZone";

export default function CoachSettingsPage({
  api,
  client,
  ui,
  confirm,
  friendlyError,
}: {
  api: CoachApi;
  client: CoachClient;
  ui: CoachUi;
  confirm: WebPackageHost["ui"]["confirm"];
  friendlyError(action: string, cause: unknown): string;
}) {
  const { Button, Select, SettingsRow: Row, SettingsSection: Section, Switch, TextInput } = ui as Required<CoachUi>;
  const challengeId = useId();
  const [profile, setProfile] = useState<CoachProfileDto | null>(null);
  const complete = profile?.onboardingState === "complete";
  const reminders = useReminders(api, friendlyError, complete);
  /** Typed and not sent yet: a zone moves every hour, so it leaves with its field. */
  const [zone, setZone] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [problem, setProblem] = useState<{ at: "page" | "preferences" | "reset"; text: string } | null>(null);

  useEffect(() => {
    api.settings().then(
      (settings) => setProfile(settings.profile),
      (cause) => setProblem({ at: "page", text: friendlyError(t("coach.error.loadSettings"), cause) }),
    );
  }, []);

  /** A change is sent as it is made; a refused one goes back. */
  const change = async <K extends Preference>(key: K, value: CoachProfileDto[K]) => {
    if (!profile || profile[key] === value) return;
    const show = (next: CoachProfileDto) => setProfile((now) => now && { ...now, [key]: next[key] });
    setProblem(null);
    show({ ...profile, [key]: value });
    try {
      show(await api.updateSettings({ [key]: value }));
    } catch (cause) {
      show(profile);
      setProblem({ at: "preferences", text: friendlyError(t("coach.error.saveSettings"), cause) });
      return;
    }
    await client.refresh();
  };

  const leaveZone = () => {
    if (zone?.trim()) void change("timeZone", zone.trim());
    setZone(null);
  };

  const reset = async () => {
    const agreed = await confirm?.(t("coach.settings.resetBody"), {
      title: t("coach.settings.resetTitle"),
      confirmLabel: t("coach.settings.resetConfirm"),
      destructive: true,
    });
    if (!agreed) return;
    setResetting(true);
    setProblem(null);
    try {
      setProfile((await api.resetState()).profile);
      await client.refresh();
    } catch (cause) {
      setProblem({ at: "reset", text: friendlyError(t("coach.error.resetSettings"), cause) });
    } finally {
      setResetting(false);
    }
  };

  const problemAt = (at: NonNullable<typeof problem>["at"]) =>
    problem?.at === at ? <div className="form-error" role="alert">{problem.text}</div> : null;

  return (
    <div className="personal-coach-root personal-coach-settings">
      <p className="settings-page-blurb">{t("coach.settings.blurb")}</p>
      {!profile && (problemAt("page") ?? <div role="status">{t("coach.settings.loading")}</div>)}

      {profile && (
        <>
          <Section title={t("coach.settings.item.behavior")} itemId="personal-coach-behavior">
            <Row label={t("coach.settings.style")} hint={t("coach.settings.styleHint")}>
              <Select
                label={t("coach.settings.styleLabel")}
                ariaLabel={t("coach.settings.styleLabel")}
                value={profile.tone}
                onChange={(tone: string) => void change("tone", tone as CoachProfileDto["tone"])}
                options={[
                  { value: "supportive", label: t("coach.settings.style.supportive"), detail: t("coach.settings.style.supportiveDetail") },
                  { value: "balanced", label: t("coach.settings.style.balanced"), detail: t("coach.settings.style.balancedDetail") },
                  { value: "direct", label: t("coach.settings.style.direct"), detail: t("coach.settings.style.directDetail") },
                ]}
              />
            </Row>
            <Row label={t("coach.settings.initiative")} hint={t("coach.settings.initiativeHint")}>
              <Select
                label={t("coach.settings.initiativeLabel")}
                ariaLabel={t("coach.settings.initiativeLabel")}
                value={profile.initiative}
                onChange={(initiative: string) => void change("initiative", initiative as CoachProfileDto["initiative"])}
                options={[
                  { value: "reactive", label: t("coach.settings.initiative.reactive"), detail: t("coach.settings.initiative.reactiveDetail") },
                  { value: "balanced", label: t("coach.settings.initiative.balanced"), detail: t("coach.settings.initiative.balancedDetail") },
                  { value: "proactive", label: t("coach.settings.initiative.proactive"), detail: t("coach.settings.initiative.proactiveDetail") },
                ]}
              />
            </Row>
            <Row label={<span id={challengeId}>{t("coach.settings.challenge")}</span>} hint={t("coach.settings.challengeHint")}>
              <Switch
                checked={profile.challengeAssumptions}
                labelledBy={challengeId}
                onChange={(on: boolean) => void change("challengeAssumptions", on)}
              />
            </Row>
            <Row label={t("coach.settings.timeZone")} hint={t("coach.settings.timeZoneHint")}>
              <TextInput
                aria-label={t("coach.settings.timeZoneLabel")}
                value={zone ?? profile.timeZone}
                placeholder="Europe/Kyiv"
                onChange={(event) => setZone(event.target.value)}
                onBlur={leaveZone}
                onKeyDown={(event) => { if (event.key === "Enter") leaveZone(); }}
              />
            </Row>
            {problemAt("preferences")}
          </Section>

          <Section title={t("coach.menu.reminders")} itemId="personal-coach-reminders">
            {complete
              ? <RemindersForm state={reminders} ui={ui} />
              : <p className="ui-meta coach-settings-note">{t("coach.settings.setupPending")}</p>}
          </Section>

          <RematchConnect api={api} ui={ui} friendlyError={friendlyError} />

          <Section title={t("coach.settings.state")} itemId="personal-coach-data" tone="danger">
            <Row hint={t("coach.settings.stateHint")}>
              <Button variant="danger" busy={resetting} onClick={() => void reset()}>{t("coach.settings.reset")}</Button>
            </Row>
            {problemAt("reset")}
          </Section>
        </>
      )}
    </div>
  );
}
