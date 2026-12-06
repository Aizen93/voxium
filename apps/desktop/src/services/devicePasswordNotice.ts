import i18n from '../i18n';
import { toast } from '../stores/toastStore';

/**
 * The one notice outside the settings panel when this device's encryption
 * start is refused because the server asks the account password to set the
 * device up (`DEVICE_PASSWORD_REQUIRED_MESSAGE`).
 *
 * A start with no password runs at every launch and before a voice join, and
 * each is refused the same way until the person types the password in
 * Settings, so the person is told once per signed-in account and page load:
 * the accounts already told live in this module's memory only (no storage
 * key), and a reload tells again. The sentence names where to go with the
 * same labels the screens show.
 *
 * A start the person asked for from the settings panel itself shows no
 * notice: the panel shows the state, and the notice would send them where
 * they already are. They count as told, so a later start elsewhere says
 * nothing either.
 */
const told = new Set<string>();

export function tellDevicePasswordRequired(userId: string, askedFrom: 'panel' | 'elsewhere' = 'elsewhere'): void {
  if (told.has(userId)) return;
  told.add(userId);
  if (askedFrom === 'panel') return;
  const t = i18n.t.bind(i18n);
  toast.info(
    t('e2e.devicePasswordNotice', {
      settings: t('settings.title'),
      security: t('settings.tabs.security'),
      devices: t('e2e.deviceManagerTitle'),
    })
  );
}

/** For tests: forget the accounts told, as a new page load does. */
export function _resetDevicePasswordNoticeForTests(): void {
  told.clear();
}
