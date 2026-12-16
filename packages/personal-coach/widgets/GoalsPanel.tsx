import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import type { CoachCommitmentDto, CoachGoalDto, CoachRoutineDto } from "./api.ts";
import {
  ActionRow,
  CoachError,
  cadenceKindLabel,
  formatClock,
  formatWhen,
  goalStatusLabel,
  isPrimaryGoal,
  startOfToday,
  type CoachUiProps,
} from "./parts.tsx";
import { formatValue } from "./planModel.ts";
import { QuietAdd } from "./QuietAdd.tsx";
import { ChevronLeftGlyph, EllipsisGlyph, TargetGlyph } from "./glyphs.tsx";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

interface GoalsData {
  goals: CoachGoalDto[];
  commitments: CoachCommitmentDto[];
  routines: CoachRoutineDto[];
}

/** One shared load for the whole Goals area: the list and every detail view
 *  read the same snapshot rather than each firing its own request. */
function useGoalsData(props: CoachUiProps): {
  data: GoalsData | null;
  error: string;
  reload(): void;
  /** Local change ahead of the server (optimistic edits and their rollback). */
  patchGoals(revise: (goal: CoachGoalDto) => CoachGoalDto): void;
} {
  const { api, client, friendlyError } = props;
  const snapshot = useCoach(client);
  const [data, setData] = useState<GoalsData | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    void Promise.all([api.goals(), api.commitments(), api.routines()])
      .then(([goals, commitments, routines]) => { if (live) setData({ goals, commitments, routines }); })
      .catch((cause) => { if (live) setError(friendlyError(t("coach.error.loadGoals"), cause)); });
    return () => { live = false; };
  }, [api, friendlyError, snapshot.home?.revision, attempt]);
  return {
    data,
    error,
    reload: () => setAttempt((n) => n + 1),
    patchGoals: (revise) => setData((current) => current ? { ...current, goals: current.goals.map(revise) } : current),
  };
}

interface GoalDraft {
  title: string;
  desiredOutcome: string;
  why: string;
  /** `null` removes the measure; absent leaves it alone. */
  measure?: { label: string; unit?: string; baseline: number; target: number } | null;
}

/** Edits the server refused after their goal was left: reopened with it. */
const refusedGoalEdits = new Map<string, { draft: GoalDraft; error: string }>();

