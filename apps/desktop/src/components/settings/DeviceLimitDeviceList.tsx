import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { flushSync } from 'react-dom';
import axios from 'axios';
import { Trash2 } from 'lucide-react';
import { E2E_DEVICE_ID_RE } from '@voxium/shared';
import { api } from '../../services/api';
import { useAuthStore } from '../../stores/authStore';
import { shortDeviceId } from '../../utils/deviceId';
import { formatDate } from '../../utils/formatDate';
import { getTranslatedActionError } from '../../utils/serverErrors';

/**
 * The way out of the device limit for a device that has no encryption keys yet.
 *
 * The server lets any signed-in session of the account list and revoke the
 * account's devices (`GET /e2e/devices/me`, `DELETE /e2e/devices/me/:deviceId`),
 * so a person whose other devices are lost can still make room from here. What
 * is listed is the SERVER's word: this device has no keys to check any row
 * with, so a row carries its short id and the date the server registered it,
 * and no mark of trust.
 *
 * It is mounted only while the panel shows the device-limit failure. Mounting
 * is the one entry into that state: one request then, one more after a revoke
 * and one for each click on "Load again", never a poll and never a retry by
 * itself. Nothing starts the encryption again; "Try again" stays the only way.
 */

interface ListedDevice {
  deviceId: string;
  createdAt: Date | null;
}

/**
 * What the route answers for `NotFoundError('E2E device')` (the revoke route in
 * the server's e2e routes): only this sentence means the device was already
 * gone. Any other 404 is some other failure and is shown as one.
 */
const DEVICE_GONE_SENTENCE = 'E2E device not found';

/**
 * Rows without a device id of the shape the app accepts elsewhere are left out.
 * An answer that is not a list, or a non-empty list with no usable row, cannot
 * be read: null, which is a failed load and never "no devices".
 */
