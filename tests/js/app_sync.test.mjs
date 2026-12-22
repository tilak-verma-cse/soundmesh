import { describe, it, after, afterEach } from "node:test";
import assert from "node:assert/strict";

const origGlobals = {
  document: globalThis.document,
  location: globalThis.location,
  history: globalThis.history,
  localStorage: globalThis.localStorage,
  navigator: globalThis.navigator,
  WebSocket: globalThis.WebSocket,
  AudioContext: globalThis.AudioContext,
  fetch: globalThis.fetch,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  CSS: globalThis.CSS,
  perfNow: performance.now,
};

const storageMap = new Map();
const elements = new Map();
const rafCallbacks = [];
const docListeners = new Map();
const winListeners = new Map();
const cssProps = new Map();

function createClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c),
    toString: () => [...set].join(" "),
  };
}

function createMockElement(id = "", tagName = "div") {
  const listeners = new Map();
  const children = [];
  let clearRectCount = 0;
  const ctx2d = {
    clearRect: () => {
      clearRectCount += 1;
    },
    beginPath: () => {},
    roundRect: () => {},
    fill: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    drawImage: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4) }),
  };

  const node = {
    id,
    tagName: tagName.toUpperCase(),
    value: "",
    checked: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    width: 300,
    height: 150,
    dataset: {},
    style: {
      setProperty: (k, v) => cssProps.set(k, v),
    },
    classList: createClassList(),
    children,
    _clearRectCount: () => clearRectCount,
    _resetClearRectCount: () => {
      clearRectCount = 0;
    },
    setAttribute: () => {},
    getAttribute: () => "",
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild: (child) => {
      children.push(child);
      return child;
    },
    remove: () => {},
    focus: () => {},
    select: () => {},
    getContext: () => ctx2d,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev) => {
      const event = ev || {};
      event.preventDefault = event.preventDefault || (() => {});
      event.stopPropagation = event.stopPropagation || (() => {});
      event.target = event.target || node;
      for (const fn of [...(listeners.get(event.type) || [])]) {
        fn(event);
      }
    },
    click: () => node.dispatchEvent({ type: "click" }),
  };
  return node;
}

function getEl(id) {
  if (!elements.has(id)) {
    elements.set(id, createMockElement(id));
  }
  return elements.get(id);
}

globalThis.CSS = { escape: (s) => String(s) };
globalThis.location = {
  hash: "",
  pathname: "/",
  search: "",
  protocol: "http:",
  host: "localhost:8000",
  hostname: "localhost",
  origin: "http://localhost:8000",
};
globalThis.history = {
  pushState: (_s, _t, url) => {
    globalThis.location.pathname = url;
  },
  replaceState: (_s, _t, url) => {
    globalThis.location.pathname = url;
  },
};
globalThis.localStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: (k) => storageMap.delete(k),
};
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  activeElement: null,
  documentElement: {
    style: {
      setProperty: (k, v) => cssProps.set(k, v),
    },
  },
  head: createMockElement("head", "head"),
  body: createMockElement("body", "body"),
  getElementById: (id) => getEl(id),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => createMockElement("", tag),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  },
  removeEventListener: (type, fn) => {
    docListeners.get(type)?.delete(fn);
  },
};

const origGlobalAddEvent = globalThis.addEventListener;
globalThis.addEventListener = (type, fn) => {
  if (!winListeners.has(type)) winListeners.set(type, new Set());
  winListeners.get(type).add(fn);
};

globalThis.requestAnimationFrame = (cb) => {
  rafCallbacks.push(cb);
  return rafCallbacks.length;
};

let nowMs = 10000;
performance.now = () => nowMs;

let activeWsList = [];
class MockWebSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    activeWsList.push(this);
  }
  send(raw) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  triggerJson(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}
globalThis.WebSocket = MockWebSocket;