function GoalEditor({ goal, draft, onSave, onCancel, props }: {
  goal: CoachGoalDto;
  draft: GoalDraft | null;
  onSave(draft: GoalDraft): void;
  onCancel(): void;
  props: CoachUiProps;
}) {
  const { ui } = props;
  const { TextInput, Textarea, Button } = ui;
  const [title, setTitle] = useState(draft?.title ?? goal.title);
  const [outcome, setOutcome] = useState(draft?.desiredOutcome ?? goal.desiredOutcome ?? "");
  const [why, setWhy] = useState(draft?.why ?? goal.why ?? "");
  const [mLabel, setMLabel] = useState(draft?.measure?.label ?? goal.measure?.label ?? "");
  const [mUnit, setMUnit] = useState(draft?.measure?.unit ?? goal.measure?.unit ?? "");
  const [mFrom, setMFrom] = useState(String(draft?.measure?.baseline ?? goal.measure?.baseline ?? ""));
  const [mTo, setMTo] = useState(String(draft?.measure?.target ?? goal.measure?.target ?? ""));
  const [measureError, setMeasureError] = useState("");
  const id = useId();
  return <form className="coach-form" onSubmit={(event) => {
    event.preventDefault();
    if (!title.trim()) return;
    const base = { title: title.trim(), desiredOutcome: outcome.trim(), why: why.trim() };
    const blank = !mLabel.trim() && !mUnit.trim() && !mFrom.trim() && !mTo.trim();
    if (blank) { onSave(goal.measure ? { ...base, measure: null } : base); return; }
    const baseline = Number(mFrom.replace(",", ".")), target = Number(mTo.replace(",", "."));
    if (!mLabel.trim() || !mFrom.trim() || !mTo.trim() || !Number.isFinite(baseline) || !Number.isFinite(target) || baseline === target) {
      setMeasureError(t("coach.goal.measureInvalid"));
      return;
    }
    setMeasureError("");
    onSave({ ...base, measure: { label: mLabel.trim(), ...(mUnit.trim() ? { unit: mUnit.trim() } : {}), baseline, target } });
  }}>
    <label className="coach-field" htmlFor={`${id}-title`}>
      <span>{t("coach.goal.titleLabel")}</span>
      <TextInput {...{ id: `${id}-title`, maxLength: 240 }} value={title} onChange={(event) => setTitle(event.target.value)} />
    </label>
    <label className="coach-field" htmlFor={`${id}-outcome`}>
      <span>{t("coach.goal.outcome")}</span>
      <Textarea id={`${id}-outcome`} rows={2} maxLength={1000} value={outcome}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setOutcome(event.target.value)} />
    </label>
    <label className="coach-field" htmlFor={`${id}-why`}>
      <span>{t("coach.goal.why")}</span>
      <Textarea id={`${id}-why`} rows={2} maxLength={1000} value={why}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setWhy(event.target.value)} />
    </label>
    <fieldset className="coach-measure">
      <legend>{t("coach.goal.measure")}</legend>
      <label className="coach-field" htmlFor={`${id}-mlabel`}>
        <span>{t("coach.goal.measureLabel")}</span>
        <TextInput {...{ id: `${id}-mlabel`, maxLength: 80 }} value={mLabel} onChange={(event) => setMLabel(event.target.value)} />
      </label>
      <label className="coach-field" htmlFor={`${id}-mfrom`}>
        <span>{t("coach.goal.measureFrom")}</span>
        <TextInput {...{ id: `${id}-mfrom`, inputMode: "decimal" }} value={mFrom} onChange={(event) => setMFrom(event.target.value)} />
      </label>
      <label className="coach-field" htmlFor={`${id}-mto`}>
        <span>{t("coach.goal.measureTo")}</span>
        <TextInput {...{ id: `${id}-mto`, inputMode: "decimal" }} value={mTo} onChange={(event) => setMTo(event.target.value)} />
      </label>
      <label className="coach-field" htmlFor={`${id}-munit`}>
        <span>{t("coach.goal.measureUnit")}</span>
        <TextInput {...{ id: `${id}-munit`, maxLength: 16 }} value={mUnit} onChange={(event) => setMUnit(event.target.value)} />
      </label>
      {measureError && <p className="coach-plan-error" role="alert">{measureError}</p>}
    </fieldset>
    <div className="coach-row-actions">
      <Button type="submit" size="sm" variant="ghost" disabled={!title.trim()}>{t("coach.goal.save")}</Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>{t("coach.goal.cancel")}</Button>
    </div>
  </form>;
}

/** A next action toward a goal is unscheduled by default. Committing it to a
 *  day stays an explicit, separate decision. */
function AddNextAction({ goalId, reload, props }: { goalId: string; reload(): void; props: CoachUiProps }) {
  const { api, client, ui, friendlyError } = props;
  return <div className="coach-quietadd"><QuietAdd
    ui={ui}
    friendlyError={friendlyError}
    row={t("coach.goal.addStep")}
    placeholder={t("coach.goal.nextActionLabel")}
    submitLabel={t("coach.goal.addNextAction")}
    failLabel={t("coach.error.addAction")}
    hint={t("coach.goal.nextActionHint")}
    create={(title) => api.createCommitment({ title, goalId })}
    after={async () => { await client.refresh(); reload(); }}
  /></div>;
}