function parseDevices(body: unknown): ListedDevice[] | null {
  const data = (body as { data?: { devices?: unknown } } | null | undefined)?.data;
  const rows = data?.devices;
  if (!Array.isArray(rows)) return null;
  const seen = new Set<string>();
  const out: ListedDevice[] = [];
  for (const row of rows) {
    const id = (row as { deviceId?: unknown } | null)?.deviceId;
    if (typeof id !== 'string' || !E2E_DEVICE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const raw = (row as { createdAt?: unknown }).createdAt;
    const parsed = typeof raw === 'string' ? new Date(raw) : null;
    out.push({ deviceId: id, createdAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null });
  }
  if (rows.length > 0 && out.length === 0) return null;
  return out;
}

type LoadState = 'loading' | 'failed' | 'loaded';

export function DeviceLimitDeviceList({ headingRef }: { headingRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [devices, setDevices] = useState<ListedDevice[]>([]);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // The "could not be loaded" block stays mounted while a reload started from
  // it runs, so its button keeps focus and is only aria-disabled.
  const [failedBlock, setFailedBlock] = useState(false);
  const confirmTextId = useId();

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const busyRef = useRef(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  const revokeButtons = useRef(new Map<string, HTMLButtonElement>());
  const reloadRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    const seq = ++loadSeqRef.current;
    const buttonHadFocus = document.activeElement === reloadRef.current && reloadRef.current !== null;
    setLoadState('loading');
    // An answer counts only while this component is still on screen (so the
    // panel is still in the device-limit state), is the latest request, and is
    // for the account that asked.
    const current = () =>
      mountedRef.current && seq === loadSeqRef.current && useAuthStore.getState().user?.id === userId;
    try {
      const res = await api.get('/e2e/devices/me');
      if (!current()) return;
      const parsed = parseDevices(res.data);
      if (parsed === null) {
        console.warn('e2e: the account device list could not be read');
        setLoadState('failed');
        setFailedBlock(true);
        return;
      }
      flushSync(() => {
        setDevices(parsed);
        setLoadState('loaded');
        setFailedBlock(false);
      });
      if (buttonHadFocus) headingRef.current?.focus();
    } catch (err) {
      console.warn('e2e: listing the account devices failed:', err instanceof Error ? err.message : String(err));
      if (current()) {
        setLoadState('failed');
        setFailedBlock(true);
      }
    }
  }, [headingRef]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
    };
  }, [load]);

  // Opening the confirmation moves focus into it.
  useEffect(() => {
    if (confirmingId) confirmRef.current?.focus();
  }, [confirmingId]);

  const cancelConfirm = (deviceId: string) => {
    flushSync(() => setConfirmingId(null));
    revokeButtons.current.get(deviceId)?.focus();
  };

  const confirmRevoke = async (deviceId: string) => {
    const userId = useAuthStore.getState().user?.id;
    if (!userId || busyRef.current) return;
    busyRef.current = true;
    setBusyId(deviceId);
    setMessage(null);
    const stillHere = () => mountedRef.current && useAuthStore.getState().user?.id === userId;
    let removed = false;
    try {
      await api.delete(`/e2e/devices/me/${encodeURIComponent(deviceId)}`);
      removed = true;
    } catch (err) {
      // A device that is already gone is what the person wanted, but only the
      // route's own sentence says so.
      if (axios.isAxiosError(err) && err.response?.status === 404 && err.response.data?.error === DEVICE_GONE_SENTENCE) {
        removed = true;
      } else {
        console.warn('e2e: removing a device failed:', err instanceof Error ? err.message : String(err));
        if (stillHere()) setMessage(getTranslatedActionError(err, t, 'e2e.revokeFailed'));
      }
    } finally {
      busyRef.current = false;
      // Cleared for any account: only the answer itself is tied to the account
      // that asked, and a busy mark left behind would disable every control.
      if (mountedRef.current) setBusyId(null);
    }
    if (removed && stillHere()) {
      flushSync(() => {
        setConfirmingId(null);
        setDevices((rows) => rows.filter((d) => d.deviceId !== deviceId));
        setMessage(t('e2e.deviceLimitRemoved'));
      });
      // The row is about to go: focus waits at the section's heading.
      headingRef.current?.focus();
      await load();
    }
  };

  const reloading = loadState === 'loading';
  const anyBusy = busyId !== null;

  return (
    <div className="mt-3" data-testid="e2e-device-limit-list">
      <p className="mb-2 text-xs text-vox-text-muted">{t('e2e.deviceLimitListNote')}</p>
      <div role="status" aria-live="polite" data-testid="e2e-device-limit-message" className="text-xs text-vox-text-muted">
        {message}
      </div>

      {reloading && (
        <p className="mt-1 text-xs text-vox-text-muted" data-testid="e2e-device-limit-loading">
          {t('e2e.deviceLimitListLoading')}
        </p>
      )}

      {failedBlock && (
        <div className="mt-1 flex items-center gap-2 text-xs text-vox-text-muted">
          <p>{t('e2e.deviceLimitListFailed')}</p>
          <button
            ref={reloadRef}
            type="button"
            data-testid="e2e-device-limit-reload"
            aria-disabled={reloading ? true : undefined}
            onClick={() => {
              if (!reloading) void load();
            }}
            className="rounded-md bg-vox-bg-secondary px-2 py-1 font-medium text-vox-text-primary hover:bg-vox-bg-tertiary aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {t('e2e.deviceLimitListReload')}
          </button>
        </div>
      )}

      {loadState === 'loaded' && !failedBlock && devices.length === 0 && (
        <p className="mt-1 text-xs text-vox-text-muted">{t('e2e.deviceLimitListEmpty')}</p>
      )}

      {devices.length > 0 && !failedBlock && (
        <ul className="mt-1 space-y-2">
          {devices.map((device) => {
            const confirming = confirmingId === device.deviceId;
            const busy = busyId === device.deviceId;
            return (
              <li
                key={device.deviceId}
                data-testid="e2e-device-limit-row"
                data-device-id={device.deviceId}
                className="rounded-md bg-vox-bg-secondary p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono text-xs text-vox-text-primary">{shortDeviceId(device.deviceId)}</span>
                    {device.createdAt && (
                      <p className="mt-0.5 text-[11px] text-vox-text-muted">
                        {t('e2e.deviceAdded', { date: formatDate('date', device.createdAt) })}
                      </p>
                    )}
                  </div>
                  {!confirming && (
                    <button
                      type="button"
                      ref={(el) => {
                        if (el) revokeButtons.current.set(device.deviceId, el);
                        else revokeButtons.current.delete(device.deviceId);
                      }}
                      aria-disabled={anyBusy ? true : undefined}
                      onClick={() => {
                        if (!busyRef.current) setConfirmingId(device.deviceId);
                      }}
                      className="shrink-0 rounded-md p-1.5 text-vox-accent-danger hover:bg-vox-accent-danger/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                      title={t('e2e.revokeDevice')}
                      aria-label={t('e2e.revokeDevice')}
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
                {confirming && (
                  <div
                    ref={confirmRef}
                    tabIndex={-1}
                    role="group"
                    aria-label={t('e2e.revokeDevice')}
                    aria-describedby={confirmTextId}
                    className="mt-2 rounded-md bg-vox-accent-danger/10 p-2 text-xs text-vox-accent-danger"
                  >
                    <p id={confirmTextId} className="mb-2">{t('e2e.revokeConfirm')}</p>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => cancelConfirm(device.deviceId)}
                        className="rounded px-2 py-1 text-vox-text-secondary hover:bg-vox-bg-hover"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        data-testid="e2e-device-limit-confirm"
                        aria-disabled={anyBusy ? true : undefined}
                        onClick={() => void confirmRevoke(device.deviceId)}
                        className="rounded bg-vox-accent-danger px-2 py-1 font-medium text-white hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                      >
                        {busy ? t('common.loading') : t('common.confirm')}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