let createdContexts = [];
let stoppedSources = 0;
let activeProcNode = null;
let mockStreamRefLagMs = 80;
let mockStreamTargetLagMs = 105;
let mockCurrentAnchorMs = 15000;
let mockCurrentCalTarget = null;

class MockAudioNode {
  connect() {}
  disconnect() {}
}

class MockAudioParam {
  constructor(v = 0) {
    this.value = v;
  }
  setValueAtTime(v) {
    this.value = v;
  }
  linearRampToValueAtTime(v) {
    this.value = v;
  }
  exponentialRampToValueAtTime(v) {
    this.value = v;
  }
  setTargetAtTime(v) {
    this.value = v;
  }
  cancelScheduledValues() {}
}

class MockAudioContext {
  constructor() {
    this.currentTime = 5.0;
    this.sampleRate = 48000;
    this.state = "running";
    this.outputLatency = 0;
    this.baseLatency = 0;
    this.destination = new MockAudioNode();
    this.gains = [];
    this.outputGainNode = null;
    this.closed = false;
    createdContexts.push(this);
  }
  getOutputTimestamp() {
    return null;
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
  createChannelSplitter() {
    return new MockAudioNode();
  }
  createChannelMerger() {
    return new MockAudioNode();
  }
  createGain() {
    const g = new MockAudioNode();
    g.gain = new MockAudioParam(1);
    this.gains.push(g);
    return g;
  }
  createBiquadFilter() {
    const b = new MockAudioNode();
    b.type = "";
    b.frequency = new MockAudioParam(1000);
    b.Q = new MockAudioParam(1);
    b.gain = new MockAudioParam(0);
    return b;
  }
  createStereoPanner() {
    const p = new MockAudioNode();
    p.pan = new MockAudioParam(0);
    return p;
  }
  createDynamicsCompressor() {
    const c = new MockAudioNode();
    c.threshold = new MockAudioParam(0);
    c.knee = new MockAudioParam(0);
    c.ratio = new MockAudioParam(1);
    c.attack = new MockAudioParam(0);
    c.release = new MockAudioParam(0);
    return c;
  }
  createAnalyser() {
    if (!this.outputGainNode && this.gains.length > 0) {
      this.outputGainNode = this.gains[this.gains.length - 1];
    }
    const a = new MockAudioNode();
    a.fftSize = 128;
    a.smoothingTimeConstant = 0.76;
    a.getByteFrequencyData = (arr) => arr.fill(64);
    return a;
  }
  createBuffer(_ch, len, sr) {
    return { duration: len / sr };
  }
  createBufferSource() {
    const s = new MockAudioNode();
    s.buffer = null;
    s.playbackRate = new MockAudioParam(1);
    s.onended = null;
    s.start = () => {};
    s.stop = () => {
      stoppedSources += 1;
    };
    return s;
  }
  createOscillator() {
    const o = new MockAudioNode();
    o.type = "sine";
    o.frequency = new MockAudioParam(440);
    o.start = () => {};
    o.stop = () => {};
    return o;
  }
  createMediaStreamSource() {
    return new MockAudioNode();
  }
  createScriptProcessor() {
    const p = new MockAudioNode();
    p.onaudioprocess = null;
    activeProcNode = p;
    return p;
  }
  async decodeAudioData() {
    return { duration: 212.5 };
  }
}
globalThis.AudioContext = MockAudioContext;

try {
  Object.defineProperty(globalThis, "navigator", {
    value: {
      userAgent: "NodeTest",
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [{ getSettings: () => ({ latency: 0.075 }), stop: () => {} }],
          getTracks: () => [{ getSettings: () => ({ latency: 0.075 }), stop: () => {} }],
        }),
      },
    },
    configurable: true,
    writable: true,
  });
} catch {
  // Ignore
}

globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes("/api/auth/me")) {
    return { ok: true, json: async () => ({ user: null, auth_config: {} }) };
  }
  if (s.includes("/api/tunnel/status")) {
    return { ok: true, json: async () => ({ active: false, can_control: false }) };
  }
  if (s.includes("/api/rooms/")) {
    return {
      ok: true,
      json: async () => ({
        room: { code: "ROOM1", has_passcode: false, owner_user_id: "" },
      }),
    };
  }
  if (s.includes("/api/rooms")) {
    return { ok: true, json: async () => ({ public_rooms: [], my_rooms: [] }) };
  }
  if (s.includes("/api/ws-ticket")) {
    return { ok: true, json: async () => ({ ticket: "mock-ticket" }) };
  }
  if (s.includes("/api/audio/")) {
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  }
  return { ok: true, json: async () => ({}) };
};

// Import app.js once in mocked environment
await import("../../frontend/js/app.js");
await new Promise((r) => setTimeout(r, 20));

after(() => {
  globalThis.document = origGlobals.document;
  globalThis.location = origGlobals.location;
  globalThis.history = origGlobals.history;
  globalThis.localStorage = origGlobals.localStorage;
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: origGlobals.navigator,
      configurable: true,
      writable: true,
    });
  } catch {
    // Ignore
  }
  globalThis.WebSocket = origGlobals.WebSocket;
  globalThis.AudioContext = origGlobals.AudioContext;
  globalThis.fetch = origGlobals.fetch;
  globalThis.requestAnimationFrame = origGlobals.requestAnimationFrame;
  globalThis.CSS = origGlobals.CSS;
  performance.now = origGlobals.perfNow;
  globalThis.addEventListener = origGlobalAddEvent;
});

function makeRoomState({
  roomCode = "ROOM1",
  speakerId = "spk_self",
  leaderId = "spk_ref",
  speakers = null,
  calibration = null,
  playback = null,
  allowGuestControl = true,
} = {}) {
  return {
    room_code: roomCode,
    room_name: "Test Room",
    owner_user_id: "u1",
    owner_name: "Host",
    is_public: true,
    has_passcode: false,
    leader_speaker_id: leaderId,
    leader_user_id: "u1",
    allow_collab_queue: true,
    party_lightshow: false,
    pending_leader_requests: [],
    server_now_ms: nowMs + 5000,
    playback: playback || {
      status: "stopped",
      loading_phase: "",
      loading_error: "",
      fallback_reason: "",
      track: null,
      queue_index: -1,
      anchor_server_ms: 0,
      anchor_position_sec: 0,
      playback_rate: 1.0,
      generation: 0,
      audio_ready: false,
      audio_url: null,
      audio_duration_sec: 0,
      use_streaming: false,
      use_yt_iframe: false,
    },
    queue: [],
    shuffle: false,
    repeat: "off",
    master_volume: 1.0,
    master_muted: false,
    allow_guest_control: allowGuestControl,
    calibration: calibration || {
      active: false,
      anchor_server_ms: 0,
      interval_ms: 1000,
      target_speaker_id: null,
    },
    speakers: speakers || [
      {
        id: speakerId,
        name: "My Node",
        device_type: "desktop",
        user_id: "u2",
        user_name: "Guest",
        user_avatar: "",
        auth_provider: "guest",
        is_owner: false,
        is_leader: speakerId === leaderId,
        is_host: false,
        role: "stereo",
        volume: 1.0,
        muted: false,
        offset_ms: 0,
        pos_x: 0,
        pos_y: 0,
        spatial_enabled: false,
        eq_preset: "flat",
        eq_bands: [0, 0, 0, 0, 0],
        audio_unlocked: true,
        sync_status: "idle",
        rtt_ms: 0,
        drift_ms: 0,
        ready_generation: -1,
        connected_at: 0,
      },
    ],
  };
}

function flushRafOnce() {
  const cb = rafCallbacks.shift();
  if (cb) cb();
}

