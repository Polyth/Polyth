import { useEffect, useState, type FormEvent } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { MonitoredServerView } from "../src/contracts.ts";
import { addMonitoredServer, listSshConnections, type NewConnection, type SshConnectionChoice } from "./projectScope.ts";
import type { Words } from "./strings.ts";

const NEW = "new";
const EMPTY: NewConnection = { name: "", host: "", user: "", port: "" };
const validPort = (value: string) => !value.trim() || (/^\d{1,5}$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= 65535);

/**
 * Add an SSH server to this project's Monitoring: one the person can already
 * reach through SSH Remotes, or a new connection saved as their own. Only
 * names and addresses are typed here; keys stay in the server's SSH agent or
 * default key files, never in a form.
 */
export function AddServer({ host, projectId, watched, onAdded, onCancel, t }: {
  host: WebPackageHost; projectId: string; watched: readonly string[];
  onAdded: (server: MonitoredServerView) => void; onCancel: () => void; t: Words;
}) {
  const { Button, Select, TextInput } = host.ui.components;
  const [connections, setConnections] = useState<SshConnectionChoice[]>();
  const [choice, setChoice] = useState("");
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<NewConnection>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    listSshConnections(controller.signal).then((items) => {
      if (controller.signal.aborted) return;
      const free = items.filter((item) => !watched.includes(item.id));
      setConnections(free);
      setChoice((current) => current || free[0]?.id || NEW);
    }).catch(() => { if (!controller.signal.aborted) { setConnections([]); setChoice(NEW); } });
    return () => controller.abort();
  }, [watched]);
  const creating = choice === NEW;
  const portOk = validPort(draft.port);
  const ready = !busy && !!choice && (creating ? !!draft.host.trim() && portOk : true);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true); setError("");
    try {
      onAdded(await addMonitoredServer(projectId, creating ? { create: draft } : { connectionId: choice, name }));
    } catch (cause) {
      setError(host.errors.friendly(t("Could not add the server", "Не вдалося додати сервер"), cause));
    } finally { setBusy(false); }
  };
  const field = (key: keyof NewConnection, label: string, hint: string, extra: Record<string, unknown> = {}) =>
    <label className="pkg-monitoring-field">
      <span>{label}</span>
      <TextInput value={draft[key]} uiSize="sm" disabled={busy} spellCheck={false} autoComplete="off"
        onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} {...extra} />
      {hint && <small>{hint}</small>}
    </label>;
  const options = [
    ...(connections ?? []).map((item) => ({ value: item.id, label: item.name, detail: `${item.user ? `${item.user}@` : ""}${item.host}${item.port ? `:${item.port}` : ""}` })),
    { value: NEW, label: t("New SSH connection…", "Нове SSH-з’єднання…") },
  ];
  return <form className="pkg-monitoring-add-server" onSubmit={(event) => void submit(event)} aria-busy={busy}>
    <div className="pkg-monitoring-add-head">
      <h3>{t("Add a server to this project", "Додати сервер до цього проєкту")}</h3>
      <p>{t("It is watched only here: other projects don't show it. Polyth connects over SSH with the server's SSH agent or default keys; passwords are not used.",
        "Його бачитиме лише цей проєкт — в інших проєктах він не з’явиться. Polyth підключається через SSH ключами з SSH-агента або типовими ключами сервера; паролі не використовуються.")}</p>
    </div>
    {!connections ? <p className="pkg-monitoring-note" role="status">{t("Loading SSH connections…", "Завантаження SSH-з’єднань…")}</p> : <>
      <label className="pkg-monitoring-field">
        <span>{t("Connection", "З’єднання")}</span>
        <Select label={t("Connection", "З’єднання")} value={choice} options={options} disabled={busy} onChange={setChoice} />
      </label>
      {creating ? <div className="pkg-monitoring-add-grid">
        {field("host", t("Host", "Хост"), t("IP address, domain or a Host alias from ~/.ssh/config", "IP-адреса, домен або Host-аліас із ~/.ssh/config"),
          { required: true, placeholder: "wf", autoFocus: true, "aria-required": true })}
        {field("user", t("User", "Користувач"), t("Optional", "Необов’язково"), { placeholder: "root" })}
        {field("port", t("Port", "Порт"), "", { inputMode: "numeric", placeholder: "22", invalid: !portOk })}
        {field("name", t("Name", "Назва"), t("How it is called here; the host by default", "Як його тут називати; типово — хост"))}
      </div> : <label className="pkg-monitoring-field">
        <span>{t("Name", "Назва")}</span>
        <TextInput value={name} uiSize="sm" disabled={busy} placeholder={connections.find((item) => item.id === choice)?.name ?? ""} onChange={(event) => setName(event.target.value)} />
      </label>}
    </>}
    {error && <p className="pkg-monitoring-error" role="alert">{error}</p>}
    <div className="pkg-monitoring-add-actions">
      <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>{t("Cancel", "Скасувати")}</Button>
      <Button type="submit" variant="primary" size="sm" busy={busy} disabled={!ready}>{t("Add server", "Додати сервер")}</Button>
    </div>
  </form>;
}
