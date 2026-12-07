import { useEffect, useRef } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { useVoiceStore, isMicProducer, pauseMicProducersOnPushToTalkRelease, cancelPendingMicPause, refusePushToTalkUnderServerMute } from '../stores/voiceStore';
import { getSocket } from '../services/socket';
import { setSpeakingDetectionPaused } from '../services/audioAnalyser';

function isTextInput(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return false;
}

export function usePushToTalk() {
  const voiceMode = useSettingsStore((s) => s.voiceMode);
  const pushToTalkKey = useSettingsStore((s) => s.pushToTalkKey);
  const pressedRef = useRef(false);
  /** A press refused under a moderator's mute, still down: taken, holding nothing. */
  const refusedRef = useRef(false);
  const muteTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The mute a release owes the server while its debounce runs, or null. */
  const owedMuteRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (voiceMode !== 'push_to_talk') return;

    /** Drop the release's mute still waiting: nothing is sent. */
    function dropOwedMute() {
      if (muteTimeoutRef.current) clearTimeout(muteTimeoutRef.current);
      muteTimeoutRef.current = null;
      owedMuteRef.current = null;
    }

    /** Send the release's mute still waiting now, rather than after its debounce. */
    function sendOwedMuteNow() {
      const owed = owedMuteRef.current;
      dropOwedMute();
      owed?.();
    }

    function release() {
      if (!pressedRef.current) return;
      pressedRef.current = false;
      // The hold ended already: whatever ended it (a mute, a deafen, a
      // moderator's mute, a re-join under the flag, the end of the call)
      // closed the microphone and set what the server is told, and the
      // release has nothing left to do
      if (!useVoiceStore.getState().pttActive) return;
      useVoiceStore.setState({ pttActive: false });

      const { localStream, activeChannelId, dmCallConversationId } = useVoiceStore.getState();
      if ((!activeChannelId && !dmCallConversationId) || !localStream) return;

      // Disable raw mic tracks: nothing said after the release is captured
      localStream.getAudioTracks().forEach((track) => { track.enabled = false; });

      // Pause the SFU mic producer (server voice only — screen audio
      // unaffected), once the audio-thread gate's look-ahead has sent what
      // was said up to the release (pauseMicProducersOnPushToTalkRelease)
      if (activeChannelId) pauseMicProducersOnPushToTalkRelease();

      // Debounce the mute emission to avoid flooding on rapid key taps
      dropOwedMute();
      const sendMute = () => {
        muteTimeoutRef.current = null;
        owedMuteRef.current = null;
        // Voice activity chosen since the release, its timer fired before this
        // hook's clean-up ran: the switch has told the server already
        if (useSettingsStore.getState().voiceMode !== 'push_to_talk') return;
        const socket = getSocket();
        if (socket) {
          if (activeChannelId) socket.emit('voice:mute', true);
          else if (dmCallConversationId) socket.emit('dm:voice:mute', true);
        }
      };
      owedMuteRef.current = sendMute;
      muteTimeoutRef.current = setTimeout(sendMute, 150);
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== pushToTalkKey) return;
      if (e.repeat) {
        // A held key repeats. While it holds the microphone open, a repeat
        // does nothing else: Enter would press the focused button at every
        // repeat and Space at the release that follows one, and the button
        // focused is often the mute control the person has just clicked.
        // A mute clicked during the hold ends the hold, not this: the key
        // stays taken until it is released. A press refused under a
        // moderator's mute stays taken the same way
        if (pressedRef.current || refusedRef.current) e.preventDefault();
        return;
      }
      // A new press decides afresh
      refusedRef.current = false;
      if (isTextInput(document.activeElement)) return;

      const { activeChannelId, dmCallConversationId, localStream } = useVoiceStore.getState();
      // PTT overrides mute — no selfMute check. The key press temporarily unmutes.
      if ((!activeChannelId && !dmCallConversationId) || !localStream) return;
      // A moderator's mute is not the person's own: the press is refused as
      // the unmute click is (one notice a press) and holds nothing. It is
      // taken all the same, with its repeats and its release: Enter would
      // otherwise press the focused button at the press and at every repeat
      // (often the mute control, each click another refused un-mute) and
      // Space at the release
      if (refusePushToTalkUnderServerMute()) {
        e.preventDefault();
        refusedRef.current = true;
        return;
      }

      e.preventDefault();
      pressedRef.current = true;
      useVoiceStore.setState({ pttActive: true });

      // Cancel any pending mute so we don't send mute→unmute back-to-back
      dropOwedMute();

      // A release's pause still waiting is dropped: the producer stays live
      cancelPendingMicPause();

      // Enable raw mic tracks
      localStream.getAudioTracks().forEach((track) => { track.enabled = true; });

      // The microphone is open, so speaking detection answers again. A mute or
      // a deafen paused it, and a pause left in place while the key is held
      // keeps a voice channel's gate closed (silence is sent under a button
      // that shows an open microphone) and shows no ring in either kind of
      // call. The release needs no counterpart: with the raw track disabled
      // the detector hears silence, as after any push-to-talk release.
      setSpeakingDetectionPaused(false);

      // Resume the SFU mic producer (server voice only — screen audio unaffected)
      if (activeChannelId) {
        const { msProducers } = useVoiceStore.getState();
        for (const producer of msProducers.values()) {
          if (isMicProducer(producer)) producer.resume();
        }
      }

      const socket = getSocket();
      if (socket) {
        if (activeChannelId) socket.emit('voice:mute', false);
        else if (dmCallConversationId) socket.emit('dm:voice:mute', false);
      }
    }

    function onKeyUp(e: KeyboardEvent) {
      if (e.code !== pushToTalkKey) return;
      // The release of a key that held the microphone open ends the
      // transmission and does nothing else (see the repeats above); the
      // release of a refused press does nothing at all
      if (pressedRef.current || refusedRef.current) e.preventDefault();
      refusedRef.current = false;
      release();
    }

    function onBlur() {
      refusedRef.current = false;
      release();
    }

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      refusedRef.current = false;
      if (useSettingsStore.getState().voiceMode !== 'push_to_talk') {
        // The switch to voice activity (voiceStore's subscription to the
        // mode, which runs first) has already set the microphone by the
        // mute flag and told the server: the hold is over, and what a
        // release owed is not sent after it
        dropOwedMute();
        pressedRef.current = false;
        return;
      }
      // Another key, or the hook going away: the hold of this key ends, and
      // the mute a release owes is sent now rather than dropped with its timer
      release();
      sendOwedMuteNow();
    };
  }, [voiceMode, pushToTalkKey]);
}
