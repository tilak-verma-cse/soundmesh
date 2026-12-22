import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AcousticCalibrator } from "../../frontend/js/acoustic_cal.js";
import { SyncAudioEngine } from "../../frontend/js/audio_engine.js";

describe("Gate 2 Challenger Regression Tests", () => {
  const origGlobals = {
    location: globalThis.location,
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    navigator: globalThis.navigator,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    fetch: globalThis.fetch,
    YT: globalThis.YT,
    perfNow: performance.now,
  };

  let perfMs = 10000;

  beforeEach(() => {
    perfMs = 10000;
    performance.now = () => perfMs;
    globalThis.location = {
      hash: "",
      pathname: "/",
      search: "",
      protocol: "http:",
      host: "localhost:8000",
      hostname: "localhost",
      origin: "http://localhost:8000",
    };
    const storage = new Map();
    globalThis.localStorage = {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    };
  });

  afterEach(() => {
    globalThis.location = origGlobals.location;
    globalThis.localStorage = origGlobals.localStorage;
    globalThis.document = origGlobals.document;
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: origGlobals.navigator,
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }
    globalThis.AudioContext = origGlobals.AudioContext;
    globalThis.AudioWorkletNode = origGlobals.AudioWorkletNode;
    globalThis.fetch = origGlobals.fetch;
    globalThis.YT = origGlobals.YT;
    performance.now = origGlobals.perfNow;
  });

  it("AcousticCalibrator.measureDifferentialOffset handles ±interval_ms/2 wrap-around seam cleanly", async () => {
    let activeWorklet = null;
    class MockNode {
      connect() {}
      disconnect() {}
    }
    globalThis.AudioWorkletNode = class extends MockNode {
      constructor() {
        super();
        this.port = { onmessage: null };
        activeWorklet = this;
      }
    };
    Object.defineProperty(globalThis, "navigator", {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [{ getSettings: () => ({ latency: 0.21 }), stop() {} }],
            getTracks() {
              return this.getAudioTracks();
            },
          }),
        },
      },
      configurable: true,
      writable: true,
    });

    const mockCtx = {
      sampleRate: 48000,
      currentTime: 5.0,
      state: "running",
      destination: new MockNode(),
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => new MockNode(),
      createBiquadFilter: () => ({
        ...new MockNode(),
        frequency: { value: 0 },
        Q: { value: 0 },
        connect() {},
        disconnect() {},
      }),
      createGain: () => ({
        ...new MockNode(),
        gain: { value: 1 },
        connect() {},
        disconnect() {},
      }),
    };

    const clockSync = { offsetMs: 1000, getServerTimeMs: () => perfMs + 1000 };
    const cal = new AcousticCalibrator(mockCtx, clockSync);

    let phase = "ref";
    const calStates = {
      ref: { active: true, anchor_server_ms: 11000, interval_ms: 1000, target_speaker_id: "ref" },
      target: { active: true, anchor_server_ms: 11000, interval_ms: 1000, target_speaker_id: "tgt" },
    };

    const p = cal.measureDifferentialOffset({
      getCalibrationState: () => calStates[phase],
      durationPerPassMs: 40,
      baseOffsetMs: 0,
      switchTargetFn: async (nextPhase) => {
        phase = nextPhase;
        return calStates[nextPhase];
      },
    });

    const quiet = new Float32Array(128).fill(0.002);
    // Pass 1 (ref): 270ms speaker delay + 210ms mic latency = +480ms
    await new Promise((r) => setTimeout(r, 10));
    for (let q = 0; q < 15; q++) {
      activeWorklet.port.onmessage({ data: { samples: quiet, endTime: 5.05 + q * 0.05 } });
    }
    for (let i = 0; i < 4; i++) {
      const click = new Float32Array(128).fill(0);
      click[0] = 0.7;
      activeWorklet.port.onmessage({
        data: { samples: click, endTime: 5.0 + i + 0.48 + 128 / 48000 },
      });
    }

    // Pass 2 (target): 310ms speaker delay + 210ms mic latency = +520ms (wraps to -480ms)
    await new Promise((r) => setTimeout(r, 45));
    for (let q = 0; q < 15; q++) {
      activeWorklet.port.onmessage({ data: { samples: quiet, endTime: 5.05 + q * 0.05 } });
    }
    for (let i = 0; i < 4; i++) {
      const click = new Float32Array(128).fill(0);
      click[0] = 0.7;
      activeWorklet.port.onmessage({
        data: { samples: click, endTime: 5.0 + i + 0.52 + 128 / 48000 },
      });
    }

    const res = await p;
    assert.ok(
      Math.abs(res.deltaLagMs - 40) <= 2,
      `Expected wrapped deltaLagMs ~40ms across ±500ms seam, got ${res.deltaLagMs}ms`
    );
    assert.equal(res.suggestedOffsetMs, -40);
  });

  function createEngineHarness(onReady) {
    class MockParam {
      constructor(v = 1) {
        this.value = v;
      }
      setValueAtTime(v) {
        this.value = v;
      }
      setTargetAtTime(v) {
        this.value = v;
      }
      linearRampToValueAtTime() {}
      exponentialRampToValueAtTime() {}
      cancelScheduledValues() {}
    }
    class MockNode {
      constructor() {
        this.gain = new MockParam(1);
        this.pan = new MockParam(0);
        this.threshold = new MockParam(-14);
        this.knee = new MockParam(16);
        this.ratio = new MockParam(3.5);
        this.attack = new MockParam(0.004);
        this.release = new MockParam(0.16);
        this.frequency = new MockParam(0);
        this.Q = new MockParam(1);
      }
      connect() {}
      disconnect() {}
    }

    globalThis.YT = {
      Player: class {
        constructor(_m, opts) {
          setTimeout(() => opts.events.onReady(), 5);
        }
        mute() {}
        unMute() {}
        setVolume() {}
        getPlayerState() {
          return 5;
        }
        cueVideoById() {}
        loadVideoById() {}
        seekTo() {}
        playVideo() {}
        pauseVideo() {}
      },
    };
    globalThis.document = {
      visibilityState: "visible",
      getElementById: () => ({}),
      createElement: () => ({ style: {} }),
      body: { appendChild() {} },
      head: { appendChild() {} },
      querySelector: () => null,
    };
    globalThis.AudioContext = function () {
      return {
        sampleRate: 48000,
        currentTime: 1.0,
        state: "running",
        destination: new MockNode(),
        createChannelSplitter: () => new MockNode(),
        createChannelMerger: () => new MockNode(),
        createGain: () => new MockNode(),
        createBiquadFilter: () => new MockNode(),
        createStereoPanner: () => new MockNode(),
        createDynamicsCompressor: () => new MockNode(),
        createAnalyser: () =>
          Object.assign(new MockNode(), { fftSize: 128, getByteFrequencyData() {} }),
        createBuffer: (ch, len, sr) => ({
          duration: len / sr,
          getChannelData: () => new Float32Array(len),
        }),
        decodeAudioData: async () => ({ duration: 120 }),
        createBufferSource: () => ({
          buffer: null,
          playbackRate: new MockParam(1),
          connect() {},
          start() {},
          stop() {},
        }),
      };
    };

    const clockSync = {
      offsetMs: 1000,
      isSynced: () => true,
      getServerTimeMs: () => perfMs + 1000,
      getRttMs: () => 5,
      addSyncListener: () => () => {},
    };
    const engine = new SyncAudioEngine(clockSync, { onReady });
    engine.unlock();
    return engine;
  }

  it("SyncAudioEngine aborts pending decoded fetch/decode and suppresses stale onReady when switching to YT mode", async () => {
    let resolveSlowFetch = null;
    let slowSignal = null;
    globalThis.fetch = (_url, opts) => {
      slowSignal = opts?.signal;
      return new Promise((resolve, reject) => {
        resolveSlowFetch = () =>
          resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
        opts?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    };

    const readyCalls = [];
    const engine = createEngineHarness((gen, dur) => readyCalls.push({ gen, dur }));

    try {
      const p1 = engine.applyPlaybackState({
        status: "loading",
        generation: 1,
        audio_ready: true,
        audio_url: "/api/audio/vid_slow",
        track: { video_id: "vid_slow", title: "Slow", artist: "A" },
        anchor_server_ms: 11000,
        anchor_position_sec: 0,
      });
      const p2 = engine.applyPlaybackState({
        status: "playing",
        generation: 2,
        audio_ready: true,
        use_yt_iframe: true,
        audio_url: "yt:vid_yt",
        track: { video_id: "vid_yt", title: "YT", artist: "A" },
        anchor_server_ms: 11000,
        anchor_position_sec: 0,
      });

      resolveSlowFetch?.();
      await Promise.all([p1, p2]);

      assert.equal(slowSignal?.aborted, true, "Pending decoded fetch must be aborted on YT switch");
      assert.equal(engine.currentBuffer, null, "Must not store stale decoded buffer during YT mode");
      assert.equal(
        readyCalls.some((r) => r.gen === 1),
        false,
        "Must not fire stale onReady for gen 1 after switching to gen 2 YT"
      );
    } finally {
      engine.stopAll();
    }
  });

  it("SyncAudioEngine._loadDecodedAudio handles synchronous fetch throw without TDZ ReferenceError", async () => {
    globalThis.fetch = () => {
      throw new TypeError("Simulated synchronous fetch error");
    };

    const engine = createEngineHarness(() => {});
    try {
      await engine.applyPlaybackState({
        status: "loading",
        generation: 1,
        audio_ready: true,
        audio_url: "/api/audio/vid_err",
        track: { video_id: "vid_err", title: "Err", artist: "A" },
        anchor_server_ms: 11000,
        anchor_position_sec: 0,
      });
      assert.equal(engine._loadingVideoId, null);
      assert.equal(engine._loadingPromise, null);
    } finally {
      engine.stopAll();
    }
  });
});
