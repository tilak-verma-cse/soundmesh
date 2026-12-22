import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

// Setup browser globals before importing env.js / ws_client.js
const origGlobals = {
  location: globalThis.location,
  localStorage: globalThis.localStorage,
  WebSocket: globalThis.WebSocket,
  document: globalThis.document,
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
    this.closeArgs = null;
    this.throwOnSend = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    createdSockets.push(this);
  }

  send(data) {
    if (this.throwOnSend) {
      throw new Error("Socket write failed");
    }
    this.sent.push(data);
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
globalThis.document = {
  get visibilityState() {
    return docVisibility;
  },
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
};

const { WSClient } = await import("../../frontend/js/ws_client.js");

describe("WSClient", () => {
  let nowMs;

  beforeEach(() => {
    createdSockets = [];
    docListeners = new Map();
    docVisibility = "visible";
    nowMs = 1000;
    performance.now = () => nowMs;
  });

  afterEach(() => {
    performance.now = origGlobals.perfNow;
  });

  after(() => {
    globalThis.location = origGlobals.location;
    globalThis.localStorage = origGlobals.localStorage;
    globalThis.WebSocket = origGlobals.WebSocket;
    globalThis.document = origGlobals.document;
    performance.now = origGlobals.perfNow;
  });

  function makeClockSyncSpy() {
    const calls = {
      reset: 0,
      stop: 0,
      startInitialBurst: [],
      triggerQuickResync: [],
      onPong: [],
    };
    return {
      calls,
      reset() {
        calls.reset += 1;
      },
      stop() {
        calls.stop += 1;
      },
      startInitialBurst(pruneStale) {
        calls.startInitialBurst.push(pruneStale);
      },
      triggerQuickResync(pruneStale) {
        calls.triggerQuickResync.push(pruneStale);
      },
      onPong(data) {
        calls.onPong.push(data);
      },
    };
  }

  it("resets clockSync on connect(), room switch, and close()", async () => {
    const clockSync = makeClockSyncSpy();
    const client = new WSClient({ clockSync });

    client.connect("ROOM1", { speaker_id: "s1" });
    assert.equal(clockSync.calls.reset, 1);
    await Promise.resolve();
    assert.equal(createdSockets.length, 1);
    createdSockets[0].emitOpen();
    assert.deepEqual(clockSync.calls.startInitialBurst, [true]);
    assert.equal(clockSync.calls.triggerQuickResync.length, 0);

    // Switch rooms -> must reset clockSync again
    client.connect("ROOM2", { speaker_id: "s1" });
    assert.equal(clockSync.calls.reset, 2);
    await Promise.resolve();
    assert.equal(createdSockets.length, 2);

    client.close();
    assert.equal(clockSync.calls.reset, 3);
  });

  it("runs 5000ms watchdog closing zombie sockets after >16000ms silence", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const clockSync = makeClockSyncSpy();
    const client = new WSClient({ clockSync });

    client.connect("STUDIO", { speaker_id: "s1" });
    await Promise.resolve();
    const ws = createdSockets[0];
    ws.emitOpen();

    // At 10s, simulate incoming message resetting _lastRxPerfMs
    nowMs = 11000;
    t.mock.timers.tick(5000);
    assert.equal(ws.closed, false);

    ws.emitMessage({ type: "sync_pong", seq: 1, t0: 1000, t1: 2000, t2: 2000 });
    assert.equal(clockSync.calls.onPong.length, 1);

    // Advance 15s since last message -> still <= 16000ms, remains open
    nowMs = 26000;
    t.mock.timers.tick(5000);
    assert.equal(ws.closed, false);

    // Advance past 16000ms silence (27500 - 11000 = 16500 > 16000) -> watchdog closes socket
    nowMs = 27500;
    t.mock.timers.tick(5000);
    assert.equal(ws.closed, true);

    client.close();
  });

  it("send() returns false when closed or when ws.send() throws", async () => {
    const clockSync = makeClockSyncSpy();
    const client = new WSClient({ clockSync });

    assert.equal(client.send({ type: "ping" }), false);

    client.connect("STUDIO", { speaker_id: "s1" });
    await Promise.resolve();
    const ws = createdSockets[0];

    // Still CONNECTING
    assert.equal(client.send({ type: "ping" }), false);

    ws.emitOpen();
    assert.equal(client.send({ type: "hello" }), true);
    assert.equal(ws.sent.length, 1);

    ws.throwOnSend = true;
    assert.doesNotThrow(() => {
      assert.equal(client.send({ type: "hello2" }), false);
    });

    client.close();
  });

  it("triggers clockSync.triggerQuickResync(true) on visibilitychange to visible only while connected", async () => {
    const clockSync = makeClockSyncSpy();
    const client = new WSClient({ clockSync });

    client.connect("STUDIO", { speaker_id: "s1" });
    await Promise.resolve();
    const ws = createdSockets[0];

    // Before open, not connected -> ignored
    docVisibility = "visible";
    globalThis.document.dispatchEvent("visibilitychange");
    assert.equal(clockSync.calls.triggerQuickResync.length, 0);

    ws.emitOpen();
    assert.equal(clockSync.calls.startInitialBurst.length, 1);
    assert.equal(clockSync.calls.triggerQuickResync.length, 0);

    docVisibility = "hidden";
    globalThis.document.dispatchEvent("visibilitychange");
    assert.equal(clockSync.calls.triggerQuickResync.length, 0);

    docVisibility = "visible";
    globalThis.document.dispatchEvent("visibilitychange");
    assert.deepEqual(clockSync.calls.triggerQuickResync, [true]);

    client.close();
    globalThis.document.dispatchEvent("visibilitychange");
    assert.equal(clockSync.calls.triggerQuickResync.length, 1);
  });
});
