import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";

const origGlobals = {
  location: globalThis.location,
  localStorage: globalThis.localStorage,
  document: globalThis.document,
  navigator: globalThis.navigator,
  AudioContext: globalThis.AudioContext,
  fetch: globalThis.fetch,
  YT: globalThis.YT,
  perfNow: performance.now,
};

const storageMap = new Map();
globalThis.location = {
  hash: "",
  pathname: "/",
  search: "",
  protocol: "http:",
  host: "localhost:8000",
  hostname: "localhost",
  origin: "http://localhost:8000",
};
globalThis.localStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: (k) => storageMap.delete(k),
};

let lastAudioEl = null;
let createdNodes = {};

class MockAudioEl {
  constructor() {
    this.src = "";
    this.crossOrigin = "";
    this.preload = "";
    this.readyState = 0;
    this.paused = true;
    this.currentTime = 0;
    this.playbackRate = 1.0;
    this.preservesPitch = true;
    this.listeners = new Map();
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.loadCalls = 0;
    lastAudioEl = this;
  }
  load() {
    this.loadCalls += 1;
  }
  async play() {
    this.playCalls += 1;
    this.paused = false;
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(type) {
    for (const fn of [...(this.listeners.get(type) || [])]) {
      fn({ type });
    }
  }
}

globalThis.document = {
  visibilityState: "visible",
  head: { appendChild: () => {} },
  body: { appendChild: () => {} },
  getElementById: () => ({ id: "ytDirectMount", style: {} }),
  querySelector: () => null,
  createElement(tag) {
    if (tag === "audio") return new MockAudioEl();
    return { style: {}, src: "", async: false };
  },
};

try {
  Object.defineProperty(globalThis, "navigator", {
    value: {},
    configurable: true,
    writable: true,
  });
} catch {
  // Ignore if non-configurable
}

class MockAudioParam {
  constructor(initial = 0) {
    this.value = initial;
    this.events = [];
  }
  setValueAtTime(v, t) {
    this.value = v;
    this.events.push({ type: "setValueAtTime", v, t });
  }
  linearRampToValueAtTime(v, t) {
    this.value = v;
    this.events.push({ type: "linearRampToValueAtTime", v, t });
  }
  exponentialRampToValueAtTime(v, t) {
    this.value = v;
    this.events.push({ type: "exponentialRampToValueAtTime", v, t });
  }
  setTargetAtTime(v, t, tau) {
    this.value = v;
    this.events.push({ type: "setTargetAtTime", v, t, tau });
  }
  cancelScheduledValues(t) {
    this.events.push({ type: "cancelScheduledValues", t });
  }
}

class MockAudioNode {
  connect() {}
  disconnect() {}
}

class MockAudioContext {
  constructor() {
    this.currentTime = 10.0;
    this.sampleRate = 48000;
    this.state = "running";
    this.outputLatency = 0.05;
    this.baseLatency = 0.01;
    this._outputTimestamp = null;
    this.destination = new MockAudioNode();
    this.startedSources = [];
    this.startedOscillators = [];
    this.resumeCalls = 0;
    this.decodeFn = async () => ({ duration: 185.0 });
    createdNodes.ctx = this;
  }
  getOutputTimestamp() {
    return this._outputTimestamp;
  }
  resume() {
    this.resumeCalls += 1;
    this.state = "running";
    return Promise.resolve();
  }
  createChannelSplitter() {
    return new MockAudioNode();
  }
  createChannelMerger() {
    return new MockAudioNode();
  }
  createGain() {
    const n = new MockAudioNode();
    n.gain = new MockAudioParam(1);
    return n;
  }
  createBiquadFilter() {
    const n = new MockAudioNode();
    n.type = "";
    n.frequency = new MockAudioParam(1000);
    n.Q = new MockAudioParam(1);
    n.gain = new MockAudioParam(0);
    return n;
  }
  createStereoPanner() {
    const n = new MockAudioNode();
    n.pan = new MockAudioParam(0);
    return n;
  }
  createDynamicsCompressor() {
    const n = new MockAudioNode();
    n.threshold = new MockAudioParam(0);
    n.knee = new MockAudioParam(0);
    n.ratio = new MockAudioParam(1);
    n.attack = new MockAudioParam(0);
    n.release = new MockAudioParam(0);
    return n;
  }
  createAnalyser() {
    const n = new MockAudioNode();
    n.fftSize = 128;
    n.smoothingTimeConstant = 0.76;
    n.getByteFrequencyData = () => {};
    return n;
  }
  createBuffer(_ch, length, sr) {
    return { duration: length / sr };
  }
  createBufferSource() {
    const src = new MockAudioNode();
    src.buffer = null;
    src.playbackRate = new MockAudioParam(1);
    src.onended = null;
    src.start = (when = 0, offset = 0) => {
      src.startedAt = when;
      src.startedOffset = offset;
      this.startedSources.push(src);
    };
    src.stop = (when = 0) => {
      src.stoppedAt = when;
    };
    return src;
  }
  createOscillator() {
    const osc = new MockAudioNode();
    osc.type = "sine";
    osc.frequency = new MockAudioParam(440);
    osc.start = (when = 0) => {
      osc.startedAt = when;
      this.startedOscillators.push(osc);
    };
    osc.stop = (when = 0) => {
      osc.stoppedAt = when;
    };
    return osc;
  }
  createMediaElementSource(el) {
    const n = new MockAudioNode();
    n.el = el;
    return n;
  }
  async decodeAudioData(arr) {
    return await this.decodeFn(arr);
  }
}

globalThis.AudioContext = MockAudioContext;

const { ClockSync } = await import("../../frontend/js/clock_sync.js");
const { SyncAudioEngine } = await import("../../frontend/js/audio_engine.js");

function makePlayingPb(overrides = {}) {
  return {
    generation: 1,
    status: "playing",
    audio_ready: true,
    audio_url: "/api/audio/vid1",
    use_streaming: false,
    use_yt_iframe: false,
    anchor_server_ms: 10000,
    anchor_position_sec: 10.0,
    playback_rate: 1.0,
    track: {
      video_id: "vid1",
      title: "Track One",
      artist: "Artist",
      duration_sec: 0,
    },
    ...overrides,
  };
}

describe("SyncAudioEngine", () => {
  let nowMs;
  let engines;

  beforeEach(() => {
    nowMs = 5000;
    performance.now = () => nowMs;
    lastAudioEl = null;
    createdNodes = {};
    engines = [];
    globalThis.YT = undefined;
  });

  afterEach(() => {
    for (const eng of engines) {
      eng.stopAll();
    }
    performance.now = origGlobals.perfNow;
  });

  after(() => {
    globalThis.location = origGlobals.location;
    globalThis.localStorage = origGlobals.localStorage;
    globalThis.document = origGlobals.document;
    globalThis.navigator = origGlobals.navigator;
    globalThis.AudioContext = origGlobals.AudioContext;
    globalThis.fetch = origGlobals.fetch;
    globalThis.YT = origGlobals.YT;
    performance.now = origGlobals.perfNow;
  });

  function makeEngine(clockSync, opts = {}) {
    const eng = new SyncAudioEngine(clockSync, opts);
    engines.push(eng);
    return eng;
  }

  it("refuses to schedule playback, clicks, or chirps before clockSync locks, then auto-schedules on onClockSyncUpdate", async () => {
    const cs = new ClockSync(() => {});
    const telemetry = [];
    const eng = makeEngine(cs, { onTelemetry: (t) => telemetry.push(t) });
    eng.unlock();

    // Preload buffer for vid1
    eng.currentVideoId = "vid1";
    eng.currentBuffer = { duration: 120 };

    const pb = makePlayingPb({ anchor_server_ms: 10000, anchor_position_sec: 12.5 });
    await eng.applyPlaybackState(pb);

    // Must NOT start playback while unsynced
    assert.equal(eng._activeSource, null);
    assert.equal(eng.syncStatus, "syncing");
    assert.equal(eng.getExpectedPositionSec(), 12.5);

    // Calibration clicks & chirps must be gated too
    eng.setCalibrationState({ active: true, anchor_server_ms: 10000, interval_ms: 1000 });
    eng._scheduleCalibrationClicks();
    eng.emitTimedChirp(10200);
    assert.equal(eng.audioCtx.startedOscillators.length, 0);
    assert.equal(eng.audioCtx.startedSources.length, 1); // only silent unlock buffer

    // Now lock clockSync (server = client + 5000 ms => at perf 5000, server is 10000)
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    assert.ok(eng._activeSource, "Audio source must auto-schedule on sync lock");
    assert.equal(eng.syncStatus, "locked");

    // Large offset jump (>= 120ms) while playing triggers reschedule
    const prevSource = eng._activeSource;
    nowMs = 6000;
    eng.onClockSyncUpdate({
      offsetMs: 5300,
      prevOffsetMs: 5000,
      offsetDeltaMs: 300,
      rttMs: 10,
      jitterMs: 0,
      synced: true,
      wasSynced: true,
      justSynced: false,
      sampleCount: 2,
    });
    assert.notEqual(eng._activeSource, prevSource);
  });

  it("schedules only once on track load and does not abort mid-decode on loading -> playing", async () => {
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    let fetchCount = 0;
    let abortedCount = 0;
    let resolveFetch;
    globalThis.fetch = (_url, { signal }) => {
      fetchCount += 1;
      signal.addEventListener("abort", () => {
        abortedCount += 1;
      });
      return new Promise((resolve) => {
        resolveFetch = () =>
          resolve({
            ok: true,
            arrayBuffer: async () => new ArrayBuffer(16),
          });
      });
    };

    const readyCalls = [];
    const eng = makeEngine(cs, {
      onReady: (gen, dur) => readyCalls.push({ gen, dur }),
    });
    eng.unlock();

    let rescheduleCalls = 0;
    const origReschedule = eng._reschedulePlaying.bind(eng);
    eng._reschedulePlaying = (fade) => {
      rescheduleCalls += 1;
      return origReschedule(fade);
    };

    // Start loading gen=1
    const pLoading = eng.applyPlaybackState(
      makePlayingPb({ status: "loading", generation: 1, anchor_position_sec: 0 })
    );
    await Promise.resolve();
    assert.equal(fetchCount, 1);

    // Mid-decode transition to playing for same videoId
    const pPlaying = eng.applyPlaybackState(
      makePlayingPb({ status: "playing", generation: 1, anchor_position_sec: 0 }),
      true
    );

    // Must reuse in-flight decode and NOT abort fetch
    assert.equal(fetchCount, 1);
    assert.equal(abortedCount, 0);

    // Finish fetch + decode
    resolveFetch();
    await Promise.all([pLoading, pPlaying]);

    assert.equal(readyCalls.length, 1);
    assert.deepEqual(readyCalls[0], { gen: 1, dur: 185.0 });
    assert.equal(rescheduleCalls, 1, "Must schedule exactly once after decode");
    assert.equal(eng._loadingVideoId, null);
    assert.equal(eng._loadingPromise, null);
    assert.equal(eng._fetchAbort, null);
  });

  it("integrates exponential setTargetAtTime curve accurately and converges 40ms drift to <=4ms via 1s PLL", () => {
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    const telemetry = [];
    const eng = makeEngine(cs, { onTelemetry: (t) => telemetry.push(t) });
    eng.unlock();
    const ctx = eng.audioCtx;
    ctx.outputLatency = 0;
    ctx.baseLatency = 0;
    ctx.currentTime = 10.0;

    eng.currentVideoId = "vid1";
    eng.currentBuffer = { duration: 180 };
    eng.playbackState = makePlayingPb({ anchor_server_ms: 10000, anchor_position_sec: 0 });
    eng._reschedulePlaying(false);

    // Verify exact analytical integral of setTargetAtTime
    eng._setPlaybackRateSmooth(1.015, 10.0, 0.06);
    const { rate, pos } = eng._getRateAndBufferPosAt(10.06);
    // At dt = tau: rate = 1.015 + (1 - 1.015)*e^-1
    const exp1 = Math.exp(-1);
    const expectedRate = 1.015 + (1.0 - 1.015) * exp1;
    const expectedPos = 0 + 1.015 * 0.06 + (1.0 - 1.015) * 0.06 * (1 - exp1);
    assert.ok(Math.abs(rate - expectedRate) < 1e-12);
    assert.ok(Math.abs(pos - expectedPos) < 1e-12);

    // Reset clean playback and inject a 40ms drift (buffer behind by 40ms)
    eng._reschedulePlaying(false);
    eng._integratedBufferPos -= 0.040;

    // Step 1-second PLL checks
    let steps = 0;
    for (let i = 1; i <= 10; i++) {
      nowMs += 1000;
      ctx.currentTime += 1.0;
      eng._runDriftCheck();
      steps = i;
      if (Math.abs(eng.lastDriftMs) <= 4 && eng.syncStatus === "locked") {
        break;
      }
    }
    assert.ok(steps <= 6, `Expected fast convergence, took ${steps}s (drift=${eng.lastDriftMs})`);
    assert.ok(Math.abs(eng.lastDriftMs) <= 4);
    assert.equal(eng.syncStatus, "locked");

    // Verify telemetry throttling: steady-state locked updates >= 2000ms apart
    telemetry.length = 0;
    nowMs += 1000;
    ctx.currentTime += 1.0;
    eng._runDriftCheck(); // < 2000ms since last telemetry
    const countAfter1s = telemetry.length;
    nowMs += 2000;
    ctx.currentTime += 2.0;
    eng._runDriftCheck(); // >= 2000ms -> emits
    assert.equal(telemetry.length, countAfter1s + 1);
  });

  it("uses getOutputTimestamp() bridge without double-counting hwLatency", () => {
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    const eng = makeEngine(cs);
    eng.unlock();
    const ctx = eng.audioCtx;
    ctx.outputLatency = 0.08; // 80ms hardware latency
    ctx.currentTime = 20.0;
    // DAC presentation at perf=5000 corresponds to contextTime=19.91 (90ms behind currentTime)
    ctx._outputTimestamp = { contextTime: 19.91, performanceTime: 5000 };

    // Target audio output at perf=5500 -> contextTime must be 19.91 + 0.50 = 20.41 (NOT subtracting 0.08 again!)
    const mappedCtx = eng._outputPerfMsToCtxTime(5500);
    assert.ok(Math.abs(mappedCtx - 20.41) < 1e-9);
    assert.ok(Math.abs(eng._ctxTimeToOutputPerfMs(mappedCtx) - 5500) < 1e-6);

    // Schedule playback at server 10500 (perf 5500) and advance to perf 6000 (ctx 20.91)
    eng.currentVideoId = "vid1";
    eng.currentBuffer = { duration: 180 };
    eng.playbackState = makePlayingPb({ anchor_server_ms: 10500, anchor_position_sec: 0 });
    eng._reschedulePlaying(false);
    assert.ok(Math.abs(eng._activeSource.startedAt - 20.41) < 1e-9);

    nowMs = 6000;
    ctx.currentTime = 21.0;
    ctx._outputTimestamp = { contextTime: 20.91, performanceTime: 6000 };
    eng._runDriftCheck();
    assert.ok(Math.abs(eng.lastDriftMs) < 1e-6);

    // Invalid/stale outputTimestamp falls back to _getHwLatencySec()
    ctx._outputTimestamp = { contextTime: 0, performanceTime: 0 };
    const fallbackCtx = eng._outputPerfMsToCtxTime(6500);
    // 21.0 + (6500 - 80 - 6000)/1000 = 21.42
    assert.ok(Math.abs(fallbackCtx - 21.42) < 1e-9);
  });

  it("streaming mode waits for canplay before onReady and honors PLAY_LEAD_MS timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    const readyGens = [];
    const eng = makeEngine(cs, { onReady: (g) => readyGens.push(g) });
    eng.unlock();

    const pbLoading = makePlayingPb({
      status: "loading",
      use_streaming: true,
      audio_url: "/api/stream/vid1",
    });

    const pPrep = eng.applyPlaybackState(pbLoading);
    await Promise.resolve();
    assert.ok(lastAudioEl);
    assert.equal(readyGens.length, 0, "Must not call onReady synchronously before canplay");

    lastAudioEl.readyState = 3;
    lastAudioEl.dispatchEvent("canplay");
    await pPrep;
    assert.deepEqual(readyGens, [1]);

    // Now start playing with 1000ms lead (anchor_server_ms = 11000 while serverNow = 10000)
    eng.audioCtx.outputLatency = 0;
    eng.audioCtx.baseLatency = 0;
    const pbPlaying = makePlayingPb({
      status: "playing",
      use_streaming: true,
      audio_url: "/api/stream/vid1",
      anchor_server_ms: 11000,
      anchor_position_sec: 5.0,
    });
    await eng.applyPlaybackState(pbPlaying);

    assert.equal(lastAudioEl.playCalls, 0, "Must pause and wait for PLAY_LEAD_MS");
    assert.notEqual(eng._streamStartTimer, null);
    assert.equal(eng.syncStatus, "syncing");

    // _runDriftCheck before PLAY_LEAD_MS fires must NOT start playback early
    eng._runDriftCheck();
    assert.equal(lastAudioEl.playCalls, 0);

    // Redundant room_state update mid-lead must NOT wipe _scheduledGeneration or reset _streamStartTimer
    const timerBefore = eng._streamStartTimer;
    await eng.applyPlaybackState(pbPlaying);
    assert.equal(eng._scheduledGeneration, 1);
    assert.equal(eng._streamStartTimer, timerBefore);
    assert.equal(lastAudioEl.playCalls, 0);

    // Advance 1000ms so timer fires
    nowMs = 6000;
    t.mock.timers.tick(1000);
    assert.equal(eng._streamStartTimer, null);
    assert.equal(lastAudioEl.playCalls, 1);
    assert.ok(Math.abs(lastAudioEl.currentTime - 5.0) < 0.05);
    assert.equal(eng.syncStatus, "locked");

    // Subsequent room_state update after streaming started must NOT re-seek/replay
    await eng.applyPlaybackState(pbPlaying);
    assert.equal(eng._scheduledGeneration, 1);
    assert.equal(lastAudioEl.playCalls, 1);
  });

  it("YT IFrame applies offsets in getExpectedPositionSec, waits for CUED onReady, respects >=5000ms delay, 2.5s cooldown & adaptive seek lead", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    const ytCalls = { cue: [], load: [], seek: [], play: [], pause: [], rate: [] };
    let ytState = -1;
    let ytCurrentTime = 0;
    let ytRate = 1;
    let ytAvailRates = [0.5, 1, 1.05, 1.5];
    let playerHandlers = null;

    globalThis.YT = {
      Player: class MockYTPlayer {
        constructor(_el, cfg) {
          playerHandlers = cfg.events;
          setTimeout(() => cfg.events.onReady(), 10);
        }
        cueVideoById(args) {
          ytCalls.cue.push(args);
        }
        loadVideoById(args) {
          ytCalls.load.push(args);
          ytState = 1;
        }
        seekTo(sec, allow) {
          ytCalls.seek.push({ sec, allow });
          ytCurrentTime = sec;
        }
        playVideo() {
          ytCalls.play.push(true);
          ytState = 1;
        }
        pauseVideo() {
          ytCalls.pause.push(true);
          ytState = 2;
        }
        getPlayerState() {
          return ytState;
        }
        getCurrentTime() {
          return ytCurrentTime;
        }
        getPlaybackRate() {
          return ytRate;
        }
        setPlaybackRate(r) {
          ytRate = r;
          ytCalls.rate.push(r);
        }
        getAvailablePlaybackRates() {
          return ytAvailRates;
        }
        mute() {}
        unMute() {}
        setVolume() {}
      },
    };

    const readyGens = [];
    const eng = makeEngine(cs, { onReady: (g) => readyGens.push(g) });
    eng.unlock();
    eng.audioCtx.outputLatency = 0.05; // 50ms
    eng.offsetMs = 20;
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(20);
    await eng._ensureYtPlayer();

    // 1. Loading waits for CUED (state 5), not blind 250ms
    const pbLoad = makePlayingPb({
      status: "loading",
      use_yt_iframe: true,
      anchor_server_ms: 10000,
      anchor_position_sec: 10,
    });
    const pLoad = eng.applyPlaybackState(pbLoad);
    await Promise.resolve();
    assert.equal(readyGens.length, 0);
    t.mock.timers.tick(300);
    assert.equal(readyGens.length, 0, "Should still wait for CUED before 1500ms timeout");
    ytState = 5;
    playerHandlers.onStateChange({ data: 5 });
    await pLoad;
    assert.deepEqual(readyGens, [1]);

    // 2. Consistent offsetMs + hwLatencyMs in getExpectedPositionSec(true) vs (false)
    const pbPlayFuture = makePlayingPb({
      status: "playing",
      use_yt_iframe: true,
      anchor_server_ms: 10000,
      anchor_position_sec: 10,
    });
    eng.playbackState = pbPlayFuture;
    // serverNow = 10000; effective = 10000 - 20 + 50 = 10030 -> 10.03s
    assert.ok(Math.abs(eng.getExpectedPositionSec(true) - 10.03) < 1e-6);
    assert.ok(Math.abs(eng.getExpectedPositionSec(false) - 10.0) < 1e-6);

    // 3. delayMs >= 5000 schedules _ytStartTimer instead of immediate start
    const pbFarFuture = makePlayingPb({
      status: "playing",
      use_yt_iframe: true,
      anchor_server_ms: 16000, // delayMs ~ 5970 >= 5000
      anchor_position_sec: 0,
    });
    await eng.applyPlaybackState(pbFarFuture, true);
    assert.equal(ytCalls.load.length, 0);
    assert.notEqual(eng._ytStartTimer, null);

    // Fire timer -> sets _scheduledGeneration
    nowMs = 11000;
    t.mock.timers.tick(6000);
    assert.equal(eng._scheduledGeneration, 1);
    assert.equal(ytCalls.play.length + ytCalls.load.length > 0, true);

    // 4. Soft rate nudge when 80 < absDrift <= 260 and fine rate exists
    nowMs = 14000; // past 2.5s cooldown from startAt
    ytState = 1;
    // expectedPos at nowMs=14000 (server=19000, eff=19030) => (19030-16000)/1000 = 3.03s
    ytCurrentTime = 2.88; // drift = +150ms -> should nudge to 1.05
    eng._runDriftCheck();
    assert.equal(ytCalls.rate[ytCalls.rate.length - 1], 1.05);
    assert.equal(eng.syncStatus, "syncing");

    // 5. Large drift -> seek with _ytSeekLeadSec=0.08 & 2.5s cooldown & adaptive update
    ytAvailRates = [0.5, 1, 1.5]; // no fine rates
    ytCurrentTime = 2.5; // drift = +530ms -> seek!
    eng._runDriftCheck();
    assert.equal(ytCalls.seek.length, 2); // 1st in startAt, 2nd here
    const prevLead = eng._ytSeekLeadSec;

    // Within 2.5s cooldown (+500ms) -> no extra seek, but settled >400ms updates adaptive lead
    nowMs = 14500;
    // expectedPos = 3.53s, simulate YT landed 60ms behind (3.47s)
    ytCurrentTime = 3.47;
    eng._runDriftCheck();
    assert.equal(ytCalls.seek.length, 2, "Must respect 2.5s seek cooldown");
    const expectedObserved = Math.max(0.02, Math.min(0.35, prevLead + 0.06));
    const expectedBlended = 0.7 * prevLead + 0.3 * expectedObserved;
    assert.ok(Math.abs(eng._ytSeekLeadSec - expectedBlended) < 1e-6);
  });

