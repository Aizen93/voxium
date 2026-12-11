import i18n from '../i18n';
import { toast } from '../stores/toastStore';

/**
 * The one notice outside the settings panel when this device's encryption
 * cannot start because its vault was written by a newer version of Voxium
 * (isVaultNewerThanBuild): the desktop app or the page is older than the data
 * on this device.
 *
 * The start runs again at every launch and before a voice join, and each run
 * stops the same way until the app is updated, so the person is told once per
 * signed-in account and page load: the accounts already told live in this
 * module's memory only (no storage key), and a reload tells again.
 *
 * A start the person asked for from the settings panel itself shows no
 * notice: the panel shows the same sentence. They count as told, so a later
 * start elsewhere says nothing either.
 */
const told = new Set<string>();

/** The sentence for this platform: the desktop app is updated, a page is reloaded. */
export function vaultNewerSentenceKey(desktopApp: boolean): 'e2e.vaultNewerDesktop' | 'e2e.vaultNewerBrowser' {
  return desktopApp ? 'e2e.vaultNewerDesktop' : 'e2e.vaultNewerBrowser';
}

/** Whether this page runs in the desktop app (the Tauri shell) rather than a browser. */
export function inDesktopApp(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** The sentence for this platform, translated: what a screen or a toast says when it meets this state. */
export function vaultNewerSentence(): string {
  return i18n.t(vaultNewerSentenceKey(inDesktopApp()));
}

export function tellVaultNewer(userId: string, askedFrom: 'panel' | 'elsewhere' = 'elsewhere'): void {
  if (told.has(userId)) return;
  told.add(userId);
  if (askedFrom === 'panel') return;
  toast.info(vaultNewerSentence());
}

/** For tests: forget the accounts told, as a new page load does. */
export function _resetVaultNewerNoticeForTests(): void {
  told.clear();
}
