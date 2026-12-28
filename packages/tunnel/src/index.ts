import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { TunnelDeviceDto } from "@polyth/contracts";
import { COMPANION_TOKEN_PREFIX, GRANT_PROFILE_PRESETS, REMOTE_CAPABILITY, normalizeDeviceGrants, type GrantProfileId } from "@polyth/contracts";
import { cleanServerName } from "./serverName.ts";
import { deviceBaseLabel, uniqueDeviceLabel } from "./deviceLabel.ts";

const LEGACY_OWNER_USER_ID = "usr_owner";

const unknownPairing = (): Error =>
  Object.assign(new Error("unknown pairing"), { code: "not-found" });

export interface TunnelDeviceRecord {
  id: string;
  endpointId: string;
  ownerUserId: string;
  label: string;
  platform: string | null;
  model: string | null;
  appVersion: string | null;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  grantRevision: number;
  pairedVia: string;
  lastTransport: string | null;
  grants: string[];
  pairingId: string | null;
  pairingState: "pending" | "host-acknowledged" | "active" | "failed";
  /** The instance owner who paired this device for its account, when that
   *  was someone else; null for a device its own account paired. */
  issuedBy: string | null;
}

export interface TunnelInvitationRecord {
  pairingId: string;
  issuedBy: string;
  forUserId: string;
  profile: string;
  ticket: string;
  shareUrl: string;
  label: string | null;
  createdAt: number;
  expiresAt: number;
  state: "pending" | "used" | "cancelled" | "expired";
  deviceId: string | null;
  finishedAt: number | null;
  /** The Space it was issued from: where its owner hears that it was used.
   *  Null on invitations made before this was kept. */
  spaceId: string | null;
  /** The name the person was added with, for that notice. */
  forName: string | null;
  /** The issuer's app language when inviting: the notice is written in it. */
  locale: string | null;
}

/** An Apple Watch connected with a code: no phone stands behind it, so it is
 *  a credential of the person's own and not one of `tunnel_device`'s peers. */
