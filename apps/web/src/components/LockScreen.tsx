// Shown before the app boots when the server requires authentication (and
// again if the current device session is revoked mid-use). Static assets are
// public; every protected /api call stays 401 until login mints the httpOnly
// account-bound session cookie.
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { reloadBehindVeil } from "../launchVeil.ts";
import { currentBrowserLogin, knownBrowserLogins, loginAccount, recoverAccount, type AccountLoginResult, type KnownBrowserLogin } from "../accounts.ts";
import { fetchAuthStatus } from "../authClient.ts";
import { localDesktopBridge } from "../desktopBridge.ts";
import { DesktopServerExit } from "./DesktopServerSwitcher.tsx";
import { browserSupportsPasskeys, signInWithPasskey } from "../passkeys.ts";
import {
  beginProviderFlow,
  listLoginProviders,
  type LoginProvider,
} from "../identityProviders.ts";
import { tr } from "../i18n/index.ts";
import { Button, TextInput } from "./ui/index.ts";
import { POLYTH_MARK_SRC } from "../brandAsset.ts";

type LockMode = "password" | "recovery";

const providerLabel = (provider: LoginProvider): string => {
  if (provider.kind === "github") return "GitHub";
  if (provider.kind === "gitlab") return "GitLab";
  if (provider.kind === "bitbucket") return "Bitbucket";
  return provider.id;
};

/** A password-less owner (`local` access): no form can unlock this
 *  installation. Polyth Desktop re-opens its own session; a browser is told
 *  where Polyth opens and how to add a password. */
function LocalOwnerLock() {
  const renew = localDesktopBridge()?.renewOwnerSession;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reopen = async (): Promise<void> => {
    if (!renew || busy) return;
    setBusy(true);
    setFailed(false);
    const renewed = await renew().catch(() => false);
    if (renewed) {
      reloadBehindVeil();
      return;
    }
    setFailed(true);
    setBusy(false);
  };
  return (
    <div className="lock-screen">
      <div className="lock-card lock-card--local" aria-labelledby="lock-title">
        <div className="lock-mark-frame">
          <img className="welcome-mark" src={POLYTH_MARK_SRC} alt="" aria-hidden="true" />
        </div>
        <h1 id="lock-title">{renew ? tr("lockscreen.localOwner.desktopTitle") : tr("lockscreen.localOwner.title")}</h1>
        <p className="lock-hint ui-meta">{renew ? tr("lockscreen.localOwner.desktopBody") : tr("lockscreen.localOwner.body")}</p>
        {!renew && <p className="lock-local-howto">{tr("lockscreen.localOwner.howTo")}</p>}
        {failed && <p className="lock-error" role="alert">{tr("setup.error.generic")}</p>}
        {renew && (
          <div className="lock-actions">
            <Button variant="primary" className="lock-submit" busy={busy} block onClick={() => void reopen()}>
              {tr("common.continue")}
            </Button>
          </div>
        )}
        <DesktopServerExit />
      </div>
    </div>
  );
}

/** `localOwner` is known when boot read the auth status; a session that ends
 *  mid-use (`polyth:auth-required`) leaves it unknown, so ask the server
 *  whether this installation has any password before offering a form. */