  it("filters calibration clicks by target_speaker_id and stopAll() releases buffers & clears state", async () => {
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    const eng = makeEngine(cs);
    eng.unlock();
    eng.audioCtx.outputLatency = 0;
    eng.audioCtx.baseLatency = 0;
    eng.setSpeakerId("sp-2");

    // Targeted to sp-1 -> sp-2 must NOT emit clicks
    eng.setCalibrationState({
      active: true,
      anchor_server_ms: 10000,
      interval_ms: 1000,
      target_speaker_id: "sp-1",
    });
    eng._scheduleCalibrationClicks();
    assert.equal(eng.audioCtx.startedOscillators.length, 0);

    // Targeted to sp-2 -> emits click
    eng.setCalibrationState({
      active: true,
      anchor_server_ms: 10000,
      interval_ms: 1000,
      target_speaker_id: "sp-2",
    });
    eng._scheduleCalibrationClicks();
    assert.equal(eng.audioCtx.startedOscillators.length, 1);

    // runDifferentialMicCalibrate delegates to calibrator.measureDifferentialOffset
    let diffArgs = null;
    eng.calibrator.measureDifferentialOffset = async (args) => {
      diffArgs = args;
      return { suggestedOffsetMs: -12, deltaLagMs: 12 };
    };
    eng.offsetMs = 15;
    const diffRes = await eng.runDifferentialMicCalibrate({
      switchTargetFn: async () => ({ active: true }),
      durationPerPassMs: 3000,
    });
    assert.equal(diffRes.suggestedOffsetMs, -12);
    assert.equal(diffArgs.baseOffsetMs, 15);
    assert.equal(diffArgs.durationPerPassMs, 3000);
    assert.equal(diffArgs.getCalibrationState().target_speaker_id, "sp-2");

    // stopAll releases buffers and clears calibrationState
    eng.currentBuffer = { duration: 100 };
    eng.currentVideoId = "v1";
    eng._predecodedBuffer = { duration: 100 };
    eng._predecodedVideoId = "v2";
    eng.stopAll();
    assert.equal(eng.currentBuffer, null);
    assert.equal(eng._predecodedBuffer, null);
    assert.equal(eng.calibrationState.active, false);
    assert.equal(eng.calibrationState.target_speaker_id, null);
  });