describe("app.js sync, calibration & lifecycle wiring", () => {
  afterEach(() => {
    try {
      getEl("leaveRoomBtn").click();
    } catch {
      // Ignore
    }
  });

  it("skips animationLoop canvas draws when in lobby or document.hidden, and renders when active", () => {
    const vizCanvas = getEl("visualizerCanvas");
    vizCanvas._resetClearRectCount();
    cssProps.clear();

    // Currently in lobby (!activeRoomCode)
    globalThis.document.hidden = false;
    flushRafOnce();
    assert.equal(vizCanvas._clearRectCount(), 0);
    assert.equal(cssProps.has("--bass"), false);
  });

  it("forwards duration_sec in onReady, throttles sync_notice toasts, updates sync badge, and stops/resets on navigateToLobby", async () => {
    getEl("joinCodeInput").value = "ROOM1";
    getEl("joinCodeForm").dispatchEvent({ type: "submit" });
    await new Promise((r) => setTimeout(r, 20));

    const ws = activeWsList[activeWsList.length - 1];
    assert.ok(ws, "WSClient should connect on room join");
    ws.triggerOpen();
    await new Promise((r) => setTimeout(r, 15));

    // Sync clock to +5000ms offset
    const firstPing = ws.sent.find((m) => m.type === "sync_ping");
    assert.ok(firstPing);
    ws.triggerJson({
      type: "sync_pong",
      seq: firstPing.seq,
      t0: nowMs,
      t1: nowMs + 5000,
      t2: nowMs + 5000,
    });

    // Receive welcome with custom speaker_id
    ws.triggerJson({
      type: "welcome",
      speaker_id: "spk_custom",
      is_leader: true,
      is_owner: false,
      state: makeRoomState({ speakerId: "spk_custom", leaderId: "spk_custom" }),
    });

    // Unlock audio
    getEl("unlockBtn").click();

    // Unsynced state while playing -> localSyncBadge shows Aligning ("syncing")
    const ws2BeforePong = activeWsList[activeWsList.length - 1];
    assert.ok(ws2BeforePong);

    // Test animationLoop now runs while active & visible
    const vizCanvas = getEl("visualizerCanvas");
    vizCanvas._resetClearRectCount();
    cssProps.clear();
    globalThis.document.hidden = false;
    flushRafOnce();
    assert.equal(vizCanvas._clearRectCount(), 1);
    assert.equal(cssProps.has("--bass"), true);

    // When document.hidden = true, animationLoop skips canvas/CSS work
    vizCanvas._resetClearRectCount();
    cssProps.clear();
    globalThis.document.hidden = true;
    flushRafOnce();
    assert.equal(vizCanvas._clearRectCount(), 0);
    assert.equal(cssProps.has("--bass"), false);
    globalThis.document.hidden = false;

    // Trigger loading playback_update -> decodes 212.5s buffer -> forwards duration_sec in track_ready
    ws.triggerJson({
      type: "playback_update",
      force_resync: false,
      playback: {
        status: "loading",
        loading_phase: "buffering",
        loading_error: "",
        fallback_reason: "",
        track: {
          video_id: "local_abc123",
          title: "Local Track",
          artist: "DJ",
          duration_sec: 0,
        },
        queue_index: 0,
        anchor_server_ms: nowMs + 5000,
        anchor_position_sec: 0,
        playback_rate: 1.0,
        generation: 7,
        audio_ready: true,
        audio_url: "/api/audio/local_abc123",
        audio_duration_sec: 0,
        use_streaming: false,
        use_yt_iframe: false,
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const readyMsg = ws.sent.find((m) => m.type === "track_ready" && m.generation === 7);
    assert.ok(readyMsg, "must send track_ready");
    assert.equal(readyMsg.duration_sec, 212.5);

    // Play while anchor is in future (streaming or syncing) -> verify Aligning vs Locked badge
    ws.triggerJson({
      type: "playback_update",
      force_resync: false,
      playback: {
        status: "playing",
        loading_phase: "",
        loading_error: "",
        fallback_reason: "",
        track: {
          video_id: "local_abc123",
          title: "Local Track",
          artist: "DJ",
          duration_sec: 212.5,
        },
        queue_index: 0,
        anchor_server_ms: nowMs + 5000,
        anchor_position_sec: 0,
        playback_rate: 1.0,
        generation: 7,
        audio_ready: true,
        audio_url: "/api/audio/local_abc123",
        audio_duration_sec: 212.5,
        use_streaming: false,
        use_yt_iframe: false,
      },
    });
    assert.equal(getEl("localSyncBadge").textContent, "Locked");

    // Paused -> localSyncBadge shows Armed ("idle")
    ws.triggerJson({
      type: "playback_update",
      force_resync: false,
      playback: {
        status: "paused",
        loading_phase: "",
        loading_error: "",
        fallback_reason: "",
        track: {
          video_id: "local_abc123",
          title: "Local Track",
          artist: "DJ",
          duration_sec: 212.5,
        },
        queue_index: 0,
        anchor_server_ms: nowMs + 5000,
        anchor_position_sec: 0,
        playback_rate: 1.0,
        generation: 7,
        audio_ready: true,
        audio_url: "/api/audio/local_abc123",
        audio_duration_sec: 212.5,
        use_streaming: false,
        use_yt_iframe: false,
      },
    });
    assert.equal(getEl("localSyncBadge").textContent, "Armed");

    // Re-resume playing for stopAll() check below
    ws.triggerJson({
      type: "playback_update",
      force_resync: false,
      playback: {
        status: "playing",
        loading_phase: "",
        loading_error: "",
        fallback_reason: "",
        track: {
          video_id: "local_abc123",
          title: "Local Track",
          artist: "DJ",
          duration_sec: 212.5,
        },
        queue_index: 0,
        anchor_server_ms: nowMs + 5000,
        anchor_position_sec: 0,
        playback_rate: 1.0,
        generation: 7,
        audio_ready: true,
        audio_url: "/api/audio/local_abc123",
        audio_duration_sec: 212.5,
        use_streaming: false,
        use_yt_iframe: false,
      },
    });

    // sync_notice toast throttling across tracks while circuit breaker is open
    const toastContainer = getEl("toastContainer");
    toastContainer.children.length = 0;
    ws.triggerJson({
      type: "sync_notice",
      level: "warning",
      code: "yt_iframe_fallback",
      video_id: "vid1",
      message: "Direct YouTube IFrame fallback active",
    });
    ws.triggerJson({
      type: "sync_notice",
      level: "warning",
      code: "yt_iframe_fallback",
      video_id: "vid2",
      message: "Direct YouTube IFrame fallback active",
    });
    assert.equal(toastContainer.children.length, 1, "must throttle repeated yt_iframe_fallback notice");
    assert.equal(toastContainer.children[0].textContent, "Direct YouTube IFrame fallback active");

    // Leave room -> navigateToLobby calls stopAll() and clockSync.reset()
    const stoppedBefore = stoppedSources;
    getEl("leaveRoomBtn").click();
    assert.equal(ws.closed, true);
    assert.ok(ws.sent.some((m) => m.type === "leave_room"));
    assert.ok(stoppedSources > stoppedBefore, "stopAll() must stop active audio source");

    // Verify clockSync.reset() fenced out late pongs from old session
    getEl("headerRttText").textContent = "RESET";
    ws.triggerJson({
      type: "sync_pong",
      seq: firstPing.seq,
      t0: nowMs,
      t1: nowMs + 5000,
      t2: nowMs + 5000,
    });
    assert.equal(getEl("headerRttText").textContent, "RESET");
  });

  it("runs 2-pass differential calibration via micAutoCalBtn and restores set_calibration false", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const advance = async (ms, step = 100) => {
      for (let i = 0; i < ms; i += step) {
        t.mock.timers.tick(step);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    const prevWs = activeWsList[activeWsList.length - 1];
    getEl("joinCodeInput").value = "CAL1";
    getEl("joinCodeForm").dispatchEvent({ type: "submit" });
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const ws = activeWsList[activeWsList.length - 1];
    assert.notEqual(ws, prevWs, "must open a fresh WebSocket for CAL1");
    ws.triggerOpen();
    t.mock.timers.tick(5);
    const ping = ws.sent.find((m) => m.type === "sync_ping");
    assert.ok(ping);
    ws.triggerJson({
      type: "sync_pong",
      seq: ping.seq,
      t0: nowMs,
      t1: nowMs + 5000,
      t2: nowMs + 5000,
    });

    const twoSpeakersState = makeRoomState({
      roomCode: "CAL1",
      speakerId: "spk_self",
      leaderId: "spk_ref",
      allowGuestControl: true,
      speakers: [
        {
          id: "spk_ref",
          name: "Ref Speaker",
          device_type: "desktop",
          user_id: "u1",
          user_name: "DJ",
          user_avatar: "",
          auth_provider: "guest",
          is_owner: true,
          is_leader: true,
          is_host: true,
          role: "stereo",
          volume: 1,
          muted: false,
          offset_ms: 0,
          pos_x: 0,
          pos_y: 0,
          spatial_enabled: false,
          eq_preset: "flat",
          eq_bands: [0, 0, 0, 0, 0],
          audio_unlocked: true,
          sync_status: "locked",
          rtt_ms: 10,
          drift_ms: 0,
          ready_generation: 0,
          connected_at: 0,
        },
        {
          id: "spk_self",
          name: "Target Speaker",
          device_type: "mobile",
          user_id: "u2",
          user_name: "Guest",
          user_avatar: "",
          auth_provider: "guest",
          is_owner: false,
          is_leader: false,
          is_host: false,
          role: "stereo",
          volume: 1,
          muted: false,
          offset_ms: 0,
          pos_x: 0,
          pos_y: 0,
          spatial_enabled: false,
          eq_preset: "flat",
          eq_bands: [0, 0, 0, 0, 0],
          audio_unlocked: true,
          sync_status: "locked",
          rtt_ms: 12,
          drift_ms: 0,
          ready_generation: 0,
          connected_at: 0,
        },
      ],
    });

    ws.triggerJson({
      type: "welcome",
      speaker_id: "spk_self",
      is_leader: false,
      is_owner: false,
      state: twoSpeakersState,
    });
    getEl("unlockBtn").click();

    // Non-controller cannot mix all speakers when allow_guest_control is false
    ws.triggerJson({
      type: "room_state",
      state: { ...twoSpeakersState, allow_guest_control: false },
    });
    getEl("micAutoCalBtn").click();
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(
      getEl("acousticResultText").textContent.includes("Ask the DJ"),
      "must refuse mixing multiple speakers when not authorized"
    );

    // Enable guest control with spk_self muted on server, then verify calibrationUnmuteOverride
    // keeps spk_self unmuted across Pass 2 room_state and restores muted=true in finally.
    const mutedSelfState = {
      ...twoSpeakersState,
      speakers: twoSpeakersState.speakers.map((s) =>
        s.id === "spk_self" ? { ...s, muted: true } : s
      ),
    };
    ws.triggerJson({
      type: "room_state",
      state: mutedSelfState,
    });
    const outGain = createdContexts[0].outputGainNode;
    assert.equal(outGain.gain.value, 0, "speaker starts muted before calibration");
    ws.sent.length = 0;

    getEl("micAutoCalBtn").click();
    await Promise.resolve();
    await Promise.resolve();

    // Expect Pass 1 set_calibration for spk_ref
    const calRefMsg = ws.sent.find(
      (m) => m.type === "set_calibration" && m.active === true && m.target_speaker_id === "spk_ref"
    );
    assert.ok(calRefMsg, "Pass 1 must isolate spk_ref");

    // Server confirms spk_ref isolation
    mockCurrentAnchorMs = nowMs + 5000;
    mockCurrentCalTarget = "spk_ref";
    ws.triggerJson({
      type: "room_state",
      state: {
        ...mutedSelfState,
        calibration: {
          active: true,
          anchor_server_ms: mockCurrentAnchorMs,
          interval_ms: 1000,
          target_speaker_id: "spk_ref",
        },
      },
    });

    // Advance past 600ms settle time, then inject ref click (+80ms)
    await advance(700, 100);
    assert.ok(activeProcNode?.onaudioprocess, "ScriptProcessor capture should be active in Pass 1");
    const refBuf = new Float32Array(1024);
    refBuf[0] = 0.8;
    activeProcNode.onaudioprocess({
      playbackTime: createdContexts[createdContexts.length - 1].currentTime + mockStreamRefLagMs / 1000,
      inputBuffer: { sampleRate: 48000, getChannelData: () => refBuf },
    });

    // Advance rest of Pass 1 (4500ms)
    await advance(4600, 250);

    // Expect Pass 2 set_calibration for spk_self
    const calTargetMsg = ws.sent.find(
      (m) => m.type === "set_calibration" && m.active === true && m.target_speaker_id === "spk_self"
    );
    assert.ok(calTargetMsg, "Pass 2 must isolate spk_self");

    // Server confirms spk_self isolation while still reporting spk_self muted: true
    mockCurrentAnchorMs = nowMs + 5000;
    mockCurrentCalTarget = "spk_self";
    ws.triggerJson({
      type: "room_state",
      state: {
        ...mutedSelfState,
        calibration: {
          active: true,
          anchor_server_ms: mockCurrentAnchorMs,
          interval_ms: 1000,
          target_speaker_id: "spk_self",
        },
      },
    });
    assert.equal(
      outGain.gain.value,
      1,
      "Pass 2 room_state with me.muted=true must not re-mute outputGain during calibration"
    );

    // Advance past 600ms settle time, then inject target click (+105ms => delta = +25ms => suggestedOffset = -25ms)
    await advance(700, 100);
    const targetBuf = new Float32Array(1024);
    targetBuf[0] = 0.8;
    activeProcNode.onaudioprocess({
      playbackTime: createdContexts[createdContexts.length - 1].currentTime + mockStreamTargetLagMs / 1000,
      inputBuffer: { sampleRate: 48000, getChannelData: () => targetBuf },
    });

    // Advance rest of Pass 2 (4500ms)
    await advance(4600, 250);

    // Verify calibration was stopped in finally, muted=true restored, and offset -25ms persisted
    assert.equal(outGain.gain.value, 0, "speaker muted=true must be restored in finally");
    const stopCalMsg = ws.sent.find((m) => m.type === "set_calibration" && m.active === false);
    assert.ok(stopCalMsg, "must send set_calibration active=false in finally");

    const updateOffsetMsg = ws.sent.find(
      (m) => m.type === "update_speaker" && m.target_id === "spk_self" && m.fields?.offset_ms === -25
    );
    assert.ok(updateOffsetMsg, "must persist differential offset_ms = -25");
    assert.equal(localStorage.getItem("soundmesh_offset_ms"), "-25");
    assert.equal(getEl("localOffsetStat").textContent, "-25 ms");

    // Verify leaving room while awaiting calibration target rejects waiter & re-enables button immediately
    ws.sent.length = 0;
    getEl("micAutoCalBtn").click();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.ok(
      ws.sent.some((m) => m.type === "set_calibration" && m.active === true),
      "must be actively awaiting room_state confirmation before cancel"
    );
    assert.equal(getEl("micAutoCalBtn").disabled, true);
    getEl("leaveRoomBtn").click();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(getEl("micAutoCalBtn").disabled, false);
    assert.ok(getEl("acousticResultText").textContent.includes("cancelled"));
  });
});
