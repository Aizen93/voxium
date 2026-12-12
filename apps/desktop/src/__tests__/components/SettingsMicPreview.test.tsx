import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The level meter of Settings > Audio opens the microphone. It stays open only
 * while the tab shows it: one the browser hands over after the settings closed,
 * or after another device was chosen, is closed at once.
 */

const i18n = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: i18n.t }) };
});
vi.mock('../../stores/toastStore', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { SettingsModal } from '../../components/settings/SettingsModal';
import { useSettingsStore } from '../../stores/settingsStore';
import { toast } from '../../stores/toastStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** One getUserMedia call: what it asked for, and the answer the test gives it. */
interface Request {
  audio: unknown;
  track: { stop: ReturnType<typeof vi.fn> };
  answer: () => Promise<void>;
  refuse: () => Promise<void>;
}
let requests: Request[];
let contexts: { close: ReturnType<typeof vi.fn> }[];
let enumerateDevices: ReturnType<typeof vi.fn>;
const savedMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

// The device list opens the microphone too, with `audio: true`, only to be
// given the devices' names; the meter's requests name the chosen device
const meter = () => requests.filter((r) => r.audio !== true);

let container: HTMLDivElement;
let root: Root;
let mounted: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  requests = [];
  contexts = [];
  i18n.t = (key: string) => key;
  enumerateDevices = vi.fn(async () => []);
  const getUserMedia = vi.fn(({ audio }: { audio: unknown }) => new Promise((resolve, reject) => {
    const track = { stop: vi.fn() };
    requests.push({
      audio,
      track,
      answer: () => act(async () => resolve({ getTracks: () => [track] })),
      refuse: () => act(async () => reject(new Error('refused'))),
    });
  }));
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia, enumerateDevices }, configurable: true });
  vi.stubGlobal('AudioContext', class {
    close = vi.fn(async () => undefined);
    constructor() { contexts.push(this); }
    createMediaStreamSource() { return { connect: vi.fn() }; }
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: vi.fn() }; }
  });
  useSettingsStore.setState({ isSettingsOpen: true, initialSettingsTab: 'audio', audioInputDeviceId: 'mic-a' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mounted = true;
});

afterEach(() => {
  if (mounted) act(() => root.unmount());
  container.remove();
  useSettingsStore.setState({ isSettingsOpen: false, initialSettingsTab: null, audioInputDeviceId: '' });
  if (savedMediaDevices) Object.defineProperty(navigator, 'mediaDevices', savedMediaDevices);
  else Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = () => act(async () => { root.render(<SettingsModal />); });
const close = () => { act(() => root.unmount()); mounted = false; };

describe('the microphone of the level meter', () => {
  it('opens the chosen device, and closes it with the settings', async () => {
    await render();
    expect(meter().map((r) => r.audio)).toEqual([{ deviceId: { exact: 'mic-a' } }]);
    await meter()[0].answer();
    expect(meter()[0].track.stop).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(1);

    close();
    expect(meter()[0].track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it('handed over after the settings closed: closed at once, nothing listens to it', async () => {
    await render();
    close();
    await meter()[0].answer();
    expect(meter()[0].track.stop).toHaveBeenCalledTimes(1);
    expect(contexts).toHaveLength(0);
  });

  it('handed over after another device was chosen: closed at once, and the new one stays open', async () => {
    await render();
    await act(async () => useSettingsStore.setState({ audioInputDeviceId: 'mic-b' }));
    expect(meter().map((r) => r.audio)).toEqual([{ deviceId: { exact: 'mic-a' } }, { deviceId: { exact: 'mic-b' } }]);

    await meter()[1].answer();
    await meter()[0].answer();
    expect(meter()[0].track.stop).toHaveBeenCalledTimes(1);
    expect(meter()[1].track.stop).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(1);
  });

  it('refused: the reason is shown; refused after the settings closed: nothing is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await render();
    await meter()[0].refuse();
    expect(toast.error).toHaveBeenCalledWith('settings.audio.couldNotAccessMic');

    await act(async () => useSettingsStore.setState({ audioInputDeviceId: 'mic-b' }));
    close();
    await meter()[1].refuse();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[Settings] The microphone preview did not start:', 'refused');
  });

  it('a language change opens nothing again and lists no device again', async () => {
    await render();
    for (const r of [...requests]) await r.answer();
    expect(enumerateDevices).toHaveBeenCalledTimes(1);
    const before = requests.length;

    i18n.t = (key: string) => `fr:${key}`;
    await act(async () => useSettingsStore.setState({ noiseGateThreshold: 0.02 }));
    expect(document.body.textContent).toContain('fr:settings.audio.');
    expect(requests).toHaveLength(before);
    expect(enumerateDevices).toHaveBeenCalledTimes(1);
    expect(meter()[0].track.stop).not.toHaveBeenCalled();
  });
});