  it("cleans up decode state on error, auto-resumes suspended audioCtx, and guards stale YT loading -> playing race", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    // 1. Decode error clears _loadingVideoId, _loadingPromise, _fetchAbort
    globalThis.fetch = async () => ({ ok: false, status: 500 });
    const eng = makeEngine(cs);
    eng.unlock();
    await eng.applyPlaybackState(makePlayingPb({ status: "loading", video_id: "err" }));
    assert.equal(eng._loadingVideoId, null);
    assert.equal(eng._loadingPromise, null);
    assert.equal(eng._fetchAbort, null);

    // 2. Suspended audioCtx auto-resumes in _runDriftCheck() & hard reschedules on >220ms drift
    eng.audioCtx.outputLatency = 0;
    eng.audioCtx.baseLatency = 0;
    eng.currentVideoId = "vid1";
    eng.currentBuffer = { duration: 180 };
    eng.playbackState = makePlayingPb({ anchor_server_ms: 10000, anchor_position_sec: 0 });
    eng._reschedulePlaying(false);
    eng.audioCtx.state = "suspended";
    eng._integratedBufferPos -= 0.300; // 300ms drift > 220ms
    nowMs += 1000;
    eng.audioCtx.currentTime += 1.0;
    const prevSrc = eng._activeSource;
    eng._runDriftCheck();
    assert.equal(eng.audioCtx.resumeCalls > 0, true);
    assert.notEqual(eng._activeSource, prevSrc);

    // 3. Stale YT loading call must not call onReady or cue after status transitions to playing
    const readyGens = [];
    const ytCue = [];
    const ytSeek = [];
    const ytPlay = [];
    let handlers = null;
    globalThis.YT = {
      Player: class {
        constructor(_el, cfg) {
          handlers = cfg.events;
          setTimeout(() => cfg.events.onReady(), 5);
        }
        cueVideoById(a) {
          ytCue.push(a);
        }
        loadVideoById() {}
        seekTo(sec) {
          ytSeek.push(sec);
        }
        playVideo() {
          ytPlay.push(true);
        }
        pauseVideo() {}
        mute() {}
        unMute() {}
        setVolume() {}
        getPlayerState() {
          return 1;
        }
      },
    };
    const eng2 = makeEngine(cs, { onReady: (g) => readyGens.push(g) });
    eng2.unlock();
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(10); // triggers onReady
    await eng2._ensureYtPlayer();

    const pYtLoad = eng2.applyPlaybackState(
      makePlayingPb({ status: "loading", use_yt_iframe: true, generation: 2 })
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ytCue.length, 1);

    // Transition to playing while loading waiter is still pending
    const pYtPlay = eng2.applyPlaybackState(
      makePlayingPb({ status: "playing", use_yt_iframe: true, generation: 2, anchor_server_ms: 10000 })
    );
    await pYtPlay;
    // Resolve old loading state late
    handlers?.onStateChange?.({ data: 5 });
    await pYtLoad;

    assert.equal(readyGens.length, 0, "Stale loading must not fire onReady after playing");
    assert.equal(ytPlay.length, 1);
    assert.equal(ytSeek.length, 1);
    assert.equal(ytCue.length, 1, "Stale loading must not re-cue over playing");
  });

  it("streaming loadeddata (readyState=2) transitions immediately to playing without 4.5s wait or duplicate onReady, and streaming switch aborts pending decoded fetch", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    let slowSignal = null;
    globalThis.fetch = (_url, { signal }) => {
      slowSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    };

    const readyGens = [];
    const eng = makeEngine(cs, { onReady: (g) => readyGens.push(g) });
    eng.unlock();
    eng.audioCtx.outputLatency = 0;
    eng.audioCtx.baseLatency = 0;

    // Start decoded load then switch to streaming -> aborts pending decoded fetch
    const pDec = eng.applyPlaybackState(
      makePlayingPb({ status: "loading", generation: 1, audio_url: "/api/audio/slow_dec" })
    );
    const pStrLoad = eng.applyPlaybackState(
      makePlayingPb({
        status: "loading",
        generation: 2,
        use_streaming: true,
        audio_url: "/api/audio/stream2",
      })
    );
    await Promise.resolve();
    assert.equal(slowSignal?.aborted, true);

    lastAudioEl.readyState = 2;
    lastAudioEl.dispatchEvent("loadeddata");
    await Promise.all([pDec, pStrLoad]);
    assert.deepEqual(readyGens, [2]);

    // Transition to playing while readyState is still 2 -> must NOT block 4500ms or re-emit onReady
    await eng.applyPlaybackState(
      makePlayingPb({
        status: "playing",
        generation: 2,
        use_streaming: true,
        audio_url: "/api/audio/stream2",
        anchor_server_ms: 11000,
        anchor_position_sec: 0,
      })
    );
    assert.deepEqual(readyGens, [2]);
    assert.notEqual(eng._streamStartTimer, null);

    nowMs = 6000;
    t.mock.timers.tick(1000);
    assert.equal(lastAudioEl.playCalls, 1);
    assert.deepEqual(readyGens, [2]);
  });

  it("aborts pending decoded load and blocks stale decodeAudioData completion when switching to pre-decoded track", async () => {
    const cs = new ClockSync(() => {});
    cs.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    let signalA = null;
    globalThis.fetch = async (_url, { signal }) => {
      signalA = signal;
      return {
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(16),
      };
    };

    const readyCalls = [];
    const eng = makeEngine(cs, {
      onReady: (gen, dur) => readyCalls.push({ gen, dur }),
    });
    eng.unlock();
    eng.audioCtx.outputLatency = 0;
    eng.audioCtx.baseLatency = 0;

    let resolveDecodeA = null;
    eng.audioCtx.decodeFn = () =>
      new Promise((resolve) => {
        resolveDecodeA = () => resolve({ duration: 100 });
      });

    // gen 1 starts loading vid_A and pauses inside decodeAudioData
    const pA = eng.applyPlaybackState(
      makePlayingPb({
        status: "loading",
        generation: 1,
        audio_url: "/api/audio/vid_A",
        track: { video_id: "vid_A", title: "A", artist: "X" },
      })
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(resolveDecodeA, "vid_A should be awaiting decodeAudioData");

    // Pre-decoded vid_C is ready; switch to gen 2 vid_C while vid_A is decoding
    eng._predecodedVideoId = "vid_C";
    eng._predecodedBuffer = { duration: 222 };
    const pC = eng.applyPlaybackState(
      makePlayingPb({
        status: "playing",
        generation: 2,
        audio_url: "/api/audio/vid_C",
        anchor_server_ms: 10000,
        anchor_position_sec: 0,
        track: { video_id: "vid_C", title: "C", artist: "X" },
      })
    );
    await pC;

    assert.equal(signalA?.aborted, true, "In-flight fetch signal for vid_A must be aborted");
    assert.equal(eng.currentVideoId, "vid_C");
    assert.equal(eng.currentBuffer.duration, 222);

    // Late decodeAudioData resolution for vid_A must NOT clobber vid_C or fire onReady(1, 100)
    resolveDecodeA();
    await pA;

    assert.equal(eng.currentVideoId, "vid_C");
    assert.equal(eng.currentBuffer.duration, 222);
    assert.equal(
      readyCalls.some((c) => c.gen === 1),
      false,
      "Stale onReady(1, 100) must not fire"
    );
    assert.deepEqual(readyCalls, [{ gen: 2, dur: 222 }]);
  });
});
