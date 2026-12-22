import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";

const origGlobals = {
  location: globalThis.location,
  localStorage: globalThis.localStorage,
  WebSocket: globalThis.WebSocket,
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

let createdSockets = [];
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    createdSockets.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code, reason) {
    this.closed = true;
    this.closeArgs = { code, reason };
    this.readyState = MockWebSocket.CLOSED;
  }
  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  emitMessage(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  emitClose(code = 1006, reason = "") {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}
globalThis.WebSocket = MockWebSocket;

let docListeners = new Map();
let docVisibility = "visible";
let createdAudioEls = [];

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
    this.seekHistory = [];
    createdAudioEls.push(this);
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
  get visibilityState() {
    return docVisibility;
  },
  head: { appendChild: () => {} },
  body: { appendChild: () => {} },
  getElementById: () => ({ id: "ytDirectMount", style: {} }),
  querySelector: () => null,
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    docListeners.get(type)?.delete(fn);
  },
  dispatchEvent(type) {
    for (const fn of [...(docListeners.get(type) || [])]) {
      fn({ type });
    }
  },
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
    this.decodeFn = async () => ({ duration: 185.0 });
  }
  getOutputTimestamp() {
    return this._outputTimestamp;
  }
  resume() {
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
const { WSClient } = await import("../../frontend/js/ws_client.js");
const { SyncAudioEngine } = await import("../../frontend/js/audio_engine.js");

function makePlayback(overrides = {}) {
  return {
    generation: 1,
    status: "playing",
    audio_ready: true,
    audio_url: "/api/audio/track001",
    use_streaming: false,
    use_yt_iframe: false,
    anchor_server_ms: 11000,
    anchor_position_sec: 4.0,
    playback_rate: 1.0,
    track: {
      video_id: "track001",
      title: "Acceptance Track",
      artist: "Tester",
      duration_sec: 185.0,
    },
    ...overrides,
  };
}

describe("Cross-Module Sync Acceptance Tests (ClockSync + WSClient + SyncAudioEngine)", () => {
  let nowMs;
  let activeClients;
  let activeEngines;

  beforeEach(() => {
    nowMs = 5000;
    performance.now = () => nowMs;
    createdSockets = [];
    docListeners = new Map();
    docVisibility = "visible";
    createdAudioEls = [];
    activeClients = [];
    activeEngines = [];
    globalThis.YT = undefined;
    globalThis.fetch = async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(32),
    });
  });

  afterEach(() => {
    for (const eng of activeEngines) eng.stopAll();
    for (const cli of activeClients) cli.close();
    performance.now = origGlobals.perfNow;
  });

  after(() => {
    globalThis.location = origGlobals.location;
    globalThis.localStorage = origGlobals.localStorage;
    globalThis.WebSocket = origGlobals.WebSocket;
    globalThis.document = origGlobals.document;
    globalThis.navigator = origGlobals.navigator;
    globalThis.AudioContext = origGlobals.AudioContext;
    globalThis.fetch = origGlobals.fetch;
    globalThis.YT = origGlobals.YT;
    performance.now = origGlobals.perfNow;
  });

  function createStack({ onReady, onTelemetry } = {}) {
    let wsClient = null;
    const pendingApplies = [];
    const clockSync = new ClockSync((msg) => wsClient?.send(msg));
    const audioEngine = new SyncAudioEngine(clockSync, {
      onReady: (gen, dur) => {
        onReady?.(gen, dur);
        wsClient?.send({
          type: "track_ready",
          generation: gen,
          ...(dur > 0 ? { duration_sec: dur } : {}),
        });
      },
      onTelemetry,
    });
    wsClient = new WSClient({
      clockSync,
      onMessage: (msg) => {
        if (msg.type === "welcome") {
          audioEngine.setSpeakerId(msg.speaker_id);
        } else if (msg.type === "room_state") {
          pendingApplies.push(audioEngine.applyPlaybackState(msg.state.playback, false));
          audioEngine.setCalibrationState(msg.state.calibration);
        } else if (msg.type === "playback_update") {
          pendingApplies.push(
            audioEngine.applyPlaybackState(msg.playback, Boolean(msg.force_resync))
          );
        }
      },
    });
    activeClients.push(wsClient);
    activeEngines.push(audioEngine);
    async function flushApplies() {
      while (pendingApplies.length > 0) {
        const batch = pendingApplies.splice(0);
        await Promise.all(batch);
      }
    }
    return { clockSync, wsClient, audioEngine, flushApplies };
  }

  it("1. Unsynced join waits on room_state playing until sync_pong locks ClockSync, then auto-schedules at exact synced time", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const telemetry = [];
    const { clockSync, wsClient, audioEngine, flushApplies } = createStack({
      onTelemetry: (ev) => telemetry.push(ev),
    });

    audioEngine.unlock();
    audioEngine.audioCtx.outputLatency = 0;
    audioEngine.audioCtx.baseLatency = 0;
    audioEngine.audioCtx.currentTime = 10.0;

    wsClient.connect("STUDIO", { client_id: "sp1" });
    await Promise.resolve();
    const ws = createdSockets[0];
    ws.emitOpen();

    // room_state arrives before any sync_pong: server offset is actually +5000ms
    // At nowMs=5000, serverNow=10000; anchor_server_ms=11000 means 1.0s future lead!
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({ anchor_server_ms: 11000, anchor_position_sec: 4.0 }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await flushApplies();

    // Decoded audio loaded, but ClockSync is NOT synced yet -> must hold off scheduling!
    assert.equal(clockSync.isSynced(), false);
    assert.equal(audioEngine._activeSource, null);
    assert.equal(audioEngine.syncStatus, "syncing");
    assert.equal(audioEngine.getExpectedPositionSec(), 4.0);

    // First sync_pong arrives over WSClient -> ClockSync locks with offsetMs = +5000ms
    t.mock.timers.tick(0);
    const firstPing = ws.sent.find((m) => m.type === "sync_ping");
    assert.ok(firstPing, "Initial burst ping should be sent");
    nowMs = 5020;
    ws.emitMessage({
      type: "sync_pong",
      seq: firstPing.seq,
      t0: firstPing.t0,
      t1: firstPing.t0 + 5010,
      t2: firstPing.t0 + 5010,
    });

    assert.equal(clockSync.isSynced(), true);
    assert.equal(clockSync.offsetMs, 5000);
    assert.ok(audioEngine._activeSource, "onClockSyncUpdate must auto-schedule playback");
    assert.equal(audioEngine.syncStatus, "locked");
    // targetStartPerfMs = 11000 - 5000 = 6000; at nowMs=5020 & ctx.currentTime=10.0, delay = 0.98s -> startedAt=10.98
    assert.ok(Math.abs(audioEngine._activeSource.startedAt - 10.98) < 1e-6);
    assert.equal(audioEngine._activeSource.startedOffset, 4.0);
  });

  it("2. Clock sample aging (>45s) + visibilitychange quick resync updates offsetMs and converges via PLL or reschedules on large jump", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { clockSync, wsClient, audioEngine, flushApplies } = createStack();
    audioEngine.unlock();
    const ctx = audioEngine.audioCtx;
    ctx.outputLatency = 0;
    ctx.baseLatency = 0;
    ctx.currentTime = 10.0;

    wsClient.connect("STUDIO", { client_id: "sp1" });
    await Promise.resolve();
    const ws = createdSockets[0];
    ws.emitOpen();

    // Lock at offsetMs = +5000ms with ultra-low RTT (4ms)
    nowMs = 5004;
    ws.emitMessage({ type: "sync_pong", seq: 1, t0: 5000, t1: 10002, t2: 10002 });
    assert.equal(clockSync.offsetMs, 5000);

    // Start playing at anchor_server_ms = 10004 (exact current server time)
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({ anchor_server_ms: 10004, anchor_position_sec: 0 }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await flushApplies();
    const initialSource = audioEngine._activeSource;
    assert.ok(initialSource);

    // Advance 46s (>45s maxSampleAgeMs); simulate background/foreground transition
    nowMs += 46000;
    ctx.currentTime += 46.0;
    docVisibility = "hidden";
    document.dispatchEvent("visibilitychange");
    docVisibility = "visible";
    document.dispatchEvent("visibilitychange");

    // Quick resync fires a ping; respond with 30ms RTT & +35ms offset shift (5035ms)
    t.mock.timers.tick(0);
    const resyncPing = [...ws.sent].reverse().find((m) => m.type === "sync_ping");
    assert.ok(resyncPing);

    nowMs += 30;
    ctx.currentTime += 0.03;
    ws.emitMessage({
      type: "sync_pong",
      seq: resyncPing.seq,
      t0: resyncPing.t0,
      t1: resyncPing.t0 + 5035 + 15,
      t2: resyncPing.t0 + 5035 + 15,
    });

    // Old 4ms sample (>45s) was dropped, so offsetMs updated immediately to 5035
    assert.equal(clockSync.samples.length, 1);
    assert.equal(clockSync.offsetMs, 5035);
    // Offset delta = +35ms (<120ms) -> same BufferSource kept, PLL immediately engaged
    assert.equal(audioEngine._activeSource, initialSource);
    assert.ok(
      initialSource.playbackRate.events.some((e) => e.type === "setTargetAtTime"),
      "PLL should immediately schedule setTargetAtTime ramp on clock update"
    );

    // Step 1s ticks until PLL converges within <=4ms
    for (let i = 0; i < 8; i++) {
      nowMs += 1000;
      ctx.currentTime += 1.0;
      t.mock.timers.tick(1000);
      if (Math.abs(audioEngine.lastDriftMs) <= 4 && audioEngine.syncStatus === "locked") {
        break;
      }
    }
    assert.ok(Math.abs(audioEngine.lastDriftMs) <= 4);
    assert.equal(audioEngine.syncStatus, "locked");

    // Now advance another 46s and simulate a large clock jump (+250ms) -> must reschedule
    nowMs += 46000;
    ctx.currentTime += 46.0;
    document.dispatchEvent("visibilitychange");
    t.mock.timers.tick(0);
    const jumpPing = [...ws.sent].reverse().find((m) => m.type === "sync_ping");
    nowMs += 20;
    ctx.currentTime += 0.02;
    ws.emitMessage({
      type: "sync_pong",
      seq: jumpPing.seq,
      t0: jumpPing.t0,
      t1: jumpPing.t0 + 5285 + 10,
      t2: jumpPing.t0 + 5285 + 10,
    });

    assert.equal(clockSync.offsetMs, 5285);
    assert.notEqual(audioEngine._activeSource, initialSource, "Large offset jump (>=120ms) must reschedule");
  });

  it("3. Streaming <audio> mode waits for canplay, honors PLAY_LEAD_MS, and avoids stutter on redundant room_state updates", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const readyGens = [];
    const { clockSync, wsClient, audioEngine, flushApplies } = createStack({
      onReady: (g) => readyGens.push(g),
    });

    audioEngine.unlock();
    audioEngine.audioCtx.outputLatency = 0;
    audioEngine.audioCtx.baseLatency = 0;

    wsClient.connect("STUDIO", { client_id: "sp_stream" });
    await Promise.resolve();
    const ws = createdSockets[0];
    ws.emitOpen();
    ws.emitMessage({ type: "sync_pong", seq: 1, t0: 5000, t1: 10000, t2: 10000 });
    assert.equal(clockSync.isSynced(), true);

    // Loading state in streaming mode
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({
          generation: 2,
          status: "loading",
          use_streaming: true,
          audio_url: "/api/audio/longset",
          anchor_server_ms: 10000,
          anchor_position_sec: 0,
        }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await Promise.resolve();
    assert.equal(createdAudioEls.length, 1);
    const el = createdAudioEls[0];
    assert.equal(readyGens.length, 0, "Must not send track_ready before canplay");

    el.readyState = 3;
    el.dispatchEvent("canplay");
    await flushApplies();
    assert.deepEqual(readyGens, [2]);

    // Server broadcasts playing with PLAY_LEAD_MS = 1000ms (anchor_server_ms = 11000)
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({
          generation: 2,
          status: "playing",
          use_streaming: true,
          audio_url: "/api/audio/longset",
          anchor_server_ms: 11000,
          anchor_position_sec: 0,
        }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await flushApplies();

    assert.equal(el.playCalls, 0, "Must not play before PLAY_LEAD_MS");
    assert.notEqual(audioEngine._streamStartTimer, null);

    // Redundant room_state update arrives mid-lead (e.g., speaker joined) -> must NOT clear or double-trigger
    const timerBefore = audioEngine._streamStartTimer;
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({
          generation: 2,
          status: "playing",
          use_streaming: true,
          audio_url: "/api/audio/longset",
          anchor_server_ms: 11000,
          anchor_position_sec: 0,
        }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await flushApplies();
    assert.equal(audioEngine._streamStartTimer, timerBefore);
    assert.equal(el.playCalls, 0);

    // Fire PLAY_LEAD_MS timer
    nowMs = 6000;
    t.mock.timers.tick(1000);
    assert.equal(el.playCalls, 1);
    assert.equal(audioEngine.syncStatus, "locked");

    // Subsequent room_state after playback started must NOT pause/replay (no stutter)
    ws.emitMessage({
      type: "room_state",
      state: {
        playback: makePlayback({
          generation: 2,
          status: "playing",
          use_streaming: true,
          audio_url: "/api/audio/longset",
          anchor_server_ms: 11000,
          anchor_position_sec: 0,
        }),
        calibration: { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null },
      },
    });
    await flushApplies();
    assert.equal(el.playCalls, 1);
  });

  it("4. YT IFrame loading -> playing same-generation race without stale clobber, consistent offsets, 2.5s seek cooldown & adaptive seek lead", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const readyGens = [];
    const ytCalls = { cue: [], load: [], seek: [], play: [], pause: [], rate: [] };
    let ytState = -1;
    let ytCurrentTime = 0;
    let ytRate = 1;
    let playerHandlers = null;

    globalThis.YT = {
      Player: class {
        constructor(_el, cfg) {
          playerHandlers = cfg.events;
          setTimeout(() => cfg.events.onReady(), 5);
        }
        cueVideoById(args) {
          ytCalls.cue.push(args);
        }
        loadVideoById(args) {
          ytCalls.load.push(args);
          ytState = 1;
          ytCurrentTime = args.startSeconds || 0;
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
          return [0.5, 1, 1.5];
        }
        mute() {}
        unMute() {}
        setVolume() {}
      },
    };

    const { clockSync, audioEngine } = createStack({
      onReady: (g) => readyGens.push(g),
    });
    clockSync.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });
    audioEngine.unlock();
    audioEngine.audioCtx.outputLatency = 0.06; // 60ms
    audioEngine.offsetMs = 20; // 20ms
    await Promise.resolve();
    t.mock.timers.tick(10);
    await audioEngine._ensureYtPlayer();

    // Start loading gen=3, then immediately transition to playing gen=3 while loading awaits CUED
    const pbLoading = makePlayback({
      generation: 3,
      status: "loading",
      use_yt_iframe: true,
      audio_url: "yt:ytVid000001",
      track: { video_id: "ytVid000001", title: "YT", artist: "A", duration_sec: 200 },
      anchor_server_ms: 10000,
      anchor_position_sec: 0,
    });
    const pbPlaying = makePlayback({
      ...pbLoading,
      status: "playing",
      anchor_server_ms: 10000,
      anchor_position_sec: 10.0,
    });

    const pLoad = audioEngine.applyPlaybackState(pbLoading);
    await Promise.resolve();
    const pPlay = audioEngine.applyPlaybackState(pbPlaying, true);

    // Late CUED from stale loading must NOT emit onReady or clobber playing
    playerHandlers.onStateChange({ data: 5 });
    await Promise.all([pLoad, pPlay]);

    assert.equal(readyGens.length, 0);
    assert.equal(audioEngine._scheduledGeneration, 3);
    assert.equal(ytCalls.play.length, 1);
    assert.equal(ytCalls.seek.length, 1);

    // Consistent offsetMs/hwLatency in getExpectedPositionSec(true) vs (false)
    // serverNow=10000; effective = 10000 - 20 + 60 = 10040 -> 10.04s
    assert.ok(Math.abs(audioEngine.getExpectedPositionSec(true) - 10.04) < 1e-6);
    assert.ok(Math.abs(audioEngine.getExpectedPositionSec(false) - 10.0) < 1e-6);

    // After 2.5s cooldown expires, large drift triggers seek with adaptive _ytSeekLeadSec
    nowMs = 8000; // serverNow=13000, expected = 10 + 3.04 = 13.04
    ytCurrentTime = 12.2; // drift = +840ms -> seek!
    t.mock.timers.tick(3000);
    assert.equal(ytCalls.seek.length, 2);
    const prevLead = audioEngine._ytSeekLeadSec;

    // 500ms later (inside 2.5s cooldown): simulate landed 50ms behind -> no extra seek, lead adapts up
    nowMs += 500;
    ytCurrentTime = audioEngine.getExpectedPositionSec(true) - 0.05;
    audioEngine._runDriftCheck();
    assert.equal(ytCalls.seek.length, 2, "2.5s seek cooldown must block back-to-back seeks");
    const expectedObserved = Math.max(0.02, Math.min(0.35, prevLead + 0.05));
    const expectedLead = 0.7 * prevLead + 0.3 * expectedObserved;
    assert.ok(Math.abs(audioEngine._ytSeekLeadSec - expectedLead) < 1e-6);
  });

  it("5. AudioContext.getOutputTimestamp() bridge maps playback & calibration without double-counting hwLatency", () => {
    const { clockSync, audioEngine } = createStack();
    clockSync.onPong({ seq: 1, t0: 5000, t1: 10000, t2: 10000 });
    audioEngine.unlock();
    const ctx = audioEngine.audioCtx;
    ctx.outputLatency = 0.08;
    ctx.currentTime = 30.0;
    ctx._outputTimestamp = { contextTime: 29.92, performanceTime: 5000 };

    // Anchor at server=10500 => targetPerfMs = 5500 => contextTime = 29.92 + 0.50 = 30.42 (no extra -0.08)
    audioEngine.currentVideoId = "track001";
    audioEngine.currentBuffer = { duration: 185 };
    audioEngine.playbackState = makePlayback({ anchor_server_ms: 10500, anchor_position_sec: 0 });
    audioEngine._reschedulePlaying(false);
    assert.ok(Math.abs(audioEngine._activeSource.startedAt - 30.42) < 1e-9);

    // Calibration click at server=10100 => targetPerfMs = 5100 => contextTime = 29.92 + 0.10 = 30.02
    audioEngine.setSpeakerId("sp1");
    audioEngine.setCalibrationState({
      active: true,
      anchor_server_ms: 10100,
      interval_ms: 1000,
      target_speaker_id: "sp1",
    });
    audioEngine._scheduleCalibrationClicks();
    assert.equal(ctx.startedOscillators.length, 1);
    assert.ok(Math.abs(ctx.startedOscillators[0].startedAt - 30.02) < 1e-9);

    // Fallback when getOutputTimestamp returns 0/uninitialized: uses currentTime - hwLatency
    ctx._outputTimestamp = { contextTime: 0, performanceTime: 0 };
    const fallbackCtx = audioEngine._outputPerfMsToCtxTime(5500);
    // 30.0 + (5500 - 80 - 5000)/1000 = 30.42
    assert.ok(Math.abs(fallbackCtx - 30.42) < 1e-9);
  });

  it("6. Single-schedule & decode dedup on loading -> playing, plus stopAll() / releaseBuffers() & WSClient.close() cleanup", async () => {
    let fetchCount = 0;
    let abortCount = 0;
    let resolveFetch;
    globalThis.fetch = (_url, { signal }) => {
      fetchCount += 1;
      signal.addEventListener("abort", () => {
        abortCount += 1;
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
    const { clockSync, wsClient, audioEngine } = createStack({
      onReady: (gen, dur) => readyCalls.push({ gen, dur }),
    });
    audioEngine.unlock();

    wsClient.connect("STUDIO", { client_id: "sp1" });
    await Promise.resolve();
    const ws = createdSockets[0];
    ws.emitOpen();
    ws.emitMessage({ type: "sync_pong", seq: 1, t0: 5000, t1: 10000, t2: 10000 });

    let scheduleCount = 0;
    const origSchedule = audioEngine._reschedulePlaying.bind(audioEngine);
    audioEngine._reschedulePlaying = (fade) => {
      scheduleCount += 1;
      return origSchedule(fade);
    };

    const pbLoading = makePlayback({
      generation: 4,
      status: "loading",
      anchor_server_ms: 10000,
      anchor_position_sec: 0,
    });
    const pbPlaying = makePlayback({
      ...pbLoading,
      status: "playing",
      anchor_server_ms: 11000,
    });

    const p1 = audioEngine.applyPlaybackState(pbLoading);
    await Promise.resolve();
    const p2 = audioEngine.applyPlaybackState(pbPlaying, true);
    assert.equal(fetchCount, 1);
    assert.equal(abortCount, 0);

    resolveFetch();
    await Promise.all([p1, p2]);

    assert.equal(readyCalls.length, 1);
    assert.deepEqual(readyCalls[0], { gen: 4, dur: 185.0 });
    assert.equal(scheduleCount, 1);
    assert.ok(audioEngine._activeSource);

    // Leave room cleanup: stopAll() + releaseBuffers() + wsClient.close() reset everything
    audioEngine._predecodedVideoId = "next002";
    audioEngine._predecodedBuffer = { duration: 120 };
    audioEngine.stopAll();
    wsClient.close();

    assert.equal(audioEngine._activeSource, null);
    assert.equal(audioEngine.currentBuffer, null);
    assert.equal(audioEngine._predecodedBuffer, null);
    assert.equal(audioEngine.playbackState, null);
    assert.equal(clockSync.isSynced(), false);
    assert.equal(clockSync.offsetMs, 0);
  });
});
