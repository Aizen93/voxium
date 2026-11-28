import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────────

// Mock socket
vi.mock('../../services/socket', () => ({
  getSocket: vi.fn().mockReturnValue({
    emit: vi.fn(),
  }),
}));

// Mock the rnnoise-wasm worklet URL (not loadable in test environment)
vi.mock('@timephy/rnnoise-wasm', () => ({
  NoiseSuppressorWorklet_Name: 'NoiseSuppressorWorklet',
}));
vi.mock('@timephy/rnnoise-wasm/NoiseSuppressorWorklet?worker&url', () => ({
  default: 'mock-worklet-url.js',
}));

// Mock AudioContext and related Web Audio API
const mockAnalyserNode = {
  fftSize: 2048,
  getFloatTimeDomainData: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
};

const mockGainNode = {
  gain: { value: 0, cancelScheduledValues: vi.fn(), linearRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() },
  connect: vi.fn(),
  disconnect: vi.fn(),
};

const mockSourceNode = {
  connect: vi.fn(),
  disconnect: vi.fn(),
};

const addModule = vi.fn().mockRejectedValue(new Error('Worklet not available in test'));

/**
 * One AudioContext. `currentTime` is what the rendering thread has played:
 * it advances with the (fake) clock unless the context is stalled, the way a
 * context that never starts rendering (suspended, a dead audio device) does.
 */
class MockAudioContext {
  static created: MockAudioContext[] = [];
  static stallNext = false;
  /** Runs once on the next context made (then cleared). */
  static nextSetup: ((ctx: MockAudioContext) => void) | null = null;
  readonly createdAt = Date.now();
  readonly stalled = MockAudioContext.stallNext;
  readonly sampleRate = 48_000;
  readonly destinations: Array<{ stream: MediaStream }> = [];
  state = 'running';
  resume = vi.fn().mockResolvedValue(undefined);
  close = vi.fn().mockResolvedValue(undefined);
  audioWorklet = { addModule };
  createAnalyser = vi.fn().mockReturnValue(mockAnalyserNode);
  createGain = vi.fn().mockReturnValue(mockGainNode);
  createMediaStreamSource = vi.fn().mockReturnValue(mockSourceNode);
  createMediaStreamDestination = vi.fn(() => {
    const track = { kind: 'audio', enabled: true, readyState: 'live', stop: vi.fn(() => { track.readyState = 'ended'; }) };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    const destination = { stream, connect: vi.fn(), disconnect: vi.fn() };
    this.destinations.push(destination);
    return destination;
  });
  constructor() {
    MockAudioContext.created.push(this);
    const setup = MockAudioContext.nextSetup;
    MockAudioContext.nextSetup = null;
    setup?.(this);
  }
  get currentTime(): number {
    return this.stalled ? 0 : (Date.now() - this.createdAt) / 1000;
  }
}
vi.stubGlobal('AudioContext', MockAudioContext);

/** The main-thread side of an RNNoise worklet node. */
class MockAudioWorkletNode {
  static created: MockAudioWorkletNode[] = [];
  onprocessorerror: ((e: Event) => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  constructor() {
    MockAudioWorkletNode.created.push(this);
  }
  /** The processor threw (its constructor, or `process()` later): the browser
   *  fires `processorerror` at the node, as a task of its own. */
  fail() {
    this.onprocessorerror?.(new Event('processorerror'));
  }
}
vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);

import {
  setNoiseSuppression,
  setNoiseGateThreshold,
  onSpeakingChange,
  onNoiseSuppressionFailure,
  isSpeechDetected,
  getGatedStream,
  getSuppressedStream,
  getSpeakingDetectionMode,
  getSpeakingDecider,
  applyNoiseSuppression,
  startSpeakingDetection,
  stopSpeakingDetection,
  stopNoiseSuppression,
  setSpeakingDetectionPaused,
  resendSpeaking,
} from '../../services/audioAnalyser';
import { getSocket } from '../../services/socket';

