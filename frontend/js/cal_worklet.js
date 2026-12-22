/**
 * AudioWorkletProcessor for sample-accurate acoustic calibration capture.
 * Posts each 128-frame render quantum with its exact AudioContext endTime
 * so arrival timestamps do not depend on setTimeout/rAF polling.
 */
class SoundMeshCalProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs?.[0]?.[0];
    if (channel && channel.length > 0) {
      const samples = new Float32Array(channel);
      const sr = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
      const endTime = currentTime + samples.length / sr;
      this.port.postMessage({ samples, endTime }, [samples.buffer]);
    }
    return true;
  }
}

registerProcessor("soundmesh-cal-processor", SoundMeshCalProcessor);
