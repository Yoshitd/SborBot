// mic-processor.js
// Runs on the audio thread. The AudioContext is created at 24kHz, so the
// samples we get here are already at the rate the Realtime API wants.
// We buffer ~2048 samples per message to avoid flooding the main thread.

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.offset++] = channel[i];
      if (this.offset === this.buffer.length) {
        // Transfer a copy and start a fresh buffer.
        this.port.postMessage(this.buffer.slice(0));
        this.offset = 0;
      }
    }
    return true; // keep the processor alive
  }
}

registerProcessor('mic-processor', MicProcessor);
