/**
 * Acoustic Self-Calibration Helper.
 * 1. Emits timed linear chirps (2kHz -> 7kHz) for room acoustic testing.
 * 2. Captures microphone audio via AudioWorklet (or ScriptProcessor fallback)
 *    with exact AudioContext sample timestamps and muted sink routing.
 * 3. Supports single-pass driver-latency-compensated calibration and 2-pass
 *    differential calibration that cancels arbitrary microphone ADC latency.
 */
export class AcousticCalibrator {
  constructor(audioCtx, clockSync) {
    this.audioCtx = audioCtx;
    this.clockSync = clockSync;
    this._loadedWorkletCtxs = new WeakSet();
  }

  emitChirpAt(whenCtx, targetNode) {
    if (!this.audioCtx || !targetNode) return;
    const ctx = this.audioCtx;
    const durationSec = 0.045;
    const sampleRate = ctx.sampleRate;
    const length = Math.floor(sampleRate * durationSec);
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    const f0 = 2000;
    const f1 = 7000;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const frac = t / durationSec;
      const env = Math.sin(Math.PI * frac);
      const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) / (2 * durationSec)) * t * t);
      data[i] = env * 0.6 * Math.sin(phase);
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(targetNode);
    src.start(Math.max(ctx.currentTime + 0.01, whenCtx));
  }

  _getInputLatencyMs(stream, options = {}) {
    if (Number.isFinite(options.inputLatencyMs)) {
      return Math.max(0, Number(options.inputLatencyMs));
    }
    const trackLatencySec = stream?.getAudioTracks?.()?.[0]?.getSettings?.()?.latency;
    if (Number.isFinite(trackLatencySec) && trackLatencySec > 0) {
      return trackLatencySec * 1000.0;
    }
    return 0;
  }

  async _captureAndAnalyzePass({
    stream,
    listenCtx,
    getCalibrationState,
    durationMs = 4500,
    onProgress = null,
    inputLatencyMs = 0,
  }) {
    const initialCal = getCalibrationState?.();
    if (!initialCal?.active) {
      throw new Error("Turn on Calibrate Pulse first so speakers are clicking.");
    }

    const micSource = listenCtx.createMediaStreamSource(stream);
    const bandpass = listenCtx.createBiquadFilter();
    bandpass.type = "bandpass";
    bandpass.frequency.value = 1400;
    bandpass.Q.value = 1.2;
    micSource.connect(bandpass);

    const windows = [];
    let stopped = false;
    let captureNode = null;
    let silentGain = null;
    let captureMode = "";
    let rafId = null;

    const pushSamplesChunk = (samples, chunkStartCtxTime, sampleRate) => {
      if (!samples || !samples.length) return;
      const calState = getCalibrationState?.() || initialCal;
      const intervalMs = calState.interval_ms || 1000;
      const anchorMs = calState.anchor_server_ms || 0;
      const sr = sampleRate || listenCtx.sampleRate || 48000;
      const winSamples = Math.max(1, Math.round(sr * 0.002));

      const nowPerf = performance.now();
      const ctxNow = listenCtx.currentTime;
      const serverNowAtPerf = this.clockSync.getServerTimeMs();

      for (let start = 0; start < samples.length; start += winSamples) {
        const end = Math.min(samples.length, start + winSamples);
        const count = end - start;
        let sumSq = 0;
        let peakAbs = 0;
        let peakIdx = start;
        for (let i = start; i < end; i++) {
          const v = samples[i];
          sumSq += v * v;
          const a = Math.abs(v);
          if (a > peakAbs) {
            peakAbs = a;
            peakIdx = i;
          }
        }
        const rms = Math.sqrt(sumSq / count);
        const sampleCtxTime = chunkStartCtxTime + peakIdx / sr;
        const arrivalPerfMs = nowPerf + (sampleCtxTime - ctxNow) * 1000.0;
        const arrivalServerMs = serverNowAtPerf + (arrivalPerfMs - nowPerf);
        const phaseMs = ((arrivalServerMs - anchorMs) % intervalMs + intervalMs) % intervalMs;
        const signedMs = phaseMs > intervalMs / 2 ? phaseMs - intervalMs : phaseMs;
        windows.push({ rms, signedMs, timeMs: arrivalServerMs });
      }
    };

    const WorkletNodeCtor = globalThis.AudioWorkletNode;
    if (
      listenCtx.audioWorklet &&
      typeof listenCtx.audioWorklet.addModule === "function" &&
      typeof WorkletNodeCtor === "function"
    ) {
      try {
        if (!this._loadedWorkletCtxs.has(listenCtx)) {
          await listenCtx.audioWorklet.addModule("/js/cal_worklet.js");
          this._loadedWorkletCtxs.add(listenCtx);
        }
        captureNode = new WorkletNodeCtor(listenCtx, "soundmesh-cal-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        silentGain = listenCtx.createGain();
        silentGain.gain.value = 0;
        captureNode.port.onmessage = (ev) => {
          if (stopped) return;
          const data = ev?.data;
          const samples = data?.samples;
          if (!samples || !samples.length) return;
          const sr = listenCtx.sampleRate || 48000;
          const endTime = Number.isFinite(data.endTime) ? data.endTime : listenCtx.currentTime;
          const chunkStartCtxTime = endTime - samples.length / sr;
          pushSamplesChunk(samples, chunkStartCtxTime, sr);
        };
        bandpass.connect(captureNode);
        captureNode.connect(silentGain);
        silentGain.connect(listenCtx.destination);
        captureMode = "worklet";
      } catch {
        try {
          captureNode?.disconnect?.();
          silentGain?.disconnect?.();
        } catch {
          // Ignore
        }
        captureNode = null;
        silentGain = null;
      }
    }

    if (!captureNode && typeof listenCtx.createScriptProcessor === "function") {
      const proc = listenCtx.createScriptProcessor(1024, 1, 1);
      silentGain = listenCtx.createGain();
      silentGain.gain.value = 0;
      proc.onaudioprocess = (ev) => {
        if (stopped) return;
        const inputBuf = ev?.inputBuffer;
        const samples = inputBuf?.getChannelData?.(0);
        if (!samples || !samples.length) return;
        const sr = inputBuf.sampleRate || listenCtx.sampleRate || 48000;
        const chunkStartCtxTime = Number.isFinite(ev.playbackTime)
          ? ev.playbackTime
          : listenCtx.currentTime - samples.length / sr;
        pushSamplesChunk(samples, chunkStartCtxTime, sr);
      };
      bandpass.connect(proc);
      proc.connect(silentGain);
      silentGain.connect(listenCtx.destination);
      captureNode = proc;
      captureMode = "script_processor";
    }

    if (!captureNode) {
      const analyser = listenCtx.createAnalyser();
      analyser.fftSize = 256;
      bandpass.connect(analyser);
      captureNode = analyser;
      captureMode = "analyser_raf";
      const timeData = new Float32Array(analyser.fftSize);
      const raf =
        typeof globalThis.requestAnimationFrame === "function"
          ? globalThis.requestAnimationFrame
          : (cb) => setTimeout(cb, 16);
      const tick = () => {
        if (stopped) return;
        analyser.getFloatTimeDomainData(timeData);
        const sr = listenCtx.sampleRate || 48000;
        const chunkStartCtxTime = listenCtx.currentTime - timeData.length / sr;
        pushSamplesChunk(timeData, chunkStartCtxTime, sr);
        if (!stopped) {
          rafId = raf(tick);
        }
      };
      rafId = raf(tick);
    }

    try {
      const startPerf = performance.now();
      let lastSec = -1;
      const emitProgress = () => {
        if (typeof onProgress !== "function") return;
        const elapsed = performance.now() - startPerf;
        const secLeft = Math.max(1, Math.ceil((durationMs - elapsed) / 1000));
        if (secLeft !== lastSec) {
          lastSec = secLeft;
          onProgress(secLeft);
        }
      };
      emitProgress();

      await new Promise((resolve) => {
        let progressTimer = null;
        const doneTimer = setTimeout(() => {
          if (progressTimer !== null) {
            clearInterval(progressTimer);
            progressTimer = null;
          }
          resolve();
        }, Math.max(0, durationMs));

        if (typeof onProgress === "function" && durationMs > 250) {
          progressTimer = setInterval(() => {
            emitProgress();
            if (performance.now() - startPerf >= durationMs) {
              clearInterval(progressTimer);
              progressTimer = null;
              clearTimeout(doneTimer);
              resolve();
            }
          }, 250);
        }
      });
    } finally {
      stopped = true;
      if (rafId !== null) {
        const cancelRaf =
          typeof globalThis.cancelAnimationFrame === "function"
            ? globalThis.cancelAnimationFrame
            : clearTimeout;
        cancelRaf(rafId);
      }
      try {
        if (captureNode?.port) captureNode.port.onmessage = null;
        if (captureNode && "onaudioprocess" in captureNode) captureNode.onaudioprocess = null;
      } catch {
        // Ignore
      }
      try {
        micSource.disconnect();
      } catch {
        // Ignore
      }
      try {
        bandpass.disconnect();
      } catch {
        // Ignore
      }
      try {
        captureNode?.disconnect?.();
      } catch {
        // Ignore
      }
      try {
        silentGain?.disconnect?.();
      } catch {
        // Ignore
      }
    }

    if (!windows.length) {
      throw new Error("No audio samples captured.");
    }

    const sortedByRms = [...windows].sort((a, b) => a.rms - b.rms);
    const medianNoise = sortedByRms[Math.floor(sortedByRms.length * 0.5)].rms;
    const maxRms = sortedByRms[sortedByRms.length - 1].rms;
    const minSignal = Math.max(0.015, medianNoise * 3.0);

    if (maxRms < minSignal) {
      throw new Error("Could not hear calibration click clearly. Move closer or raise volume.");
    }

    const intervalMs = Number((getCalibrationState?.() || initialCal).interval_ms) || 1000;
    const refractoryMs = Math.min(50, Math.max(10, intervalMs * 0.25));
    const aboveNoiseDesc = windows
      .filter((w) => w.rms >= minSignal)
      .sort((a, b) => b.rms - a.rms);

    // Coalesce adjacent windows belonging to the same acoustic event (e.g. a >=6 ms clap)
    // into 1 peak event via refractory NMS before ranking or phase clustering.
    const events = [];
    for (const w of aboveNoiseDesc) {
      if (!events.some((ev) => Math.abs(w.timeMs - ev.timeMs) <= refractoryMs)) {
        events.push(w);
      }
    }

    if (!events.length) {
      throw new Error("Could not hear calibration click clearly. Move closer or raise volume.");
    }

    // Use 3rd-loudest distinct event when >=3 events exist so a single loud clap
    // or accented beat does not raise the threshold and discard normal clicks.
    const refPeakRms =
      events.length >= 3
        ? events[Math.min(2, events.length - 1)].rms
        : events[0].rms;
    const threshold = Math.max(minSignal, refPeakRms * 0.45);

    const candidates = events.filter((e) => e.rms >= threshold);
    if (!candidates.length) {
      throw new Error("Could not hear calibration click clearly. Move closer or raise volume.");
    }

    const circDiff = (a, b) =>
      ((((a - b + intervalMs / 2) % intervalMs) + intervalMs) % intervalMs) - intervalMs / 2;

    // Cluster candidates by circular phase within ±15 ms and select consensus cluster
    // (largest hit count wins, total RMS breaks ties) so single outliers cannot dominate.
    let bestCluster = candidates;
    let bestCount = -1;
    let bestRmsSum = -1;
    for (const seed of candidates) {
      const cluster = candidates.filter(
        (c) => Math.abs(circDiff(c.signedMs, seed.signedMs)) <= 15
      );
      const rmsSum = cluster.reduce((acc, c) => acc + c.rms, 0);
      if (
        cluster.length > bestCount ||
        (cluster.length === bestCount && rmsSum > bestRmsSum)
      ) {
        bestCount = cluster.length;
        bestRmsSum = rmsSum;
        bestCluster = cluster;
      }
    }

    if (!bestCluster.length) {
      throw new Error("Could not hear calibration click clearly. Move closer or raise volume.");
    }

    const anchorPhase = bestCluster[0].signedMs;
    const diffs = bestCluster
      .map((s) => circDiff(s.signedMs, anchorPhase))
      .sort((a, b) => a - b);
    const rawLagMs = circDiff(anchorPhase + diffs[Math.floor(diffs.length / 2)], 0);
    const measuredLagMs = rawLagMs - inputLatencyMs;

    const suggestedOffsetMs = Math.max(-500, Math.min(500, Math.round(-measuredLagMs)));
    const distanceMeters = Number(Math.max(0, Math.abs(measuredLagMs) * 0.343).toFixed(2));

    return {
      measuredLagMs: Math.round(measuredLagMs * 10) / 10,
      suggestedOffsetMs,
      distanceMeters,
      rawLagMs: Math.round(rawLagMs * 10) / 10,
      inputLatencyMs: Math.round(inputLatencyMs * 10) / 10,
      hitCount: bestCluster.length,
      intervalMs,
      captureMode,
    };
  }

  async measureOffsetFromPulse(
    calibrationState,
    durationMs = 10500,
    onProgress = null,
    options = {}
  ) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone access is not supported in this browser.");
    }
    if (!calibrationState?.active) {
      throw new Error("Turn on Calibrate Pulse first so speakers are clicking.");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const ownsCtx = !this.audioCtx;
    const listenCtx = this.audioCtx || new AudioCtx();
    if (listenCtx.state === "suspended") {
      await listenCtx.resume();
    }

    try {
      const inputLatencyMs = this._getInputLatencyMs(stream, options);
      const getCal =
        typeof options.getCalibrationState === "function"
          ? options.getCalibrationState
          : () => calibrationState;
      return await this._captureAndAnalyzePass({
        stream,
        listenCtx,
        getCalibrationState: getCal,
        durationMs,
        onProgress,
        inputLatencyMs,
      });
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      if (ownsCtx && typeof listenCtx.close === "function") {
        await listenCtx.close().catch(() => {});
      }
    }
  }

  async measureDifferentialOffset({
    getCalibrationState,
    durationPerPassMs = 4500,
    onPhaseChange = null,
    onProgress = null,
    switchTargetFn,
    baseOffsetMs = 0,
  } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone access is not supported in this browser.");
    }
    if (typeof switchTargetFn !== "function") {
      throw new Error("switchTargetFn is required for differential calibration.");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const ownsCtx = !this.audioCtx;
    const listenCtx = this.audioCtx || new AudioCtx();
    if (listenCtx.state === "suspended") {
      await listenCtx.resume();
    }

    try {
      onPhaseChange?.("ref");
      const refCalState = (await switchTargetFn("ref")) || getCalibrationState?.();
      const pass1 = await this._captureAndAnalyzePass({
        stream,
        listenCtx,
        getCalibrationState: () => refCalState || getCalibrationState?.(),
        durationMs: durationPerPassMs,
        onProgress:
          typeof onProgress === "function" ? (sec) => onProgress(sec, "ref") : null,
        inputLatencyMs: 0,
      });

      onPhaseChange?.("target");
      const targetCalState = (await switchTargetFn("target")) || getCalibrationState?.();
      const pass2 = await this._captureAndAnalyzePass({
        stream,
        listenCtx,
        getCalibrationState: () => targetCalState || getCalibrationState?.(),
        durationMs: durationPerPassMs,
        onProgress:
          typeof onProgress === "function" ? (sec) => onProgress(sec, "target") : null,
        inputLatencyMs: 0,
      });

      const refLagMs = pass1.rawLagMs;
      const targetLagMs = pass2.rawLagMs;
      const intervalMs =
        Number(targetCalState?.interval_ms) ||
        Number(refCalState?.interval_ms) ||
        pass2.intervalMs ||
        pass1.intervalMs ||
        1000;
      const rawDelta = targetLagMs - refLagMs;
      const wrappedDelta =
        ((((rawDelta + intervalMs / 2) % intervalMs) + intervalMs) % intervalMs) -
        intervalMs / 2;
      const deltaLagMs = Math.round(wrappedDelta * 10) / 10;
      const suggestedOffsetMs = Math.max(
        -500,
        Math.min(500, Math.round((Number(baseOffsetMs) || 0) - deltaLagMs))
      );
      const distanceMeters = Number(Math.max(0, Math.abs(deltaLagMs) * 0.343).toFixed(2));
      const minHits = Math.min(pass1.hitCount, pass2.hitCount);
      const confidence = minHits >= 3 ? "high" : minHits >= 2 ? "medium" : "low";

      return {
        measuredLagMs: deltaLagMs,
        deltaLagMs,
        refLagMs,
        targetLagMs,
        suggestedOffsetMs,
        distanceMeters,
        confidence,
      };
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      if (ownsCtx && typeof listenCtx.close === "function") {
        await listenCtx.close().catch(() => {});
      }
    }
  }
}
