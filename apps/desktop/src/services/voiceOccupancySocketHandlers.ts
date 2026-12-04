import type { ServerToClientEvents } from '@voxium/shared';
import { useVoiceStore } from '../stores/voiceStore';
import { useAuthStore } from '../stores/authStore';
import { useSettingsStore } from '../stores/settingsStore';
import { playJoinSound, playLeaveSound } from './notificationSounds';

/**
 * The three voice occupancy socket events, as MainLayout registers them (kept
 * here so they are unit-testable with the real store without mounting the
 * layout — the services/discoverySocketHandlers.ts precedent). Each hands the
 * event's `occupancyVersion` to the store, which decides from it what the
 * list shows (stores/voiceOccupancy.ts). The sounds follow the events as
 * before; the secure-voice keying is handed the departures as before, the
 * arrivals as before except one the list refused by its version
 * (voiceStore.ts, addUserToChannel), and, for the names a list carries, the
 * rows the store shows once the list is merged (setChannelUsers).
 */

type Payload<E extends keyof ServerToClientEvents> = Parameters<ServerToClientEvents[E]>[0];

export const voiceOccupancySocketHandlers = {
  /** voice:channel_users → the list (a snapshot, or the joiner's list). */
  channelUsers: ({ channelId, serverId, users: voiceUsers, source, occupancyVersion }: Payload<'voice:channel_users'>) => {
    useVoiceStore.getState().setChannelUsers(channelId, voiceUsers, serverId, source, occupancyVersion);
  },

  /** voice:user_joined → the row, and the join sound in the channel we are in. */
  userJoined: ({ channelId, serverId, user: voiceUser, occupancyVersion }: Payload<'voice:user_joined'>) => {
    useVoiceStore.getState().addUserToChannel(channelId, voiceUser, serverId, occupancyVersion);
    const currentUser = useAuthStore.getState().user;
    if (voiceUser.id === currentUser?.id) return;
    if (useVoiceStore.getState().activeChannelId !== channelId) return;
    if (useSettingsStore.getState().enableNotificationSounds) playJoinSound();
  },

  /** voice:user_left → the row, and the leave sound in the channel we are in. */
  userLeft: ({ channelId, userId, epoch, occupancyVersion }: Payload<'voice:user_left'>) => {
    const currentUser = useAuthStore.getState().user;
    const voiceState = useVoiceStore.getState();
    // A late departure of a session already replaced changes nothing, and plays no sound
    if (voiceState.removeUserFromChannel(channelId, userId, epoch, occupancyVersion) === false) return;
    if (userId === currentUser?.id) return;
    if (voiceState.activeChannelId !== channelId) return;
    if (useSettingsStore.getState().enableNotificationSounds) playLeaveSound();
  },
};