function GoalDetail({ goal, data, onBack, reload, patchGoals, props, ask }: {
  /** Puts a sentence in the day composer; without it the coach chat opens. */
  ask?: ((text: string) => void) | undefined;
  goal: CoachGoalDto;
  data: GoalsData;
  onBack(): void;
  reload(): void;
  patchGoals(revise: (goal: CoachGoalDto) => CoachGoalDto): void;
  props: CoachUiProps;
}) {
  const { api, client, ui, friendlyError } = props;
  const { Button, Menu, IconButton } = ui;
  const snapshot = useCoach(client);
  // An edit the server refused after this goal was left comes back here.
  const [refused] = useState(() => refusedGoalEdits.get(goal.id));
  const [editing, setEditing] = useState(refused !== undefined);
  const [draft, setDraft] = useState<GoalDraft | null>(refused?.draft ?? null);
  const [error, setError] = useState(refused?.error ?? "");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    refusedGoalEdits.delete(goal.id);
    return () => { mounted.current = false; };
  }, [goal.id]);
  const actions = data.commitments.filter((item) => item.goalId === goal.id);
  const routines = data.routines.filter((item) => item.goalId === goal.id);
  const timeZone = snapshot.home?.profile.timeZone;

  // Every goal control shows its result at once. A rejection puts back only
  // what this change set (not a newer change) and reports. Sent once.
  const run = (
    label: string,
    work: () => Promise<unknown>,
    apply: (goal: CoachGoalDto) => CoachGoalDto,
    revert: (goal: CoachGoalDto) => CoachGoalDto,
  ) => {
    setError("");
    patchGoals(apply);
    void work()
      .then(async () => { await client.refresh(); reload(); })
      .catch((cause) => {
        patchGoals(revert);
        if (mounted.current) setError(friendlyError(label, cause));
      });
  };
  const setStatus = (status: CoachGoalDto["status"]) => {
    const before = goal.status;
    run(
      t("coach.error.updateGoal"),
      () => api.updateGoal(goal.id, { status }),
      (item) => item.id === goal.id ? { ...item, status } : item,
      (item) => item.id === goal.id && item.status === status ? { ...item, status: before } : item,
    );
  };
  const setPrimary = (primary: boolean) => {
    // The server keeps one goal in the top band: making one primary demotes
    // the previous; clearing demotes it to the band below.
    const priorities = new Map(data.goals.map((item) => [item.id, item.priority]));
    const target = (item: CoachGoalDto): CoachGoalDto["priority"] =>
      primary && item.id === goal.id ? 3 : item.priority === 3 ? 2 : item.priority;
    run(
      t("coach.error.setPrimary"),
      () => primary ? api.setPrimaryGoal(goal.id) : api.clearPrimaryGoal(),
      (item) => ({ ...item, priority: target(item) }),
      (item) => {
        const before = priorities.get(item.id);
        return before !== undefined && item.priority === target({ ...item, priority: before })
          ? { ...item, priority: before }
          : item;
      },
    );
  };
  const saveEdit = (next: GoalDraft) => {
    const before = { title: goal.title, desiredOutcome: goal.desiredOutcome, why: goal.why, measure: goal.measure };
    setEditing(false);
    setDraft(null);
    setError("");
    patchGoals((item) => {
      if (item.id !== goal.id) return item;
      const { measure, ...text } = next;
      const { measure: _old, ...rest } = item;
      const kept = measure === undefined ? item.measure : measure === null ? undefined : { ...item.measure, ...measure };
      return { ...rest, ...text, ...(kept ? { measure: kept } : {}) };
    });
    void api.updateGoal(goal.id, next)
      .then(async () => { await client.refresh(); reload(); })
      .catch((cause) => {
        patchGoals((item) => item.id === goal.id && item.title === next.title
          ? { ...item, title: before.title, desiredOutcome: before.desiredOutcome, why: before.why, ...(before.measure ? { measure: before.measure } : {}) }
          : item);
        const message = friendlyError(t("coach.error.saveGoal"), cause);
        // The typed edit is never lost: back in the editor, or kept for the
        // next time this goal opens.
        if (mounted.current) {
          setDraft(next);
          setEditing(true);
          setError(message);
        } else {
          refusedGoalEdits.set(goal.id, { draft: next, error: message });
        }
      });
  };

  const menuEntries = [
    { id: "edit", label: t("coach.goal.edit"), onSelect: () => setEditing(true) },
    isPrimaryGoal(goal)
      ? { id: "unprimary", label: t("coach.goals.clearPrimary"), onSelect: () => setPrimary(false) }
      : { id: "primary", label: t("coach.goals.makePrimary"), disabled: goal.status !== "active", onSelect: () => setPrimary(true) },
    goal.status === "active"
      ? { id: "pause", label: t("coach.goal.pause"), onSelect: () => setStatus("paused") }
      : { id: "resume", label: t("coach.goal.resume"), onSelect: () => setStatus("active") },
    { id: "complete", label: t("coach.goal.complete"), onSelect: () => setStatus("completed") },
    { id: "archive", label: t("coach.goal.archive"), danger: true, onSelect: () => setStatus("cancelled") },
    "separator" as const,
    {
      id: "ask",
      label: t("coach.goal.askMenu"),
      onSelect: () => {
        if (ask) ask(t("coach.goal.askPrefill", { title: goal.title }));
        else void client.talk(`Let's look at goal ${goal.id}: ${goal.title}. Read its stored details and open actions first, then help me choose one realistic next step. Strategic changes need my approval.`);
      },
    },
  ];

  return <div className="coach-stack coach-goal-detail">
    <div className="coach-detail-head">
      <Button size="sm" variant="ghost" className="coach-back" onClick={onBack}>
        <ChevronLeftGlyph size={16} />{t("coach.goals.back")}
      </Button>
      <Menu label={t("coach.action.moreFor", { title: goal.title })} title={goal.title} align="end" entries={menuEntries}>
        {(trigger) => (
          <IconButton {...trigger} icon={EllipsisGlyph} size="lg" variant="ghost" label={t("coach.action.moreFor", { title: goal.title })} />
        )}
      </Menu>
    </div>

    {editing ? <GoalEditor
      goal={goal}
      draft={draft}
      props={props}
      onSave={saveEdit}
      onCancel={() => { setEditing(false); setDraft(null); }}
    /> : <>
      <header className="coach-goal-head">
        <div className="coach-goal-title">
          <h2>{goal.title}</h2>
          {isPrimaryGoal(goal) && <span className="coach-badge">{t("coach.goals.primary")}</span>}
          {goal.status !== "active" && <span className="coach-badge coach-badge--quiet">{goalStatusLabel(goal.status)}</span>}
        </div>
        {goal.desiredOutcome && <p className="coach-lead">{goal.desiredOutcome}</p>}
        {goal.why && <p className="coach-meta">{goal.why}</p>}
        {goal.measure && <p className="coach-meta">{goal.measure.label} · {formatValue(goal.measure.baseline)} → {formatValue(goal.measure.target, goal.measure.unit)}{goal.measure.current !== undefined ? ` · ${t("coach.plan.now", { value: formatValue(goal.measure.current, goal.measure.unit) })}` : ""}</p>}
        {goal.targetAt && <p className="coach-meta">{formatWhen(goal.targetAt, timeZone, false)}</p>}
      </header>
    </>}

    {error && <CoachError message={error} ui={ui} />}

    <section className="coach-panel" aria-label={t("coach.goal.upcomingActions")}>
      <header className="coach-panel-head"><h3>{t("coach.goal.upcomingActions")}</h3></header>
      {actions.length === 0
        ? <p className="coach-quiet">{t("coach.goal.noActions")}</p>
        : <div className="coach-list">
            {actions.map((item) => (
              <ActionRow
                key={item.id}
                item={item}
                client={client}
                ui={ui}
                {...(timeZone ? { timeZone } : {})}
                trailing={item.plannedFor || item.dueAt ? undefined : (
                  <div className="coach-row-actions">
                    <Button size="sm" variant="ghost" disabled={snapshot.busy.has(`commitment:${item.id}`)}
                      onClick={() => void client.reschedule(item.id, startOfToday())}>
                      {t("coach.upcoming.moveToToday")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={snapshot.busy.has(`commitment:${item.id}`)}
                      onClick={() => void client.complete(item.id)}>
                      {t("coach.action.done")}
                    </Button>
                  </div>
                )}
              />
            ))}
          </div>}
      {goal.status === "active" && <AddNextAction goalId={goal.id} reload={reload} props={props} />}
    </section>

    {routines.length > 0 && (
      <section className="coach-panel" aria-label={t("coach.goal.routines")}>
        <header className="coach-panel-head"><h3>{t("coach.goal.routines")}</h3></header>
        <div className="coach-list">
          {routines.map((routine) => (
            <div key={routine.id} className="coach-row coach-row--quiet">
              <div className="coach-row-copy">
                <span className="coach-row-title">{routine.title}</span>
                <span className="coach-meta">{formatClock(routine.preferredMinuteOfDay) ?? cadenceKindLabel(routine.cadence.kind)}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    )}
  </div>;
}

export default function GoalsPanel(props: CoachUiProps & {
  /** Puts a sentence in the day composer. */
  ask?: (text: string) => void;
  selectedGoalId: string | null;
  onSelectGoal(id: string | null): void;
}) {
  const { api, client, ui, friendlyError, selectedGoalId, onSelectGoal } = props;
  const { Select } = ui;
  const { data, error, reload, patchGoals } = useGoalsData(props);
  const [filter, setFilter] = useState("active");

  const selected = selectedGoalId ? data?.goals.find((goal) => goal.id === selectedGoalId) : undefined;
  if (selected && data) {
    return <GoalDetail
      key={selected.id}
      goal={selected}
      data={data}
      props={props}
      reload={reload}
      patchGoals={patchGoals}
      ask={props.ask}
      onBack={() => onSelectGoal(null)}
    />;
  }

  const goals = data?.goals.filter((goal) => filter === "all" || goal.status === filter) ?? [];
  return <div className="coach-stack">
    <section className="coach-panel" aria-label={t("coach.goals.heading")}>
      <header className="coach-panel-head">
        <h3 className="coach-sr">{t("coach.goals.heading")}</h3>
        <Select className="coach-filter" label={t("coach.goals.filter")} ariaLabel={t("coach.goals.filter")} value={filter} onChange={setFilter} options={[
          { value: "active", label: t("coach.goals.statusActive") },
          { value: "paused", label: t("coach.goals.statusPaused") },
          { value: "completed", label: t("coach.goals.statusCompleted") },
          { value: "all", label: t("coach.goals.statusAll") },
        ]} />
        {data && <span className="coach-filter-count">· {goals.length}</span>}
      </header>
      {error && <CoachError message={error} ui={ui} onRetry={reload} />}
      {!data && !error && <p className="coach-meta" role="status">{t("coach.workspace.loading")}</p>}
      {data && goals.length === 0 && (
        <p className="coach-quiet">{filter === "active" ? t("coach.goals.empty") : t("coach.goals.emptyFiltered")}</p>
      )}
      <div className="coach-list">
        {goals.map((goal) => {
          const next = data?.commitments.find((item) => item.goalId === goal.id);
          return <button
            key={goal.id}
            type="button"
            className="coach-row coach-row--button coach-goalrow"
            aria-label={t("coach.goals.open", { title: goal.title })}
            onClick={() => onSelectGoal(goal.id)}
          >
            <TargetGlyph size={18} className="coach-goalrow-mark" />
            <span className="coach-row-copy">
              <span className="coach-row-title">
                {goal.title}
                {isPrimaryGoal(goal) && <span className="coach-badge">{t("coach.goals.primary")}</span>}
                {goal.status !== "active" && <span className="coach-badge coach-badge--quiet">{goalStatusLabel(goal.status)}</span>}
              </span>
              {goal.desiredOutcome && <span className="coach-meta">{goal.desiredOutcome}</span>}
              {next && <span className="coach-meta">{t("coach.goal.nextAction")}: {next.title}</span>}
            </span>
          </button>;
        })}
      </div>
      <div className="coach-quietadd"><QuietAdd
        ui={ui}
        friendlyError={friendlyError}
        row={t("coach.goals.addRow")}
        placeholder={t("coach.goals.addLabel")}
        submitLabel={t("coach.goals.add")}
        failLabel={t("coach.error.addGoal")}
        // A new goal is active: show the list it lands in.
        beforeSubmit={() => setFilter("active")}
        create={(title) => api.createGoal({ title })}
        after={async () => { await client.refresh(); reload(); }}
      /></div>
    </section>
  </div>;
}
