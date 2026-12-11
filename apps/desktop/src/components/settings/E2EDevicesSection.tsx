import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DEVICE_PASSWORD_REQUIRED_MESSAGE } from '@voxium/shared';
import { createPortal, flushSync } from 'react-dom';
import { ShieldCheck, ShieldAlert, Laptop2, Trash2, KeyRound, Copy, Check } from 'lucide-react';
import { clsx } from 'clsx';
import {
  useE2EStore,
  E2ELinkingCodeUnknownError,
  isKeyChangePasswordRequired,
  type E2ELinkableDevice,
} from '../../stores/e2eStore';
import {
  E2ELinkingCodeAmbiguousError,
  E2ELinkingKeysChangedError,
} from '../../services/e2e/e2eService';
import { useAuthStore } from '../../stores/authStore';
import { toast } from '../../stores/toastStore';
import {
  getE2EService,
  E2EKeyBackupUnavailableError,
  E2EKeyBackupUnconfirmedError,
  E2ERecoveryKeyFormatError,
  type E2EKeyBackupReplaceOutcome,
  type E2EKeyBackupState,
  type E2EOwnDevices,
} from '../../services/e2e/e2eService';
import { isE2ESessionEnded } from '../../services/e2e/session';
import { reloadPage } from '../../services/e2e/vaultOwnership';
import { inDesktopApp, vaultNewerSentenceKey } from '../../services/vaultNewerNotice';
import { shortDeviceId } from '../../utils/deviceId';
import { copyToClipboard } from '../../utils/clipboard';
import { formatDate } from '../../utils/formatDate';
import { translateServerError, getTranslatedActionError, DEVICE_LIMIT_RE } from '../../utils/serverErrors';
import { DeviceLimitDeviceList } from './DeviceLimitDeviceList';
import { PasswordConfirm } from './PasswordConfirm';

/**
 * Account-level encryption management: this account's devices, linking,
 * recovery key and the identity reset (docs/e2e-always-on-plan.md §4.5).
 *
 * All of this state has always been ACCOUNT-scoped — one device list, one
 * account key, one recovery key, one backup — but it used to be administered
 * from a modal reached through a single conversation's lock badge. That is the
 * main reason the whole feature READ as per-conversation even though the data
 * model never was, so it lives in Settings → Security now. Verifying a contact
 * is genuinely per contact and stayed on the DM badge.
 */


/**
 * Should this section offer to start a NEW account identity (spec §14.4)?
 *
 * Only when nothing else can rescue this device. If any OTHER device of the
 * account is cross-signed, it may still hold the account key, so the answer is
 * "approve this device from that one" — not a reset. Without that condition the
 * destructive action appears during ordinary second-device setup, the most
 * common state in the whole flow, and taking it strips the approval from the
 * device that was about to help.
 */
export function shouldOfferIdentityReset({
  ownDevices,
  canApprove,
  masterKeyConflict,
}: {
  ownDevices: E2EOwnDevices | null;
  canApprove: boolean;
  masterKeyConflict: boolean;
}): boolean {
  if (!ownDevices) return false;
  // A node that does not understand cross-signing cannot report a signature, so
  // its answer makes every device look unsigned. Reading that as "nothing can
  // approve me" would put the destructive action on screen during an ordinary
  // rolling deploy — the exact window the capability flag exists to survive.
  if (!ownDevices.capabilityServed) return false;
  // An account key this device can neither prove nor replace has no other exit.
  // (When this device HOLDS the key, the service re-publishes it instead of
  // minting a new one, so no safety number changes.)
  if (masterKeyConflict) return true;
  if (canApprove) return false;
  if (!ownDevices.devices.some((d) => !d.crossSigned)) return false;
  return !ownDevices.devices.some(
    (d) => d.deviceId !== ownDevices.currentDeviceId && d.crossSigned
  );
}

/**
 * Should this section offer to RESTORE from a key backup (spec §15.4)?
 *
 * Only when this device cannot approve — a device that already holds the
 * account key has nothing to recover — and only when a backup is KNOWN to
 * exist. `null` is "not read yet", not "no backup": rendering the box on that
 * guess sends a user hunting for a recovery key that was never created, on the
 * one screen they reached precisely because they had lost access to everything
 * else.
 */
export function shouldOfferKeyBackupRestore({
  keyBackup,
  canApprove,
}: {
  keyBackup: { exists: boolean } | null;
  canApprove: boolean;
}): boolean {
  return !canApprove && keyBackup?.exists === true;
}

/**
 * The recovery key, shown ONCE (spec §15.2).
 *
 * No close button, and the backdrop is inert on purpose: every exit other than
 * the acknowledgement is one stray click away from losing a key that cannot be
 * shown again and cannot be re-derived — not by us, not by the server, not by
 * the engine that minted it. A dialog dismissed by accident leaves the user
 * believing they have a recovery key, which is worse than having none.
 */
