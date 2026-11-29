// Noise gate for the microphone: turns the voice down by `range` dB while
// nobody sings, so hiss and room noise are not brought up by the compressor.
// It opens within a couple of milliseconds, holds open through short gaps
// between words and closes slowly, so it does not chop the singing.

class Gate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "open", defaultValue: -54, minValue: -100, maxValue: 0, automationRate: "k-rate" },   // dBFS
      { name: "close", defaultValue: -58, minValue: -100, maxValue: 0, automationRate: "k-rate" },  // dBFS
      { name: "range", defaultValue: -20, minValue: -80, maxValue: 0, automationRate: "k-rate" },   // dB when closed
    ];
  }

  constructor() {
    super();
    this.ms = 0;                                    // short-term mean square of the input
    this.gain = 1;                                  // current gain, smoothed per sample
    this.isOpen = false;
    this.hold = 0;                                  // samples left before closing
    const sr = sampleRate;
    // loudness over ~5 ms: follows a voice almost at once, but ignores single noise spikes
    this.avg = 1 - Math.exp(-1 / (0.005 * sr));
    this.attack = 1 - Math.exp(-1 / (0.002 * sr));  // open in ~2 ms
    this.release = 1 - Math.exp(-1 / (0.15 * sr));  // close over ~150 ms
    this.holdSamples = Math.round(0.12 * sr);       // stay open 120 ms after the voice stops
  }

  process(inputs, outputs, params) {
    const input = inputs[0][0], output = outputs[0][0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }
    const open = Math.pow(10, params.open[0] / 10);     // compared with the mean square
    const close = Math.pow(10, params.close[0] / 10);
    const floor = Math.pow(10, params.range[0] / 20);
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      this.ms += (x * x - this.ms) * this.avg;
      if (this.ms > open) { this.isOpen = true; this.hold = this.holdSamples; }
      else if (this.isOpen && this.ms < close && --this.hold <= 0) this.isOpen = false;
      const target = this.isOpen ? 1 : floor;
      this.gain += (target - this.gain) * (target > this.gain ? this.attack : this.release);
      output[i] = x * this.gain;
    }
    return true;
  }
}

registerProcessor("kairaok-gate", Gate);
