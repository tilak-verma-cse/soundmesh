import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ClockSync } from "../../frontend/js/clock_sync.js";

describe("ClockSync", () => {
  let origPerfNow;
  let nowMs;

  beforeEach(() => {
    origPerfNow = performance.now;
    nowMs = 1000;
    performance.now = () => nowMs;
  });

  afterEach(() => {
    performance.now = origPerfNow;
  });

  it("emits delta, wasSynced, justSynced, and sampleCount to onSyncUpdateFn and addSyncListener subscribers", () => {
    const legacyEvents = [];
    const subEvents = [];
    const removedEvents = [];

    const cs = new ClockSync(() => {}, (info) => legacyEvents.push(info));
    const unsub1 = cs.addSyncListener((info) => subEvents.push(info));
    const fn2 = (info) => removedEvents.push(info);
    cs.addSyncListener(fn2);
    cs.removeSyncListener(fn2);

    // Server clock is +5000 ms ahead of client performance.now()
    nowMs = 1020;
    cs.onPong({ seq: 1, t0: 1000, t1: 6010, t2: 6010 });

    assert.equal(legacyEvents.length, 1);
    assert.equal(subEvents.length, 1);
    assert.equal(removedEvents.length, 0);

    const first = subEvents[0];
    assert.equal(first.synced, true);
    assert.equal(first.wasSynced, false);
    assert.equal(first.justSynced, true);
    assert.equal(first.sampleCount, 1);
    assert.equal(first.prevOffsetMs, 0);
    assert.equal(first.offsetMs, 5000);
    assert.equal(first.offsetDeltaMs, 5000);
    assert.equal(first.rttMs, 20);

    unsub1();

    nowMs = 2010;
    cs.onPong({ seq: 2, t0: 2000, t1: 7015, t2: 7015 });

    assert.equal(legacyEvents.length, 2);
    assert.equal(subEvents.length, 1); // unsubscribed
    const second = legacyEvents[1];
    assert.equal(second.wasSynced, true);
    assert.equal(second.justSynced, false);
    assert.equal(second.sampleCount, 2);
    assert.equal(second.prevOffsetMs, 5000);
    assert.equal(second.offsetMs, 5010);
    assert.equal(second.offsetDeltaMs, 10);
  });

  it("drops samples older than maxSampleAgeMs (45s) before computing offset", () => {
    const cs = new ClockSync(() => {});
    assert.equal(cs.maxSampleAgeMs, 45000);

    // Stale ultra-low-RTT sample at t=1000 with old offset +5000
    nowMs = 1004;
    cs.onPong({ seq: 1, t0: 1000, t1: 6002, t2: 6002 });
    assert.equal(cs.offsetMs, 5000);

    // 46 seconds later, new clock offset is +8000 (e.g. post-sleep) with higher RTT (30 ms)
    // Without 45s pruning, the 4ms sample at +5000 would win lowest-RTT 40% and pin offset!
    nowMs = 47030;
    cs.onPong({ seq: 2, t0: 47000, t1: 55015, t2: 55015 });

    assert.equal(cs.samples.length, 1);
    assert.equal(cs.offsetMs, 8000);
  });

  it("prunes samples older than 15s on triggerQuickResync(true) and startInitialBurst(true)", () => {
    const sent = [];
    const cs = new ClockSync((msg) => sent.push(msg));

    // Sample at t=1000 (will become >15s old)
    nowMs = 1002;
    cs.onPong({ seq: 1, t0: 1000, t1: 6001, t2: 6001 });

    // Sample at t=15000 (will remain <=15s old at t=20000)
    nowMs = 15020;
    cs.onPong({ seq: 2, t0: 15000, t1: 20010, t2: 20010 });
    assert.equal(cs.samples.length, 2);

    nowMs = 20000;
    cs.triggerQuickResync(false);
    assert.equal(cs.samples.length, 2);
    cs.stop();

    cs.triggerQuickResync(true);
    assert.equal(cs.samples.length, 1);
    assert.equal(cs.samples[0].receivedAt, 15020);
    cs.stop();

    // Advance to t=32000 -> 15020 is now >15s old, startInitialBurst(true) prunes it
    nowMs = 32000;
    cs.startInitialBurst(true);
    assert.equal(cs.samples.length, 0);
    cs.stop();
  });

  it("reset() clears state and sets sequence fence ignoring late pongs from prior session", () => {
    const sent = [];
    const cs = new ClockSync((msg) => sent.push(msg));

    cs._sendOnePing(); // seq 1
    cs._sendOnePing(); // seq 2
    nowMs = 1020;
    cs.onPong({ seq: 1, t0: 1000, t1: 6010, t2: 6010 });
    assert.equal(cs.isSynced(), true);
    assert.equal(cs.offsetMs, 5000);

    cs.reset();
    assert.equal(cs.isSynced(), false);
    assert.equal(cs.offsetMs, 0);
    assert.equal(cs.rttMs, 0);
    assert.equal(cs.jitterMs, 0);
    assert.equal(cs.samples.length, 0);

    // Late pong for seq 2 (sent before reset) must be ignored
    nowMs = 1050;
    cs.onPong({ seq: 2, t0: 1000, t1: 9000, t2: 9000 });
    assert.equal(cs.isSynced(), false);
    assert.equal(cs.samples.length, 0);

    // New ping after reset gets seq 3 and is accepted
    cs._sendOnePing();
    assert.equal(sent[sent.length - 1].seq, 3);
    nowMs = 1120;
    cs.onPong({ seq: 3, t0: 1100, t1: 3110, t2: 3110 });
    assert.equal(cs.isSynced(), true);
    assert.equal(cs.offsetMs, 2000);
  });

  it("ignores malformed or non-finite pong timestamps", () => {
    const cs = new ClockSync(() => {});
    cs.onPong(null);
    cs.onPong({ seq: 1, t0: NaN, t1: 100, t2: 100 });
    cs.onPong({ seq: 1, t0: 100, t1: Infinity, t2: 100 });
    cs.onPong({ seq: "bad", t0: 100, t1: 200, t2: 200 });
    assert.equal(cs.isSynced(), false);
    assert.equal(cs.samples.length, 0);
  });
});
