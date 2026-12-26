import { controlError, type ControlPlane } from '@polyth/control-plane';
import { validateNewPassword, type PasswordService } from './passwords.ts';
import { displayName, loginName, opaqueId } from './validation.ts';
import { requireOwnerCredential } from './access.ts';
import { OWNER_LOGIN } from './ownerCredential.ts';
import type { SessionService } from './sessions.ts';
import type { IdentityUser } from './types.ts';

/** Someone else chose this password: an owner creating or resetting the
 *  account, or the operator's break-glass recovery. */
const ADMIN_SET_PASSWORD = ['identity.local-account-created', 'auth.password-reset', 'auth.break-glass-password-reset'] as const;
/** The holder chose it themselves. */
const SELF_SET_PASSWORD = ['auth.password-changed', 'auth.recovery-used', 'auth.owner-credential-established', 'setup.completed', 'auth.desktop-owner-password-reset'] as const;
const PASSWORD_SETTERS = [...ADMIN_SET_PASSWORD, ...SELF_SET_PASSWORD];

const expected = (revision: number): void => {
  if (!Number.isSafeInteger(revision) || revision < 1) throw controlError('invalid-input', 'Expected revision is required');
};
export function createAccounts(control: ControlPlane, passwords: PasswordService, sessions: SessionService, now: () => number) {
  const hasOwnerRole = (userId: string): boolean => !!control.get(
    "SELECT 1 FROM instance_roles WHERE user_id=? AND role='owner'",
    userId,
  );
  const owner = (token: string, elevated = true): string => {
    const actor = sessions.require(token, elevated);
    if (!hasOwnerRole(actor.userId)) throw controlError('forbidden', 'Instance owner access required');
    return actor.userId;
  };
  /** A deleted account is not found: nothing about it can be read or changed. */
  const get = (id: string): IdentityUser => {
    const row = control.get<Omit<IdentityUser, 'managed' | 'login'> & { managed: number; login: string | null }>(
      `SELECT u.id,u.display_name AS displayName,c.login_name AS login,u.managed,p.status,p.revision
         FROM users u JOIN principals p ON p.id=u.id
         LEFT JOIN password_credentials c ON c.user_id=u.id
        WHERE u.id=? AND u.deleted_at_ms IS NULL`, id,
    );
    if (!row) throw controlError('not-found', 'Account not found');
    const { login, ...rest } = row;
    return { ...rest, ...(login ? { login } : {}), managed: !!row.managed };
  };
  /** Spaces this person alone owns: deleting them would leave the Space with
   *  nobody who can run it. */
  const soleOwnedSpaces = (userId: string): string[] => control.all<{ name: string }>(
    `SELECT s.name FROM space_memberships m JOIN spaces s ON s.id=m.space_id
      WHERE m.principal_id=? AND m.role='owner'
        AND NOT EXISTS (SELECT 1 FROM space_memberships o
                         WHERE o.space_id=m.space_id AND o.role='owner' AND o.principal_id<>m.principal_id)
      ORDER BY s.name`,
    userId,
  ).map(row => row.name);
  /** The checks both deletion steps repeat. The host's route has already
   *  proved a recent sign-in of `actorId`; this proves it is an owner. */
  const deletable = (actorId: string, userId: string): IdentityUser => {
    const actor = control.get<{ status: string }>("SELECT status FROM principals WHERE id=? AND kind='user'", actorId);
    if (!actor || actor.status !== 'active' || !hasOwnerRole(actorId)) throw controlError('forbidden', 'Instance owner access required');
    const user = get(userId);
    if (actorId === userId) throw controlError('forbidden', 'You can’t delete your own account');
    if (hasOwnerRole(userId)) throw controlError('forbidden', 'An instance owner can’t be deleted');
    if (user.managed) throw controlError('managed-identity', 'This account lifecycle is externally managed');
    const spaces = soleOwnedSpaces(userId);
    if (spaces.length > 0) {
      throw Object.assign(controlError('last-owner', 'Make someone else an owner of their Spaces first'), { spaces });
    }
    return user;
  };
  /** The single active instance owner. Local-only loopback-trusted profiles
   *  (agent beta / local debug agent access) project this account without a
   *  browser credential; no other caller may assume an owner. */
  const activeOwnerUserId = (): string | undefined => control.get<{ user_id: string }>(
    `SELECT r.user_id FROM instance_roles r JOIN principals p ON p.id=r.user_id
      WHERE r.role='owner' AND p.status='active' AND p.kind='user' ORDER BY r.user_id LIMIT 1`,
  )?.user_id;
  /** `owner` is the login setup and owner protection hand the instance owner
   *  (and the recovery file names); nobody else may take it, even once freed. */
  const reservedLogin = (login: string, userId?: string): boolean => login === OWNER_LOGIN && !(userId && hasOwnerRole(userId));
  /** Moves an account's password sign-in to another login. The password,
   *  passkeys (keyed by account ID), recovery codes and sessions stay; only
   *  the name typed at sign-in changes. Never shown to agents or Git. */
  const setLogin = (actor: string, userId: string, login: string, revision: number): IdentityUser => {
    const user = get(userId);
    if (user.managed) throw controlError('managed-identity', 'This account signs in through its identity provider');
    if (user.revision !== revision) throw controlError('conflict', 'Account changed; refresh before saving');
    if (!user.login) throw controlError('invalid-input', 'This account has no password sign-in');
    if (user.login === login) return user;
    if (reservedLogin(login, userId) || control.get('SELECT 1 FROM password_credentials WHERE login_name=? AND user_id<>?', login, userId)) {
      throw controlError('login-taken', 'Login name is already in use');
    }
    control.run('UPDATE password_credentials SET login_name=? WHERE user_id=?', login, userId);
    control.run('UPDATE principals SET revision=revision+1 WHERE id=?', userId);
    control.audit(actor, 'identity.login-changed', userId);
    return get(userId);
  };
  /** Owners see every account; anyone else only their own. */
  const listFor = (userId: string): IdentityUser[] => {
    if (!hasOwnerRole(userId)) return [get(userId)];
    return control.all<{ id: string }>(
      'SELECT u.id FROM users u JOIN principals p ON p.id=u.id WHERE u.deleted_at_ms IS NULL ORDER BY u.created_at_ms,u.id',
    ).map(row => get(row.id));
  };
  // Every password write stores a freshly salted hash, so the audit answer is
  // read once per write instead of on every request.
  const changeRequired = new Map<string, { hash: string; required: boolean }>();
  const passwordChangeRequired = (userId: string): boolean => {
    const credential = control.get<{ password_hash: string }>('SELECT password_hash FROM password_credentials WHERE user_id=?', userId);
    if (!credential) { changeRequired.delete(userId); return false; }
    const cached = changeRequired.get(userId);
    if (cached && cached.hash === credential.password_hash) return cached.required;
    const latest = control.get<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id=? AND action IN (${PASSWORD_SETTERS.map(() => '?').join(',')})
        ORDER BY seq DESC LIMIT 1`,
      userId, ...PASSWORD_SETTERS,
    );
    const required = !!latest && (ADMIN_SET_PASSWORD as readonly string[]).includes(latest.action);
    changeRequired.set(userId, { hash: credential.password_hash, required });
    return required;
  };
  const closedListeners = new Set<(userId: string) => void>();
  return {
    activeOwnerUserId,
    /** The password was set by someone else (an owner creating or resetting
     *  the account, or break-glass recovery) and the holder has not chosen
     *  their own since. Until they do, the session may only change it. */
    passwordChangeRequired,
    /** When someone else last set this person's password, while they haven't
     *  set their own since. Read from the append-only audit log, which no UI
     *  can edit, so it stays until they themselves take the account back. */
    adminPasswordResetAt(userId: string): number | undefined {
      const reset = control.get<{ at: number; seq: number }>(
        `SELECT occurred_at_ms AS at,seq FROM audit_events
          WHERE resource_id=? AND action IN ('auth.password-reset','auth.break-glass-password-reset')
          ORDER BY seq DESC LIMIT 1`,
        userId,
      );
      if (!reset) return undefined;
      const retaken = control.get(
        "SELECT 1 FROM audit_events WHERE resource_id=? AND actor_id=? AND action IN ('auth.password-changed','auth.desktop-owner-password-reset') AND seq>? LIMIT 1",
        userId, userId, reset.seq,
      );
      return retaken ? undefined : reset.at;
    },
    current(token: string): IdentityUser { return get(sessions.require(token).userId); },
    canManage(token: string): boolean { return hasOwnerRole(sessions.require(token).userId); },
    list(token: string): IdentityUser[] { return listFor(sessions.require(token).userId); },
    /** Reads for an account the host authenticated without a browser session
     *  (a full-access paired device). They grant no administration. */
    byUser: {
      current: get,
      isOwner: hasOwnerRole,
      list: listFor,
    },
    async createLocal(token: string, input: { login: string; name: string; password: string }) {
      // A credential-less owner protects their own account before anyone else
      // gets one; checked before the elevation a password-less owner can't give.
      sessions.require(token);
      requireOwnerCredential(control);
      owner(token);
      const login = loginName(input.login), name = displayName(input.name);
      validateNewPassword(input.password);
      const encoded = await passwords.hash(input.password);
      return control.transaction(() => {
        requireOwnerCredential(control);
        const actor = owner(token);
        if (reservedLogin(login) || control.get('SELECT 1 FROM password_credentials WHERE login_name=?', login)) throw controlError('login-taken', 'Login name is already in use');
        const id = opaqueId('usr'), time = now();
        control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
        control.run('INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,?,?)', id, name, time, time);
        control.run('INSERT INTO password_credentials VALUES(?,?,?,?)', id, login, encoded, time);
        control.bumpEpoch(); control.audit(actor, 'identity.local-account-created', id);
        // An account is NOT a grant of organization, Space or project access.
        return get(id);
      });
    },
    renameSelf(token: string, name: string, revision: number) {
      expected(revision); const normalized = displayName(name);
      return control.transaction(() => {
        const actor = sessions.require(token), user = get(actor.userId);
        if (user.managed) throw controlError('managed-identity', 'This profile is managed by its identity provider');
        if (user.revision !== revision) throw controlError('conflict', 'Account changed; refresh before saving');
        control.run('UPDATE users SET display_name=?,updated_at_ms=? WHERE id=?', normalized, now(), actor.userId);
        control.run('UPDATE principals SET revision=revision+1 WHERE id=?', actor.userId);
        control.audit(actor.userId, 'identity.profile-renamed', actor.userId);
        return get(actor.userId); // ID, credential mapping and auth epoch remain stable.
      });
    },
    /** Instance owner renames another account. The login, ID and sessions stay. */
    renameAccount(token: string, userId: string, name: string, revision: number) {
      expected(revision); const normalized = displayName(name);
      return control.transaction(() => {
        const actor = owner(token), user = get(userId);
        if (user.managed) throw controlError('managed-identity', 'This profile is managed by its identity provider');
        if (user.revision !== revision) throw controlError('conflict', 'Account changed; refresh before saving');
        control.run('UPDATE users SET display_name=?,updated_at_ms=? WHERE id=?', normalized, now(), userId);
        control.run('UPDATE principals SET revision=revision+1 WHERE id=?', userId);
        control.audit(actor, 'identity.profile-renamed', userId);
        return get(userId);
      });
    },
    /** A person changes their own login. Like a password change it needs a
     *  recent password confirmation; unlike one, no session ends. */
    changeLogin(token: string, login: string, revision: number) {
      expected(revision); const normalized = loginName(login);
      return control.transaction(() => {
        const actor = sessions.require(token, true);
        return setLogin(actor.userId, actor.userId, normalized, revision);
      });
    },
    /** Instance owner moves another account to a new login (e.g. a typo or a
     *  new naming scheme). Its holder signs in with the new login from then on. */
    changeAccountLogin(token: string, userId: string, login: string, revision: number) {
      expected(revision); const normalized = loginName(login);
      return control.transaction(() => setLogin(owner(token), userId, normalized, revision));
    },
    /**
     * Instance owner sets a new password for another local account, e.g. one
     * whose holder forgot it. Every session of that account ends. Owners change
     * their own password through the elevated self-service flow instead.
     */
    async resetPassword(token: string, userId: string, password: string) {
      owner(token);
      validateNewPassword(password);
      const encoded = await passwords.hash(password);
      return control.transaction(() => {
        const actor = owner(token), user = get(userId);
        if (actor === userId || hasOwnerRole(userId)) throw controlError('forbidden', 'Owners change their own password in Account settings');
        if (user.managed) throw controlError('managed-identity', 'This account signs in through its identity provider');
        if (user.status === 'disabled' || user.status === 'offboarding') throw controlError('invalid-transition', 'This account is disabled');
        if (!control.get('SELECT 1 FROM password_credentials WHERE user_id=?', userId)) {
          throw controlError('invalid-input', 'This account has no password sign-in');
        }
        control.run('UPDATE password_credentials SET password_hash=?,changed_at_ms=? WHERE user_id=?', encoded, now(), userId);
        control.run('UPDATE principals SET auth_epoch=auth_epoch+1 WHERE id=?', userId);
        control.run('DELETE FROM auth_sessions WHERE user_id=?', userId);
        control.bumpEpoch(); control.audit(actor, 'auth.password-reset', userId);
        return get(userId);
      });
    },
    /** Hears, once it is saved, that an account was paused or disabled. Its
     *  sessions have ended by then; what works in the person's name without
     *  one still has to. */
    onClosed(listener: (userId: string) => void): () => void {
      closedListeners.add(listener);
      return () => { closedListeners.delete(listener); };
    },
    setStatus(token: string, userId: string, status: IdentityUser['status'], revision: number) {
      expected(revision);
      if (!['active', 'suspended', 'offboarding', 'disabled'].includes(status)) throw controlError('invalid-input', 'Invalid account state');
      const saved = control.transaction(() => {
        const actor = owner(token), user = get(userId);
        if (user.managed) throw controlError('managed-identity', 'This account lifecycle is externally managed');
        if (user.revision !== revision) throw controlError('conflict', 'Account changed; refresh before saving');
        if (user.status === status) return user;
        // Disabled/offboarding is not a reversible suspension. Provisioning and
        // offboarding workflows must perform the required cleanup explicitly.
        if (user.status === 'disabled' || (user.status === 'offboarding' && status !== 'disabled')) throw controlError('invalid-transition', 'Use the account restoration workflow');
        if (status !== 'active' && hasOwnerRole(userId)
          && !control.get("SELECT 1 FROM instance_roles r JOIN principals p ON p.id=r.user_id WHERE r.role='owner' AND p.status='active' AND p.id<>?", userId)) {
          throw controlError('last-owner', 'The last active instance owner must be preserved');
        }
        control.run('UPDATE principals SET status=?,revision=revision+1,auth_epoch=auth_epoch+1 WHERE id=?', status, userId);
        control.run('UPDATE users SET updated_at_ms=? WHERE id=?', now(), userId);
        control.run('DELETE FROM auth_sessions WHERE user_id=?', userId);
        if (status !== 'active') control.run('UPDATE account_invitations SET revoked_at_ms=? WHERE user_id=? AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL', now(), userId);
        control.bumpEpoch(); control.audit(actor, `identity.${status}`, userId);
        return get(userId);
      });
      if (saved.status !== 'active') for (const listener of closedListeners) listener(userId);
      return saved;
    },
    /**
     * Deleting an account for good, in two steps around the host's erase of
     * what the person owned (their private chats, rooms, notes and package
     * data; Spaces §14.5). Only the host's account-deletion route calls these,
     * after it proved a recent sign-in of `actorId`.
     */
    deletion: {
      /** Refuses what can't be deleted, then disables the account so nobody
       *  signs in while its data goes. Safe to run again after a failed erase. */
      begin(actorId: string, userId: string): IdentityUser {
        return control.transaction(() => {
          const user = deletable(actorId, userId);
          if (user.status === 'disabled') return user;
          control.run("UPDATE principals SET status='disabled',revision=revision+1,auth_epoch=auth_epoch+1 WHERE id=?", userId);
          control.run('UPDATE users SET updated_at_ms=? WHERE id=?', now(), userId);
          control.run('DELETE FROM auth_sessions WHERE user_id=?', userId);
          control.run('UPDATE account_invitations SET revoked_at_ms=? WHERE user_id=? AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL', now(), userId);
          control.bumpEpoch(); control.audit(actorId, 'identity.disabled', userId);
          return get(userId);
        });
      },
      /**
       * Removes everything that signs in, belongs or is listed: credentials,
       * sessions, tokens, invitations, settings, Space and organization
       * memberships and shares. The principal and name stay, hidden, because
       * chats other people can read and the audit log point at them. The login
       * is free for a new account.
       */
      finish(actorId: string, userId: string): void {
        control.transaction(() => {
          deletable(actorId, userId);
          const time = now();
          // An account link half-way through its provider round trip belongs
          // to a session about to go.
          control.run('DELETE FROM provider_transactions WHERE actor_user_id=?', userId);
          for (const table of [
            'auth_sessions', 'passkey_credentials', 'webauthn_challenges', 'access_tokens', 'device_authorizations',
            'login_identities', 'recovery_codes', 'owner_credential_recovery', 'account_invitations', 'password_credentials',
            'account_permissions', 'account_limits', 'account_usage', 'account_guardrails',
            'device_selections', 'organization_memberships', 'instance_roles',
          ]) control.run(`DELETE FROM ${table} WHERE user_id=?`, userId);
          control.run('DELETE FROM resource_grants WHERE principal_id=?', userId);
          control.run('DELETE FROM space_memberships WHERE principal_id=?', userId);
          control.run("UPDATE principals SET status='disabled',revision=revision+1,auth_epoch=auth_epoch+1 WHERE id=?", userId);
          control.run('UPDATE users SET deleted_at_ms=?,updated_at_ms=? WHERE id=?', time, time, userId);
          changeRequired.delete(userId);
          control.bumpEpoch(); control.audit(actorId, 'identity.account-deleted', userId);
        });
      },
    },
  };
}
