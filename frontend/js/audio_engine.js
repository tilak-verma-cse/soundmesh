import { apiUrl } from "./env.js";
import { AcousticCalibrator } from "./acoustic_cal.js";

export const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0],
  party_bass: [7, 3, -1, 2, 4],
  hostel_boost: [5, 3, 2, 4, 3],
  vocal: [-2, 1, 4, 3, 1],
  late_night: [-4, 0, 1, -1, -3],
};

const EQ_BAND_CONFIG = [
  { type: "lowshelf", freq: 60 },
  { type: "peaking", freq: 230 },
  { type: "peaking", freq: 910 },
  { type: "peaking", freq: 3600 },
  { type: "highshelf", freq: 14000 },
];

/**
 * Precision Web Audio Multi-Speaker Sync Engine v2.
 * Includes:
 * - Instant mobile/Safari unlock + WakeLock + full MediaSession controls
 * - Channel role routing (stereo, left, right, mono, subwoofer)
 * - 2D Spatial StereoPanner + distance attenuation
 * - 5-Band EQ + soft DynamicsCompressor limiter
 * - Gapless next-track pre-decode cache + continuous drift PLL
 * - Calibration metronome + Acoustic Chirp emitter + bass energy for Party Lightshow
 */
export class SyncAudioEngine {
  constructor(clockSync, { onReady, onTelemetry, onIdentifyVisual, onMediaAction } = {}) {
    this.clockSync = clockSync;
    this.onReady = onReady;
    this.onTelemetry = onTelemetry;
    this.onIdentifyVisual = onIdentifyVisual;
    this.onMediaAction = onMediaAction;

    this.audioCtx = null;
    this.calibrator = null;
    this.unlocked = false;

    // Speaker & room state
    this.speakerId = null;
    this.role = "stereo";
    this.speakerVolume = 1.0;
    this.speakerMuted = false;
    this.masterVolume = 1.0;
    this.masterMuted = false;
    this.offsetMs = 0.0;

    // Spatial & EQ state
    this.posX = 0.0;
    this.posY = 0.0;
    this.spatialEnabled = false;
    this.eqPreset = "flat";
    this.eqBands = [0, 0, 0, 0, 0];

    // DSP graph nodes
    this.splitter = null;
    this.gainLL = null;
    this.gainLR = null;
    this.gainRL = null;
    this.gainRR = null;
    this.subLowpass = null;
    this.subShelf = null;
    this.dryBus = null;
    this.subBus = null;
    this.merger = null;
    this.eqNodes = [];
    this.panner = null;
    this.compressor = null;
    this.boostGain = null;
    this.outputGain = null;
    this.analyser = null;

    // Decoded audio & gapless pre-decode
    this.currentBuffer = null;
    this.currentVideoId = null;
    this._predecodedVideoId = null;
    this._predecodedBuffer = null;
    this._prefetchAbort = null;

    this._fetchAbort = null;
    this._activeSource = null;
    this._activeSourceGain = null;
    this._activeRate = 1.0;
    this._prevRate = 1.0;
    this._rateStartCtxTime = 0;
    this._rateTau = 0;
    this._integratedBufferPos = 0;

    // Single-schedule & decode deduplication
    this._applySeq = 0;
    this._pendingForceResync = false;
    this._loadingVideoId = null;
    this._loadingPromise = null;
    this._scheduledGeneration = -1;

    // Streaming audio mode
    this._audioEl = null;
    this._mediaSource = null;
    this._streamingReadyUrl = null;
    this._streamStartTimer = null;
    this._streamReadyCleanup = null;
    this._streamLastSeekPerfMs = 0;

    // Direct YouTube IFrame Fallback Sync Engine (used when cloud servers are yt-dlp throttled)
    this._ytPlayer = null;
    this._ytReady = false;
    this._ytLoadedVideoId = null;
    this._ytApiPromise = null;
    this._ytPlayerPromise = null;
    this._ytStartTimer = null;
    this._ytLastSeekPerfMs = 0;
    this._ytSeekLeadSec = 0.08;
    this._ytPendingSeek = null;
    this._ytPendingReady = null;
    this._ytReadyTimer = null;
    this._ytScheduledGeneration = -1;
    this._ytActive = false;

    // Playback state mirror
    this.playbackState = null;
    this.syncStatus = "needs_unlock";
    this.lastDriftMs = 0;
    this._driftTimer = null;
    this._lastTelemetryPerfMs = 0;
    this._lastTelemetryStatus = null;

    // Calibration metronome
    this.calibrationState = {
      active: false,
      anchor_server_ms: 0,
      interval_ms: 1000,
      target_speaker_id: null,
    };
    this._calTimer = null;
    this._calNextIndex = -1;

    this._wakeLock = null;
    this._vizBins = new Uint8Array(64);
    this._unsubClockSync =
      this.clockSync?.addSyncListener?.((info) => this.onClockSyncUpdate(info)) || null;
  }

  // ------------------------------------------------------------------
  // Unlock & Audio Graph Initialization (MUST be synchronous on tap!)
  // ------------------------------------------------------------------

