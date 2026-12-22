import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AcousticCalibrator } from "../../frontend/js/acoustic_cal.js";

describe("cal_worklet & AcousticCalibrator", () => {
  const origGlobals = {
    navigator: globalThis.navigator,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioWorkletProcessor: globalThis.AudioWorkletProcessor,
    registerProcessor: globalThis.registerProcessor,
    currentTime: globalThis.currentTime,
    sampleRate: globalThis.sampleRate,
    perfNow: performance.now,
    setTimeout: globalThis.setTimeout,
  };

  let nowMs = 10000;

  beforeEach(() => {
    nowMs = 10000;
    performance.now = () => nowMs;
  });

  afterEach(() => {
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
    globalThis.AudioWorkletProcessor = origGlobals.AudioWorkletProcessor;
    globalThis.registerProcessor = origGlobals.registerProcessor;
    globalThis.currentTime = origGlobals.currentTime;
    globalThis.sampleRate = origGlobals.sampleRate;
    performance.now = origGlobals.perfNow;
    globalThis.setTimeout = origGlobals.setTimeout;
  });

  it("cal_worklet registers SoundMeshCalProcessor and posts cloned Float32Array + endTime", async () => {
    let registeredName = null;
    let RegisteredCls = null;

    globalThis.AudioWorkletProcessor = class {
      constructor() {
        this.port = {
          posted: [],
          postMessage(msg, transfer) {
            this.posted.push({ msg, transfer });
          },
        };
      }
    };
    globalThis.registerProcessor = (name, cls) => {
      registeredName = name;
      RegisteredCls = cls;
    };
    globalThis.currentTime = 5.0;
    globalThis.sampleRate = 48000;

    await import(`../../frontend/js/cal_worklet.js?t=${Date.now()}`);
    assert.equal(registeredName, "soundmesh-cal-processor");
    assert.ok(RegisteredCls);

    const proc = new RegisteredCls();
    const inputSamples = new Float32Array(128);
    inputSamples[10] = 0.75;
    const keepAlive = proc.process([[inputSamples]]);
    assert.equal(keepAlive, true);
    assert.equal(proc.port.posted.length, 1);

    const { msg, transfer } = proc.port.posted[0];
    assert.ok(msg.samples instanceof Float32Array);
    assert.notEqual(msg.samples, inputSamples, "must clone Float32Array");
    assert.equal(msg.samples[10], 0.75);
    assert.ok(Math.abs(msg.endTime - (5.0 + 128 / 48000)) < 1e-9);
    assert.deepEqual(transfer, [msg.samples.buffer]);
  });

  it("prefers AudioWorkletNode with muted sink, avoids setTimeout(4) polling, and subtracts driver inputLatency", async () => {
    const connections = [];
    const disconnections = [];
    const addedModules = [];
    let activeWorkletNode = null;
    const timeoutDelays = [];

    globalThis.setTimeout = (fn, delay, ...args) => {
      timeoutDelays.push(delay);
      return origGlobals.setTimeout(fn, delay, ...args);
    };

    class MockNode {
      constructor(label) {
        this.label = label;
      }
      connect(dest) {
        connections.push([this.label, dest?.label || "unknown"]);
      }
      disconnect() {
        disconnections.push(this.label);
      }
    }

    globalThis.AudioWorkletNode = class extends MockNode {
      constructor(ctx, name) {
        super(`worklet:${name}`);
        this.ctx = ctx;
        this.name = name;
        this.port = { onmessage: null };
        activeWorkletNode = this;
      }
    };

    let trackStopped = false;
    const mockStream = {
      getAudioTracks: () => [
        {
          getSettings: () => ({ latency: 0.025 }), // 25ms driver mic latency
          stop: () => {
            trackStopped = true;
          },
        },
      ],
      getTracks: () => mockStream.getAudioTracks(),
    };

    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { mediaDevices: { getUserMedia: async () => mockStream } },
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }

    const silentGains = [];
    const bandpassNodes = [];
    const mockCtx = {
      sampleRate: 48000,
      currentTime: 2.0,
      baseLatency: 0.05, // Must NOT be added/subtracted for mic input!
      state: "running",
      destination: new MockNode("destination"),
      audioWorklet: {
        addModule: async (url) => {
          addedModules.push(url);
        },
      },
      createMediaStreamSource: () => new MockNode("micSource"),
      createBiquadFilter: () => {
        const bp = new MockNode("bandpass");
        bp.type = "";
        bp.frequency = { value: 0 };
        bp.Q = { value: 0 };
        bandpassNodes.push(bp);
        return bp;
      },
      createGain: () => {
        const g = new MockNode("silentGain");
        g.gain = { value: 1 };
        silentGains.push(g);
        return g;
      },
    };

    const clockSync = {
      offsetMs: 5000,
      getServerTimeMs: () => nowMs + 5000, // serverNow = 15000 at nowMs = 10000
    };

    const cal = new AcousticCalibrator(mockCtx, clockSync);
    const calState = {
      active: true,
      anchor_server_ms: 15000,
      interval_ms: 1000,
    };

    const p = cal.measureOffsetFromPulse(calState, 40);
    await new Promise((r) => origGlobals.setTimeout(r, 10));

    assert.deepEqual(addedModules, ["/js/cal_worklet.js"]);
    assert.equal(bandpassNodes[0].type, "bandpass");
    assert.equal(bandpassNodes[0].frequency.value, 1400);
    assert.equal(bandpassNodes[0].Q.value, 1.2);
    assert.equal(silentGains.length, 1);
    assert.equal(silentGains[0].gain.value, 0);
    assert.ok(
      connections.some(([a, b]) => a === "worklet:soundmesh-cal-processor" && b === "silentGain")
    );
    assert.ok(connections.some(([a, b]) => a === "silentGain" && b === "destination"));

    // Inject quiet noise chunk at offset +200ms (server 15200)
    const quiet = new Float32Array(128).fill(0.001);
    activeWorkletNode.port.onmessage({
      data: { samples: quiet, endTime: 2.2 + 128 / 48000 },
    });

    // Inject click transient peaking at +40ms after anchor (ctxTime = 2.040 -> server 15040)
    const click = new Float32Array(128).fill(0);
    click[0] = 0.8;
    activeWorkletNode.port.onmessage({
      data: { samples: click, endTime: 2.04 + 128 / 48000 },
    });

    const res = await p;
    assert.equal(res.captureMode, "worklet");
    assert.equal(res.rawLagMs, 40);
    assert.equal(res.inputLatencyMs, 25);
    assert.equal(res.measuredLagMs, 15); // 40ms raw - 25ms driver latency (NOT 50ms baseLatency)
    assert.equal(res.suggestedOffsetMs, -15);
    assert.equal(res.hitCount, 1);
    assert.equal(trackStopped, true);
    assert.ok(disconnections.includes("silentGain"));
    assert.equal(
      timeoutDelays.some((d) => d === 4),
      false,
      "Must never poll with setTimeout(..., 4)"
    );
  });

  it("falls back to ScriptProcessorNode with muted sink and event.playbackTime when audioWorklet is unavailable", async () => {
    const connections = [];
    let procNode = null;

    class MockNode {
      constructor(label) {
        this.label = label;
      }
      connect(dest) {
        connections.push([this.label, dest?.label || "unknown"]);
      }
      disconnect() {}
    }

    const mockStream = {
      getAudioTracks: () => [{ getSettings: () => ({ latency: 0.01 }), stop: () => {} }],
      getTracks: () => mockStream.getAudioTracks(),
    };
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { mediaDevices: { getUserMedia: async () => mockStream } },
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }

    let createdProcArgs = null;
    const silentGains = [];
    const mockCtx = {
      sampleRate: 48000,
      currentTime: 3.0,
      state: "running",
      destination: new MockNode("destination"),
      createMediaStreamSource: () => new MockNode("micSource"),
      createBiquadFilter: () => {
        const bp = new MockNode("bandpass");
        bp.frequency = { value: 0 };
        bp.Q = { value: 0 };
        return bp;
      },
      createGain: () => {
        const g = new MockNode("silentGain");
        g.gain = { value: 1 };
        silentGains.push(g);
        return g;
      },
      createScriptProcessor: (bufSize, inCh, outCh) => {
        createdProcArgs = [bufSize, inCh, outCh];
        procNode = new MockNode("scriptProcessor");
        procNode.onaudioprocess = null;
        return procNode;
      },
    };

    const clockSync = { getServerTimeMs: () => nowMs + 1000 }; // serverNow = 11000
    const cal = new AcousticCalibrator(mockCtx, clockSync);
    const p = cal.measureOffsetFromPulse(
      { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
      40
    );
    await new Promise((r) => origGlobals.setTimeout(r, 10));

    assert.deepEqual(createdProcArgs, [1024, 1, 1]);
    assert.equal(silentGains[0].gain.value, 0);
    assert.ok(connections.some(([a, b]) => a === "scriptProcessor" && b === "silentGain"));
    assert.ok(connections.some(([a, b]) => a === "silentGain" && b === "destination"));

    const samples = new Float32Array(1024);
    samples[0] = 0.7; // sample 0 at playbackTime 3.050 => +50ms lag
    procNode.onaudioprocess({
      playbackTime: 3.05,
      inputBuffer: { sampleRate: 48000, getChannelData: () => samples },
    });

    const res = await p;
    assert.equal(res.captureMode, "script_processor");
    assert.equal(res.rawLagMs, 50);
    assert.equal(res.inputLatencyMs, 10);
    assert.equal(res.measuredLagMs, 40);
    assert.equal(res.suggestedOffsetMs, -40);
  });

  it("measureDifferentialOffset cancels arbitrary 75ms mic input latency across 2 passes using one stream/context", async () => {
    let getUserMediaCalls = 0;
    let ctxCreateCalls = 0;
    let trackStopped = false;
    let procNode = null;

    class MockNode {
      connect() {}
      disconnect() {}
    }

    const mockStream = {
      getAudioTracks: () => [
        {
          getSettings: () => ({ latency: 0.075 }),
          stop: () => {
            trackStopped = true;
          },
        },
      ],
      getTracks: () => mockStream.getAudioTracks(),
    };
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: {
          mediaDevices: {
            getUserMedia: async () => {
              getUserMediaCalls += 1;
              return mockStream;
            },
          },
        },
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }

    let closedCtx = false;
    globalThis.AudioContext = class {
      constructor() {
        ctxCreateCalls += 1;
        this.sampleRate = 48000;
        this.currentTime = 4.0;
        this.state = "running";
        this.destination = new MockNode();
      }
      createMediaStreamSource() {
        return new MockNode();
      }
      createBiquadFilter() {
        const bp = new MockNode();
        bp.frequency = { value: 0 };
        bp.Q = { value: 0 };
        return bp;
      }
      createGain() {
        const g = new MockNode();
        g.gain = { value: 1 };
        return g;
      }
      createScriptProcessor() {
        procNode = new MockNode();
        procNode.onaudioprocess = null;
        return procNode;
      }
      async close() {
        closedCtx = true;
      }
    };

    const clockSync = { getServerTimeMs: () => nowMs + 2000 }; // serverNow = 12000
    const cal = new AcousticCalibrator(null, clockSync);

    const phases = [];
    const micLatencyMs = 75;
    const refSpeakerLagMs = 10; // arrival = 10 + 75 = 85ms
    const targetSpeakerLagMs = 35; // arrival = 35 + 75 = 110ms

    let currentCal = null;
    const diffPromise = cal.measureDifferentialOffset({
      getCalibrationState: () => currentCal,
      durationPerPassMs: 40,
      baseOffsetMs: -5,
      onPhaseChange: (p) => phases.push(p),
      switchTargetFn: async (phase) => {
        if (phase === "ref") {
          currentCal = {
            active: true,
            anchor_server_ms: 12000,
            interval_ms: 1000,
            target_speaker_id: "spk-ref",
          };
          origGlobals.setTimeout(() => {
            const buf = new Float32Array(1024);
            buf[0] = 0.75;
            procNode.onaudioprocess({
              playbackTime: 4.0 + (refSpeakerLagMs + micLatencyMs) / 1000,
              inputBuffer: { sampleRate: 48000, getChannelData: () => buf },
            });
          }, 10);
        } else {
          currentCal = {
            active: true,
            anchor_server_ms: 16000,
            interval_ms: 1000,
            target_speaker_id: "spk-self",
          };
          origGlobals.setTimeout(() => {
            const buf = new Float32Array(1024);
            buf[0] = 0.75;
            procNode.onaudioprocess({
              playbackTime: 4.0 + (targetSpeakerLagMs + micLatencyMs) / 1000,
              inputBuffer: { sampleRate: 48000, getChannelData: () => buf },
            });
          }, 10);
        }
        return currentCal;
      },
    });

    const res = await diffPromise;
    assert.equal(getUserMediaCalls, 1, "must open only one mic stream across both passes");
    assert.equal(ctxCreateCalls, 1, "must reuse one AudioContext across both passes");
    assert.equal(trackStopped, true);
    assert.equal(closedCtx, true);
    assert.deepEqual(phases, ["ref", "target"]);
    assert.equal(res.refLagMs, 85);
    assert.equal(res.targetLagMs, 110);
    assert.equal(res.deltaLagMs, 25);
    assert.equal(res.measuredLagMs, 25);
    // baseOffsetMs (-5) - deltaLagMs (25) = -30; micLatency (75ms) canceled completely!
    assert.equal(res.suggestedOffsetMs, -30);
    assert.equal(res.distanceMeters, Number((25 * 0.343).toFixed(2)));
    assert.ok(["low", "medium", "high"].includes(res.confidence));
  });

  it("rejects single loud outlier spike, preserves accented+normal periodic clicks, and wraps ±interval/2 differential delta", async () => {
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
    const mockStream = {
      getAudioTracks: () => [{ getSettings: () => ({ latency: 0 }), stop: () => {} }],
      getTracks: () => mockStream.getAudioTracks(),
    };
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { mediaDevices: { getUserMedia: async () => mockStream } },
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }

    const mockCtx = {
      sampleRate: 48000,
      currentTime: 2.0,
      state: "running",
      destination: new MockNode(),
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => new MockNode(),
      createBiquadFilter: () =>
        Object.assign(new MockNode(), { type: "", frequency: { value: 0 }, Q: { value: 0 } }),
      createGain: () => Object.assign(new MockNode(), { gain: { value: 1 } }),
    };

    const clockSync = { getServerTimeMs: () => nowMs + 1000 }; // server = 11000
    const cal = new AcousticCalibrator(mockCtx, clockSync);

    // 1. Single outlier spike (0.95 at -200ms) + 1 accented beat (0.65 at +40ms) + 3 normal beats (0.45 at +40ms)
    const pSingle = cal.measureOffsetFromPulse(
      { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
      50
    );
    await new Promise((r) => origGlobals.setTimeout(r, 10));

    for (let q = 0; q < 10; q++) {
      activeWorklet.port.onmessage({
        data: { samples: new Float32Array(128).fill(0.002), endTime: 2.1 + q * 0.05 },
      });
    }
    // Outlier at -200ms (ctxTime 2.800)
    const outlier = new Float32Array(128).fill(0.95);
    activeWorklet.port.onmessage({ data: { samples: outlier, endTime: 2.8 + 128 / 48000 } });
    // 1 accented + 3 normal clicks at +40ms (ctxTime 2.040, 3.040, 4.040, 5.040)
    [0.65, 0.45, 0.45, 0.45].forEach((amp, idx) => {
      const click = new Float32Array(128).fill(0);
      click[0] = amp;
      activeWorklet.port.onmessage({
        data: { samples: click, endTime: 2.04 + idx + 128 / 48000 },
      });
    });

    const singleRes = await pSingle;
    assert.equal(singleRes.rawLagMs, 40);
    assert.equal(singleRes.hitCount, 4, "must retain all 4 periodic clicks and reject 1 loud outlier");

    // 2. Wrap-around seam in differential mode: ref = +480ms, target = +520ms (-480ms) => delta = +40ms
    let phase = "ref";
    const states = {
      ref: { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
      target: { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
    };
    const pDiff = cal.measureDifferentialOffset({
      getCalibrationState: () => states[phase],
      durationPerPassMs: 40,
      baseOffsetMs: 0,
      switchTargetFn: async (next) => {
        phase = next;
        origGlobals.setTimeout(() => {
          for (let q = 0; q < 10; q++) {
            activeWorklet.port.onmessage({
              data: { samples: new Float32Array(128).fill(0.002), endTime: 2.05 + q * 0.05 },
            });
          }
          const offsetSec = next === "ref" ? 0.48 : 0.52;
          for (let i = 0; i < 3; i++) {
            const click = new Float32Array(128).fill(0);
            click[0] = 0.7;
            activeWorklet.port.onmessage({
              data: { samples: click, endTime: 2.0 + i + offsetSec + 128 / 48000 },
            });
          }
        }, 10);
        return states[next];
      },
    });

    const diffRes = await pDiff;
    assert.equal(diffRes.deltaLagMs, 40);
    assert.equal(diffRes.suggestedOffsetMs, -40);
  });

  it("throws clean error in 2.2x..3.0x SNR gap and coalesces >=6ms outlier clap via refractory NMS", async () => {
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
    const mockStream = {
      getAudioTracks: () => [{ getSettings: () => ({ latency: 0 }), stop: () => {} }],
      getTracks: () => mockStream.getAudioTracks(),
    };
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { mediaDevices: { getUserMedia: async () => mockStream } },
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore
    }

    const mockCtx = {
      sampleRate: 48000,
      currentTime: 2.0,
      state: "running",
      destination: new MockNode(),
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => new MockNode(),
      createBiquadFilter: () =>
        Object.assign(new MockNode(), { type: "", frequency: { value: 0 }, Q: { value: 0 } }),
      createGain: () => Object.assign(new MockNode(), { gain: { value: 1 } }),
    };

    const clockSync = { getServerTimeMs: () => nowMs + 1000 }; // server = 11000
    const cal = new AcousticCalibrator(mockCtx, clockSync);

    // 1. 2.2x..3.0x SNR gap: medianNoise = 0.010, maxRms = 0.025 (2.5x SNR) -> clean error, no TypeError
    const pWeak = cal.measureOffsetFromPulse(
      { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
      40
    );
    await new Promise((r) => origGlobals.setTimeout(r, 10));
    for (let q = 0; q < 10; q++) {
      activeWorklet.port.onmessage({
        data: { samples: new Float32Array(96).fill(0.01), endTime: 2.1 + q * 0.02 },
      });
    }
    activeWorklet.port.onmessage({
      data: { samples: new Float32Array(96).fill(0.025), endTime: 2.5 + 96 / 48000 },
    });
    await assert.rejects(pWeak, /Could not hear calibration click clearly/);

    // 2. 6ms (288 samples = 3 consecutive 2ms windows) 0.95 clap at -200ms vs 4 periodic 2ms 0.35 clicks at +40ms
    const pClap = cal.measureOffsetFromPulse(
      { active: true, anchor_server_ms: 11000, interval_ms: 1000 },
      40
    );
    await new Promise((r) => origGlobals.setTimeout(r, 10));
    for (let q = 0; q < 10; q++) {
      activeWorklet.port.onmessage({
        data: { samples: new Float32Array(96).fill(0.002), endTime: 2.1 + q * 0.02 },
      });
    }
    // 6ms clap (288 samples at 0.95 RMS) at -200ms (ctxTime 2.800..2.806)
    activeWorklet.port.onmessage({
      data: { samples: new Float32Array(288).fill(0.95), endTime: 2.8 + 288 / 48000 },
    });
    // 4 periodic 2ms (96 samples) clicks at 0.35 RMS at +40ms (ctxTime 2.040, 3.040, 4.040, 5.040)
    for (let i = 0; i < 4; i++) {
      activeWorklet.port.onmessage({
        data: { samples: new Float32Array(96).fill(0.35), endTime: 2.04 + i + 96 / 48000 },
      });
    }

    const clapRes = await pClap;
    assert.equal(clapRes.rawLagMs, 40);
    assert.equal(clapRes.hitCount, 4);
    assert.equal(clapRes.suggestedOffsetMs, -40);
  });
});