function RecoveryKeyDialog({
  recoveryKey,
  onAcknowledge,
}: {
  recoveryKey: string;
  onAcknowledge: () => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);

  const handleCopy = async () => {
    try {
      await copyToClipboard(recoveryKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn('e2e: copying the recovery key failed:', err instanceof Error ? err.message : err);
      toast.error(t('e2e.backupCopyFailed'));
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70"
      onClick={(e) => e.stopPropagation()}
      data-testid="e2e-recovery-key-dialog"
    >
      <div className="w-full max-w-md rounded-lg bg-vox-bg-primary p-5 shadow-xl">
        <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-vox-text-primary">
          <KeyRound size={16} className="text-vox-accent-primary" />
          {t('e2e.backupKeyTitle')}
        </h3>

        <div className="mb-3 rounded-md border border-vox-accent-warning/20 bg-vox-accent-warning/10 px-3 py-2">
          <p className="text-xs font-medium text-vox-accent-warning">{t('e2e.backupKeyWarning')}</p>
          <p className="mt-1 text-[11px] text-vox-accent-warning/80">{t('e2e.backupKeyLoss')}</p>
        </div>

        {/* select-all so a triple-click or ⌘A grabs the whole key and nothing
            else — a half-selected recovery key restores nothing. */}
        <code
          className="mb-3 block rounded-md border border-vox-border bg-vox-bg-secondary px-3 py-3 text-center font-mono text-sm leading-relaxed break-all text-vox-text-primary select-all"
          data-testid="e2e-recovery-key"
        >
          {recoveryKey}
        </code>

        <button
          onClick={handleCopy}
          className="mb-4 flex w-full items-center justify-center gap-2 rounded-md border border-vox-border px-3 py-2 text-xs text-vox-text-secondary hover:bg-vox-bg-hover"
        >
          {copied ? <Check size={14} className="text-vox-accent-success" /> : <Copy size={14} />}
          {copied ? t('common.copied') : t('common.copy')}
        </button>

        <label className="mb-3 flex cursor-pointer items-start gap-2 text-xs text-vox-text-secondary">
          <input
            type="checkbox"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
            className="mt-0.5 accent-vox-accent-primary"
          />
          <span>{t('e2e.backupKeyAcknowledge')}</span>
        </label>

        <button
          onClick={onAcknowledge}
          disabled={!saved}
          className="w-full rounded-md bg-vox-accent-primary px-3 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
        >
          {t('e2e.backupKeyDone')}
        </button>
      </div>
    </div>,
    document.body
  );
}

/**
 * Which half of the linking flow (docs/e2e-always-on-plan.md §4.3) this device is on, if either.
 *
 * `enter` wins a hypothetical tie: a device that holds the account key can
 * already act, so showing it a code to be approved WITH would be asking it to
 * wait for permission it does not need. `show` is the state a fresh install
 * lands in — unsigned, unable to decrypt anything — and there the code is the
 * only thing on this screen that leads anywhere.
 */
export function deviceLinkingMode({
  thisDeviceUnsigned,
  canApprove,
}: {
  thisDeviceUnsigned: boolean;
  canApprove: boolean;
}): 'show' | 'enter' | null {
  if (canApprove) return 'enter';
  if (thisDeviceUnsigned) return 'show';
  return null;
}

/**
 * The code THIS device shows so an already-approved one can approve it.
 *
 * It is derived from keys the server already publishes for this device, so it
 * carries no secret and is worth nothing to whoever reads it over the user's
 * shoulder: approving still requires the other device to hold the account key
 * and its user to confirm. That is why it can be rendered plainly, copied, and
 * read aloud — the value only ever travels from the new device to the old one.
 */
function LinkingCodeBlock({ code }: { code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await copyToClipboard(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn('e2e: copying the linking code failed:', err instanceof Error ? err.message : err);
      toast.error(t('e2e.linkCopyFailed'));
    }
  };

  return (
    <>
      <p className="mb-2">{t('e2e.linkCodeExplainer')}</p>
      {/* select-all so a triple-click grabs the whole code and nothing else —
          half a linking code matches no device and reads as "wrong code". */}
      <code
        className="mb-2 block rounded-md border border-vox-border bg-vox-bg-primary px-3 py-3 text-center font-mono text-lg tracking-[0.3em] text-vox-text-primary select-all"
        data-testid="e2e-linking-code"
      >
        {code}
      </code>
      <button
        onClick={handleCopy}
        className="flex items-center justify-center gap-1.5 rounded border border-vox-border px-2 py-1 font-medium text-vox-text-secondary hover:bg-vox-bg-hover"
      >
        {copied ? <Check size={12} className="text-vox-accent-success" /> : <Copy size={12} />}
        {copied ? t('common.copied') : t('common.copy')}
      </button>
    </>
  );
}

/**
 * Enter the code the OTHER device is showing (docs/e2e-always-on-plan.md §4.3, steps 3-6).
 *
 * Two steps, never one. Looking a code up proves nothing about who typed it:
 * the residual risk this flow carries is phishing — a user talked into
 * entering an attacker's code — and the mitigation is that this device names
 * what it is about to approve, from the server's own record, before anything
 * happens. So the lookup only ever fills in the confirmation, and the button
 * that approves is a different button, next to the device id and the date the
 * user can check against the machine in front of them. Collapsing the two
 * would remove the only thing standing between a phished code and the account
 * key, so it must not be skippable — not by Enter, not by a code that happens
 * to look complete.
 */
function LinkDeviceForm({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const [pending, setPending] = useState<E2ELinkableDevice | null>(null);
  const [error, setError] = useState<'unknown' | 'ambiguous' | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);

  const handleLookup = async () => {
    setBusy(true);
    setError(null);
    try {
      setPending(await useE2EStore.getState().linkDevice(userId, code));
    } catch (err) {
      // "Nothing is showing that code" and "the lookup never got an answer"
      // send the user to different places — retype vs retry — so they are told
      // apart here rather than collapsed into one apology.
      if (err instanceof E2ELinkingCodeUnknownError) {
        setError('unknown');
      } else if (err instanceof E2ELinkingCodeAmbiguousError) {
        // Two devices cannot collide on 80 bits by chance, so this is either
        // the server offering a decoy or a device deliberately built to match.
        // Either way the user must not be handed one of them to approve.
        setError('ambiguous');
      } else {
        console.warn('e2e: looking up a linking code failed:', err instanceof Error ? err.message : err);
        setError('failed');
      }
      // The code stays in the box either way: a user who mistyped one
      // character should fix that character, not retype the whole thing off a
      // screen that is in another room.
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      // Pass the code, not just the id: approveDevice recomputes it from the
      // device list it is about to seal the account key to, so the thing the
      // user compared is the thing that gets checked.
      await useE2EStore.getState().approveLinkedDevice(userId, pending.deviceId, pending.linkingCode);
      toast.success(t('e2e.approveDeviceSuccess'));
      setPending(null);
      setCode('');
    } catch (err) {
      console.warn('e2e: approving a linked device failed:', err instanceof Error ? err.message : err);
      if (err instanceof E2ELinkingKeysChangedError) {
        // The device answered to the code a moment ago and answers to a
        // different one now. That is not a hiccup to retry past: it is the
        // server having swapped the keys under the id the user confirmed.
        // Send them back to the new device for a fresh code rather than
        // letting them press the button again until it goes through.
        toast.error(t('e2e.linkKeysChanged'));
        setPending(null);
      } else {
        toast.error(t('e2e.approveDeviceFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  if (pending) {
    return (
      <div data-testid="e2e-link-confirm">
        <p className="mb-1 font-medium text-vox-text-secondary">{t('e2e.linkConfirmTitle')}</p>
        {/* What the user can actually check: the id the new device shows in its
            own device list, and when it registered. */}
        <p className="mb-2 font-mono text-[11px] text-vox-text-primary">
          {t('e2e.linkConfirmDevice', {
            id: shortDeviceId(pending.deviceId),
            date: formatDate('dateTime', pending.createdAt),
          })}
        </p>
        <p className="mb-2 text-vox-accent-warning">{t('e2e.linkConfirmExplainer')}</p>
        <div className="flex gap-2">
          <button
            onClick={handleApprove}
            disabled={busy}
            className="rounded bg-vox-accent-primary px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? t('common.loading') : t('e2e.linkConfirmAction')}
          </button>
          <button
            onClick={() => setPending(null)}
            className="rounded px-2 py-1 hover:text-vox-text-primary"
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="mb-2">{t('e2e.linkExplainer')}</p>
      <input
        type="text"
        value={code}
        onChange={(e) => {
          setCode(e.target.value);
          setError(null);
        }}
        // Enter runs the LOOKUP and nothing else. It is safe precisely because
        // the lookup is inert: it reaches the confirmation, which is a separate
        // control the user still has to press. Nothing here may ever be wired
        // to approve — a key that both submits and confirms is the same
        // one-step flow this design exists to avoid.
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !busy && code.trim().length > 0) void handleLookup();
        }}
        placeholder={t('e2e.linkPlaceholder')}
        aria-label={t('e2e.linkTitle')}
        spellCheck={false}
        autoComplete="off"
        data-testid="e2e-link-code-input"
        className="mb-2 w-full rounded-md border border-vox-border bg-vox-bg-primary px-2 py-1.5 font-mono text-xs tracking-wide text-vox-text-primary uppercase focus:border-vox-accent-primary focus:outline-none"
      />
      {error && (
        <p className="mb-2 text-vox-accent-danger" role="alert">
          {t(
            error === 'unknown'
              ? 'e2e.linkUnknownCode'
              : error === 'ambiguous'
                ? 'e2e.linkAmbiguousCode'
                : 'e2e.linkLookupFailed'
          )}
        </p>
      )}
      <button
        onClick={handleLookup}
        disabled={busy || code.trim().length === 0}
        className="rounded bg-vox-accent-primary px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
      >
        {busy ? t('common.loading') : t('e2e.linkAction')}
      </button>
    </>
  );
}

/**
 * Device linking (docs/e2e-always-on-plan.md §4.3): "type the code your new device is showing",
 * replacing "find the unfamiliar device in a list and press Approve".
 *
 * It is the same approval underneath — no new cryptography — but a safer
 * trigger for it: this device recomputes the code from the keys the SERVER
 * served, so a device the server injected produces a different code and cannot
 * be reached by a user typing what their own new device displays. The list
 * flow, where the user picks a row with nothing to compare it against, stays
 * available below as the fallback.
 */
function DeviceLinkingSection({
  userId,
  mode,
  code,
}: {
  userId: string;
  mode: 'show' | 'enter';
  /** This device's own code — `null` while the account keys are not loaded. */
  code: string | null;
}) {
  const { t } = useTranslation();

  return (
    <div
      className="mb-3 rounded-md bg-vox-bg-secondary p-2 text-xs text-vox-text-muted"
      data-testid="e2e-device-linking"
    >
      <p className="mb-1.5 font-medium text-vox-text-secondary">
        {t(mode === 'show' ? 'e2e.linkCodeTitle' : 'e2e.linkTitle')}
      </p>
      {mode === 'show' && code ? <LinkingCodeBlock code={code} /> : null}
      {mode === 'enter' ? <LinkDeviceForm userId={userId} /> : null}
    </div>
  );
}

/**
 * What the panel says about this device's key backup writes (spec §15.7), by
 * what the last check found and by whether the person held a recovery key
 * before the write (a replace) or not (a first setup).
 */
const UNCONFIRMED_BACKUP_TEXT: Record<'replace' | 'setup', Record<E2EKeyBackupReplaceOutcome, string>> = {
  replace: {
    unchanged: 'e2e.backupReplaceUnchanged',
    changed: 'e2e.backupReplaceChanged',
    elsewhere: 'e2e.backupStoredElsewhere',
    unknown: 'e2e.backupReplaceUnknown',
  },
  setup: {
    unchanged: 'e2e.backupSetupUnchanged',
    changed: 'e2e.backupSetupChanged',
    elsewhere: 'e2e.backupStoredElsewhere',
    unknown: 'e2e.backupSetupUnknown',
  },
};

/**
 * A polite status region that is mounted before its text: it renders empty
 * and takes the text after it is in the page, so a screen reader announces a
 * notice that is already there when the panel opens, not only one that
 * appears later.
 */
function PoliteNotice({ text }: { text: string | null }) {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    setShown(text);
  }, [text]);
  return (
    <p role="status" className={shown ? 'mb-2' : undefined}>
      {shown}
    </p>
  );
}

/** The notice's sentence. A replaced backup that is gone has its own: no key opens what is not there. */
function unconfirmedBackupText(
  attempt: { outcome: E2EKeyBackupReplaceOutcome; firstSetup: boolean },
  keyBackup: E2EKeyBackupState | null
): string {
  if (attempt.outcome === 'changed' && !attempt.firstSetup && keyBackup?.exists === false) {
    return 'e2e.backupReplaceGone';
  }
  return UNCONFIRMED_BACKUP_TEXT[attempt.firstSetup ? 'setup' : 'replace'][attempt.outcome];
}

/**
 * Account recovery (spec §15): the only thing standing between "lost every
 * device" and the identity reset below, which costs every contact a
 * re-verification. Restoring keeps the account key, so nobody is prompted —
 * which is why this section is rendered ABOVE the reset affordance and the
 * reset is framed as the last resort it is.
 */
function KeyBackupSection({
  userId,
  noBackupNotice,
}: {
  userId: string;
  /** Is the identity reset on screen? Then "there is no backup" is the reason for it. */
  noBackupNotice: boolean;
}) {
  const { t } = useTranslation();
  const keyBackup = useE2EStore((s) => s.keyBackup);
  /** A write of the backup nobody confirmed, as the last check judged it (the store's, so it outlives this panel). */
  const attempt = useE2EStore((s) => s.keyBackupAttempt);
  /** This panel load's judging answered from a successful read, or a key was shown for what is stored. */
  const judged = useE2EStore((s) => s.keyBackupJudged);
  const canApprove = useE2EStore((s) => s.canApprove);
  const masterKeyConflict = useE2EStore((s) => s.masterKeyConflict);
  /**
   * The confirmation open, each with the account password in it (the server
   * replaces or deletes a stored backup only with it): 'replace' says the
   * recovery key held now stops working, 'newKey' that any backup stored now
   * is replaced, 'delete' turns recovery off.
   */
  const [confirming, setConfirming] = useState<'replace' | 'newKey' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  /** A new recovery key was refused here: the device does not hold the key the account publishes. */
  const [makeKeyRefused, setMakeKeyRefused] = useState(false);
  // what the device holds was read again: asking once more is worth it
  useEffect(() => {
    setMakeKeyRefused(false);
  }, [masterKeyConflict, canApprove]);
  /**
   * The recovery key lives HERE and nowhere else: component state dies with the
   * dialog, whereas the store survives the modal, the route and any state dump
   * a devtools extension or a bug report might take with it (§15.2).
   */
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [restoreInput, setRestoreInput] = useState('');
  const [restoreError, setRestoreError] = useState<'malformed' | 'failed' | null>(null);
  /**
   * What a failed backup write leaves on screen, the same with a password or
   * without: 'closed' when the panel now says it (a write nobody confirmed,
   * the notice's own reason, a session that ended), else the sentence.
   */
  const createFailure = (err: unknown): 'closed' | string => {
    // Signed out meanwhile: nothing of this attempt is shown any more (the
    // vault keeps its record, judged when the panel opens next).
    if (isE2ESessionEnded(err)) return 'closed';
    // the message only: a refused request's error object holds its body
    console.warn('e2e: creating the key backup failed:', err instanceof Error ? err.message : String(err));
    // a write nobody confirmed: the store holds its notice now
    if (err instanceof E2EKeyBackupUnconfirmedError) return 'closed';
    if (err instanceof E2EKeyBackupUnavailableError && attempt) {
      // the notice says why, instead of a failure that explains nothing
      setMakeKeyRefused(true);
      return 'closed';
    }
    return getTranslatedActionError(err, t, 'e2e.backupCreateFailed');
  };

  /** A first backup: nothing is stored, as far as this panel read, so no password is asked. */
  const handleCreate = async () => {
    if (busy) return;
    setBusy(true);
    try {
      setRecoveryKey(await useE2EStore.getState().createKeyBackup(userId));
      setConfirming(null);
    } catch (err) {
      if (isKeyChangePasswordRequired(err)) {
        // A backup was stored since this panel read none: the server replaces
        // it only with the account password. The panel reads it again and
        // the confirmation that asks the password opens. With no write of
        // this device in doubt, another device stored it and showed the
        // recovery key that opens it, which stops working: the replace
        // confirmation says so. A write of this device in doubt may be what
        // landed, which no key shown opens.
        console.warn('e2e: a backup is stored now; a new one asks the account password');
        setConfirming(attempt ? 'newKey' : 'replace');
        void useE2EStore.getState().loadKeyBackup(userId);
        return;
      }
      const failure = createFailure(err);
      if (failure !== 'closed') toast.error(failure);
    } finally {
      setBusy(false);
    }
  };

  /** A backup over one that is, or may be, stored: sent with the password typed in the confirmation. */
  const confirmCreate = async (password: string): Promise<string | null> => {
    setBusy(true);
    try {
      setRecoveryKey(await useE2EStore.getState().createKeyBackup(userId, password));
      setConfirming(null);
      return null;
    } catch (err) {
      const failure = createFailure(err);
      if (failure !== 'closed') return failure;
      // the panel says it now, or the session ended: the confirmation goes
      setConfirming(null);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleCheckAgain = async () => {
    if (busy || !attempt) return;
    const { outcome: shown, firstSetup } = attempt;
    setBusy(true);
    try {
      const outcome = await useE2EStore.getState().checkKeyBackupWrite(userId);
      // what the panel shows now: a later load may have judged meanwhile
      const after = useE2EStore.getState();
      if (outcome === 'settled') {
        // Nothing is pending any more, and the notice is gone: say what that
        // means for the person's recovery key.
        if (firstSetup) toast.error(t('e2e.backupCreateFailed'));
        else toast.success(t('e2e.backupCheckSettled'));
      } else if (outcome === 'unknown') {
        toast.error(t('e2e.backupCheckFailed'));
      } else if (outcome === 'unchanged' && shown === 'unchanged') {
        // the notice reads as before: the click still gets an answer
        toast.info(t('e2e.backupCheckNoChange'));
      } else if (outcome === null && after.keyBackupAttempt === null && after.keyBackupJudged && after.keyBackup?.exists === true) {
        // nothing pending any more: what the backup row now says
        toast.success(t('e2e.backupSetUp'));
      }
    } catch (err) {
      if (isE2ESessionEnded(err)) return;
      console.warn('e2e: checking the key backup again failed:', err instanceof Error ? err.message : err);
      toast.error(t('e2e.backupCheckFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await useE2EStore.getState().dismissKeyBackupWrite(userId);
    } catch (err) {
      if (isE2ESessionEnded(err)) return;
      console.warn('e2e: dismissing a key backup notice failed:', err instanceof Error ? err.message : err);
      toast.error(t('e2e.backupDismissFailed'));
    } finally {
      setBusy(false);
    }
  };

  /** Turn recovery off, with the password typed in the confirmation. */
  const confirmDelete = async (password: string): Promise<string | null> => {
    setBusy(true);
    try {
      // the store drops the notice of a write not confirmed with it
      await useE2EStore.getState().deleteKeyBackup(userId, password);
      toast.success(t('e2e.backupDeleted'));
      setConfirming(null);
      return null;
    } catch (err) {
      if (isE2ESessionEnded(err)) {
        setConfirming(null);
        return null;
      }
      // the message only: a refused request's error object holds its body
      console.warn('e2e: deleting the key backup failed:', err instanceof Error ? err.message : String(err));
      return getTranslatedActionError(err, t, 'e2e.backupDeleteFailed');
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    setBusy(true);
    setRestoreError(null);
    try {
      await useE2EStore.getState().restoreKeyBackup(userId, restoreInput);
      // Only now: the store has re-read this device's status, so the panel
      // below is already showing that it can approve others again.
      setRestoreInput('');
      setRestoreError(null);
      toast.success(t('e2e.backupRestoreSuccess'));
    } catch (err) {
      // A mistyped key and an unreachable server both land here. The message
      // says "try again" rather than guessing which, and the detail goes to the
      // log — a restore that failed must never read as one that worked.
      // A key that fails its own checksum never left the device, and saying
      // "check it for typos" is only honest for that case: everything else
      // means this key does not open what the account actually has.
      console.warn('e2e: restoring from the key backup failed:', err instanceof Error ? err.message : err);
      setRestoreError(err instanceof E2ERecoveryKeyFormatError ? 'malformed' : 'failed');
    } finally {
      setBusy(false);
    }
  };

  // Unknown state: say nothing rather than offer an action that is wrong in one
  // direction or the other (see shouldOfferKeyBackupRestore). A write nobody
  // confirmed is the exception: its notice shows even when the backup could
  // not be read (offline when the panel opened), since that is when it matters.
  if (!keyBackup && !attempt) return null;
  const canRestore = shouldOfferKeyBackupRestore({ keyBackup, canApprove });
  // Nothing to offer and nothing worth saying: a second device waiting for an
  // ordinary approval — the most common state in the whole flow — does not need
  // to be told about a backup that does not exist. That line earns its place
  // only next to the reset, where it is the reason the reset is the way out.
  if (!canApprove && !canRestore && !noBackupNotice && !attempt) return null;

  // What the notice of a write nobody confirmed offers (spec §15.7)
  const canMakeKey = canApprove && !masterKeyConflict && !makeKeyRefused;
  const gone = attempt?.outcome === 'changed' && !attempt.firstSetup && keyBackup?.exists === false;
  const politeOutcome = attempt?.outcome === 'unchanged' || attempt?.outcome === 'elsewhere';
  const noticeText = attempt ? unconfirmedBackupText(attempt, keyBackup) : null;
  // A key may still open what is stored: the saved one on a replace, or the
  // one another device showed, on a first setup too. Replacing it asks first,
  // as the ordinary replace does
  const makeKeyAsks =
    !!attempt &&
    (attempt.outcome === 'elsewhere' ||
      (!attempt.firstSetup && (attempt.outcome === 'unchanged' || attempt.outcome === 'unknown')));
  // Dismiss never hides a 'changed' notice while a backup is stored: no key
  // shown opens it, and the warning stays while it is true
  const canDismiss =
    !!attempt && (attempt.outcome === 'changed' ? gone : attempt.outcome === 'elsewhere' || !canMakeKey);
  // While no recovery key shown may open what is stored ('changed', 'unknown',
  // 'elsewhere'), the backup row claims nothing
  const doubtful = !!attempt && attempt.outcome !== 'unchanged';

  const handleMakeKey = () => {
    if (busy) return;
    if (makeKeyAsks) setConfirming('replace');
    // A backup is stored, or could not be read: the server replaces a stored
    // one only with the account password, so the confirmation asks it
    else if (keyBackup?.exists !== false) setConfirming('newKey');
    else void handleCreate();
  };

  // 'replace': a recovery key held now may open what is stored, and stops
  // working; 'newKey': no key shown here opens what may be stored
  const createConfirmation = (kind: 'replace' | 'newKey') => {
    const action = kind === 'replace' ? t('e2e.backupReplaceAction') : t('e2e.backupMakeNewKey');
    return (
      <PasswordConfirm
        key={kind}
        title={action}
        text={kind === 'replace' ? t('e2e.backupReplaceConfirm') : t('e2e.backupNewKeyConfirm')}
        confirmLabel={action}
        tone="warning"
        testIdPrefix={kind === 'replace' ? 'e2e-backup-replace' : 'e2e-backup-new-key'}
        failureText={t('e2e.backupCreateFailed')}
        onCancel={() => setConfirming(null)}
        onConfirm={confirmCreate}
      />
    );
  };

  const body = () => {
    // asked for from the notice too, and shown even when the backup could not be read
    if (canApprove && (confirming === 'replace' || confirming === 'newKey')) return createConfirmation(confirming);
    if (!keyBackup) return null;
    if (!canApprove) {
      if (!canRestore) {
        // Named explicitly: it is the reason the reset below is the only way
        // out, and a user who thinks they might have a key deserves the answer.
        return <p>{t('e2e.backupNone')}</p>;
      }
      return (
        <>
          <p className="mb-2">{t('e2e.backupRestoreExplainer')}</p>
          <input
            type="text"
            value={restoreInput}
            onChange={(e) => {
              setRestoreInput(e.target.value);
              setRestoreError(null);
            }}
            placeholder={t('e2e.backupRestorePlaceholder')}
            aria-label={t('e2e.backupRestoreTitle')}
            spellCheck={false}
            autoComplete="off"
            data-testid="e2e-restore-key-input"
            className="mb-2 w-full rounded-md border border-vox-border bg-vox-bg-primary px-2 py-1.5 font-mono text-xs tracking-wide text-vox-text-primary focus:border-vox-accent-primary focus:outline-none"
          />
          {restoreError && (
            <p className="mb-2 text-vox-accent-danger" role="alert">
              {t(restoreError === 'malformed' ? 'e2e.backupRestoreMalformed' : 'e2e.backupRestoreFailed')}
            </p>
          )}
          <button
            onClick={handleRestore}
            disabled={busy || restoreInput.trim().length === 0}
            className="rounded bg-vox-accent-primary px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? t('common.loading') : t('e2e.backupRestoreAction')}
          </button>
        </>
      );
    }

    if (confirming === 'delete') {
      return (
        <PasswordConfirm
          title={t('e2e.backupDeleteAction')}
          text={t('e2e.backupDeleteConfirm')}
          testIdPrefix="e2e-backup-delete"
          failureText={t('e2e.backupDeleteFailed')}
          onCancel={() => setConfirming(null)}
          onConfirm={confirmDelete}
        />
      );
    }

    if (keyBackup.exists) {
      return (
        <>
          {judged && !doubtful && (
            <p className="mb-1 flex items-center gap-1.5 font-medium text-vox-accent-success">
              <ShieldCheck size={14} />
              {t('e2e.backupSetUp')}
            </p>
          )}
          {keyBackup.updatedAt && (
            <p className="mb-2">
              {t('e2e.backupUpdatedAt', { date: formatDate('date', keyBackup.updatedAt) })}
            </p>
          )}
          <div className="flex gap-2">
            <button
              onClick={() => setConfirming('replace')}
              className="rounded border border-vox-border px-2 py-1 font-medium text-vox-text-secondary hover:bg-vox-bg-hover"
            >
              {t('e2e.backupReplaceAction')}
            </button>
            <button
              onClick={() => setConfirming('delete')}
              className="rounded px-2 py-1 font-medium text-vox-accent-danger hover:bg-vox-accent-danger/10"
            >
              {t('e2e.backupDeleteAction')}
            </button>
          </div>
        </>
      );
    }

    return (
      <>
        <p className="mb-2">{t('e2e.backupExplainer')}</p>
        <button
          onClick={handleCreate}
          disabled={busy}
          className="rounded bg-vox-accent-primary px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
        >
          {busy ? t('common.loading') : t('e2e.backupCreateAction')}
        </button>
      </>
    );
  };

  return (
    <div
      className="mb-3 rounded-md bg-vox-bg-secondary p-2 text-xs text-vox-text-muted"
      data-testid="e2e-key-backup"
    >
      <p className="mb-1.5 font-medium text-vox-text-secondary">
        {canRestore ? t('e2e.backupRestoreTitle') : t('e2e.backupTitle')}
      </p>
      <div
        data-testid="e2e-backup-unconfirmed"
        data-outcome={attempt?.outcome}
        className={clsx(
          attempt && 'mb-2 rounded border p-2',
          politeOutcome && 'border-vox-border text-vox-text-secondary',
          attempt?.outcome === 'changed' && 'border-vox-accent-danger/40 text-vox-accent-danger',
          attempt?.outcome === 'unknown' && 'border-vox-accent-warning/40 text-vox-accent-warning'
        )}
      >
        {/* 'unchanged' and 'elsewhere' are announced politely, the two others are alerts */}
        <PoliteNotice text={politeOutcome && noticeText ? t(noticeText) : null} />
        {attempt && !politeOutcome && noticeText && (
          <p role="alert" className="mb-2">
            {t(noticeText)}
          </p>
        )}
        {attempt && !canMakeKey && (
          <p className="mb-2" data-testid="e2e-backup-cannot-make">
            {t('e2e.backupCannotMakeKey')}
          </p>
        )}
        {attempt && (
          <div className="flex flex-wrap gap-2">
            {attempt.outcome !== 'changed' && (
              <button
                onClick={handleCheckAgain}
                disabled={busy}
                className="rounded border border-vox-border px-2 py-1 font-medium text-vox-text-secondary hover:bg-vox-bg-hover disabled:opacity-50"
              >
                {busy ? t('common.loading') : t('e2e.backupCheckAgain')}
              </button>
            )}
            {canMakeKey && (
              <button
                onClick={handleMakeKey}
                disabled={busy}
                className="rounded bg-vox-accent-primary px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {t('e2e.backupMakeNewKey')}
              </button>
            )}
            {canDismiss && (
              <button
                onClick={handleDismiss}
                disabled={busy}
                className="rounded px-2 py-1 font-medium hover:text-vox-text-primary disabled:opacity-50"
              >
                {t('e2e.backupDismiss')}
              </button>
            )}
          </div>
        )}
      </div>
      {body()}
      {recoveryKey && (
        <RecoveryKeyDialog recoveryKey={recoveryKey} onAcknowledge={() => setRecoveryKey(null)} />
      )}
    </div>
  );
}

/**
 * Settings → Security → Your devices.
 *
 * A section, not a modal: it is one block of the Security tab, so it carries no
 * backdrop and no close button — the settings modal owns both.
 */
export function E2EDevicesSection() {
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const e2eReady = useE2EStore((s) => s.ready);
  const initializing = useE2EStore((s) => s.initializing);
  const startFailed = useE2EStore((s) => s.startFailed);
  const startServerMessage = useE2EStore((s) => s.startFailureServerMessage);
  const startFailureKind = useE2EStore((s) => s.startFailureKind);
  const startNeedsPassword = useE2EStore((s) => s.startNeedsPassword);
  const ownDevices = useE2EStore((s) => s.ownDevices);
  const loading = useE2EStore((s) => s.ownDevicesLoading);
  const ownDevicesError = useE2EStore((s) => s.ownDevicesError);
  const ownDeviceWarnings = useE2EStore((s) => s.ownDeviceWarnings);
  const canApprove = useE2EStore((s) => s.canApprove);
  const thisDeviceUnsigned = useE2EStore((s) => s.thisDeviceUnsigned);
  const masterKeyConflict = useE2EStore((s) => s.masterKeyConflict);
  const keyBackup = useE2EStore((s) => s.keyBackup);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [linkingCode, setLinkingCode] = useState<string | null>(null);
  // A start the person asked for again. While it runs the panel says encryption
  // is setting up (a start IS running); this only keeps the button mounted.
  const [retrying, setRetrying] = useState(false);
  // The start the person asked for carried the account password: the field
  // stays on screen (empty, read-only) while it runs.
  const [retryWithPassword, setRetryWithPassword] = useState(false);
  // The account password typed for the next start. Held only while the panel
  // asks for it, emptied when a start is sent with it, handed to that one
  // start as an argument and kept nowhere else.
  const [startPassword, setStartPassword] = useState('');
  const startPasswordId = useId();
  const retryingRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const revokeButtons = useRef(new Map<string, HTMLButtonElement>());

  // The not-ready block's states. A failure is shown only once no start runs;
  // the device limit wins over the password (a correct password at the limit
  // is answered with the limit).
  const failure = !retrying && startFailed && !initializing ? { serverMessage: startServerMessage } : null;
  // A newer version of Voxium wrote this device's vault: no start of this
  // build can open it, so the block offers no "Try again", only the update
  // (the desktop app) or a reload to the newest page (a browser)
  const vaultNewer = failure !== null && startFailureKind === 'vault-newer';
  const deviceLimit = !vaultNewer && failure?.serverMessage != null && DEVICE_LIMIT_RE.test(failure.serverMessage);
  const passwordMode =
    !e2eReady && !deviceLimit && !vaultNewer && ((failure !== null && startNeedsPassword) || (retrying && retryWithPassword));

  // A password typed and not sent goes when the panel stops asking for it.
  useEffect(() => {
    if (!passwordMode) setStartPassword('');
  }, [passwordMode]);

  const handleRetryStart = async (password?: string) => {
    if (!user?.id || retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setRetryWithPassword(password !== undefined);
    try {
      const store = useE2EStore.getState();
      // from the panel: a refusal for want of the password is shown here, not as a notice
      await store.initialize(user.id, password !== undefined ? { password, fromPanel: true } : { fromPanel: true });
    } catch (err) {
      console.warn('e2e: starting again failed:', err instanceof Error ? err.message : err);
    }
    // The button goes away when the start ended ready, ended without
    // recording a failure, or found a vault a newer version wrote. Focus then
    // goes to the heading, but only when it was still on the button (or had
    // fallen to the document): a person who moved on during the retry keeps
    // their place. Any other recorded failure keeps the button, and its focus.
    const after = useE2EStore.getState();
    const active = document.activeElement;
    const takeFocus =
      (after.ready || !after.startFailed || after.startFailureKind === 'vault-newer') &&
      (active === retryButtonRef.current || active === document.body || active === null);
    retryingRef.current = false;
    flushSync(() => {
      setRetrying(false);
      setRetryWithPassword(false);
    });
    if (takeFocus) headingRef.current?.focus();
  };

  // One click (or Enter in the field) is one start: with the password typed
  // while the panel asks for it, else as "Try again". An empty field sends
  // nothing: the server would only refuse it.
  const handleStartRequest = () => {
    if (retryingRef.current) return;
    if (!passwordMode) {
      void handleRetryStart();
      return;
    }
    if (startPassword.length === 0) return;
    const typed = startPassword;
    setStartPassword('');
    void handleRetryStart(typed);
  };

  const linkingMode = deviceLinkingMode({ thisDeviceUnsigned, canApprove });

  // Read here rather than inside the section so the fallback below knows
  // whether a code actually made it on screen: when the account keys are not
  // loaded there is nothing honest to render, and the user still has to be
  // told how this device gets approved.
  useEffect(() => {
    if (!user?.id || linkingMode !== 'show') {
      setLinkingCode(null);
      return;
    }
    try {
      setLinkingCode(getE2EService(user.id).linkingCode());
    } catch (err) {
      // Never a placeholder: a code that names no device is one the user reads
      // out, is told is wrong, and blames themselves for.
      console.warn('e2e: linking code unavailable:', err instanceof Error ? err.message : err);
      setLinkingCode(null);
    }
  }, [user?.id, linkingMode]);

  useEffect(() => {
    if (!user?.id) return;
    void useE2EStore.getState().loadOwnDevices(user.id);
    // Read once per open rather than folded into loadOwnDevices: that runs
    // again after every approve/revoke, and device actions cannot change this
    // row. The read also judges a key backup write not confirmed (§15.7).
    void useE2EStore.getState().loadKeyBackup(user.id);
  }, [user?.id]);

  const handleAcknowledge = async () => {
    if (!user?.id || !ownDevices) return;
    try {
      await useE2EStore
        .getState()
        .acknowledgeOwnDevices(user.id, ownDevices.devices.map((d) => d.deviceId));
      toast.success(t('e2e.devicesReviewed'));
    } catch (err) {
      console.warn('e2e: acknowledging own devices failed:', err instanceof Error ? err.message : err);
    }
  };

  /**
   * One revoke with the password typed in the confirmation: null when it is
   * done (the confirmation closes), else the sentence the confirmation shows
   * while it stays open (a wrong password, a 429, any other refusal).
   */
  const handleRevoke = async (deviceId: string, password: string): Promise<string | null> => {
    if (!user?.id) return t('e2e.revokeFailed');
    setBusyId(deviceId);
    try {
      await useE2EStore.getState().revokeDevice(user.id, deviceId, password);
      toast.success(t('e2e.revoked'));
      setConfirmingId(null);
      return null;
    } catch (err) {
      console.warn('e2e: revoking device failed:', err instanceof Error ? err.message : String(err));
      return getTranslatedActionError(err, t, 'e2e.revokeFailed');
    } finally {
      setBusyId(null);
    }
  };

  const cancelRevoke = (deviceId: string) => {
    flushSync(() => setConfirmingId(null));
    revokeButtons.current.get(deviceId)?.focus();
  };

  const handleApprove = async (deviceId: string) => {
    if (!user?.id) return;
    setBusyId(deviceId);
    try {
      await useE2EStore.getState().approveDevice(user.id, deviceId);
      toast.success(t('e2e.approveDeviceSuccess'));
    } catch (err) {
      console.warn('e2e: approving device failed:', err instanceof Error ? err.message : err);
      toast.error(t('e2e.approveDeviceFailed'));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * The identity reset, with the password typed in its confirmation: the
   * server replaces the account's key and deletes its backup only with it.
   */
  const handleReset = async (password: string): Promise<string | null> => {
    if (!user?.id) return null;
    try {
      await useE2EStore.getState().resetAccountIdentity(user.id, password);
      toast.success(t('e2e.resetIdentitySuccess'));
      setConfirmingReset(false);
      return null;
    } catch (err) {
      if (isE2ESessionEnded(err)) {
        setConfirmingReset(false);
        return null;
      }
      // the message only: a refused request's error object holds its body
      console.warn('e2e: resetting account identity failed:', err instanceof Error ? err.message : String(err));
      return getTranslatedActionError(err, t, 'e2e.resetIdentityFailed');
    }
  };

  const hasUnsignedDevice = !!ownDevices?.devices.some((d) => !d.crossSigned);
  const canReset = shouldOfferIdentityReset({ ownDevices, canApprove, masterKeyConflict });
  // 'show' with no code renders nothing, so it must not silence the fallback.
  const showLinking = linkingMode === 'enter' || (linkingMode === 'show' && !!linkingCode);

  const heading = (
    <>
      <div className="mb-4 flex items-center gap-2">
        <Laptop2 size={16} className="text-vox-text-muted" />
        <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-vox-text-primary">
          {t('e2e.deviceManagerTitle')}
        </h3>
      </div>
    </>
  );

  // This panel is reachable before encryption has finished setting up, which
  // the DM badge never was — it rendered nothing until the store was ready.
  // Without this the heading would sit over an empty device list, which reads
  // as "you have no devices" rather than "ask again in a moment".
  if (!e2eReady) {
    // True in each state: a start running (or never recorded as failed) is
    // "still setting up"; a recorded failure says so, with the server's own
    // sentence when it answered one, and a button that is the only way to run
    // the start again. When the server asks the account password to set this
    // device up, the block says so and the button sends the password typed
    // beside it with that one start. When a newer version of Voxium wrote this
    // device's vault, the block says that only an update (or, in a browser, a
    // reload to the newest page) helps, and offers no start.
    const serverSentence = failure?.serverMessage ? translateServerError(failure.serverMessage, t) : null;
    const askingPassword = failure !== null && passwordMode;
    const desktopApp = inDesktopApp();
    return (
      <div className="border-t border-vox-border pt-5" data-testid="e2e-devices-section">
        {heading}
        <div role="status" data-testid="e2e-start-status" className="rounded-md bg-vox-bg-secondary p-2 text-xs text-vox-text-muted">
          {vaultNewer ? (
            <p>{t(vaultNewerSentenceKey(desktopApp))}</p>
          ) : failure && askingPassword ? (
            <>
              {/* No answer at all: the attempt failed, and the password is still asked */}
              {!failure.serverMessage && <p>{t('e2e.startFailed')}</p>}
              <p>{t('e2e.startNeedsPassword')}</p>
              {/* A wrong password, a 429: the server's own sentence, once */}
              {serverSentence && failure.serverMessage !== DEVICE_PASSWORD_REQUIRED_MESSAGE && <p>{serverSentence}</p>}
            </>
          ) : failure ? (
            <>
              {!deviceLimit && <p>{t('e2e.startFailed')}</p>}
              {serverSentence && <p>{serverSentence}</p>}
              {deviceLimit && (
                <>
                  <p>
                    {t('e2e.startFailedDeviceLimitWhere', {
                      settings: t('settings.title'),
                      security: t('settings.tabs.security'),
                      devices: t('e2e.deviceManagerTitle'),
                      revoke: t('e2e.revokeDevice'),
                    })}
                  </p>
                  <p>{t('e2e.startFailedDeviceLimitBelow')}</p>
                </>
              )}
            </>
          ) : (
            <p>{t('e2e.devicesNotReady')}</p>
          )}
        </div>
        {deviceLimit && <DeviceLimitDeviceList headingRef={headingRef} />}
        {/* A page older than the vault: a reload gets the newest page. The
            desktop app is updated by its own updater, so it has no button. */}
        {vaultNewer && !desktopApp && (
          <button
            type="button"
            data-testid="e2e-vault-newer-reload"
            onClick={reloadPage}
            className="mt-2 rounded-md bg-vox-bg-secondary px-3 py-1.5 text-xs font-medium text-vox-text-primary hover:bg-vox-bg-tertiary"
          >
            {t('errorBoundary.reloadPage')}
          </button>
        )}
        {/* One form in every state, so the button stays the same element (and
            keeps its focus) when the block starts or stops asking for the
            password. */}
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            handleStartRequest();
          }}
        >
          {passwordMode && (
            <div className="mt-2">
              <label htmlFor={startPasswordId} className="mb-1 block text-xs font-medium text-vox-text-secondary">
                {t('e2e.accountPassword')}
              </label>
              <input
                id={startPasswordId}
                name="current-password"
                type="password"
                autoComplete="current-password"
                value={startPassword}
                onChange={(event) => setStartPassword(event.target.value)}
                readOnly={retrying}
                aria-disabled={retrying ? true : undefined}
                data-testid="e2e-start-password"
                className="w-full rounded-md border border-vox-border bg-vox-bg-secondary px-2 py-1.5 text-xs text-vox-text-primary focus:border-vox-accent-primary focus:outline-none"
              />
            </div>
          )}
          {((failure && !vaultNewer) || retrying) && (
            <button
              ref={retryButtonRef}
              type="button"
              data-testid="e2e-start-retry"
              aria-disabled={retrying || (passwordMode && startPassword.length === 0) ? true : undefined}
              onClick={handleStartRequest}
              className={clsx(
                'mt-2 rounded-md bg-vox-bg-secondary px-3 py-1.5 text-xs font-medium text-vox-text-primary',
                retrying || (passwordMode && startPassword.length === 0)
                  ? 'cursor-not-allowed opacity-60'
                  : 'hover:bg-vox-bg-tertiary'
              )}
            >
              {passwordMode ? t('e2e.startWithPassword') : t('errorBoundary.tryAgain')}
            </button>
          )}
        </form>
      </div>
    );
  }

  return (
    <div className="border-t border-vox-border pt-5" data-testid="e2e-devices-section">
      {heading}
      <p className="mb-3 text-xs text-vox-text-muted">{t('e2e.deviceManagerExplainer')}</p>


      {masterKeyConflict && (
        <p className="mb-3 rounded-md bg-vox-accent-warning/10 p-2 text-xs text-vox-accent-warning">
          {t('e2e.masterConflictExplainer')}
        </p>
      )}

      {/* First, and above BOTH recovery boxes below: on a device that is not
          approved yet this is the whole reason the user opened this screen,
          and it is the only exit that costs nothing — the restore needs a
          recovery key they may not have, and the reset costs every contact a
          re-verification. Ordering is asserted by a test, not by hoping the
          file keeps this shape. */}
      {user?.id && showLinking && (
        <DeviceLinkingSection userId={user.id} mode={linkingMode!} code={linkingCode} />
      )}

      {/* Said only when there is no linking code on screen: with one, "approve
          it from a device that already has access" is the same sentence
          twice, and the second copy is the one without an action attached. */}
      {hasUnsignedDevice && !canApprove && !showLinking && (
        <p className="mb-3 rounded-md bg-vox-bg-secondary p-2 text-xs text-vox-text-muted">
          {t('e2e.cannotApproveExplainer')}
        </p>
      )}

      {/* Above the reset, always: recovery restores the SAME account key, so
          no peer sees a safety-number change and nobody re-verifies. Offering
          the destructive exit first would have users take it while a backup
          they own sits unused. */}
      {user?.id && <KeyBackupSection userId={user.id} noBackupNotice={canReset} />}

      {canReset && (
        <div
          className="mb-3 rounded-md bg-vox-bg-secondary p-2 text-xs text-vox-text-muted"
          data-testid="e2e-reset-identity"
        >
          {confirmingReset ? (
            <PasswordConfirm
              title={t('e2e.resetIdentityAction')}
              text={t('e2e.resetIdentityConfirm')}
              confirmLabel={t('e2e.resetIdentityAction')}
              testIdPrefix="e2e-reset"
              failureText={t('e2e.resetIdentityFailed')}
              onCancel={() => setConfirmingReset(false)}
              onConfirm={handleReset}
            />
          ) : (
            <>
              {keyBackup?.exists && (
                <p className="mb-2 text-vox-text-secondary">{t('e2e.backupPreferRestore')}</p>
              )}
              <p className="mb-2">{t('e2e.resetIdentityExplainer')}</p>
              <button
                onClick={() => setConfirmingReset(true)}
                className="rounded border border-vox-accent-danger px-2 py-1 font-medium text-vox-accent-danger hover:bg-vox-accent-danger/10"
              >
                {t('e2e.resetIdentityAction')}
              </button>
            </>
          )}
        </div>
      )}

      {ownDeviceWarnings.length > 0 && (
        <div className="mb-3 flex items-start gap-2 rounded-md bg-vox-accent-warning/10 p-3 text-xs text-vox-accent-warning">
          <ShieldAlert size={16} className="mt-0.5 shrink-0" />
          <div>
            <p className="mb-2">{t('e2e.ownDeviceWarning', { count: ownDeviceWarnings.length })}</p>
            <button
              onClick={handleAcknowledge}
              className="rounded bg-vox-accent-warning px-2 py-1 font-medium text-black hover:opacity-90"
            >
              {t('e2e.ownDevicesReviewed')}
            </button>
          </div>
        </div>
      )}

      {ownDevicesError && (
        <div
          className="mb-3 flex items-start gap-2 rounded-md bg-vox-accent-danger/10 p-3 text-xs text-vox-accent-danger"
          role="alert"
          data-testid="e2e-devices-load-failed"
        >
          <ShieldAlert size={16} className="mt-0.5 shrink-0" />
          <p>{t('e2e.ownDevicesLoadFailed')}</p>
        </div>
      )}

      {loading && !ownDevices ? (
        <p className="text-sm text-vox-text-muted">{t('common.loading')}</p>
      ) : (
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {ownDevices?.devices.map((device) => {
            const isCurrent = device.deviceId === ownDevices.currentDeviceId;
            const unrecognised = ownDeviceWarnings.includes(device.deviceId);
            return (
              <div
                key={device.deviceId}
                className={clsx(
                  'rounded-md p-3',
                  unrecognised ? 'bg-vox-accent-warning/10 ring-1 ring-vox-accent-warning/40' : 'bg-vox-bg-secondary'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-xs text-vox-text-primary">
                        {shortDeviceId(device.deviceId)}
                      </span>
                      {unrecognised && (
                        <span className="rounded bg-vox-accent-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-vox-accent-warning">
                          {t('e2e.unrecognisedDevice')}
                        </span>
                      )}
                      {isCurrent && (
                        <span className="shrink-0 rounded bg-vox-accent-success/15 px-1.5 py-0.5 text-[10px] font-medium text-vox-accent-success">
                          {t('e2e.thisDevice')}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-vox-text-muted">
                      {t('e2e.deviceAdded', { date: formatDate('date', device.createdAt) })}
                    </p>
                    <span
                      className={clsx(
                        'mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium',
                        device.crossSigned
                          ? 'bg-vox-accent-success/15 text-vox-accent-success'
                          : 'bg-vox-accent-warning/15 text-vox-accent-warning'
                      )}
                    >
                      {device.crossSigned ? t('e2e.crossSignedChip') : t('e2e.unsignedChipOwn')}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!device.crossSigned && !isCurrent && canApprove && confirmingId !== device.deviceId && (
                      <button
                        onClick={() => handleApprove(device.deviceId)}
                        disabled={busyId === device.deviceId}
                        className="rounded-md px-2 py-1 text-[11px] font-medium text-vox-accent-primary hover:bg-vox-accent-primary/10 disabled:opacity-50"
                      >
                        {busyId === device.deviceId ? t('common.loading') : t('e2e.approveDevice')}
                      </button>
                    )}
                    {!isCurrent && confirmingId !== device.deviceId && (
                      <button
                        ref={(el) => {
                          if (el) revokeButtons.current.set(device.deviceId, el);
                          else revokeButtons.current.delete(device.deviceId);
                        }}
                        onClick={() => setConfirmingId(device.deviceId)}
                        className="shrink-0 rounded-md p-1.5 text-vox-accent-danger hover:bg-vox-accent-danger/10"
                        title={t('e2e.revokeDevice')}
                        aria-label={t('e2e.revokeDevice')}
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                </div>
                {confirmingId === device.deviceId && (
                  <PasswordConfirm
                    title={t('e2e.revokeDevice')}
                    text={t('e2e.revokeConfirm')}
                    testIdPrefix="e2e-revoke"
                    failureText={t('e2e.revokeFailed')}
                    confirmTestId="e2e-revoke-confirm-button"
                    onCancel={() => cancelRevoke(device.deviceId)}
                    onConfirm={(password) => handleRevoke(device.deviceId, password)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