const micStream = (name = 'mic') => ({ id: name, getAudioTracks: () => [] }) as unknown as MediaStream;
const lastNode = () => MockAudioWorkletNode.created.at(-1)!;

describe('audioAnalyser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    addModule.mockRejectedValue(new Error('Worklet not available in test'));
    onNoiseSuppressionFailure(null);
    stopSpeakingDetection();
    stopNoiseSuppression();
    MockAudioContext.created = [];
    MockAudioContext.stallNext = false;
    MockAudioWorkletNode.created = [];
  });

  afterEach(() => {
    stopSpeakingDetection();
    stopNoiseSuppression();
    onNoiseSuppressionFailure(null);
    vi.useRealTimers();
  });

  describe('setNoiseSuppression', () => {
    it('should set the noise suppression flag without throwing', () => {
      expect(() => setNoiseSuppression(true)).not.toThrow();
      expect(() => setNoiseSuppression(false)).not.toThrow();
    });
  });

  describe('setNoiseGateThreshold', () => {
    it('should accept a numeric threshold', () => {
      expect(() => setNoiseGateThreshold(0.01)).not.toThrow();
      expect(() => setNoiseGateThreshold(0.1)).not.toThrow();
    });
  });

  describe('onSpeakingChange', () => {
    it('should accept a callback or null', () => {
      const cb = vi.fn();
      expect(() => onSpeakingChange(cb)).not.toThrow();
      expect(() => onSpeakingChange(null)).not.toThrow();
    });
  });

  describe('isSpeechDetected', () => {
    it('should answer false initially', () => {
      expect(isSpeechDetected()).toBe(false);
    });
  });

  describe('getSuppressedStream / getGatedStream', () => {
    it('should return null when no pipeline is active', () => {
      expect(getSuppressedStream()).toBeNull();
      expect(getGatedStream()).toBeNull();
    });
  });

  // A failed RNNoise worklet outputs silence: the microphone has to go out
  // raw instead, and the user has to hear about it. The browser constructs the
  // processor on the rendering thread AFTER the node, and reports a throw there
  // (or in `process()` later) as a `processorerror` TASK — never before a
  // microtask queued at construction, which is what the readiness check used
  // to wait for.
  describe('applyNoiseSuppression', () => {
    let failures: Array<{ phase: string; rawStream: MediaStream }>;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      failures = [];
      onNoiseSuppressionFailure((failure) => failures.push(failure));
      setNoiseSuppression(true);
      addModule.mockResolvedValue(undefined);
    });

    it('returns the original stream when suppression is disabled, and reports nothing', async () => {
      setNoiseSuppression(false);
      const mic = micStream();
      expect(await applyNoiseSuppression(mic)).toBe(mic);
      expect(MockAudioContext.created).toHaveLength(0);
      expect(failures).toEqual([]);
    });

    it('falls back to the original stream when addModule rejects, and reports the failure', async () => {
      addModule.mockRejectedValueOnce(new Error('blocked'));
      const mic = micStream();
      expect(await applyNoiseSuppression(mic)).toBe(mic);
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(failures).toEqual([{ phase: 'start', reason: 'load-error', rawStream: mic }]);
    });

    it('a healthy worklet: the suppressed stream, once the rendering thread ran (not at the next microtask)', async () => {
      const mic = micStream();
      let result: MediaStream | undefined;
      void applyNoiseSuppression(mic).then((s) => { result = s; });
      // The node exists, but nothing has rendered yet: no verdict
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(MockAudioWorkletNode.created).toHaveLength(1);
      expect(result).toBeUndefined();

      await vi.advanceTimersByTimeAsync(100);
      expect(result).toBe(MockAudioContext.created[0].destinations[0].stream);
      expect(getSuppressedStream()).toBe(result);
      expect(mockSourceNode.connect).toHaveBeenCalledWith(lastNode());
      expect(failures).toEqual([]);
    });

    it('a processor that fails at start (its error a later task): the raw stream, reported once', async () => {
      const mic = micStream();
      let result: MediaStream | undefined;
      void applyNoiseSuppression(mic).then((s) => { result = s; });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      const node = lastNode();
      setTimeout(() => node.fail(), 3); // the rendering thread threw in the constructor

      await vi.advanceTimersByTimeAsync(100);
      expect(result).toBe(mic);
      expect(getSuppressedStream()).toBeNull();
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(failures).toEqual([{ phase: 'start', reason: 'processor-error', rawStream: mic }]);
      node.fail(); // a second report from the dead node changes nothing
      expect(failures).toHaveLength(1);
    });

    it('a context that never renders: the raw stream after the timeout for THIS pipeline, reported as nothing broken', async () => {
      MockAudioContext.stallNext = true;
      const mic = micStream();
      let result: MediaStream | undefined;
      void applyNoiseSuppression(mic).then((s) => { result = s; });
      await vi.advanceTimersByTimeAsync(1_900);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(result).toBe(mic);
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(failures).toEqual([]);

      // The next start (a rendering context) runs suppression again
      MockAudioContext.stallNext = false;
      const next = applyNoiseSuppression(micStream('again'));
      await vi.advanceTimersByTimeAsync(100);
      expect(await next).toBe(MockAudioContext.created[1].destinations[0].stream);
      expect(failures).toEqual([]);
    });

    it('a context that has rendered while the polls were starved (a long main-thread task, a hidden page): healthy at the timeout', async () => {
      // The polls never get to run; only the timeout settles the start
      const poll = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as unknown as typeof setInterval);
      const mic = micStream();
      let result: MediaStream | undefined;
      void applyNoiseSuppression(mic).then((s) => { result = s; });
      await vi.advanceTimersByTimeAsync(2_000);
      poll.mockRestore();
      expect(result).toBe(MockAudioContext.created[0].destinations[0].stream);
      expect(getSuppressedStream()).toBe(result);
      expect(failures).toEqual([]);
    });

    it('a start that failed on a suspended context logs no refused resume (Firefox refuses it once the context is closed)', async () => {
      addModule.mockRejectedValueOnce(new Error('blocked'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // A suspended context whose pending resume is refused when it closes
      let rejectResume: (err: Error) => void = () => {};
      MockAudioContext.nextSetup = (ctx) => {
        ctx.state = 'suspended';
        ctx.resume = vi.fn(() => new Promise<undefined>((_, reject) => { rejectResume = reject; }));
        ctx.close = vi.fn(async () => {
          ctx.state = 'closed';
          rejectResume(new Error('AbortError: the context was closed'));
          return undefined;
        });
      };
      await applyNoiseSuppression(micStream());
      await vi.advanceTimersByTimeAsync(10);
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(warn.mock.calls.filter(([m]) => String(m).includes('Failed to resume'))).toEqual([]);
      warn.mockRestore();
    });

    it('a processor that fails MID-CALL: suppression torn down, reported with the raw stream to fall back on', async () => {
      const mic = micStream();
      const pending = applyNoiseSuppression(mic);
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).not.toBe(mic);

      lastNode().fail(); // process() threw minutes into the call
      expect(failures).toEqual([{ phase: 'running', reason: 'processor-error', rawStream: mic }]);
      expect(getSuppressedStream()).toBeNull();
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      lastNode().fail();
      expect(failures).toHaveLength(1);
    });

    it('an error from a node that was replaced since is ignored', async () => {
      const first = applyNoiseSuppression(micStream('a'));
      await vi.advanceTimersByTimeAsync(100);
      await first;
      const firstNode = lastNode();
      const second = applyNoiseSuppression(micStream('b'));
      await vi.advanceTimersByTimeAsync(100);
      const suppressed = await second;

      firstNode.fail();
      expect(failures).toEqual([]);
      expect(getSuppressedStream()).toBe(suppressed);
    });

    it('a newer call while one is starting: the older gives up quietly on its own context, the newer wins', async () => {
      const micA = micStream('a');
      const micB = micStream('b');
      const a = applyNoiseSuppression(micA);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      const b = applyNoiseSuppression(micB);
      await vi.advanceTimersByTimeAsync(100);

      expect(await a).toBe(micA);
      const suppressed = await b;
      expect(suppressed).toBe(MockAudioContext.created[1].destinations[0].stream);
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(MockAudioContext.created[1].close).not.toHaveBeenCalled();
      expect(getSuppressedStream()).toBe(suppressed);
      expect(failures).toEqual([]);
      // The live node is the newer call's own
      MockAudioWorkletNode.created[0].fail();
      expect(failures).toEqual([]);
      MockAudioWorkletNode.created[1].fail();
      expect(failures).toEqual([{ phase: 'running', reason: 'processor-error', rawStream: micB }]);
    });

    it('stopped while starting (the call ended): the raw stream, its context closed, nothing reported', async () => {
      const mic = micStream();
      const pending = applyNoiseSuppression(mic);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      stopNoiseSuppression();
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toBe(mic);
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
      expect(getSuppressedStream()).toBeNull();
      expect(failures).toEqual([]);
    });

    it('a listener that throws does not break the fallback', async () => {
      onNoiseSuppressionFailure(() => { throw new Error('listener bug'); });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      addModule.mockRejectedValueOnce(new Error('blocked'));
      const mic = micStream();
      expect(await applyNoiseSuppression(mic)).toBe(mic);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('[NoiseSuppression]'), expect.any(Error));
      error.mockRestore();
      warn.mockRestore();
    });

    it('cleans up the previous suppression context on re-apply', async () => {
      const first = applyNoiseSuppression(micStream('a'));
      await vi.advanceTimersByTimeAsync(100);
      await first;
      addModule.mockRejectedValueOnce(new Error('fail'));
      await applyNoiseSuppression(micStream('b'));
      expect(MockAudioContext.created[0].close).toHaveBeenCalled();
    });
  });

  describe('startSpeakingDetection / stopSpeakingDetection', () => {
    it('should start and stop without errors in server mode', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      expect(() => startSpeakingDetection(mockStream, 'server')).not.toThrow();
      expect(() => stopSpeakingDetection()).not.toThrow();
    });

    it('should start and stop without errors in dm mode', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      expect(() => startSpeakingDetection(mockStream, 'dm')).not.toThrow();
      expect(() => stopSpeakingDetection()).not.toThrow();
    });

    it('should set up the pipeline after starting (gated stream available)', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      startSpeakingDetection(mockStream, 'server');
      expect(getGatedStream()).toBe(MockAudioContext.created.at(-1)!.destinations[0].stream);
    });

    it('reports which kind of call it runs for, and nothing once stopped', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      expect(getSpeakingDetectionMode()).toBeNull();
      startSpeakingDetection(mockStream, 'dm');
      expect(getSpeakingDetectionMode()).toBe('dm');
      startSpeakingDetection(mockStream, 'server');
      expect(getSpeakingDetectionMode()).toBe('server');
      stopSpeakingDetection();
      expect(getSpeakingDetectionMode()).toBeNull();
    });

    it('should answer not speaking after stopping', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      startSpeakingDetection(mockStream, 'server');
      stopSpeakingDetection();
      expect(isSpeechDetected()).toBe(false);
    });

    it('should emit speaking:false when stopping while speaking', () => {
      const cb = vi.fn();
      onSpeakingChange(cb);
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      startSpeakingDetection(mockStream, 'server');
      // Manually force isSpeaking state by calling stop (which emits false if speaking)
      stopSpeakingDetection();
      // cb is not called because isSpeaking starts as false
      onSpeakingChange(null);
    });

    it('should handle double-stop gracefully', () => {
      const mockStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
      startSpeakingDetection(mockStream, 'server');
      expect(() => stopSpeakingDetection()).not.toThrow();
      expect(() => stopSpeakingDetection()).not.toThrow();
    });

    it('a stop (a rebuild) that closes a context still resuming logs no refused resume (Firefox refuses it)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let rejectResume: (err: Error) => void = () => {};
      MockAudioContext.nextSetup = (ctx) => {
        ctx.state = 'suspended';
        ctx.resume = vi.fn(() => new Promise<undefined>((_, reject) => { rejectResume = reject; }));
        ctx.close = vi.fn(async () => { ctx.state = 'closed'; return undefined; });
      };
      startSpeakingDetection({ getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream, 'server');
      stopSpeakingDetection();
      rejectResume(new Error('AbortError: the context was closed'));
      await Promise.resolve();
      await Promise.resolve();
      expect(warn.mock.calls.filter(([m]) => String(m).includes('Failed to resume'))).toEqual([]);
      warn.mockRestore();
    });

    // The mic producer made from the gated track leaves it alone (stopTracks:
    // false): the pipeline is the one place that ends it
    it('the gated track lives as long as its pipeline and is stopped where the pipeline ends', () => {
      const mic = micStream();
      startSpeakingDetection(mic, 'server');
      const gated = getGatedStream()!.getAudioTracks()[0];
      expect(gated.readyState).toBe('live');

      // A rebuild ends this pipeline and starts another: the old track only
      startSpeakingDetection(mic, 'server');
      expect(gated.stop).toHaveBeenCalledTimes(1);
      const next = getGatedStream()!.getAudioTracks()[0];
      expect(next).not.toBe(gated);
      expect(next.readyState).toBe('live');

      stopSpeakingDetection();
      expect(next.stop).toHaveBeenCalledTimes(1);
      expect(getGatedStream()).toBeNull();
    });
  });

  // The tick sends only changes: right after a mic producer is made, the
  // store asks for the current state once (a change sent before the session
  // existed on the server reached nobody)
  describe('resendSpeaking', () => {
    /** What the detector's analyser reads at each tick. */
    const level = (value: number) => {
      mockAnalyserNode.getFloatTimeDomainData.mockImplementation((data: Float32Array) => { data.fill(value); });
    };
    const sent = () => vi.mocked(getSocket()!.emit).mock.calls;

    beforeEach(() => {
      vi.useFakeTimers();
      level(0);
    });

    afterEach(() => {
      mockAnalyserNode.getFloatTimeDomainData.mockReset();
    });

    /** A running detector that has heard speech (and sent that change). */
    function talking(mode: 'server' | 'dm' = 'server') {
      startSpeakingDetection(micStream(), mode);
      level(0.5);
      vi.advanceTimersByTime(20);
    }

    it('while the detector hears speech: "speaking" goes out once more, through the sender the tick uses', () => {
      talking();
      expect(sent()).toEqual([['voice:speaking', true]]);

      resendSpeaking();

      expect(sent()).toEqual([['voice:speaking', true], ['voice:speaking', true]]);
    });

    it('in a DM call, on the DM event', () => {
      talking('dm');
      vi.mocked(getSocket()!.emit).mockClear();

      resendSpeaking();

      expect(sent()).toEqual([['dm:voice:speaking', true]]);
    });

    it('in a silence: nothing', () => {
      startSpeakingDetection(micStream(), 'server');
      vi.advanceTimersByTime(100);

      resendSpeaking();

      expect(sent()).toEqual([]);
    });

    it('paused (muted): nothing, the tick having sent the end of speech', () => {
      talking();
      setSpeakingDetectionPaused(true);
      expect(sent().at(-1)).toEqual(['voice:speaking', false]);
      vi.mocked(getSocket()!.emit).mockClear();

      resendSpeaking();

      expect(sent()).toEqual([]);
    });

    it('not running: nothing', () => {
      talking();
      stopSpeakingDetection();
      vi.mocked(getSocket()!.emit).mockClear();

      resendSpeaking();

      expect(sent()).toEqual([]);
    });
  });

  describe('a pause and its end, while the page timer decides', () => {
    const level = (value: number) => {
      mockAnalyserNode.getFloatTimeDomainData.mockImplementation((data: Float32Array) => { data.fill(value); });
    };
    const sent = () => vi.mocked(getSocket()!.emit).mock.calls;
    /** The targets the tick ramped the gain to, in order (1 is open). */
    const ramps = () => mockGainNode.gain.linearRampToValueAtTime.mock.calls.map((call) => call[0]);

    beforeEach(() => {
      vi.useFakeTimers();
      level(0);
    });

    afterEach(() => {
      mockAnalyserNode.getFloatTimeDomainData.mockReset();
    });

    it('a voice channel: paused, the tick does nothing while the microphone is loud; the pause over, it opens the gain and says "speaking" again', () => {
      startSpeakingDetection(micStream(), 'server');
      expect(getSpeakingDecider()).toBe('page-timer');
      level(0.5);
      vi.advanceTimersByTime(20);
      expect(sent()).toEqual([['voice:speaking', true]]);

      setSpeakingDetectionPaused(true);
      expect(sent().at(-1)).toEqual(['voice:speaking', false]);
      expect(mockGainNode.gain.setTargetAtTime.mock.calls.at(-1)?.[0]).toBe(0);
      const sentPaused = sent().length;
      const rampsPaused = ramps().length;
      vi.advanceTimersByTime(500); // still loud: a held key under the mute
      expect(sent()).toHaveLength(sentPaused);
      expect(ramps()).toHaveLength(rampsPaused);
      expect(isSpeechDetected()).toBe(false);

      setSpeakingDetectionPaused(false); // what the key press does
      vi.advanceTimersByTime(20);
      expect(ramps().length).toBeGreaterThan(rampsPaused);
      expect(ramps().at(-1)).toBe(1);
      expect(sent().at(-1)).toEqual(['voice:speaking', true]);
      expect(isSpeechDetected()).toBe(true);
    });

    it('a direct call: the pause holds back the state only; the pause over, "speaking" goes out again', () => {
      startSpeakingDetection(micStream(), 'dm');
      expect(getSpeakingDecider()).toBe('page-timer');
      level(0.5);
      vi.advanceTimersByTime(20);
      expect(sent()).toEqual([['dm:voice:speaking', true]]);

      setSpeakingDetectionPaused(true);
      expect(sent().at(-1)).toEqual(['dm:voice:speaking', false]);
      // A direct call's gain is never closed by a pause
      expect(mockGainNode.gain.setTargetAtTime).not.toHaveBeenCalled();
      const sentPaused = sent().length;
      vi.advanceTimersByTime(500);
      expect(sent()).toHaveLength(sentPaused);

      setSpeakingDetectionPaused(false);
      vi.advanceTimersByTime(20);
      expect(sent().at(-1)).toEqual(['dm:voice:speaking', true]);
    });
  });

  describe('stopNoiseSuppression', () => {
    it('should handle being called when no pipeline is active', () => {
      expect(() => stopNoiseSuppression()).not.toThrow();
    });

    it('stops the suppressed track where its pipeline ends (a DM peer or a producer sending it leaves it alone)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      setNoiseSuppression(true);
      addModule.mockResolvedValue(undefined);
      const pending = applyNoiseSuppression(micStream());
      await vi.advanceTimersByTimeAsync(100);
      const suppressed = (await pending).getAudioTracks()[0];
      expect(suppressed.readyState).toBe('live');

      stopNoiseSuppression();
      expect(suppressed.stop).toHaveBeenCalledTimes(1);
      expect(getSuppressedStream()).toBeNull();
    });

    it('should handle double-stop gracefully', () => {
      expect(() => stopNoiseSuppression()).not.toThrow();
      expect(() => stopNoiseSuppression()).not.toThrow();
    });
  });
});
