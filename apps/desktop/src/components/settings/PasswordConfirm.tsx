import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { clsx } from 'clsx';

/**
 * The confirmation of an action the server takes only with the account
 * password, with the password in it.
 *
 * A signed-in session alone does not change which devices an account has, nor
 * replace the account's key or replace or delete its backup: the server asks
 * the account password for those (a device revoke, `DELETE
 * /e2e/devices/me/:deviceId`; the identity reset, `PUT /e2e/master-key`; a new
 * recovery key over a stored backup, `PUT /e2e/backup`; turning recovery off,
 * `DELETE /e2e/backup`). Every place that takes one of them uses this one
 * confirmation, which carries the action's own warning beside the field.
 *
 * The password lives in this component's state only while the confirmation
 * is open: it goes when the confirmation closes, the field is emptied when an
 * attempt is sent, and the typed value is handed to the caller's one request
 * and nowhere else (never logged, never stored). One click sends one attempt:
 * the confirm control does nothing while an attempt runs.
 *
 * `onConfirm` sends the request and answers null when the action is done (the
 * caller then closes the confirmation), or the sentence to show: the
 * confirmation stays open with it (a wrong password, a refused request) and
 * focus goes back to the field.
 */
interface PasswordConfirmProps {
  /** The action confirmed: the group's accessible name. */
  title: string;
  /** What the action does, the first thing the confirmation says. */
  text: string;
  /** The confirm control's label; "Confirm" when none is given. */
  confirmLabel?: string;
  /** The action's colour: red for what cannot be undone, amber for a replacement. */
  tone?: 'danger' | 'warning';
  /** Prefix of the test ids of the group, the field and the error line. */
  testIdPrefix: string;
  /** The confirm control's test id: each place keeps its own. */
  confirmTestId?: string;
  /** What is shown when `onConfirm` throws instead of answering. */
  failureText: string;
  onCancel: () => void;
  onConfirm: (password: string) => Promise<string | null>;
}

export function PasswordConfirm({
  title,
  text,
  confirmLabel,
  tone = 'danger',
  testIdPrefix,
  confirmTestId,
  failureText,
  onCancel,
  onConfirm,
}: PasswordConfirmProps) {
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
      // the message only: a request's error object holds its body, password included
      console.warn('e2e: an action confirmed with the account password failed:', err instanceof Error ? err.message : String(err));
      failure = failureText;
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
  const warning = tone === 'warning';

  return (
    <form
      onSubmit={(event) => void submit(event)}
      role="group"
      aria-label={title}
      aria-describedby={textId}
      data-testid={`${testIdPrefix}-confirm`}
      className={clsx(
        'mt-2 rounded-md p-2 text-xs',
        warning ? 'bg-vox-accent-warning/10 text-vox-accent-warning' : 'bg-vox-accent-danger/10 text-vox-accent-danger'
      )}
    >
      <p id={textId} className="mb-2">{text}</p>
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
        data-testid={`${testIdPrefix}-password`}
        className="w-full rounded border border-vox-border bg-vox-bg-secondary px-2 py-1 text-xs text-vox-text-primary focus:border-vox-accent-primary focus:outline-none"
      />
      <div id={errorId} role="alert" data-testid={`${testIdPrefix}-error`} className="mt-1 empty:hidden">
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
          className={clsx(
            'rounded px-2 py-1 font-medium hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
            warning ? 'bg-vox-accent-warning text-black' : 'bg-vox-accent-danger text-white'
          )}
        >
          {busy ? t('common.loading') : (confirmLabel ?? t('common.confirm'))}
        </button>
      </div>
    </form>
  );
}