  unlock() {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!this.audioCtx) {
      this.audioCtx = new AudioCtx({ latencyHint: "playback" });
      this.calibrator = new AcousticCalibrator(this.audioCtx, this.clockSync);
      this._buildGraph();
    }

    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }

    try {
      const silent = this.audioCtx.createBuffer(1, 1, this.audioCtx.sampleRate);
      const src = this.audioCtx.createBufferSource();
      src.buffer = silent;
      src.connect(this.outputGain);
      src.start(0);
    } catch {
      // Ignore
    }

    this.unlocked = true;
    this.syncStatus = "idle";
    this._requestWakeLock();
    this._registerMediaSessionHandlers();
    this._startLoops();
    void this._ensureYtPlayer();

    if (this.playbackState) {
      this.applyPlaybackState(this.playbackState, true);
    }
    return true;
  }

  _buildGraph() {
    const ctx = this.audioCtx;

    this.splitter = ctx.createChannelSplitter(2);
    this.gainLL = ctx.createGain();
    this.gainLR = ctx.createGain();
    this.gainRL = ctx.createGain();
    this.gainRR = ctx.createGain();
    this.merger = ctx.createChannelMerger(2);

    this.dryBus = ctx.createGain();
    this.subBus = ctx.createGain();

    this.subLowpass = ctx.createBiquadFilter();
    this.subLowpass.type = "lowpass";
    this.subLowpass.frequency.value = 180;
    this.subLowpass.Q.value = 0.707;

    this.subShelf = ctx.createBiquadFilter();
    this.subShelf.type = "lowshelf";
    this.subShelf.frequency.value = 80;
    this.subShelf.gain.value = 6.0;

    // 5-band equalizer chain
    this.eqNodes = EQ_BAND_CONFIG.map((cfg) => {
      const f = ctx.createBiquadFilter();
      f.type = cfg.type;
      f.frequency.value = cfg.freq;
      if (cfg.type === "peaking") f.Q.value = 1.1;
      f.gain.value = 0;
      return f;
    });

    this.panner = ctx.createStereoPanner();
    this.panner.pan.value = 0;

    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -14;
    this.compressor.knee.value = 16;
    this.compressor.ratio.value = 3.5;
    this.compressor.attack.value = 0.004;
    this.compressor.release.value = 0.16;

    this.boostGain = ctx.createGain();
    this.boostGain.gain.value = 1.0;

    this.outputGain = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 128;
    this.analyser.smoothingTimeConstant = 0.76;

    // Channel routing
    this.splitter.connect(this.gainLL, 0);
    this.splitter.connect(this.gainLR, 0);
    this.splitter.connect(this.gainRL, 1);
    this.splitter.connect(this.gainRR, 1);

    this.gainLL.connect(this.merger, 0, 0);
    this.gainRL.connect(this.merger, 0, 0);
    this.gainLR.connect(this.merger, 0, 1);
    this.gainRR.connect(this.merger, 0, 1);

    this.merger.connect(this.dryBus);
    this.merger.connect(this.subLowpass);
    this.subLowpass.connect(this.subShelf);
    this.subShelf.connect(this.subBus);

    // Connect dry + sub into EQ -> Panner -> Limiter -> Boost -> Output -> Analyser -> Destination
    this.dryBus.connect(this.eqNodes[0]);
    this.subBus.connect(this.eqNodes[0]);
    for (let i = 0; i < this.eqNodes.length - 1; i++) {
      this.eqNodes[i].connect(this.eqNodes[i + 1]);
    }
    this.eqNodes[this.eqNodes.length - 1].connect(this.panner);
    this.panner.connect(this.compressor);
    this.compressor.connect(this.boostGain);
    this.boostGain.connect(this.outputGain);
    this.outputGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);

    this._applyRoleRouting(true);
    this._applyEq(true);
    this._applySpatial(true);
    this._applyGain(true);
  }

  _startLoops() {
    if (this._driftTimer === null) {
      this._driftTimer = setInterval(() => this._runDriftCheck(), 1000);
    }
    if (this._calTimer === null) {
      this._calTimer = setInterval(() => this._scheduleCalibrationClicks(), 50);
    }
  }

  async _requestWakeLock() {
    try {
      if ("wakeLock" in navigator && !this._wakeLock) {
        this._wakeLock = await navigator.wakeLock.request("screen");
        this._wakeLock.addEventListener("release", () => {
          this._wakeLock = null;
        });
      }
    } catch {
      // Ignore unsupported WakeLock
    }
  }

  reacquireWakeLockIfNeeded() {
    if (this.unlocked && document.visibilityState === "visible") {
      this._requestWakeLock();
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
      }
    }
  }

  // ------------------------------------------------------------------
  // Settings: Role, Spatial 2D, 5-Band EQ, Volume, Offset
  // ------------------------------------------------------------------

  setRole(role) {
    if (!["stereo", "left", "right", "mono", "subwoofer"].includes(role)) return;
    this.role = role;
    this._applyRoleRouting(false);
  }

  _applyRoleRouting(immediate = false) {
    if (!this.audioCtx) return;
    const now = this.audioCtx.currentTime;
    const tc = immediate ? 0.001 : 0.02;

    let ll = 1, lr = 0, rl = 0, rr = 1, dry = 1, sub = 0;
    switch (this.role) {
      case "left":
        ll = 1; lr = 1; rl = 0; rr = 0;
        break;
      case "right":
        ll = 0; lr = 0; rl = 1; rr = 1;
        break;
      case "mono":
        ll = 0.5; lr = 0.5; rl = 0.5; rr = 0.5;
        break;
      case "subwoofer":
        ll = 0.5; lr = 0.5; rl = 0.5; rr = 0.5;
        dry = 0;
        sub = 1;
        break;
      default:
        break;
    }

    const set = (node, val) => {
      node.gain.cancelScheduledValues(now);
      if (immediate) node.gain.setValueAtTime(val, now);
      else node.gain.setTargetAtTime(val, now, tc);
    };

    set(this.gainLL, ll);
    set(this.gainLR, lr);
    set(this.gainRL, rl);
    set(this.gainRR, rr);
    set(this.dryBus, dry);
    set(this.subBus, sub);
  }

  setSpatial({ pos_x, pos_y, spatial_enabled }) {
    if (pos_x !== undefined) this.posX = Math.max(-1, Math.min(1, Number(pos_x) || 0));
    if (pos_y !== undefined) this.posY = Math.max(-1, Math.min(1, Number(pos_y) || 0));
    if (spatial_enabled !== undefined) this.spatialEnabled = Boolean(spatial_enabled);
    this._applySpatial(false);
    this._applyGain(false);
  }

  _applySpatial(immediate = false) {
    if (!this.audioCtx || !this.panner) return;
    const now = this.audioCtx.currentTime;
    const pan = this.spatialEnabled ? this.posX : 0.0;
    this.panner.pan.cancelScheduledValues(now);
    if (immediate) this.panner.pan.setValueAtTime(pan, now);
    else this.panner.pan.setTargetAtTime(pan, now, 0.03);
  }

  setEq({ eq_preset, eq_bands }) {
    if (eq_preset && EQ_PRESETS[eq_preset]) {
      this.eqPreset = eq_preset;
      if (!eq_bands) {
        this.eqBands = [...EQ_PRESETS[eq_preset]];
      }
    }
    if (Array.isArray(eq_bands) && eq_bands.length === 5) {
      this.eqBands = eq_bands.map((v) => Math.max(-12, Math.min(12, Number(v) || 0)));
    }
    this._applyEq(false);
  }

  _applyEq(immediate = false) {
    if (!this.audioCtx || this.eqNodes.length !== 5) return;
    const now = this.audioCtx.currentTime;
    this.eqNodes.forEach((node, idx) => {
      const target = this.eqBands[idx] || 0;
      node.gain.cancelScheduledValues(now);
      if (immediate) node.gain.setValueAtTime(target, now);
      else node.gain.setTargetAtTime(target, now, 0.025);
    });

    const boost = this.eqPreset === "hostel_boost" ? 1.32 : this.eqPreset === "party_bass" ? 1.15 : 1.0;
    this.boostGain.gain.cancelScheduledValues(now);
    if (immediate) this.boostGain.gain.setValueAtTime(boost, now);
    else this.boostGain.gain.setTargetAtTime(boost, now, 0.03);
  }

  setVolumes({ speakerVolume, speakerMuted, masterVolume, masterMuted }) {
    if (speakerVolume !== undefined) this.speakerVolume = Math.max(0, Math.min(1, Number(speakerVolume)));
    if (speakerMuted !== undefined) this.speakerMuted = Boolean(speakerMuted);
    if (masterVolume !== undefined) this.masterVolume = Math.max(0, Math.min(1, Number(masterVolume)));
    if (masterMuted !== undefined) this.masterMuted = Boolean(masterMuted);
    this._applyGain(false);
  }

  _applyGain(immediate = false) {
    if (!this.audioCtx || !this.outputGain) return;
    // Slight rear attenuation when 2D spatial map is enabled (rear speakers slightly softer)
    const spatialGain = this.spatialEnabled ? Math.max(0.65, 1.0 - Math.max(0, this.posY) * 0.25) : 1.0;
    const effective =
      this.speakerMuted || this.masterMuted
        ? 0.0
        : this.speakerVolume * this.masterVolume * spatialGain;
    const now = this.audioCtx.currentTime;
    this.outputGain.gain.cancelScheduledValues(now);
    if (immediate) this.outputGain.gain.setValueAtTime(effective, now);
    else this.outputGain.gain.setTargetAtTime(effective, now, 0.02);
    this._applyYtVolume(effective);
  }

  _applyYtVolume(effective = null) {
    if (!this._ytReady || !this._ytPlayer) return;
    const spatialGain = this.spatialEnabled ? Math.max(0.65, 1.0 - Math.max(0, this.posY) * 0.25) : 1.0;
    const gain =
      effective !== null
        ? effective
        : this.speakerMuted || this.masterMuted
          ? 0.0
          : this.speakerVolume * this.masterVolume * spatialGain;
    try {
      if (gain <= 0.001) {
        this._ytPlayer.mute?.();
      } else {
        this._ytPlayer.unMute?.();
        this._ytPlayer.setVolume?.(Math.round(Math.min(1, gain) * 100));
      }
    } catch {
      // Ignore YT volume errors before load
    }
  }

  setSpeakerId(speakerId) {
    this.speakerId = speakerId ? String(speakerId) : null;
  }

  setOffsetMs(ms) {
    const clamped = Math.max(-500, Math.min(500, Number(ms) || 0));
    const delta = Math.abs(clamped - this.offsetMs);
    this.offsetMs = clamped;
    if (this.unlocked && this.playbackState && this.playbackState.status === "playing") {
      if (this.playbackState.use_yt_iframe) {
        if (delta >= 25) void this._applyYtPlayback(this.playbackState, true, null);
        else this._runDriftCheck();
      } else {
        if (delta >= 25) this._reschedulePlaying(true);
        else this._runDriftCheck();
      }
    }
  }

  _getHwLatencySec() {
    if (!this.audioCtx) return 0;
    const out = this.audioCtx.outputLatency;
    if (typeof out === "number" && out > 0 && out < 1.0) return out;
    const base = this.audioCtx.baseLatency;
    if (typeof base === "number" && base > 0 && base < 0.5) return base;
    return 0;
  }

  _getValidOutputTimestamp() {
    if (!this.audioCtx || typeof this.audioCtx.getOutputTimestamp !== "function") {
      return null;
    }
    try {
      const ts = this.audioCtx.getOutputTimestamp();
      if (
        ts &&
        Number.isFinite(ts.contextTime) &&
        Number.isFinite(ts.performanceTime) &&
        ts.contextTime > 0 &&
        ts.performanceTime > 0 &&
        Math.abs(performance.now() - ts.performanceTime) < 5000
      ) {
        return { contextTime: ts.contextTime, performanceTime: ts.performanceTime };
      }
    } catch {
      // Ignore uninitialized / unsupported errors
    }
    return null;
  }

  _outputPerfMsToCtxTime(targetPerfMs) {
    const ts = this._getValidOutputTimestamp();
    if (ts) {
      return ts.contextTime + (targetPerfMs - ts.performanceTime) / 1000.0;
    }
    return (
      this.audioCtx.currentTime +
      (targetPerfMs - this._getHwLatencySec() * 1000.0 - performance.now()) / 1000.0
    );
  }

  _ctxTimeToOutputPerfMs(ctxTime) {
    const ts = this._getValidOutputTimestamp();
    if (ts) {
      return ts.performanceTime + (ctxTime - ts.contextTime) * 1000.0;
    }
    return (
      performance.now() +
      this._getHwLatencySec() * 1000.0 +
      (ctxTime - this.audioCtx.currentTime) * 1000.0
    );
  }

  onClockSyncUpdate(info) {
    if (!info || !this.clockSync?.isSynced()) return;

    const pb = this.playbackState;
    const deltaAbs = Math.abs(Number(info.offsetDeltaMs) || 0);
    const sampleCount = Number(info.sampleCount) || 0;

    if (this.unlocked && pb && pb.status === "playing" && pb.audio_ready) {
      if (pb.use_yt_iframe) {
        const notStarted = this._ytScheduledGeneration !== pb.generation;
        if (notStarted || deltaAbs >= 120) {
          void this._applyYtPlayback(pb, true, null);
        } else if (info.justSynced || deltaAbs >= 5 || (sampleCount <= 6 && deltaAbs >= 2)) {
          this._runDriftCheck();
        }
      } else if (pb.use_streaming) {
        const notStarted =
          this._scheduledGeneration !== pb.generation ||
          (Boolean(this._audioEl?.paused) && this._streamStartTimer === null);
        if (notStarted || deltaAbs >= 120) {
          this._reschedulePlaying(true);
        } else if (info.justSynced || deltaAbs >= 5 || (sampleCount <= 6 && deltaAbs >= 2)) {
          this._runDriftCheck();
        }
      } else {
        const notStarted = !this._activeSource;
        if (notStarted || deltaAbs >= 120) {
          this._reschedulePlaying(true);
        } else if (info.justSynced || deltaAbs >= 5 || (sampleCount <= 6 && deltaAbs >= 2)) {
          this._runDriftCheck();
        }
      }
    }

    if (this.calibrationState?.active && (info.justSynced || deltaAbs >= 5)) {
      this._calNextIndex = -1;
      this._scheduleCalibrationClicks();
    }
  }

  releaseBuffers() {
    if (this._fetchAbort) {
      this._fetchAbort.abort();
      this._fetchAbort = null;
    }
    if (this._prefetchAbort) {
      this._prefetchAbort.abort();
      this._prefetchAbort = null;
    }
    this._loadingVideoId = null;
    this._loadingPromise = null;
    this.currentBuffer = null;
    this.currentVideoId = null;
    this._predecodedBuffer = null;
    this._predecodedVideoId = null;
    this._streamingReadyUrl = null;
  }

  stopAll() {
    this._applySeq += 1;
    this._pendingForceResync = false;
    this._stopPlaybackNodes();
    this._pauseYt();
    if (this._driftTimer !== null) {
      clearInterval(this._driftTimer);
      this._driftTimer = null;
    }
    if (this._calTimer !== null) {
      clearInterval(this._calTimer);
      this._calTimer = null;
    }
    this.releaseBuffers();
    this.calibrationState = {
      active: false,
      anchor_server_ms: 0,
      interval_ms: 1000,
      target_speaker_id: null,
    };
    this._calNextIndex = -1;
    this.playbackState = null;
    this.syncStatus = this.unlocked ? "idle" : "needs_unlock";
    this.lastDriftMs = 0;
  }

  // ------------------------------------------------------------------
  // Gapless Pre-Decode & Playback Synchronization
  // ------------------------------------------------------------------

  async prefetchNext(videoId) {
    if (!this.unlocked || !this.audioCtx || !videoId) return;
    if (this.currentVideoId === videoId || this._predecodedVideoId === videoId) return;

    if (this._prefetchAbort) {
      this._prefetchAbort.abort();
      this._prefetchAbort = null;
    }
    const ctrl = new AbortController();
    this._prefetchAbort = ctrl;
    try {
      const resp = await fetch(apiUrl(`/api/audio/${encodeURIComponent(videoId)}`), {
        signal: ctrl.signal,
      });
      if (!resp.ok) return;
      const arr = await resp.arrayBuffer();
      if (ctrl.signal.aborted) return;
      const decoded = await this.audioCtx.decodeAudioData(arr);
      if (ctrl.signal.aborted) return;
      this._predecodedVideoId = videoId;
      this._predecodedBuffer = decoded;
    } catch {
      // Best-effort prefetch
    } finally {
      if (this._prefetchAbort === ctrl) this._prefetchAbort = null;
    }
  }

  async applyPlaybackState(pb, forceResync = false) {
    const seq = ++this._applySeq;
    this._pendingForceResync = this._pendingForceResync || Boolean(forceResync);
    const prev = this.playbackState;
    this.playbackState = pb ? { ...pb } : null;

    if (!pb || pb.status === "stopped" || !pb.track) {
      this._pendingForceResync = false;
      this._abortDecodedFetch();
      this._stopPlaybackNodes();
      this._pauseYt();
      this.syncStatus = this.unlocked ? "idle" : "needs_unlock";
      this._emitTelemetry(0, true);
      return;
    }

    this._updateMediaSession(pb);

    if (!this.unlocked) {
      this.syncStatus = "needs_unlock";
      return;
    }

    this._startLoops();

    if (this.audioCtx && this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }

    if (pb.audio_ready && pb.use_yt_iframe) {
      this._abortDecodedFetch();
      this.currentBuffer = null;
      this.currentVideoId = null;
      await this._applyYtPlayback(pb, this._pendingForceResync, prev, seq);
      return;
    }

    this._pauseYt();

    if (pb.audio_ready && pb.audio_url) {
      if (pb.use_streaming) {
        this._abortDecodedFetch();
        this._stopActiveDecodedSource();
        this.currentBuffer = null;
        this.currentVideoId = null;
        const fullStreamUrl = apiUrl(pb.audio_url);
        if (pb.status === "loading" || this._streamingReadyUrl !== fullStreamUrl) {
          await this._prepareStreamingAudio(pb);
        }
      } else {
        if (this._loadingVideoId && this._loadingVideoId !== pb.track.video_id) {
          this._abortDecodedFetch();
        }
        if (this.currentVideoId !== pb.track.video_id || !this.currentBuffer) {
          // Check gapless pre-decoded buffer first!
          if (this._predecodedVideoId === pb.track.video_id && this._predecodedBuffer) {
            this.currentBuffer = this._predecodedBuffer;
            this.currentVideoId = pb.track.video_id;
            this._predecodedBuffer = null;
            this._predecodedVideoId = null;
            if (typeof this.onReady === "function") {
              this.onReady(pb.generation, this.currentBuffer.duration);
            }
          } else if (this._loadingVideoId === pb.track.video_id && this._loadingPromise) {
            await this._loadingPromise;
          } else {
            await this._loadDecodedAudio(pb.track.video_id, pb.audio_url, pb.generation);
          }
        } else if (pb.status === "loading" && typeof this.onReady === "function") {
          this.onReady(pb.generation, this.currentBuffer?.duration || 0);
        }
      }
    } else if (pb.status === "loading") {
      this._abortDecodedFetch();
      this._stopPlaybackNodes();
      this.syncStatus = "buffering";
      this._emitTelemetry(0, true);
      return;
    }

    if (seq !== this._applySeq) return;

    const latest = this.playbackState;
    if (!latest || !latest.track || latest.status === "stopped") return;

    if (latest.status === "paused") {
      this._pendingForceResync = false;
      this._stopPlaybackNodes();
      this.syncStatus = "idle";
      this._emitTelemetry(0, true);
      return;
    }

    if (latest.status === "playing" && latest.audio_ready) {
      if (
        !latest.use_streaming &&
        !latest.use_yt_iframe &&
        latest.track.video_id !== this.currentVideoId
      ) {
        return;
      }

      const resync = this._pendingForceResync;
      this._pendingForceResync = false;

      if (latest.use_streaming) {
        if (
          resync ||
          this._scheduledGeneration !== latest.generation ||
          (Boolean(this._audioEl?.paused) && this._streamStartTimer === null)
        ) {
          this._reschedulePlaying(resync);
        }
      } else if (!latest.use_yt_iframe) {
        if (resync || !this._activeSource || this._scheduledGeneration !== latest.generation) {
          this._reschedulePlaying(resync);
        }
      }
    }
  }

  _abortDecodedFetch() {
    if (this._fetchAbort) {
      this._fetchAbort.abort();
      this._fetchAbort = null;
    }
    this._loadingVideoId = null;
    this._loadingPromise = null;
  }

  async _loadDecodedAudio(videoId, audioUrl, generation) {
    if (this._fetchAbort) {
      this._fetchAbort.abort();
      this._fetchAbort = null;
    }
    this._stopPlaybackNodes();

    const controller = new AbortController();
    this._fetchAbort = controller;
    this._loadingVideoId = videoId;
    this.syncStatus = "buffering";
    this._emitTelemetry(0, true);

    const isStaleLoad = () =>
      controller.signal.aborted ||
      Boolean(this.playbackState?.use_yt_iframe) ||
      Boolean(this.playbackState?.use_streaming) ||
      this.playbackState?.status === "stopped" ||
      this.playbackState?.track?.video_id !== videoId;

    let settled = false;
    let loadPromise = null;
    loadPromise = (async () => {
      try {
        const resp = await fetch(apiUrl(audioUrl), { signal: controller.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const arrBuf = await resp.arrayBuffer();
        if (isStaleLoad()) return;

        this.currentBuffer = null;
        this.currentVideoId = null;

        const decoded = await this.audioCtx.decodeAudioData(arrBuf);
        if (isStaleLoad()) return;

        this.currentBuffer = decoded;
        this.currentVideoId = videoId;

        if (typeof this.onReady === "function") {
          this.onReady(generation, decoded.duration);
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
        console.error("Audio decode failed:", err);
        this.syncStatus = "buffering";
        this._emitTelemetry(0, true);
      } finally {
        settled = true;
        if (this._fetchAbort === controller) {
          this._fetchAbort = null;
        }
        if (this._loadingPromise === loadPromise) {
          this._loadingPromise = null;
          this._loadingVideoId = null;
        }
      }
    })();

    if (settled) {
      if (this._fetchAbort === controller) {
        this._fetchAbort = null;
      }
      if (this._loadingVideoId === videoId) {
        this._loadingVideoId = null;
      }
      this._loadingPromise = null;
    } else {
      this._loadingPromise = loadPromise;
    }
    await loadPromise;
  }

  async _prepareStreamingAudio(pb) {
    if (!this._audioEl) {
      this._audioEl = document.createElement("audio");
      this._audioEl.crossOrigin = "anonymous";
      this._audioEl.preload = "auto";
      this._mediaSource = this.audioCtx.createMediaElementSource(this._audioEl);
      this._mediaSource.connect(this.splitter);
    }

    const fullUrl = apiUrl(pb.audio_url);
    if (this._streamingReadyUrl === fullUrl) {
      if (pb.status !== "loading") {
        return;
      }
      if (this._audioEl.readyState >= 2) {
        if (typeof this.onReady === "function") {
          this.onReady(pb.generation);
        }
        return;
      }
    }

    if (this._streamReadyCleanup) {
      this._streamReadyCleanup();
      this._streamReadyCleanup = null;
    }

    if (this._streamingReadyUrl !== fullUrl) {
      this._streamingReadyUrl = fullUrl;
      this._audioEl.src = fullUrl;
      this._audioEl.load();
    }

    if (this._audioEl.readyState >= 3) {
      if (typeof this.onReady === "function") {
        this.onReady(pb.generation);
      }
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this._audioEl?.removeEventListener?.("canplay", onCanPlay);
        this._audioEl?.removeEventListener?.("loadeddata", onLoadedData);
        this._audioEl?.removeEventListener?.("error", onError);
        if (this._streamReadyCleanup === cancel) {
          this._streamReadyCleanup = null;
        }
      };

      const finish = (fireReady) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (
          fireReady &&
          this.playbackState?.generation === pb.generation &&
          typeof this.onReady === "function"
        ) {
          this.onReady(pb.generation);
        }
        resolve();
      };

      const cancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onCanPlay = () => finish(true);
      const onLoadedData = () => {
        if (this._audioEl && this._audioEl.readyState >= 2) {
          finish(true);
        }
      };
      const onError = () => {
        if (this._streamingReadyUrl === fullUrl) {
          this._streamingReadyUrl = null;
        }
        finish(false);
      };

      this._streamReadyCleanup = cancel;
      this._audioEl.addEventListener?.("canplay", onCanPlay, { once: true });
      this._audioEl.addEventListener?.("loadeddata", onLoadedData);
      this._audioEl.addEventListener?.("error", onError, { once: true });
      timer = setTimeout(() => finish(true), 4500);
    });
  }

  _stopActiveDecodedSource() {
    if (this._activeSource) {
      const oldSrc = this._activeSource;
      const oldGain = this._activeSourceGain;
      this._activeSource = null;
      this._activeSourceGain = null;
      try {
        if (oldGain && this.audioCtx) {
          const now = this.audioCtx.currentTime;
          oldGain.gain.cancelScheduledValues?.(now);
          oldGain.gain.setValueAtTime?.(oldGain.gain.value, now);
          oldGain.gain.linearRampToValueAtTime?.(0, now + 0.018);
          oldSrc.stop?.(now + 0.022);
        } else {
          oldSrc.stop?.();
        }
      } catch {
        // Ignore
      }
    }
  }

  _stopPlaybackNodes() {
    this._scheduledGeneration = -1;
    if (this._streamStartTimer !== null) {
      clearTimeout(this._streamStartTimer);
      this._streamStartTimer = null;
    }
    if (this._streamReadyCleanup) {
      this._streamReadyCleanup();
      this._streamReadyCleanup = null;
    }
    this._stopActiveDecodedSource();
    if (this._audioEl && !this._audioEl.paused) {
      this._audioEl.pause();
    }
  }

  _reschedulePlaying(fadeIn = false) {
    const pb = this.playbackState;
    if (!pb || pb.status !== "playing" || !this.unlocked || !this.audioCtx) return;

    if (!this.clockSync?.isSynced()) {
      this.syncStatus = "syncing";
      this._emitTelemetry(0, true);
      return;
    }

    if (pb.use_streaming) {
      this._stopActiveDecodedSource();
      this._rescheduleStreaming(pb);
      return;
    }

    if (!this.currentBuffer || this.currentVideoId !== pb.track?.video_id) return;

    this._stopPlaybackNodes();

    const ctx = this.audioCtx;
    const targetStartPerfMs = pb.anchor_server_ms - this.clockSync.offsetMs + this.offsetMs;
    const idealWhenCtx = this._outputPerfMsToCtxTime(targetStartPerfMs);
    const nowCtx = ctx.currentTime;
    const rate = pb.playback_rate || 1.0;

    let whenCtxTime;
    let startOffsetSec;
    if (idealWhenCtx >= nowCtx) {
      whenCtxTime = idealWhenCtx;
      startOffsetSec = Math.max(0, pb.anchor_position_sec || 0);
    } else {
      const safetyLead = 0.045;
      whenCtxTime = nowCtx + safetyLead;
      startOffsetSec = Math.max(
        0,
        (pb.anchor_position_sec || 0) + (whenCtxTime - idealWhenCtx) * rate
      );
    }

    if (startOffsetSec >= this.currentBuffer.duration) {
      this.syncStatus = "idle";
      this._emitTelemetry(0, true);
      return;
    }

    const src = ctx.createBufferSource();
    src.buffer = this.currentBuffer;
    src.playbackRate.setValueAtTime(rate, nowCtx);

    const srcGain = ctx.createGain();
    if (fadeIn) {
      srcGain.gain.setValueAtTime(0, whenCtxTime);
      srcGain.gain.linearRampToValueAtTime(1, whenCtxTime + 0.02);
    } else {
      srcGain.gain.setValueAtTime(1, nowCtx);
    }

    src.onended = () => {
      if (this._activeSource === src) {
        this._activeSource = null;
        this._activeSourceGain = null;
        this._scheduledGeneration = -1;
      }
    };

    src.connect(srcGain);
    srcGain.connect(this.splitter);
    src.start(whenCtxTime, startOffsetSec);

    this._activeSource = src;
    this._activeSourceGain = srcGain;
    this._rateStartCtxTime = whenCtxTime;
    this._prevRate = rate;
    this._activeRate = rate;
    this._rateTau = 0;
    this._integratedBufferPos = startOffsetSec;
    this._scheduledGeneration = pb.generation;
    this.syncStatus = "locked";
    this.lastDriftMs = 0;
    this._emitTelemetry(0, true);
  }

  _rescheduleStreaming(pb) {
    if (!this._audioEl) return;
    if (!this.clockSync?.isSynced()) {
      this.syncStatus = "syncing";
      this._emitTelemetry(0, true);
      return;
    }

    if (this._streamStartTimer !== null) {
      clearTimeout(this._streamStartTimer);
      this._streamStartTimer = null;
    }

    const hwLatencyMs = this._getHwLatencySec() * 1000.0;
    const targetStartPerfMs =
      pb.anchor_server_ms - this.clockSync.offsetMs + this.offsetMs - hwLatencyMs;
    const delayMs = targetStartPerfMs - performance.now();
    const rate = pb.playback_rate || 1.0;

    this._scheduledGeneration = pb.generation;

    if (delayMs > 20) {
      try {
        this._audioEl.pause?.();
        this._audioEl.currentTime = Math.max(0, pb.anchor_position_sec || 0);
      } catch {
        // Ignore seek before metadata
      }
      this.syncStatus = "syncing";
      this._emitTelemetry(0, true);

      this._streamStartTimer = setTimeout(() => {
        this._streamStartTimer = null;
        const latest = this.playbackState;
        if (!latest || latest.generation !== pb.generation || latest.status !== "playing") {
          return;
        }
        const expectedPos = this.getExpectedPositionSec(true);
        try {
          this._audioEl.currentTime = Math.max(0, expectedPos);
        } catch {
          // Ignore
        }
        this._audioEl.playbackRate = latest.playback_rate || 1.0;
        this._audioEl.preservesPitch = true;
        this._audioEl.play?.().catch(() => {});
        this.syncStatus = "locked";
        this._emitTelemetry(0, true);
      }, delayMs);
    } else {
      const expectedPos =
        (pb.anchor_position_sec || 0) + Math.max(0, -delayMs / 1000.0) * rate;
      try {
        this._audioEl.currentTime = Math.max(0, expectedPos);
      } catch {
        // Ignore
      }
      this._audioEl.playbackRate = rate;
      this._audioEl.preservesPitch = true;
      this._audioEl.play?.().catch(() => {});
      this.syncStatus = "locked";
      this._emitTelemetry(0, true);
    }
  }

  // ------------------------------------------------------------------
  // Direct YouTube IFrame Player Fallback (Synced Playback Engine)
  // ------------------------------------------------------------------

  _ensureYtApi() {
    if (globalThis.YT?.Player) return Promise.resolve();
    if (this._ytApiPromise) return this._ytApiPromise;
    this._ytApiPromise = new Promise((resolve) => {
      const prevReady = globalThis.onYouTubeIframeAPIReady;
      globalThis.onYouTubeIframeAPIReady = () => {
        if (typeof prevReady === "function") {
          try {
            prevReady();
          } catch {
            // Ignore
          }
        }
        resolve();
      };
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const s = document.createElement("script");
        s.src = "https://www.youtube.com/iframe_api";
        s.async = true;
        document.head.appendChild(s);
      }
    });
    return this._ytApiPromise;
  }

  _ensureYtPlayer() {
    if (this._ytReady && this._ytPlayer) return Promise.resolve(this._ytPlayer);
    if (this._ytPlayerPromise) return this._ytPlayerPromise;
    this._ytPlayerPromise = (async () => {
      await this._ensureYtApi();
      let mount = document.getElementById("ytDirectMount");
      if (!mount) {
        mount = document.createElement("div");
        mount.id = "ytDirectMount";
        mount.style.cssText =
          "position:fixed;left:-20px;bottom:-20px;width:2px;height:2px;opacity:0.001;pointer-events:none;overflow:hidden;";
        document.body.appendChild(mount);
      }
      return await new Promise((resolve) => {
        this._ytPlayer = new globalThis.YT.Player(mount, {
          width: "2",
          height: "2",
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            playsinline: 1,
            rel: 0,
            origin: location.origin,
          },
          events: {
            onReady: () => {
              this._ytReady = true;
              this._applyYtVolume();
              resolve(this._ytPlayer);
            },
            onStateChange: (ev) => {
              const state = ev?.data;
              if (this._ytPendingReady && (state === 5 || state === 2 || state === 1)) {
                const pending = this._ytPendingReady;
                this._ytPendingReady = null;
                if (this._ytReadyTimer !== null) {
                  clearTimeout(this._ytReadyTimer);
                  this._ytReadyTimer = null;
                }
                pending.resolve(true);
              }
            },
            onError: (ev) => {
              console.warn("YouTube IFrame player error:", ev?.data);
              if (this._ytPendingReady) {
                const pending = this._ytPendingReady;
                this._ytPendingReady = null;
                if (this._ytReadyTimer !== null) {
                  clearTimeout(this._ytReadyTimer);
                  this._ytReadyTimer = null;
                }
                pending.resolve(false);
              }
              this.syncStatus = "idle";
              this._emitTelemetry(0, true);
            },
          },
        });
      });
    })();
    return this._ytPlayerPromise;
  }

  _clearYtReadyWaiter(resolveValue = false) {
    if (this._ytReadyTimer !== null) {
      clearTimeout(this._ytReadyTimer);
      this._ytReadyTimer = null;
    }
    if (this._ytPendingReady) {
      const pending = this._ytPendingReady;
      this._ytPendingReady = null;
      pending.resolve(resolveValue);
    }
  }

  _pauseYt() {
    const hadYt =
      this._ytStartTimer !== null ||
      this._ytPendingReady !== null ||
      this._ytScheduledGeneration !== -1 ||
      this._ytActive;
    if (this._ytStartTimer !== null) {
      clearTimeout(this._ytStartTimer);
      this._ytStartTimer = null;
    }
    this._clearYtReadyWaiter(false);
    this._ytPendingSeek = null;
    this._ytScheduledGeneration = -1;
    this._ytActive = false;
    if (hadYt) {
      this._scheduledGeneration = -1;
    }
    if (this._ytReady && this._ytPlayer) {
      try {
        this._ytPlayer.pauseVideo?.();
      } catch {
        // Ignore
      }
    }
  }

  async _applyYtPlayback(pb, forceResync, prev, seq = null) {
    if (seq === null) {
      seq = ++this._applySeq;
    }

    const vid = pb.track.video_id;
    if (
      pb.status === "playing" &&
      this._ytReady &&
      this._ytPlayer &&
      this._ytLoadedVideoId === vid &&
      this._ytScheduledGeneration === pb.generation &&
      !forceResync
    ) {
      this._pendingForceResync = false;
      return;
    }

    this._stopPlaybackNodes();
    this._pauseYt();

    if (!this._ytReady) {
      this.syncStatus = "buffering";
      this._emitTelemetry(0, true);
      await Promise.race([this._ensureYtPlayer(), new Promise((r) => setTimeout(r, 2000))]);
    }

    if (
      seq !== this._applySeq ||
      !this.playbackState ||
      this.playbackState.generation !== pb.generation ||
      this.playbackState.status !== pb.status
    ) {
      return;
    }

    if (!this._ytReady || !this._ytPlayer) {
      if (pb.status === "loading" && typeof this.onReady === "function") {
        this.onReady(pb.generation);
      }
      return;
    }

    this._applyYtVolume();
    const isNewTrack = this._ytLoadedVideoId !== vid;

    if (pb.status === "loading") {
      this._pendingForceResync = false;
      if (!isNewTrack && [5, 2, 1].includes(this._ytPlayer.getPlayerState?.())) {
        if (typeof this.onReady === "function") {
          this.onReady(pb.generation);
        }
        return;
      }

      const readyOk = await new Promise((resolve) => {
        this._clearYtReadyWaiter(false);
        this._ytPendingReady = { generation: pb.generation, videoId: vid, resolve };
        this._ytReadyTimer = setTimeout(() => {
          if (this._ytPendingReady?.generation === pb.generation) {
            this._ytPendingReady = null;
            this._ytReadyTimer = null;
            resolve(true);
          }
        }, 1500);

        this._ytLoadedVideoId = vid;
        this._ytActive = true;
        this._ytPlayer.cueVideoById?.({ videoId: vid, startSeconds: pb.anchor_position_sec || 0 });
      });

      if (
        !readyOk ||
        seq !== this._applySeq ||
        this.playbackState?.generation !== pb.generation ||
        this.playbackState?.status !== "loading"
      ) {
        return;
      }
      if (typeof this.onReady === "function") {
        this.onReady(pb.generation);
      }
      return;
    }

    if (pb.status === "paused") {
      this._pendingForceResync = false;
      if (isNewTrack) {
        this._ytLoadedVideoId = vid;
        this._ytActive = true;
        this._ytPlayer.cueVideoById?.({ videoId: vid, startSeconds: pb.anchor_position_sec || 0 });
      } else {
        this._ytPlayer.seekTo?.(pb.anchor_position_sec || 0, true);
        this._ytPlayer.pauseVideo?.();
      }
      this.syncStatus = "idle";
      this._emitTelemetry(0, true);
      return;
    }

    if (pb.status === "playing") {
      if (!this.clockSync?.isSynced()) {
        this.syncStatus = "syncing";
        this._emitTelemetry(0, true);
        return;
      }

      const resync = this._pendingForceResync || Boolean(forceResync);
      this._pendingForceResync = false;
      const sameGeneration = prev && prev.generation === pb.generation && prev.status === "playing";
      if (
        !isNewTrack &&
        sameGeneration &&
        this._ytScheduledGeneration === pb.generation &&
        !resync
      ) {
        return;
      }

      const hwLatencyMs = this._getHwLatencySec() * 1000.0;
      const targetStartPerfMs =
        pb.anchor_server_ms - this.clockSync.offsetMs + this.offsetMs - hwLatencyMs;
      const delayMs = targetStartPerfMs - performance.now();

      const startAt = () => {
        this._ytStartTimer = null;
        if (
          !this.playbackState ||
          this.playbackState.generation !== pb.generation ||
          this.playbackState.status !== "playing" ||
          !this.clockSync?.isSynced()
        ) {
          return;
        }
        const expected = Math.max(0, this.getExpectedPositionSec(true));
        this._ytLastSeekPerfMs = performance.now();
        this._scheduledGeneration = pb.generation;
        this._ytScheduledGeneration = pb.generation;
        this._ytActive = true;
        if (isNewTrack) {
          this._ytLoadedVideoId = vid;
          this._ytPlayer.loadVideoById?.({ videoId: vid, startSeconds: expected });
        } else {
          this._ytPlayer.seekTo?.(expected, true);
          this._ytPlayer.playVideo?.();
        }
        this._applyYtVolume();
        this.syncStatus = "locked";
        this._emitTelemetry(0, true);
      };

      if (delayMs > 40) {
        if (isNewTrack) {
          this._ytLoadedVideoId = vid;
          this._ytActive = true;
          this._ytPlayer.cueVideoById?.({ videoId: vid, startSeconds: pb.anchor_position_sec || 0 });
        }
        this._ytStartTimer = setTimeout(startAt, delayMs);
      } else {
        startAt();
      }
    }
  }

  getExpectedPositionSec(applyOffsets = true) {
    const pb = this.playbackState;
    if (!pb || !pb.track) return 0;
    if (pb.status !== "playing" || !this.clockSync?.isSynced()) {
      return Math.max(0, pb.anchor_position_sec || 0);
    }
    const rawServerNow = this.clockSync.getServerTimeMs();
    const effectiveServerNow = applyOffsets
      ? rawServerNow - this.offsetMs + this._getHwLatencySec() * 1000.0
      : rawServerNow;
    if (effectiveServerNow < pb.anchor_server_ms) {
      return Math.max(0, pb.anchor_position_sec || 0);
    }
    return Math.max(
      0,
      (pb.anchor_position_sec || 0) +
        ((effectiveServerNow - pb.anchor_server_ms) / 1000.0) * (pb.playback_rate || 1.0)
    );
  }

  _getRateAndBufferPosAt(ctxTime) {
    if (ctxTime <= this._rateStartCtxTime) {
      return { rate: this._prevRate, pos: this._integratedBufferPos };
    }
    const dt = ctxTime - this._rateStartCtxTime;
    if (this._rateTau > 0) {
      const expTerm = Math.exp(-dt / this._rateTau);
      const rate = this._activeRate + (this._prevRate - this._activeRate) * expTerm;
      const pos =
        this._integratedBufferPos +
        this._activeRate * dt +
        (this._prevRate - this._activeRate) * this._rateTau * (1 - expTerm);
      return { rate, pos };
    }
    return {
      rate: this._activeRate,
      pos: this._integratedBufferPos + dt * this._activeRate,
    };
  }

  _getActualBufferPositionSec() {
    if (!this.audioCtx || !this._activeSource) return 0;
    return this._getRateAndBufferPosAt(this.audioCtx.currentTime).pos;
  }

  _setPlaybackRateSmooth(targetRate, nowCtx, tau = 0.06) {
    if (!this._activeSource) return;
    const { rate: curRate, pos: curPos } = this._getRateAndBufferPosAt(nowCtx);
    const param = this._activeSource.playbackRate;
    param.cancelScheduledValues?.(nowCtx);
    param.setValueAtTime?.(curRate, nowCtx);
    param.setTargetAtTime?.(targetRate, nowCtx, tau);
    this._integratedBufferPos = curPos;
    this._rateStartCtxTime = nowCtx;
    this._prevRate = curRate;
    this._activeRate = targetRate;
    this._rateTau = tau;
  }

  _runDriftCheck() {
    const pb = this.playbackState;
    if (
      !this.unlocked ||
      !this.audioCtx ||
      !pb ||
      pb.status !== "playing" ||
      !pb.audio_ready ||
      !this.clockSync?.isSynced()
    ) {
      return;
    }

    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume?.().catch(() => {});
    }

    const hwLatencySec = this._getHwLatencySec();
    const effectiveServerNow =
      this.clockSync.getServerTimeMs() - this.offsetMs + hwLatencySec * 1000.0;
    const baseRate = pb.playback_rate || 1.0;

    if (pb.use_yt_iframe && this._ytReady && this._ytPlayer) {
      if (effectiveServerNow < pb.anchor_server_ms) return;
      if (this._ytStartTimer !== null) return;

      const expectedPos =
        (pb.anchor_position_sec || 0) +
        ((effectiveServerNow - pb.anchor_server_ms) / 1000.0) * baseRate;

      const state = this._ytPlayer.getPlayerState?.();
      if (state === 2 || state === 5) {
        this._ytPlayer.playVideo?.();
      }
      if (state !== 1) return;

      const nowPerf = performance.now();
      const actual = Number(this._ytPlayer.getCurrentTime?.() || 0);
      const driftMs = (expectedPos - actual) * 1000.0;
      this.lastDriftMs = driftMs;

      if (this._ytPendingSeek && nowPerf - this._ytPendingSeek.issuedPerfMs > 400) {
        const pending = this._ytPendingSeek;
        this._ytPendingSeek = null;
        const observedLeadSec = Math.max(
          0.02,
          Math.min(0.35, pending.prevLead + driftMs / 1000.0)
        );
        this._ytSeekLeadSec = 0.7 * this._ytSeekLeadSec + 0.3 * observedLeadSec;
      }

      if (nowPerf - this._ytLastSeekPerfMs < 2500) {
        this.syncStatus = Math.abs(driftMs) <= 80 ? "locked" : "syncing";
        this._emitTelemetry(driftMs);
        return;
      }

      const absDrift = Math.abs(driftMs);
      let availRates = [1];
      try {
        const r = this._ytPlayer.getAvailablePlaybackRates?.();
        if (Array.isArray(r) && r.length > 0) availRates = r;
      } catch {
        // Ignore
      }

      if (absDrift <= 80) {
        try {
          if (this._ytPlayer.getPlaybackRate?.() !== 1) this._ytPlayer.setPlaybackRate?.(1);
        } catch {
          // Ignore
        }
        this.syncStatus = "locked";
      } else if (absDrift <= 260) {
        const fineCandidates = availRates.filter((r) =>
          driftMs > 0 ? r > 1 && r <= 1.12 : r < 1 && r >= 0.88
        );
        if (fineCandidates.length > 0) {
          const desired = 1 + driftMs / 2500.0;
          let chosenRate = fineCandidates[0];
          let bestDiff = Math.abs(chosenRate - desired);
          for (const c of fineCandidates) {
            const d = Math.abs(c - desired);
            if (d < bestDiff) {
              bestDiff = d;
              chosenRate = c;
            }
          }
          try {
            if (this._ytPlayer.getPlaybackRate?.() !== chosenRate) {
              this._ytPlayer.setPlaybackRate?.(chosenRate);
            }
          } catch {
            // Ignore
          }
          this.syncStatus = "syncing";
        } else {
          try {
            if (this._ytPlayer.getPlaybackRate?.() !== 1) this._ytPlayer.setPlaybackRate?.(1);
          } catch {
            // Ignore
          }
          if (absDrift > 120) {
            const targetPos = Math.max(0, expectedPos + this._ytSeekLeadSec);
            this._ytLastSeekPerfMs = nowPerf;
            this._ytPendingSeek = {
              prevLead: this._ytSeekLeadSec,
              targetPos,
              issuedPerfMs: nowPerf,
            };
            this._ytPlayer.seekTo?.(targetPos, true);
          }
          this.syncStatus = "syncing";
        }
      } else {
        try {
          if (this._ytPlayer.getPlaybackRate?.() !== 1) this._ytPlayer.setPlaybackRate?.(1);
        } catch {
          // Ignore
        }
        const targetPos = Math.max(0, expectedPos + this._ytSeekLeadSec);
        this._ytLastSeekPerfMs = nowPerf;
        this._ytPendingSeek = {
          prevLead: this._ytSeekLeadSec,
          targetPos,
          issuedPerfMs: nowPerf,
        };
        this._ytPlayer.seekTo?.(targetPos, true);
        this.syncStatus = "syncing";
      }
      this._emitTelemetry(driftMs);
      return;
    }

    if (pb.use_streaming && this._audioEl) {
      if (effectiveServerNow < pb.anchor_server_ms) return;
      if (this._streamStartTimer !== null) return;

      const expectedPos =
        (pb.anchor_position_sec || 0) +
        ((effectiveServerNow - pb.anchor_server_ms) / 1000.0) * baseRate;

      if (this._audioEl.paused) this._audioEl.play?.().catch(() => {});
      const driftMs = (expectedPos - this._audioEl.currentTime) * 1000.0;
      this.lastDriftMs = driftMs;
      const absDrift = Math.abs(driftMs);
      if (absDrift < 10) {
        this._audioEl.playbackRate = baseRate;
        this.syncStatus = "locked";
      } else if (absDrift <= 250) {
        const correction = Math.max(-0.015, Math.min(0.015, driftMs / 2500.0));
        this._audioEl.playbackRate = baseRate + correction;
        this.syncStatus = absDrift < 15 ? "locked" : "syncing";
      } else {
        const nowPerf = performance.now();
        if (nowPerf - this._streamLastSeekPerfMs >= 1500) {
          this._streamLastSeekPerfMs = nowPerf;
          this._audioEl.currentTime = Math.max(0, expectedPos);
        }
        this._audioEl.playbackRate = baseRate;
        this.syncStatus = "syncing";
      }
      this._emitTelemetry(driftMs);
      return;
    }

    if (!this._activeSource || !this.currentBuffer) return;

    const nowCtx = this.audioCtx.currentTime;
    if (nowCtx < this._rateStartCtxTime) return;

    const outputPerfMs = this._ctxTimeToOutputPerfMs(nowCtx);
    const decodedServerNow = outputPerfMs + this.clockSync.offsetMs - this.offsetMs;
    if (decodedServerNow < pb.anchor_server_ms) return;

    const expectedPos =
      (pb.anchor_position_sec || 0) +
      ((decodedServerNow - pb.anchor_server_ms) / 1000.0) * baseRate;
    if (expectedPos >= this.currentBuffer.duration) return;

    const { rate: curRate, pos: actualPos } = this._getRateAndBufferPosAt(nowCtx);
    const driftMs = (expectedPos - actualPos) * 1000.0;
    this.lastDriftMs = driftMs;
    const absDrift = Math.abs(driftMs);

    if (absDrift <= 4) {
      if (Math.abs(curRate - baseRate) > 1e-5 || this._activeRate !== baseRate) {
        this._setPlaybackRateSmooth(baseRate, nowCtx, 0.06);
      }
      this.syncStatus = "locked";
    } else if (absDrift <= 220) {
      const correction = Math.max(-0.015, Math.min(0.015, driftMs / 2500.0));
      this._setPlaybackRateSmooth(baseRate + correction, nowCtx, 0.06);
      this.syncStatus = absDrift <= 12 ? "locked" : "syncing";
    } else {
      this.syncStatus = "syncing";
      this._reschedulePlaying(true);
      return;
    }

    this._emitTelemetry(driftMs);
  }

  _emitTelemetry(driftMs, force = false) {
    if (typeof this.onTelemetry !== "function") return;
    const now = performance.now();
    const statusChanged = this.syncStatus !== this._lastTelemetryStatus;
    if (!force && !statusChanged && now - this._lastTelemetryPerfMs < 2000) {
      return;
    }
    this._lastTelemetryPerfMs = now;
    this._lastTelemetryStatus = this.syncStatus;
    this.onTelemetry({
      rtt_ms: this.clockSync?.getRttMs?.() || 0,
      drift_ms: driftMs,
      sync_status: this.syncStatus,
    });
  }

  // ------------------------------------------------------------------
  // Calibration Click Metronome, Acoustic Chirp & Identify Ping
  // ------------------------------------------------------------------

  setCalibrationState(cal) {
    this.calibrationState = cal
      ? { ...cal }
      : { active: false, anchor_server_ms: 0, interval_ms: 1000, target_speaker_id: null };
    this._calNextIndex = -1;
    if (this.unlocked && this.calibrationState.active) {
      this._startLoops();
    }
  }

  _scheduleCalibrationClicks() {
    if (
      !this.unlocked ||
      !this.audioCtx ||
      !this.calibrationState.active ||
      !this.clockSync?.isSynced()
    ) {
      return;
    }

    const {
      anchor_server_ms: anchorServerMs,
      interval_ms: intervalMs,
      target_speaker_id: targetSpeakerId,
    } = this.calibrationState;

    if (targetSpeakerId && this.speakerId && targetSpeakerId !== this.speakerId) {
      return;
    }
    if (!intervalMs || intervalMs <= 0) return;

    const ctx = this.audioCtx;
    const lookaheadMs = 200;
    const nowOutputPerfMs = this._ctxTimeToOutputPerfMs(ctx.currentTime);
    const effectiveServerNow = nowOutputPerfMs + this.clockSync.offsetMs - this.offsetMs;
    const effectiveAnchorPerfMs = anchorServerMs - this.clockSync.offsetMs + this.offsetMs;

    if (this._calNextIndex < 0) {
      const elapsed = effectiveServerNow - anchorServerMs;
      this._calNextIndex = Math.max(0, Math.ceil(elapsed / intervalMs));
    }

    while (true) {
      const clickPerfMs = effectiveAnchorPerfMs + this._calNextIndex * intervalMs;
      if (clickPerfMs > nowOutputPerfMs + lookaheadMs) break;

      if (clickPerfMs < nowOutputPerfMs - 20) {
        const behind = Math.floor((nowOutputPerfMs - 20 - clickPerfMs) / intervalMs);
        this._calNextIndex += Math.max(1, behind);
        continue;
      }

      const whenCtx = this._outputPerfMsToCtxTime(clickPerfMs);
      const delaySec = whenCtx - ctx.currentTime;
      if (delaySec >= -0.02) {
        this._fireClickAt(
          Math.max(ctx.currentTime + 0.005, whenCtx),
          this._calNextIndex % 4 === 0
        );
      }
      this._calNextIndex += 1;
    }
  }

  _fireClickAt(whenCtx, accent = false) {
    const ctx = this.audioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(accent ? 1600 : 1200, whenCtx);

    gain.gain.setValueAtTime(0.0001, whenCtx);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.65 : 0.45, whenCtx + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, whenCtx + 0.022);

    osc.connect(gain);
    gain.connect(this.outputGain);
    osc.start(whenCtx);
    osc.stop(whenCtx + 0.025);
  }

  emitTimedChirp(startServerMs) {
    if (!this.unlocked || !this.audioCtx || !this.calibrator || !this.clockSync?.isSynced()) {
      return;
    }
    const targetPerfMs = startServerMs - this.clockSync.offsetMs + this.offsetMs;
    const whenCtx = Math.max(
      this.audioCtx.currentTime + 0.01,
      this._outputPerfMsToCtxTime(targetPerfMs)
    );
    this.calibrator.emitChirpAt(whenCtx, this.analyser);
  }

  async runMicAutoCalibrate(onProgress = null) {
    if (!this.unlocked || !this.calibrator) {
      throw new Error("Enable speaker audio first.");
    }
    return await this.calibrator.measureOffsetFromPulse(this.calibrationState, 10500, onProgress);
  }

  async runDifferentialMicCalibrate({
    switchTargetFn,
    durationPerPassMs = 4500,
    onPhaseChange = null,
    onProgress = null,
  } = {}) {
    if (!this.unlocked || !this.calibrator) {
      throw new Error("Enable speaker audio first.");
    }
    if (typeof this.calibrator.measureDifferentialOffset !== "function") {
      throw new Error("Differential calibration is not available.");
    }
    return await this.calibrator.measureDifferentialOffset({
      getCalibrationState: () => this.calibrationState,
      durationPerPassMs,
      onPhaseChange,
      onProgress,
      switchTargetFn,
      baseOffsetMs: this.offsetMs,
    });
  }

  playIdentifyChime() {
    if (!this.unlocked || !this.audioCtx) return;
    if (this.audioCtx.state === "suspended") this.audioCtx.resume().catch(() => {});
    const ctx = this.audioCtx;
    const now = ctx.currentTime + 0.01;
    [880, 1318.5].forEach((freq, idx) => {
      const start = now + idx * 0.14;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.45, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);

      osc.connect(gain);
      gain.connect(this.analyser);
      osc.start(start);
      osc.stop(start + 0.3);
    });

    if (typeof this.onIdentifyVisual === "function") {
      this.onIdentifyVisual();
    }
  }

  // ------------------------------------------------------------------
  // Visualizer, Beat Energy & Media Session
  // ------------------------------------------------------------------

  getFrequencyData(targetUint8Array) {
    if (
      this.playbackState?.use_yt_iframe &&
      this.playbackState?.status === "playing" &&
      this.unlocked &&
      !this.speakerMuted &&
      !this.masterMuted
    ) {
      const t = performance.now() * 0.004;
      for (let i = 0; i < targetUint8Array.length; i++) {
        const rolloff = Math.max(0.22, 1 - i / targetUint8Array.length);
        const wave =
          0.52 +
          0.28 * Math.sin(t * 1.4 + i * 0.35) +
          0.2 * Math.cos(t * 2.3 - i * 0.18);
        targetUint8Array[i] = Math.min(245, Math.max(12, Math.round(wave * rolloff * 210)));
      }
      return true;
    }
    if (!this.analyser || !this.unlocked) {
      targetUint8Array.fill(0);
      return false;
    }
    this.analyser.getByteFrequencyData(targetUint8Array);
    return true;
  }

  getBassEnergy() {
    if (
      this.playbackState?.use_yt_iframe &&
      this.playbackState?.status === "playing" &&
      this.unlocked &&
      !this.speakerMuted &&
      !this.masterMuted
    ) {
      const t = performance.now() * 0.0055;
      return Math.min(1, Math.max(0.18, 0.48 + 0.32 * Math.sin(t) + 0.15 * Math.cos(t * 2.1)));
    }
    if (!this.analyser || !this.unlocked) return 0;
    this.analyser.getByteFrequencyData(this._vizBins);
    let sum = 0;
    for (let i = 0; i < 6; i++) sum += this._vizBins[i];
    return Math.min(1, sum / (6 * 255));
  }

  _registerMediaSessionHandlers() {
    if (!("mediaSession" in navigator) || typeof this.onMediaAction !== "function") return;
    try {
      navigator.mediaSession.setActionHandler("play", () => this.onMediaAction("play"));
      navigator.mediaSession.setActionHandler("pause", () => this.onMediaAction("pause"));
      navigator.mediaSession.setActionHandler("previoustrack", () => this.onMediaAction("prev"));
      navigator.mediaSession.setActionHandler("nexttrack", () => this.onMediaAction("next"));
    } catch {
      // Some platforms restrict specific handlers
    }
  }

  _updateMediaSession(pb) {
    if (!("mediaSession" in navigator) || !pb.track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: pb.track.title,
        artist: pb.track.artist,
        album: pb.track.album || "SoundMesh Multi-Speaker",
        artwork: pb.track.thumbnail
          ? [{ src: pb.track.thumbnail, sizes: "512x512", type: "image/jpeg" }]
          : [],
      });
      navigator.mediaSession.playbackState =
        pb.status === "playing" ? "playing" : pb.status === "paused" ? "paused" : "none";
    } catch {
      // Ignore
    }
  }
}
