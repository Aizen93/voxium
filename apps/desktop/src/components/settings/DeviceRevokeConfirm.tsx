import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * The confirmation of a device revoke, with the account password in it.
 *
 * The server removes a device of the account only with the account password
 * (`DELETE /e2e/devices/me/:deviceId`, body `{ password }`): a signed-in
 * session alone does not change which devices an account has. Both lists that
 * can revoke (the ready panel and the list shown at the device limit) use this
 * one confirmation.
 *
 * The password lives in this component's state only while the confirmation
 * is open: it goes when the confirmation closes, the field is emptied when an
 * attempt is sent, and the typed value is handed to the caller's one request
 * and nowhere else (never logged, never stored).
 *
 * `onConfirm` sends the request and answers null when the device is gone (the
 * caller then closes the confirmation), or the sentence to show: the
 * confirmation stays open with it (a wrong password, a refused request) and
 * focus goes back to the field.
 */
interface DeviceRevokeConfirmProps {
  onCancel: () => void;
  onConfirm: (password: string) => Promise<string | null>;
  /** The confirm button's test id: each list keeps its own. */
  confirmTestId?: string;
}

export function DeviceRevokeConfirm({ onCancel, onConfirm, confirmTestId }: DeviceRevokeConfirmProps) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const textId = useId();
  const inputId = useId();
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    // Opening the confirmation moves focus into it, to the one field it needs
    inputRef.current?.focus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // An empty field sends nothing: the server would only refuse it
    if (busyRef.current || password.length === 0) return;
    const typed = password;
    busyRef.current = true;
    setPassword('');
    setBusy(true);
    setError(null);
    let failure: string | null;
    try {
      failure = await onConfirm(typed);
    } catch (err) {
      console.warn('e2e: revoking a device failed:', err instanceof Error ? err.message : String(err));
      failure = t('e2e.revokeFailed');
    }
    busyRef.current = false;
    if (!mountedRef.current) return;
    setBusy(false);
    if (failure === null) return;
    setError(failure);
    const active = document.activeElement;
    if (active === confirmRef.current || active === document.body || active === null) inputRef.current?.focus();
  };

  const confirmDisabled = busy || password.length === 0;

  return (
    <form
      onSubmit={(event) => void submit(event)}
      role="group"
      aria-label={t('e2e.revokeDevice')}
      aria-describedby={textId}
      data-testid="e2e-revoke-confirm"
      className="mt-2 rounded-md bg-vox-accent-danger/10 p-2 text-xs text-vox-accent-danger"
    >
      <p id={textId} className="mb-2">{t('e2e.revokeConfirm')}</p>
      <label htmlFor={inputId} className="mb-1 block font-medium text-vox-text-secondary">
        {t('e2e.accountPassword')}
      </label>
      <input
        ref={inputRef}
        id={inputId}
        name="current-password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        readOnly={busy}
        aria-disabled={busy ? true : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        data-testid="e2e-revoke-password"
        className="w-full rounded border border-vox-border bg-vox-bg-secondary px-2 py-1 text-xs text-vox-text-primary focus:border-vox-accent-primary focus:outline-none"
      />
      <div id={errorId} role="alert" data-testid="e2e-revoke-error" className="mt-1 empty:hidden">
        {error}
      </div>
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded px-2 py-1 text-vox-text-secondary hover:bg-vox-bg-hover"
        >
          {t('common.cancel')}
        </button>
        <button
          ref={confirmRef}
          type="submit"
          data-testid={confirmTestId}
          aria-disabled={confirmDisabled ? true : undefined}
          className="rounded bg-vox-accent-danger px-2 py-1 font-medium text-white hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {busy ? t('common.loading') : t('common.confirm')}
        </button>
      </div>
    </form>
  );
}
