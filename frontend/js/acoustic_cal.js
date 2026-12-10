/**
 * Acoustic Self-Calibration Helper (AudioWorklet + Matched-Filter Chirp Cross-Correlation).
 * 1. Emits timed linear chirps (2kHz -> 7kHz) for room acoustic testing.
 * 2. Listens via device microphone using an AudioWorklet (zero setTimeout jitter) and
 *    correlates against the exact chirp waveform to measure arrival phase vs server clock
 *    and compute suggested offsetMs + approximate speaker distance.
 */

const _WORKLET_LOADED_CTXS = new WeakSet();

export class AcousticCalibrator {
  constructor(audioCtx, clockSync) {
    this.audioCtx = audioCtx;
    this.clockSync = clockSync;
  }

  _buildChirpSamples(sampleRate, durationSec = 0.045) {
    const length = Math.max(1, Math.floor(sampleRate * durationSec));
    const data = new Float32Array(length);
    const f0 = 2000;
    const f1 = 7000;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const frac = t / durationSec;
      const env = Math.sin(Math.PI * frac);
      const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) / (2 * durationSec)) * t * t);
      data[i] = env * 0.55 * Math.sin(phase);
    }
    return data;
  }

  emitChirpAt(whenCtx, targetNode) {
    if (!this.audioCtx || !targetNode) return;
    const ctx = this.audioCtx;
    const sampleRate = ctx.sampleRate;
    const data = this._buildChirpSamples(sampleRate, 0.045);
    const buffer = ctx.createBuffer(1, data.length, sampleRate);
    buffer.copyToChannel(data, 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(targetNode);
    src.start(Math.max(ctx.currentTime + 0.005, whenCtx));
  }

  _ctxTimeToServerMs(listenCtx, ctxTime, fallbackServerPerfOffsetMs) {
    if (typeof listenCtx.getOutputTimestamp === "function") {
      try {
        const ts = listenCtx.getOutputTimestamp();
        if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
          const perfMs = ts.performanceTime + (ctxTime - ts.contextTime) * 1000.0;
          return perfMs + this.clockSync.offsetMs;
        }
      } catch {
        // Fall through
      }
    }
    return ctxTime * 1000.0 + fallbackServerPerfOffsetMs + this.clockSync.offsetMs;
  }

  async _captureViaWorklet(listenCtx, micSource, durationMs, onProgress) {
    if (!_WORKLET_LOADED_CTXS.has(listenCtx)) {
      await listenCtx.audioWorklet.addModule("/js/cal_worklet.js");
      _WORKLET_LOADED_CTXS.add(listenCtx);
    }

    const workletNode = new AudioWorkletNode(listenCtx, "cal-capture-processor");
    const silentSink = listenCtx.createGain();
    silentSink.gain.value = 0;

    const chunks = [];
    let totalSamples = 0;
    let firstCtxTime = null;
    const fallbackPerfBaseMs = performance.now() - listenCtx.currentTime * 1000.0;

    workletNode.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || !msg.samples) return;
      if (firstCtxTime === null) firstCtxTime = msg.ctxTime;
      chunks.push(msg.samples);
      totalSamples += msg.samples.length;
    };

    micSource.connect(workletNode);
    workletNode.connect(silentSink);
    silentSink.connect(listenCtx.destination);

    try {
      const startPerf = performance.now();
      let lastSec = -1;
      while (performance.now() - startPerf < durationMs) {
        const elapsed = performance.now() - startPerf;
        if (typeof onProgress === "function") {
          const secLeft = Math.max(1, Math.ceil((durationMs - elapsed) / 1000));
          if (secLeft !== lastSec) {
            lastSec = secLeft;
            onProgress(secLeft);
          }
        }
        await new Promise((r) => setTimeout(r, 80));
      }
    } finally {
      try {
        workletNode.port.onmessage = null;
        micSource.disconnect();
        workletNode.disconnect();
        silentSink.disconnect();
      } catch {
        // Ignore cleanup errors
      }
    }

    const pcm = new Float32Array(totalSamples);
    let offset = 0;
    for (const c of chunks) {
      pcm.set(c, offset);
      offset += c.length;
    }

    return {
      pcm,
      sampleRate: listenCtx.sampleRate,
      startServerMs: this._ctxTimeToServerMs(
        listenCtx,
        firstCtxTime ?? listenCtx.currentTime,
        fallbackPerfBaseMs
      ),
    };
  }

  _analyzeMatchedChirp(pcm, sampleRate, startServerMs, calibrationState) {
    const chirp = this._buildChirpSamples(sampleRate, 0.045);
    const L = chirp.length;
    if (pcm.length < L + 64) {
      throw new Error("No audio samples captured.");
    }

    let chirpEnergy = 0;
    for (let k = 0; k < L; k++) chirpEnergy += chirp[k] * chirp[k];
    const normFactor = Math.sqrt(chirpEnergy) || 1;

    // Normalized matched-filter correlation (step=2 samples for sub-0.1ms speed & precision)
    const step = 2;
    const intervalMs = calibrationState.interval_ms || 1000;
    const anchorMs = calibrationState.anchor_server_ms || 0;
    const corrScores = [];

    for (let i = 0; i <= pcm.length - L; i += step) {
      let dot = 0;
      let winEnergy = 0;
      for (let k = 0; k < L; k += 2) {
        const s = pcm[i + k];
        dot += s * chirp[k];
        winEnergy += s * s;
      }
      // Scale by 2 since we stepped by 2 inside the inner loop
      const ncc = (dot * 2) / (normFactor * (Math.sqrt(winEnergy * 2) + 1e-6));
      const absScore = Math.abs(ncc) * Math.sqrt(winEnergy * 2 + 1e-9);
      const arrivalServerMs = startServerMs + (i / sampleRate) * 1000.0;
      const phaseMs = ((arrivalServerMs - anchorMs) % intervalMs + intervalMs) % intervalMs;
      const signedMs = phaseMs > intervalMs / 2 ? phaseMs - intervalMs : phaseMs;
      corrScores.push({ score: absScore, ncc: Math.abs(ncc), signedMs });
    }

    const sortedByScore = [...corrScores].sort((a, b) => a.score - b.score);
    const medianNoise = sortedByScore[Math.floor(sortedByScore.length * 0.5)].score;
    const maxHit = sortedByScore[sortedByScore.length - 1];

    if (maxHit.score < Math.max(0.02, medianNoise * 2.6)) {
      throw new Error("Could not hear calibration pulse clearly. Move closer or raise volume.");
    }

    const threshold = maxHit.score * 0.72;
    const hits = corrScores
      .filter((s) => s.score >= threshold)
      .map((s) => s.signedMs)
      .sort((a, b) => a - b);

    const measuredLagMs = hits[Math.floor(hits.length / 2)];
    const suggestedOffsetMs = Math.max(-500, Math.min(500, Math.round(-measuredLagMs)));
    const distanceMeters = Math.max(0, (Math.abs(measuredLagMs) * 0.343).toFixed(2));

    return {
      measuredLagMs: Math.round(measuredLagMs * 10) / 10,
      suggestedOffsetMs,
      distanceMeters: Number(distanceMeters),
    };
  }

  async _captureAnalyserFallback(listenCtx, micSource, durationMs, calibrationState, onProgress) {
    const bandpass = listenCtx.createBiquadFilter();
    bandpass.type = "bandpass";
    bandpass.frequency.value = 3500;
    bandpass.Q.value = 1.1;

    const analyser = listenCtx.createAnalyser();
    analyser.fftSize = 256;
    micSource.connect(bandpass);
    bandpass.connect(analyser);

    const timeData = new Float32Array(analyser.fftSize);
    const intervalMs = calibrationState.interval_ms || 1000;
    const anchorMs = calibrationState.anchor_server_ms || 0;
    const samples = [];

    try {
      const startPerf = performance.now();
      let lastSec = -1;
      while (performance.now() - startPerf < durationMs) {
        const elapsed = performance.now() - startPerf;
        if (typeof onProgress === "function") {
          const secLeft = Math.max(1, Math.ceil((durationMs - elapsed) / 1000));
          if (secLeft !== lastSec) {
            lastSec = secLeft;
            onProgress(secLeft);
          }
        }
        analyser.getFloatTimeDomainData(timeData);
        let peak = 0;
        for (let i = 0; i < timeData.length; i++) {
          const abs = Math.abs(timeData[i]);
          if (abs > peak) peak = abs;
        }
        const serverNow = this.clockSync.getServerTimeMs();
        const phaseMs = ((serverNow - anchorMs) % intervalMs + intervalMs) % intervalMs;
        const signedMs = phaseMs > intervalMs / 2 ? phaseMs - intervalMs : phaseMs;
        samples.push({ peak, signedMs });
        await new Promise((r) => setTimeout(r, 4));
      }
    } finally {
      try {
        micSource.disconnect();
        bandpass.disconnect();
      } catch {
        // Ignore
      }
    }

    if (!samples.length) {
      throw new Error("No audio samples captured.");
    }

    const sortedPeaks = [...samples].sort((a, b) => a.peak - b.peak);
    const medianNoise = sortedPeaks[Math.floor(sortedPeaks.length * 0.5)].peak;
    const maxSample = sortedPeaks[sortedPeaks.length - 1];

    if (maxSample.peak < Math.max(0.015, medianNoise * 2.2)) {
      throw new Error("Could not hear calibration click clearly. Move closer or raise volume.");
    }

    const threshold = maxSample.peak * 0.7;
    const hits = samples
      .filter((s) => s.peak >= threshold)
      .map((s) => s.signedMs)
      .sort((a, b) => a - b);
    const measuredLagMs = hits[Math.floor(hits.length / 2)];
    const suggestedOffsetMs = Math.max(-500, Math.min(500, Math.round(-measuredLagMs)));
    const distanceMeters = Math.max(0, (Math.abs(measuredLagMs) * 0.343).toFixed(2));

    return {
      measuredLagMs: Math.round(measuredLagMs * 10) / 10,
      suggestedOffsetMs,
      distanceMeters: Number(distanceMeters),
    };
  }

  async measureOffsetFromPulse(calibrationState, durationMs = 3500, onProgress = null) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone access is not supported in this browser.");
    }
    if (!calibrationState?.active) {
      throw new Error("Turn on Calibrate Pulse first so speakers are pulsing.");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const listenCtx = this.audioCtx || new AudioCtx({ latencyHint: "interactive" });
    if (listenCtx.state === "suspended") {
      await listenCtx.resume();
    }

    const micSource = listenCtx.createMediaStreamSource(stream);
    try {
      if (listenCtx.audioWorklet) {
        try {
          const cap = await this._captureViaWorklet(listenCtx, micSource, durationMs, onProgress);
          return this._analyzeMatchedChirp(
            cap.pcm,
            cap.sampleRate,
            cap.startServerMs,
            calibrationState
          );
        } catch (workletErr) {
          console.warn("AudioWorklet calibration fallback:", workletErr);
        }
      }
      return await this._captureAnalyserFallback(
        listenCtx,
        micSource,
        durationMs,
        calibrationState,
        onProgress
      );
    } finally {
      stream.getTracks().forEach((t) => t.stop());
    }
  }
}