export default function LockScreen({ onUnlocked, localOwner }: { onUnlocked: () => void; localOwner?: boolean }) {
  const [local, setLocal] = useState(localOwner === true);
  useEffect(() => {
    if (localOwner !== undefined) return;
    let cancelled = false;
    void fetchAuthStatus().then((status) => {
      if (!cancelled && status.accessMode === "local") setLocal(true);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [localOwner]);
  if (local) return <LocalOwnerLock />;
  return <PasswordLock onUnlocked={onUnlocked} />;
}

/** First letter of what a tile shows, for its monogram. */
const accountInitial = (account: KnownBrowserLogin): string =>
  (Array.from((account.name ?? account.login).trim())[0] ?? "?").toLocaleUpperCase();

/** Accounts this browser signed in to before, most recent first. The server
 *  never lists logins to an anonymous caller, so a tile exists only where the
 *  person already signed in; anywhere else the login field shows. */
function AccountTiles({ accounts, selected, disabled, onSelect }: {
  accounts: KnownBrowserLogin[];
  selected: string;
  disabled: boolean;
  onSelect: (login: string) => void;
}) {
  return (
    <div className="lock-accounts" role="radiogroup" aria-label={tr("lockscreen.accountsOnDevice")}>
      {accounts.map((account) => (
        <button
          key={account.login}
          type="button"
          role="radio"
          aria-checked={account.login === selected}
          className="lock-account"
          disabled={disabled}
          onClick={() => onSelect(account.login)}
        >
          <span className="lock-account-mark" aria-hidden="true">{accountInitial(account)}</span>
          <span className="lock-account-text">
            <span className="lock-account-name">{account.name ?? account.login}</span>
            {account.name && <span className="lock-account-login ui-meta">{account.login}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

function PasswordLock({ onUnlocked }: { onUnlocked: () => void }) {
  const [mode, setMode] = useState<LockMode>("password");
  const [known] = useState(knownBrowserLogins);
  // No saved account on this device: the login field, prefilled with the best guess.
  const [otherAccount, setOtherAccount] = useState(known.length === 0);
  const [login, setLogin] = useState(() => known[0]?.login ?? currentBrowserLogin());
  const [password, setPassword] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [providers, setProviders] = useState<LoginProvider[]>([]);
  const [error, setErrorText] = useState<string | null>(null);
  // The same slot carries good news after a reset; it must not read as an
  // error. Any other message (or clearing it) drops the notice look.
  const [notice, setNotice] = useState(false);
  const setError = (message: string | null): void => {
    setErrorText(message);
    setNotice(false);
  };
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const loginRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [mode]);

  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol !== "https:") return;
    void listLoginProviders().then(setProviders).catch(() => setProviders([]));
  }, []);

  useEffect(() => {
    if (retryAt === null) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [retryAt]);

  void tick;
  const secondsLeft = retryAt === null ? 0 : Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  const locked = secondsLeft > 0;
  const complete = mode === "password"
    ? !!login.trim() && !!password
    : !!recoveryCode.trim() && !!password;
  const passkeySupported = browserSupportsPasskeys();

  const unlock = (): void => {
    // The signed-in boot starts behind the launch veil; it comes
    // back first so the sign-in card dissolves into it instead of cutting.
    if (typeof window !== "undefined") reloadBehindVeil();
    else onUnlocked();
  };

  const showFailure = (result: AccountLoginResult, fallback: string): void => {
    if (result.error === "rate-limited" && result.retryAfterSec) {
      setRetryAt(Date.now() + result.retryAfterSec * 1000);
      setError(tr("lockscreen.tooManyAttempts"));
      return;
    }
    if (result.error === "invalid-password" || result.error === "invalid-credentials") {
      setError(fallback);
      return;
    }
    setError(result.message ?? fallback);
  };

  const signInPasskey = async (): Promise<void> => {
    if (busy || locked) return;
    setBusy(true);
    setError(null);
    try {
      const result = await signInWithPasskey();
      if (result.ok) {
        unlock();
        return;
      }
      showFailure(result, result.error === "passkey-cancelled" ? tr("lockscreen.passkeyCancelled") : tr("lockscreen.passkeyFailed"));
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code;
      setError(code === "unsupported" ? tr("lockscreen.passkeyUnsupported") : tr("lockscreen.passkeyFailed"));
    } finally {
      setBusy(false);
    }
  };

  const signInProvider = async (provider: LoginProvider): Promise<void> => {
    if (busy || locked) return;
    setBusy(true);
    setError(null);
    try {
      await beginProviderFlow(provider.id, "login", "/");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : tr("lockscreen.externalFailed"));
      setBusy(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || locked || !complete) return;
    setBusy(true);
    setError(null);
    let passwordWasRecovered = false;
    let recoveredLogin = "";
    try {
      if (mode === "password") {
        const result = await loginAccount(login, password);
        if (result.ok) {
          unlock();
          return;
        }
        // The server answers the same for an unknown login and a wrong
        // password; saying "wrong password" sent people hunting the wrong field.
        showFailure(result, tr("lockscreen.wrongCredentials"));
        setPassword("");
        return;
      }

      const recovered = await recoverAccount(recoveryCode, password, login);
      if (!recovered.ok) {
        showFailure(
          recovered,
          recovered.error === "invalid-input"
            ? tr("lockscreen.strongerPassword")
            : tr("lockscreen.recoveryInvalid"),
        );
        setRecoveryCode("");
        setPassword("");
        return;
      }
      passwordWasRecovered = true;
      // The code told the server whose account this is; from here on the
      // person signs in as that login, whatever was picked or typed before.
      recoveredLogin = recovered.login ?? login.trim().toLowerCase();
      setLogin(recoveredLogin);

      // Recovery intentionally revokes every old session. Mint the replacement
      // session through the normal login path rather than treating recovery as
      // authentication or reusing stale browser account authority.
      const signedIn = recoveredLogin ? await loginAccount(recoveredLogin, password) : { ok: false };
      if (signedIn.ok) {
        unlock();
        return;
      }
      showReset(recoveredLogin);
    } catch {
      if (passwordWasRecovered) {
        showReset(recoveredLogin);
      } else {
        setError(tr("lockscreen.couldnTReachTheServer"));
      }
    } finally {
      setBusy(false);
    }
  };

  /** After a reset the person may not know their login: say it. */
  const showReset = (recoveredLogin: string): void => {
    setMode("password");
    setRecoveryCode("");
    // The new password stays typed: Unlock is one press away.
    setOtherAccount(!known.some((account) => account.login === recoveredLogin));
    setError(recoveredLogin ? tr("lockscreen.passwordResetLogin", { login: recoveredLogin }) : tr("lockscreen.passwordReset"));
    setNotice(true);
  };

  // Focus moves inside the tap itself: a phone raises (or moves) its keyboard
  // only for a focus() made during the gesture, so a deferred focus left the
  // keyboard typing into the password after switching to the login field.
  const pickAccount = (next: string): void => {
    setLogin(next);
    setError(null);
    inputRef.current?.focus();
  };

  const useAnotherAccount = (): void => {
    flushSync(() => {
      setOtherAccount(true);
      setLogin("");
      setError(null);
    });
    loginRef.current?.focus();
  };

  const backToSavedAccounts = (): void => {
    flushSync(() => {
      setOtherAccount(false);
      setLogin(known[0]!.login);
      setError(null);
    });
    inputRef.current?.focus();
  };

  /** A password manager fills the login with the password. Behind the tiles
   *  that login lands in a hidden field: a saved account picks its tile, any
   *  other opens the login field with it, so the filled password is never
   *  sent under the tile's login. */
  const adoptFilledLogin = (value: string): void => {
    const next = value.trim();
    if (!next) return;
    const saved = known.find((account) => account.login.toLowerCase() === next.toLowerCase());
    if (saved) {
      setLogin(saved.login);
    } else {
      setOtherAccount(true);
      setLogin(next);
    }
    setError(null);
  };

  const desktopRenew = localDesktopBridge()?.renewOwnerSession;
  const continueOnThisComputer = async (): Promise<void> => {
    if (!desktopRenew || busy) return;
    setBusy(true);
    setError(null);
    const renewed = await desktopRenew().catch(() => false);
    if (renewed) {
      reloadBehindVeil();
      return;
    }
    setError(tr("setup.error.generic"));
    setBusy(false);
  };

  const switchMode = (): void => {
    setMode((current) => current === "password" ? "recovery" : "password");
    setPassword("");
    setRecoveryCode("");
    setError(null);
    setRetryAt(null);
  };

  return (
    <div className="lock-screen">
      <form className="lock-card" aria-labelledby="lock-title" onSubmit={submit}>
        <div className="lock-mark-frame">
          <img className="welcome-mark" src={POLYTH_MARK_SRC} alt="" aria-hidden="true" />
        </div>
        <h1 id="lock-title">{mode === "password" ? tr("lockscreen.polythIsLocked") : tr("lockscreen.recoverAccount")}</h1>
        <p className="lock-hint ui-meta">
          {mode === "password"
            ? tr("lockscreen.signInHint")
            : tr("lockscreen.recoveryHint")}
        </p>
        <div className="lock-fields">
          {mode === "password" && !otherAccount && (
            <>
              <AccountTiles accounts={known} selected={login} disabled={locked || busy} onSelect={pickAccount} />
              {/* The username a password manager saves with and fills from;
                  without one it fills only the password, under the tile's login. */}
              <input
                className="sr-only"
                type="text"
                name="username"
                autoComplete="username"
                tabIndex={-1}
                aria-hidden="true"
                value={login}
                onChange={(e) => adoptFilledLogin(e.target.value)}
              />
            </>
          )}
          {mode === "password" && otherAccount && (
            <label className="lock-field" htmlFor="lock-login">
              <span>{tr("settings.users.login")}</span>
              <TextInput
                ref={loginRef}
                id="lock-login"
                name="username"
                value={login}
                placeholder="owner"
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                disabled={locked || busy}
                onChange={(e) => {
                  setLogin(e.target.value);
                  setError(null);
                }}
              />
            </label>
          )}
          {mode === "password" && known.length > 0 && (
            <Button variant="ghost" size="sm" className="lock-account-switch" type="button" disabled={busy} onClick={otherAccount ? backToSavedAccounts : useAnotherAccount}>
              {otherAccount ? tr("lockscreen.savedAccounts") : tr("lockscreen.otherAccount")}
            </Button>
          )}
          {mode === "recovery" && (
            <label className="lock-field" htmlFor="lock-recovery-code">
              <span>{tr("lockscreen.recoveryCode")}</span>
              <TextInput
                ref={inputRef}
                id="lock-recovery-code"
                value={recoveryCode}
                placeholder={tr("lockscreen.recoveryCode")}
                autoComplete="one-time-code"
                autoCapitalize="off"
                spellCheck={false}
                disabled={locked || busy}
                onChange={(e) => {
                  setRecoveryCode(e.target.value);
                  setError(null);
                }}
              />
            </label>
          )}
          <label className="lock-field" htmlFor="lock-password">
            <span>{mode === "password" ? tr("lockscreen.password") : tr("settings.account.newPassword")}</span>
            <TextInput
              ref={mode === "password" ? inputRef : undefined}
              id="lock-password"
              name={mode === "password" ? "password" : "new-password"}
              type="password"
              value={password}
              placeholder={mode === "password" ? tr("lockscreen.password") : tr("settings.account.newPassword")}
              autoComplete={mode === "password" ? "current-password" : "new-password"}
              disabled={locked || busy}
              onChange={(e) => {
                setPassword(e.target.value);
                setError(null);
              }}
            />
          </label>
        </div>
        {error && (
          <p className={notice ? "lock-error lock-error--notice" : "lock-error"} role={notice ? "status" : "alert"}>
            {error}{locked && ` ${tr("lockscreen.tryAgainIn", { seconds: secondsLeft })}`}
          </p>
        )}
        <div className="lock-actions">
          <Button variant="primary" className="lock-submit" type="submit" busy={busy} disabled={locked || !complete} block>
            {busy
              ? tr("lockscreen.checking")
              : locked
                ? tr("lockscreen.lockedValueS", { secondsLeft })
                : mode === "password" ? tr("lockscreen.unlock") : tr("lockscreen.recoverAndSignIn")}
          </Button>
          {mode === "password" && (passkeySupported || providers.length > 0 || desktopRenew) && (
            <div className="lock-alternatives">
              <span className="lock-divider" aria-hidden="true">{tr("lockscreen.or")}</span>
              {desktopRenew && (
                // Polyth Desktop showing its own server: the person signed in
                // to this computer opens it as its owner, no password needed.
                <Button variant="ghost" className="lock-submit lock-submit--secondary" type="button" disabled={busy} onClick={() => void continueOnThisComputer()} block>
                  {tr("lockscreen.desktopContinue")}
                </Button>
              )}
              {passkeySupported && (
                <Button variant="ghost" className="lock-submit lock-submit--secondary" type="button" disabled={busy || locked} onClick={() => void signInPasskey()} block>
                  {tr("lockscreen.signInWithPasskey")}
                </Button>
              )}
              {providers.map((provider) => (
                <Button key={provider.id} variant="ghost" className="lock-submit lock-submit--secondary" type="button" disabled={busy || locked} onClick={() => void signInProvider(provider)} block>
                  {tr("lockscreen.signInWithProvider", { provider: providerLabel(provider) })}
                </Button>
              ))}
            </div>
          )}
        </div>
        <Button variant="ghost" size="sm" className="lock-recovery" type="button" disabled={busy} onClick={switchMode}>
          {mode === "password" ? tr("lockscreen.useRecoveryCode") : tr("lockscreen.usePassword")}
        </Button>
        <DesktopServerExit />
      </form>
    </div>
  );
}
