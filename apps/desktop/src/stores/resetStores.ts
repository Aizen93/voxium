import { useServerStore, resetMemberLookupState, retireDirectory, resetUnreadRefresh } from './serverStore';
import { useChatStore, resetChatViewState } from './chatStore';
import { useDMStore } from './dmStore';
import { useFriendStore } from './friendStore';
import { useSupportStore } from './supportStore';
import { useAnnouncementStore } from './announcementStore';
import { useVoiceStore } from './voiceStore';
import { forgetOccupancyVersions } from './voiceOccupancy';
import { useE2EStore } from './e2eStore';
import { useAnnotationStore, resetAnnotationModuleState } from './annotationStore';
import { useAnnotationLiveStore, resetAnnotationLiveModuleState } from './annotationLiveStore';
import { useMaskLayoutStore, resetMaskLayoutModuleState } from './maskLayoutStore';
import { useDiscoveryStore, resetDiscoveryModuleState } from './discoveryStore';
import { disposeE2EService } from '../services/e2e/e2eService';
import { resetUndecryptedRows } from '../services/e2e/undecryptedRows';
import { resetClearedHistory } from '../services/dmClearedHistory';
import { resetCacheSweep } from '../services/cacheSweep';
import { stopE2EDeviceListWatch } from './e2eStore';
import { resetServerPermissionsCache } from '../hooks/useServerPermissions';
import { resetChannelPermissionsCache } from '../services/channelPermissionsCache';
import { resetMediaCache } from '../services/mediaBlobCache';
import { resetWebhookSocketState } from '../services/webhookSocketHandlers';

/**
 * Account-scoped stores that MUST be wiped on logout. Without this, the next
 * account on a shared machine briefly sees the previous user's servers, DM
 * list, unreads, and support-ticket transcript until its own refetches land.
 *
 * Deliberately excluded:
 * - authStore    — resets itself in logout()
 * - settingsStore — device-level preferences (theme, audio devices), not account data
 * - toastStore    — transient UI, may still be showing the "logged out" toast
 */
const ACCOUNT_STORES = [
  useServerStore,
  useChatStore,
  useDMStore,
  useFriendStore,
  useSupportStore,
  useAnnouncementStore,
  useVoiceStore,
  useE2EStore,
  useAnnotationStore,
  useAnnotationLiveStore,
  // In-memory only: the on-disk layouts are keyed per user (another account
  // reads a different key) and deliberately survive logout, like trusted
  // devices and the E2E vault
  useMaskLayoutStore,
  // Explore's browse state and the viewer's isMember/requestPending flags
  useDiscoveryStore,
] as const;

// Captured at module import — before any user interaction — so this is each
// store's pristine initial state. Zustand keeps actions in the state object,
// so a full replace restores both data and (identical) action references.
// Store actions must keep treating state as immutable (they do — new Map/array
// on every update); mutating a container in place would corrupt this snapshot.
const initialStates = ACCOUNT_STORES.map((store) => store.getState());

/** Reset every account-scoped store to its initial state. Called on logout. */
export function resetAccountStores(): void {
  // Device-scoped, localStorage-backed fields living inside otherwise
  // account-scoped stores must SURVIVE the reset. The snapshot holds their
  // module-load values; reverting to those would make the next persist call
  // (toggleMute/dismissAnnouncement) write STALE prefs back to localStorage —
  // dropping mute/deafen prefs and resurrecting dismissed announcements after
  // a client-side logout→login.
  // A deafen a moderator set is not the person's preference: the deafen kept
  // is their own (the session's teardown has normally given it back already)
  const { selfMute, selfDeaf: deafened, deafenedByModerator } = useVoiceStore.getState();
  const selfDeaf = deafened && !deafenedByModerator;
  const { dismissedIds } = useAnnouncementStore.getState();
  // annotationPrefs-backed fields: persistPrefs/setShowReactions write from
  // STORE state, so reverting them would clobber localStorage with the
  // module-load values on the first post-relogin change
  const { inkMode, textSize, recentColors, showReactions } = useAnnotationStore.getState();

  ACCOUNT_STORES.forEach((store, i) => {
    (store.setState as (state: unknown, replace: true) => void)(initialStates[i], true);
  });

  useVoiceStore.setState({ selfMute, selfDeaf });
  useAnnouncementStore.setState({ dismissedIds });
  useAnnotationStore.setState({ inkMode, textSize, recentColors, showReactions });

  // Module-level annotation state (op queue, history stacks, pointer
  // throttle, the layout-save debounce) lives outside the slices the loop
  // above replaced
  resetAnnotationModuleState();
  resetAnnotationLiveModuleState();
  resetMaskLayoutModuleState();
  // Explore requests still in flight belong to the account that is leaving
  resetDiscoveryModuleState();
  // What the voice occupancy lists (emptied with the voice store) reflected
  forgetOccupancyVersions();
  // The member lookup queue and its misses are the old account's servers',
  // and so is a directory page still in flight
  resetMemberLookupState();
  retireDirectory();
  // The effective-permission answers are the leaving account's too
  resetServerPermissionsCache();
  resetChannelPermissionsCache();
  // The floors of the histories it cleared, and the purges still owed for
  // them (a pass still running applies nothing)
  resetClearedHistory();
  // A sweep of the plaintext cache still running applies nothing more, and
  // the next session decides afresh from the vault's record
  resetCacheSweep();
  // Media files the leaving account played, held as blobs in memory
  resetMediaCache();
  // The deletes and versions its chat view remembered (outside the slice), and
  // its page in flight (aborted): no page, and no row a handler gated for its
  // view, lands after this
  resetChatViewState();
  // An unread answer still on its way, the channels waiting for one, and the
  // webhooks it remembers as purged
  resetUnreadRefresh();
  resetWebhookSocketState();

  // Free the WASM crypto objects and close the vault. Key material stays in
  // the vault (device keys persist across logout, like trusted-device tokens).
  // The watch stops first, the key-arrival one with it: a pass still running
  // applies nothing, and the rows it held go with the account
  stopE2EDeviceListWatch();
  resetUndecryptedRows();
  disposeE2EService();
}
