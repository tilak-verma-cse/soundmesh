/**
 * Sample-accurate AudioWorklet microphone capture for zero-jitter acoustic calibration.
 */
class CalCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const copy = new Float32Array(input[0]);
      this.port.postMessage({ samples: copy, ctxTime: currentTime }, [copy.buffer]);
    }
    return true;
  }
}

registerProcessor("cal-capture-processor", CalCaptureProcessor);