export interface TunnelWatchRecord {
  id: string;
  ownerUserId: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export function grantsForProfile(profile: GrantProfileId): string[] {
  const grants = [...GRANT_PROFILE_PRESETS[profile]];
  // Voice input is an interactive capability: it belongs with session
  // messaging/control, not the read-only observe profile. Keep the canonical
  // profile contract stable while allowing the tunnel layer to opt into a
  // package-owned capability that older servers did not know about.
  if (profile !== "observe") grants.push(REMOTE_CAPABILITY.dictationUse);
  return normalizeDeviceGrants(grants);
}

export function fingerprintEndpoint(endpointId: string): string {
  return endpointId.slice(0, 4) + "…" + endpointId.slice(-4);
}

export class TunnelStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tunnel_meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tunnel_device (
        id TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL UNIQUE,
        owner_user_id TEXT NOT NULL DEFAULT '${LEGACY_OWNER_USER_ID}',
        label TEXT NOT NULL,
        platform TEXT,
        model TEXT,
        app_version TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER,
        grant_revision INTEGER NOT NULL,
        paired_via TEXT NOT NULL,
        last_transport TEXT
      );
      CREATE TABLE IF NOT EXISTS tunnel_device_grant (
        device_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        granted_by TEXT NOT NULL,
        PRIMARY KEY (device_id, capability),
        FOREIGN KEY (device_id) REFERENCES tunnel_device(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS tunnel_pairing_owner (
        pairing_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tunnel_audit (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        device_id TEXT,
        connection_id TEXT,
        created_at INTEGER NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tunnel_setting (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tunnel_invitation (
        pairing_id TEXT PRIMARY KEY,
        issued_by TEXT NOT NULL,
        for_user_id TEXT NOT NULL,
        profile TEXT NOT NULL,
        ticket TEXT NOT NULL,
        share_url TEXT NOT NULL,
        label TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','used','cancelled','expired')),
        device_id TEXT,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS tunnel_companion (
        device_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        previous_hash TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        FOREIGN KEY (device_id) REFERENCES tunnel_device(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS tunnel_watch (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
    `);
    this.db.exec("INSERT OR IGNORE INTO tunnel_meta(key, value) VALUES ('schema', 1)");
    const columns = new Set((this.db.prepare("PRAGMA table_info(tunnel_device)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("owner_user_id")) {
      this.db.exec(`ALTER TABLE tunnel_device ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '${LEGACY_OWNER_USER_ID}'`);
    }
    if (!columns.has("pairing_id")) this.db.exec("ALTER TABLE tunnel_device ADD COLUMN pairing_id TEXT");
    if (!columns.has("pairing_state")) this.db.exec("ALTER TABLE tunnel_device ADD COLUMN pairing_state TEXT NOT NULL DEFAULT 'active'");
    if (!columns.has("issued_by")) this.db.exec("ALTER TABLE tunnel_device ADD COLUMN issued_by TEXT");
    const pairingColumns = new Set((this.db.prepare("PRAGMA table_info(tunnel_pairing_owner)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!pairingColumns.has("for_user_id")) this.db.exec("ALTER TABLE tunnel_pairing_owner ADD COLUMN for_user_id TEXT");
    const invitationColumns = new Set((this.db.prepare("PRAGMA table_info(tunnel_invitation)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!invitationColumns.has("space_id")) this.db.exec("ALTER TABLE tunnel_invitation ADD COLUMN space_id TEXT");
    if (!invitationColumns.has("for_name")) this.db.exec("ALTER TABLE tunnel_invitation ADD COLUMN for_name TEXT");
    if (!invitationColumns.has("locale")) this.db.exec("ALTER TABLE tunnel_invitation ADD COLUMN locale TEXT");
    const companionColumns = new Set((this.db.prepare("PRAGMA table_info(tunnel_companion)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!companionColumns.has("previous_hash")) this.db.exec("ALTER TABLE tunnel_companion ADD COLUMN previous_hash TEXT");
    this.db.prepare("UPDATE tunnel_device SET owner_user_id = ? WHERE owner_user_id IS NULL OR owner_user_id = ''").run(LEGACY_OWNER_USER_ID);
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS tunnel_device_pairing_id ON tunnel_device(pairing_id) WHERE pairing_id IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS tunnel_device_owner ON tunnel_device(owner_user_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS tunnel_device_issuer ON tunnel_device(issued_by) WHERE issued_by IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS tunnel_invitation_issuer ON tunnel_invitation(issued_by, state)");
    this.db.exec("CREATE INDEX IF NOT EXISTS tunnel_companion_previous ON tunnel_companion(previous_hash) WHERE previous_hash IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS tunnel_watch_owner ON tunnel_watch(owner_user_id)");
    this.db.exec("UPDATE tunnel_meta SET value = 5 WHERE key = 'schema'");
  }

  close(): void {
    this.db.close();
  }

  audit(eventType: string, opts: { deviceId?: string; connectionId?: string; metadata?: Record<string, unknown> } = {}): void {
    this.db.prepare(
      "INSERT INTO tunnel_audit(id, event_type, device_id, connection_id, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      randomBytes(16).toString("hex"),
      eventType,
      opts.deviceId ?? null,
      opts.connectionId ?? null,
      Date.now(),
      JSON.stringify(opts.metadata ?? {}),
    );
  }

  /** `userId` issues the pairing: only it sees and approves it. The device
   *  joins `forUserId` when given (an instance owner pairing someone else's
   *  app), otherwise the issuer's own account. */
  claimPairing(pairingId: string, userId: string, forUserId?: string): void {
    if (!pairingId || !userId) {
      throw Object.assign(new Error("pairing id and user id are required"), { code: "invalid-input" });
    }
    const account = forUserId && forUserId !== userId ? forUserId : null;
    const existing = this.pairingOwner(pairingId);
    if (existing && existing !== userId) throw unknownPairing();
    this.db.prepare(
      "INSERT OR IGNORE INTO tunnel_pairing_owner(pairing_id, user_id, created_at, for_user_id) VALUES (?, ?, ?, ?)",
    ).run(pairingId, userId, Date.now(), account);
    if (this.pairingOwner(pairingId) !== userId || (this.pairingAccount(pairingId) ?? userId) !== (account ?? userId)) {
      throw unknownPairing();
    }
  }

  /** The account a pending pairing's device will belong to. */
  pairingAccount(pairingId: string): string | undefined {
    const row = this.db.prepare("SELECT user_id, for_user_id FROM tunnel_pairing_owner WHERE pairing_id = ?").get(pairingId) as
      | { user_id: string; for_user_id: string | null }
      | undefined;
    return row ? (row.for_user_id || row.user_id) : undefined;
  }

  pairingOwner(pairingId: string): string | undefined {
    const row = this.db.prepare("SELECT user_id FROM tunnel_pairing_owner WHERE pairing_id = ?").get(pairingId) as
      | { user_id: string }
      | undefined;
    return row?.user_id;
  }

  releasePairingOwner(pairingId: string): void {
    this.db.prepare("DELETE FROM tunnel_pairing_owner WHERE pairing_id = ?").run(pairingId);
  }

  /** A one-time Link invitation: a pairing the host confirmed automatically,
   *  sent as one shareable link instead of a QR code. */
  createInvitation(input: {
    pairingId: string;
    issuedBy: string;
    forUserId: string;
    profile: string;
    ticket: string;
    shareUrl: string;
    label?: string | null;
    expiresAt: number;
    createdAt?: number;
    spaceId?: string | null;
    forName?: string | null;
    locale?: string | null;
  }): TunnelInvitationRecord {
    this.db.prepare(
      "INSERT INTO tunnel_invitation(pairing_id, issued_by, for_user_id, profile, ticket, share_url, label, created_at, expires_at, state, device_id, finished_at, space_id, for_name, locale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)",
    ).run(
      input.pairingId,
      input.issuedBy,
      input.forUserId,
      input.profile,
      input.ticket,
      input.shareUrl,
      input.label ?? null,
      input.createdAt ?? Date.now(),
      input.expiresAt,
      input.spaceId ?? null,
      input.forName ?? null,
      input.locale ?? null,
    );
    return this.invitation(input.pairingId)!;
  }

  invitation(pairingId: string): TunnelInvitationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_invitation WHERE pairing_id = ?").get(pairingId) as Record<string, unknown> | undefined;
    return row ? hydrateInvitation(row) : undefined;
  }

  /** An issuer's live invitations: still pending and not past their expiry. */
  invitationsByIssuer(userId: string, now = Date.now()): TunnelInvitationRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM tunnel_invitation WHERE issued_by = ? AND state = 'pending' AND expires_at > ? ORDER BY created_at DESC",
    ).all(userId, now) as Record<string, unknown>[];
    return rows.map(hydrateInvitation);
  }

  /** The newest used invitation of each person an issuer invited: when that
   *  person joined. */
  joinedByIssuer(userId: string): TunnelInvitationRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM tunnel_invitation WHERE issued_by = ? AND state = 'used' ORDER BY finished_at DESC",
    ).all(userId) as Record<string, unknown>[];
    const seen = new Set<string>();
    return rows.map(hydrateInvitation).filter((invitation) => !seen.has(invitation.forUserId) && !!seen.add(invitation.forUserId));
  }

  /** Every live invitation, for restoring them into a restarted host. */
  pendingInvitations(now = Date.now()): TunnelInvitationRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM tunnel_invitation WHERE state = 'pending' AND expires_at > ? ORDER BY created_at ASC",
    ).all(now) as Record<string, unknown>[];
    return rows.map(hydrateInvitation);
  }

  /** Moves a pending invitation out of `pending`; nothing else moves it.
   *  Releasing the pairing's owner row is what makes it unrecoverable. */
  finishInvitation(pairingId: string, state: "used" | "cancelled" | "expired", deviceId?: string): boolean {
    const result = this.db.prepare(
      "UPDATE tunnel_invitation SET state = ?, device_id = COALESCE(?, device_id), finished_at = ? WHERE pairing_id = ? AND state = 'pending'",
    ).run(state, deviceId ?? null, Date.now(), pairingId);
    if (result.changes === 0) return false;
    this.releasePairingOwner(pairingId);
    return true;
  }

  /** Expires live invitations whose time is up; returns how many it swept. */
  sweepInvitations(now = Date.now()): number {
    const rows = this.db.prepare(
      "SELECT pairing_id FROM tunnel_invitation WHERE state = 'pending' AND expires_at <= ?",
    ).all(now) as Array<{ pairing_id: string }>;
    let swept = 0;
    for (const row of rows) {
      if (this.finishInvitation(row.pairing_id, "expired")) swept += 1;
    }
    return swept;
  }

  commitDevice(input: {
    endpointId: string;
    ownerUserId?: string;
    label: string;
    platform?: string;
    model?: string;
    appVersion?: string;
    grants: readonly string[];
    pairedVia: string;
  }): TunnelDeviceRecord {
    const device = this.prepareDevice({
      ...input,
      ownerUserId: input.ownerUserId ?? LEGACY_OWNER_USER_ID,
      pairingId: `legacy-${randomBytes(16).toString("hex")}`,
    });
    if (device.pairingState === "active") return device;
    this.markHostAcknowledged(device.pairingId!);
    return this.activatePairing(device.pairingId!);
  }

  prepareDevice(input: {
    pairingId: string;
    endpointId: string;
    ownerUserId?: string;
    label: string;
    platform?: string;
    model?: string;
    appVersion?: string;
    grants: readonly string[];
    pairedVia: string;
  }): TunnelDeviceRecord {
    const claimedOwner = input.ownerUserId ?? this.pairingAccount(input.pairingId);
    const issuer = input.ownerUserId ? undefined : this.pairingOwner(input.pairingId);
    const byPairing = this.deviceByPairing(input.pairingId);
    if (byPairing) {
      if (byPairing.endpointId !== input.endpointId) throw new Error("pairing endpoint mismatch");
      if (claimedOwner && byPairing.ownerUserId !== claimedOwner) throw unknownPairing();
      return byPairing;
    }
    const ownerUserId = claimedOwner ?? LEGACY_OWNER_USER_ID;
    const issuedBy = issuer && issuer !== ownerUserId ? issuer : null;
    const now = Date.now();
    const existing = this.db.prepare("SELECT * FROM tunnel_device WHERE endpoint_id = ?").get(input.endpointId) as
      | { id: string; owner_user_id: string; revoked_at: number | null; grant_revision: number; created_at: number; pairing_state: string; pairing_id: string | null }
      | undefined;
    if (existing?.pairing_state === "active" && existing.revoked_at == null) {
      const active = this.device(existing.id)!;
      if (active.ownerUserId !== ownerUserId) throw unknownPairing();
      return active;
    }
    if (existing && (existing.pairing_state === "pending" || existing.pairing_state === "host-acknowledged")) {
      throw new Error("device already has an unfinished pairing");
    }
    // A phone keeps one identity per server, so a revoked device can come back
    // under another account. That account gets a new device, not the
    // previous owner's record and history.
    const previous = existing && existing.owner_user_id !== ownerUserId ? existing : undefined;
    const reused = previous ? undefined : existing;
    const id = reused?.id ?? randomBytes(16).toString("hex");
    // Two phones of one account never share a name on its Link page.
    const label = uniqueDeviceLabel(
      deviceBaseLabel(input.label, input.platform),
      this.list(ownerUserId).filter((device) => device.endpointId !== input.endpointId).map((device) => device.label),
    );
    const grantRevision = (existing?.grant_revision ?? 0) + 1;
    this.db.exec("BEGIN");
    try {
      if (previous) this.db.prepare("DELETE FROM tunnel_device WHERE id = ?").run(previous.id);
      this.db.prepare(`
        INSERT INTO tunnel_device(id, endpoint_id, owner_user_id, label, platform, model, app_version, created_at, updated_at, last_seen_at, revoked_at, grant_revision, paired_via, last_transport, pairing_id, pairing_state, issued_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, 'pending', ?)
        ON CONFLICT(id) DO UPDATE SET
          owner_user_id=excluded.owner_user_id,
          label=excluded.label,
          platform=excluded.platform,
          model=excluded.model,
          app_version=excluded.app_version,
          updated_at=excluded.updated_at,
          revoked_at=NULL,
          grant_revision=excluded.grant_revision,
          paired_via=excluded.paired_via,
          pairing_id=excluded.pairing_id,
          pairing_state='pending',
          issued_by=excluded.issued_by
      `).run(
        id,
        input.endpointId,
        ownerUserId,
        label,
        input.platform ?? null,
        input.model ?? null,
        input.appVersion ?? null,
        reused?.created_at ?? now,
        now,
        now,
        grantRevision,
        input.pairedVia,
        input.pairingId,
        issuedBy,
      );
      this.db.prepare("DELETE FROM tunnel_device_grant WHERE device_id = ?").run(id);
      const insertGrant = this.db.prepare(
        "INSERT INTO tunnel_device_grant(device_id, capability, granted_at, granted_by) VALUES (?, ?, ?, ?)",
      );
      for (const capability of normalizeDeviceGrants(input.grants)) {
        insertGrant.run(id, capability, now, "local-admin");
      }
      this.db.prepare(
        "INSERT INTO tunnel_audit(id, event_type, device_id, connection_id, created_at, metadata_json) VALUES (?, ?, ?, NULL, ?, ?)",
      ).run(randomBytes(16).toString("hex"), "pairing-prepared", id, now, JSON.stringify({ pairingId: input.pairingId, endpointFingerprint: fingerprintEndpoint(input.endpointId) }));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.device(id)!;
  }

  markHostAcknowledged(pairingId: string): TunnelDeviceRecord {
    const current = this.deviceByPairing(pairingId);
    if (!current) throw new Error("unknown pairing");
    if (current.pairingState === "active" || current.pairingState === "host-acknowledged") return current;
    if (current.pairingState !== "pending") throw new Error("pairing is not pending");
    this.db.prepare("UPDATE tunnel_device SET pairing_state = 'host-acknowledged', updated_at = ? WHERE pairing_id = ? AND pairing_state = 'pending'")
      .run(Date.now(), pairingId);
    return this.deviceByPairing(pairingId)!;
  }

  activatePairing(pairingId: string): TunnelDeviceRecord {
    const current = this.deviceByPairing(pairingId);
    if (!current) throw new Error("unknown pairing");
    if (current.pairingState === "active") return current;
    if (current.pairingState !== "host-acknowledged") throw new Error("host has not acknowledged pairing");
    const now = Date.now();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE tunnel_device SET pairing_state = 'active', updated_at = ? WHERE pairing_id = ? AND pairing_state = 'host-acknowledged'")
        .run(now, pairingId);
      this.db.prepare(
        "INSERT INTO tunnel_audit(id, event_type, device_id, connection_id, created_at, metadata_json) VALUES (?, 'pairing-committed', ?, NULL, ?, ?)",
      ).run(randomBytes(16).toString("hex"), current.id, now, JSON.stringify({ pairingId }));
      this.db.prepare("DELETE FROM tunnel_pairing_owner WHERE pairing_id = ?").run(pairingId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.deviceByPairing(pairingId)!;
  }

  failPairing(pairingId: string, includeActive = false): TunnelDeviceRecord | undefined {
    const current = this.deviceByPairing(pairingId);
    if (!current || current.pairingState === "failed" || (current.pairingState === "active" && !includeActive)) return undefined;
    const now = Date.now();
    this.dropCompanion(current.id);
    this.db.prepare("UPDATE tunnel_device SET pairing_state = 'failed', revoked_at = ?, grant_revision = grant_revision + 1, updated_at = ? WHERE pairing_id = ?")
      .run(now, now, pairingId);
    this.releasePairingOwner(pairingId);
    this.audit("pairing-failed", { deviceId: current.id, metadata: { pairingId } });
    return this.deviceByPairing(pairingId);
  }

  recoverIncompletePairings(): TunnelDeviceRecord[] {
    const rows = this.db.prepare("SELECT pairing_id FROM tunnel_device WHERE pairing_state = 'pending'").all() as Array<{ pairing_id: string }>;
    const failed = rows.map((row) => this.failPairing(row.pairing_id)!).filter(Boolean);
    const acknowledged = this.db.prepare("SELECT id, pairing_id FROM tunnel_device WHERE pairing_state = 'host-acknowledged'").all() as Array<{ id: string; pairing_id: string }>;
    if (acknowledged.length) {
      const now = Date.now();
      this.db.exec("BEGIN");
      try {
        this.db.prepare("UPDATE tunnel_device SET pairing_state = 'active', updated_at = ? WHERE pairing_state = 'host-acknowledged'").run(now);
        const audit = this.db.prepare(
          "INSERT INTO tunnel_audit(id, event_type, device_id, connection_id, created_at, metadata_json) VALUES (?, 'pairing-recovered', ?, NULL, ?, ?)",
        );
        const releaseOwner = this.db.prepare("DELETE FROM tunnel_pairing_owner WHERE pairing_id = ?");
        for (const row of acknowledged) {
          audit.run(randomBytes(16).toString("hex"), row.id, now, JSON.stringify({ pairingId: row.pairing_id }));
          releaseOwner.run(row.pairing_id);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return failed;
  }

  device(id: string): TunnelDeviceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_device WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.hydrate(row);
  }

  deviceForUser(id: string, userId: string): TunnelDeviceRecord | undefined {
    const device = this.device(id);
    return device?.ownerUserId === userId ? device : undefined;
  }

  /** Devices an instance owner paired for other accounts. */
  listIssuedBy(userId: string): TunnelDeviceRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM tunnel_device WHERE pairing_state IN ('active', 'failed') AND issued_by = ? AND owner_user_id <> ? ORDER BY updated_at DESC",
    ).all(userId, userId);
    return (rows as Record<string, unknown>[]).map((row) => this.hydrate(row));
  }

  deviceByEndpoint(endpointId: string): TunnelDeviceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_device WHERE endpoint_id = ?").get(endpointId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.hydrate(row);
  }

  deviceByPairing(pairingId: string): TunnelDeviceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_device WHERE pairing_id = ?").get(pairingId) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  list(userId?: string): TunnelDeviceRecord[] {
    const rows = userId
      ? this.db.prepare("SELECT * FROM tunnel_device WHERE pairing_state IN ('active', 'failed') AND owner_user_id = ? ORDER BY updated_at DESC").all(userId)
      : this.db.prepare("SELECT * FROM tunnel_device WHERE pairing_state IN ('active', 'failed') ORDER BY updated_at DESC").all();
    return (rows as Record<string, unknown>[]).map((row) => this.hydrate(row));
  }

  trustList(userId?: string): TunnelDeviceRecord[] {
    const rows = userId
      ? this.db.prepare("SELECT * FROM tunnel_device WHERE pairing_state = 'active' AND owner_user_id = ? ORDER BY updated_at DESC").all(userId)
      : this.db.prepare("SELECT * FROM tunnel_device WHERE pairing_state = 'active' ORDER BY updated_at DESC").all();
    return (rows as Record<string, unknown>[]).map((row) => this.hydrate(row));
  }

  /** The owner's name for this server; empty until one is set. */
  serverName(): string {
    const row = this.db.prepare("SELECT value FROM tunnel_setting WHERE key = 'server-name'").get() as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : "";
  }

  /** Bumped by every change of the name; 0 until one is first set. */
  serverNameRevision(): number {
    const row = this.db.prepare("SELECT value FROM tunnel_setting WHERE key = 'server-name-revision'").get() as { value?: unknown } | undefined;
    const revision = Number(row?.value);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
  }

  /** Stores a cleaned name; an empty one goes back to the host name. With
   *  `expectedRevision`, a change is refused (`conflict`) once the revision
   *  moved; storing the name it already has is a no-op either way. */
  setServerName(value: unknown, expectedRevision?: number): { name: string; changed: boolean } {
    const name = cleanServerName(value);
    if (name === this.serverName()) return { name, changed: false };
    if (expectedRevision !== undefined && expectedRevision !== this.serverNameRevision()) {
      throw Object.assign(new Error("The server name was changed elsewhere; reload it and try again"), { code: "conflict" });
    }
    this.db.exec("BEGIN");
    try {
      if (name) {
        this.db.prepare("INSERT INTO tunnel_setting(key, value) VALUES ('server-name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
      } else {
        this.db.prepare("DELETE FROM tunnel_setting WHERE key = 'server-name'").run();
      }
      this.db.prepare("INSERT INTO tunnel_setting(key, value) VALUES ('server-name-revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(this.serverNameRevision() + 1));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { name, changed: true };
  }

  rename(id: string, label: string): TunnelDeviceRecord | undefined {
    this.db.prepare("UPDATE tunnel_device SET label = ?, updated_at = ? WHERE id = ?").run(label, Date.now(), id);
    return this.device(id);
  }

  setGrants(id: string, grants: readonly string[]): TunnelDeviceRecord | undefined {
    const current = this.device(id);
    if (!current) return undefined;
    const now = Date.now();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE tunnel_device SET grant_revision = grant_revision + 1, updated_at = ? WHERE id = ?").run(now, id);
      this.db.prepare("DELETE FROM tunnel_device_grant WHERE device_id = ?").run(id);
      const insertGrant = this.db.prepare(
        "INSERT INTO tunnel_device_grant(device_id, capability, granted_at, granted_by) VALUES (?, ?, ?, ?)",
      );
      for (const capability of normalizeDeviceGrants(grants)) insertGrant.run(id, capability, now, "local-admin");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.audit("grants-updated", { deviceId: id });
    return this.device(id);
  }

  /** Issues the device's companion token (its watch's credential) and
   *  returns its text, the only time it exists outside the caller. A device
   *  has one token; the one before it stays good until the new one is first
   *  used, because a token on its way to a watch that is out of reach must
   *  not take away the one that watch still holds. */
  issueCompanion(deviceId: string): string {
    const device = this.device(deviceId);
    if (!device || device.pairingState !== "active" || device.revokedAt) {
      throw Object.assign(new Error("device is not active"), { code: "forbidden" });
    }
    const token = newCompanionToken();
    this.db.prepare(`
      INSERT INTO tunnel_companion(device_id, token_hash, previous_hash, created_at, last_used_at) VALUES (?, ?, NULL, ?, NULL)
      ON CONFLICT(device_id) DO UPDATE SET
        previous_hash = CASE WHEN last_used_at IS NULL THEN previous_hash ELSE token_hash END,
        token_hash = excluded.token_hash, created_at = excluded.created_at, last_used_at = NULL
    `).run(deviceId, companionHash(token), Date.now());
    this.audit("companion-issued", { deviceId });
    return token;
  }

  /** The active device a companion token belongs to, with the token's tag
   *  (a prefix of its hash, which names this one token among the device's
   *  successive ones), or undefined. */
  companionByToken(token: string): { device: TunnelDeviceRecord; tag: string } | undefined {
    if (!validCompanionToken(token)) return undefined;
    const hash = companionHash(token);
    const row = this.db.prepare("SELECT device_id FROM tunnel_companion WHERE token_hash = ? OR previous_hash = ?").get(hash, hash) as
      | { device_id: string }
      | undefined;
    const device = row ? this.device(row.device_id) : undefined;
    return device && device.pairingState === "active" && !device.revokedAt
      ? { device, tag: hash.slice(0, COMPANION_TAG_LENGTH) }
      : undefined;
  }

  /** The active device one of whose good companion tokens has this tag. */
  companionByTag(deviceId: string, tag: string): TunnelDeviceRecord | undefined {
    const row = this.db.prepare("SELECT token_hash, previous_hash FROM tunnel_companion WHERE device_id = ?").get(deviceId) as
      | { token_hash: string; previous_hash: string | null }
      | undefined;
    if (!row || ![row.token_hash, row.previous_hash].some((hash) => hash?.slice(0, COMPANION_TAG_LENGTH) === tag)) return undefined;
    const device = this.device(deviceId);
    return device && device.pairingState === "active" && !device.revokedAt ? device : undefined;
  }

  /** A use of the device's token. The first use of its newest one ends the
   *  token before it. */
  touchCompanion(deviceId: string, tag: string): void {
    this.db.prepare(
      "UPDATE tunnel_companion SET last_used_at = ?, previous_hash = NULL WHERE device_id = ? AND substr(token_hash, 1, ?) = ?",
    ).run(Date.now(), deviceId, COMPANION_TAG_LENGTH, tag);
  }

  dropCompanion(deviceId: string): void {
    this.db.prepare("DELETE FROM tunnel_companion WHERE device_id = ?").run(deviceId);
  }

  /** The person's phones whose watch has used its own token, newest use first. */
  companionsOf(ownerUserId: string): Array<{ device: TunnelDeviceRecord; createdAt: number; lastUsedAt: number }> {
    const rows = this.db.prepare(`
      SELECT c.device_id, c.created_at, c.last_used_at FROM tunnel_companion c JOIN tunnel_device d ON d.id = c.device_id
      WHERE d.owner_user_id = ? AND d.revoked_at IS NULL AND d.pairing_state = 'active' AND c.last_used_at IS NOT NULL
      ORDER BY c.last_used_at DESC
    `).all(ownerUserId) as Array<{ device_id: string; created_at: number; last_used_at: number }>;
    return rows.flatMap((row) => {
      const device = this.device(row.device_id);
      return device ? [{ device, createdAt: Number(row.created_at), lastUsedAt: Number(row.last_used_at) }] : [];
    });
  }

  /** A watch connected with a code, without a phone: it speaks for the person
   *  themselves. Returns its token's text, the only time it exists here. */
  addWatch(ownerUserId: string, label: string): { watch: TunnelWatchRecord; token: string } {
    const token = newCompanionToken();
    const id = randomBytes(16).toString("hex");
    this.db.prepare("INSERT INTO tunnel_watch(id, owner_user_id, label, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, NULL)")
      .run(id, ownerUserId, watchLabel(label), companionHash(token), Date.now());
    this.audit("watch-connected", { metadata: { watchId: id } });
    return { watch: this.watch(id)!, token };
  }

  watch(id: string): TunnelWatchRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_watch WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? hydrateWatch(row) : undefined;
  }

  watches(ownerUserId?: string): TunnelWatchRecord[] {
    const rows = (ownerUserId === undefined
      ? this.db.prepare("SELECT * FROM tunnel_watch ORDER BY created_at DESC, id").all()
      : this.db.prepare("SELECT * FROM tunnel_watch WHERE owner_user_id = ? ORDER BY created_at DESC, id").all(ownerUserId)) as Array<Record<string, unknown>>;
    return rows.map(hydrateWatch);
  }

  /** The watch a token belongs to, with the token's tag. */
  watchByToken(token: string): { watch: TunnelWatchRecord; tag: string } | undefined {
    if (!validCompanionToken(token)) return undefined;
    const hash = companionHash(token);
    const row = this.db.prepare("SELECT * FROM tunnel_watch WHERE token_hash = ?").get(hash) as Record<string, unknown> | undefined;
    return row ? { watch: hydrateWatch(row), tag: hash.slice(0, COMPANION_TAG_LENGTH) } : undefined;
  }

  watchByTag(id: string, tag: string): TunnelWatchRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tunnel_watch WHERE id = ?").get(id) as (Record<string, unknown> & { token_hash: string }) | undefined;
    return row && row.token_hash.slice(0, COMPANION_TAG_LENGTH) === tag ? hydrateWatch(row) : undefined;
  }

  touchWatch(id: string): void {
    this.db.prepare("UPDATE tunnel_watch SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
  }

  removeWatch(id: string): boolean {
    const removed = this.db.prepare("DELETE FROM tunnel_watch WHERE id = ?").run(id).changes > 0;
    if (removed) this.audit("watch-removed", { metadata: { watchId: id } });
    return removed;
  }

  revoke(id: string): TunnelDeviceRecord | undefined {
    const now = Date.now();
    // A restored device starts without one: its watch asks the phone again.
    this.dropCompanion(id);
    this.db.prepare("UPDATE tunnel_device SET revoked_at = ?, grant_revision = grant_revision + 1, updated_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, now, id);
    this.audit("device-revoked", { deviceId: id });
    return this.device(id);
  }

  restore(id: string): TunnelDeviceRecord | undefined {
    const now = Date.now();
    const result = this.db.prepare("UPDATE tunnel_device SET revoked_at = NULL, grant_revision = grant_revision + 1, updated_at = ? WHERE id = ? AND pairing_state = 'active'").run(now, id);
    if (result.changes === 0) return undefined;
    this.audit("device-restored", { deviceId: id });
    return this.device(id);
  }

  forget(id: string): boolean {
    const current = this.device(id);
    if (!current?.revokedAt) return false;
    if (current.pairingId) this.releasePairingOwner(current.pairingId);
    this.db.prepare("DELETE FROM tunnel_device WHERE id = ?").run(id);
    return true;
  }

  revokeAll(): string[] {
    const ids = this.list().filter((device) => !device.revokedAt).map((device) => device.id);
    for (const id of ids) this.revoke(id);
    return ids;
  }

  touch(id: string, transport?: string): void {
    this.db.prepare("UPDATE tunnel_device SET last_seen_at = ?, last_transport = COALESCE(?, last_transport), updated_at = ? WHERE id = ?")
      .run(Date.now(), transport ?? null, Date.now(), id);
  }

  toDto(record: TunnelDeviceRecord, online: boolean, activeConnectionCount = online ? 1 : 0): TunnelDeviceDto {
    return {
      id: record.id,
      label: record.label,
      ...(record.platform ? { platform: record.platform } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(record.appVersion ? { appVersion: record.appVersion } : {}),
      endpointFingerprint: fingerprintEndpoint(record.endpointId),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.lastSeenAt ? { lastSeenAt: record.lastSeenAt } : {}),
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
      grantRevision: record.grantRevision,
      grants: record.grants,
      ...(record.lastTransport === "direct" || record.lastTransport === "relay"
        ? { lastTransport: record.lastTransport }
        : {}),
      online,
      activeConnectionCount,
    };
  }

  private hydrate(row: Record<string, unknown>): TunnelDeviceRecord {
    const id = String(row.id);
    const grants = this.db.prepare("SELECT capability FROM tunnel_device_grant WHERE device_id = ?").all(id) as Array<{ capability: string }>;
    return {
      id,
      endpointId: String(row.endpoint_id),
      ownerUserId: typeof row.owner_user_id === "string" && row.owner_user_id ? row.owner_user_id : LEGACY_OWNER_USER_ID,
      label: String(row.label),
      platform: row.platform == null ? null : String(row.platform),
      model: row.model == null ? null : String(row.model),
      appVersion: row.app_version == null ? null : String(row.app_version),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      grantRevision: Number(row.grant_revision),
      pairedVia: String(row.paired_via),
      lastTransport: row.last_transport == null ? null : String(row.last_transport),
      grants: grants.map((item) => item.capability),
      pairingId: row.pairing_id == null ? null : String(row.pairing_id),
      pairingState: row.pairing_state === "pending" || row.pairing_state === "host-acknowledged" || row.pairing_state === "failed"
        ? row.pairing_state
        : "active",
      issuedBy: typeof row.issued_by === "string" && row.issued_by ? row.issued_by : null,
    };
  }
}

const COMPANION_TOKEN = new RegExp(`^${COMPANION_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);
const COMPANION_TAG_LENGTH = 16;
const newCompanionToken = (): string => `${COMPANION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
const validCompanionToken = (value: string): boolean => COMPANION_TOKEN.test(value);
const companionHash = (token: string): string => createHash("sha256").update(`polyth-companion\0${token}`).digest("hex");

/** The name a watch gives itself, on one line and of a sane length. */
const watchLabel = (value: string): string =>
  [...value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, 60).join("") || "Apple Watch";

const hydrateWatch = (row: Record<string, unknown>): TunnelWatchRecord => ({
  id: String(row.id),
  ownerUserId: String(row.owner_user_id),
  label: String(row.label),
  createdAt: Number(row.created_at),
  lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
});

function hydrateInvitation(row: Record<string, unknown>): TunnelInvitationRecord {
  const state = row.state === "used" || row.state === "cancelled" || row.state === "expired" ? row.state : "pending";
  return {
    pairingId: String(row.pairing_id),
    issuedBy: String(row.issued_by),
    forUserId: String(row.for_user_id),
    profile: String(row.profile),
    ticket: String(row.ticket),
    shareUrl: String(row.share_url),
    label: row.label == null ? null : String(row.label),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    state,
    deviceId: row.device_id == null ? null : String(row.device_id),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    spaceId: row.space_id == null ? null : String(row.space_id),
    forName: row.for_name == null ? null : String(row.for_name),
    locale: row.locale == null ? null : String(row.locale),
  };
}

export function createTunnelStore(path: string): TunnelStore {
  return new TunnelStore(path);
}