// Two small processors for the microphone chain.
//
// Noise gate: turns the voice down by `range` dB while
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

// De-esser: tames sharp s/sch/z sounds with a dynamic EQ. A wide dip around
// 7.5 kHz (about 5.5-10 kHz, above the presence range) deepens, by up to `amount` dB, only while the top band
// carries an unusually large share of the voice (a sibilant). Between
// s-sounds the dip is 0 dB, so the voice passes exactly as it was.

class DeEsser extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "amount", defaultValue: 3.5, minValue: 0, maxValue: 12, automationRate: "k-rate" }];   // dB
  }

  constructor() {
    super();
    const sr = sampleRate;
    // detector: 2nd-order high-pass at 5 kHz (RBJ cookbook)
    const w = (2 * Math.PI * 5000) / sr, cw = Math.cos(w), alpha = Math.sin(w) / (2 * 0.7071);
    const a0 = 1 + alpha;
    this.d = { b0: (1 + cw) / 2 / a0, b1: -(1 + cw) / a0, b2: (1 + cw) / 2 / a0, a1: (-2 * cw) / a0, a2: (1 - alpha) / a0 };
    this.dx1 = this.dx2 = this.dy1 = this.dy2 = 0;
    // the dip: peaking filter at 7.5 kHz, Q 1.3
    this.pw = (2 * Math.PI * 7500) / sr;
    this.pq = 1.3;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
    this.setDip(0);
    this.msAll = 0; this.msTop = 0;
    this.avg = 1 - Math.exp(-1 / (0.003 * sr));      // loudness over ~3 ms
    this.attack = 1 - Math.exp(-1 / (0.001 * sr));   // dip in within ~1 ms
    this.release = 1 - Math.exp(-1 / (0.06 * sr));   // and out over ~60 ms
    this.cut = 0;                                     // current dip in dB (>= 0)
    this.floor = Math.pow(10, -55 / 10);              // ignore the band when it is this quiet (noise)
  }

  setDip(db) {
    const A = Math.pow(10, -db / 40), cw = Math.cos(this.pw), alpha = Math.sin(this.pw) / (2 * this.pq);
    const a0 = 1 + alpha / A;
    this.b0 = (1 + alpha * A) / a0; this.b1 = (-2 * cw) / a0; this.b2 = (1 - alpha * A) / a0;
    this.a1 = (-2 * cw) / a0; this.a2 = (1 - alpha / A) / a0;
    this.dip = db;
  }

  process(inputs, outputs, params) {
    const input = inputs[0][0], output = outputs[0][0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }
    const maxCut = params.amount[0];
    const d = this.d;
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      // detector
      const top = d.b0 * x + d.b1 * this.dx1 + d.b2 * this.dx2 - d.a1 * this.dy1 - d.a2 * this.dy2;
      this.dx2 = this.dx1; this.dx1 = x; this.dy2 = this.dy1; this.dy1 = top;
      this.msAll += (x * x - this.msAll) * this.avg;
      this.msTop += (top * top - this.msTop) * this.avg;
      // share of the voice's energy above 5 kHz: ~0.05-0.2 for vowels, 0.5+ for an "s"
      const share = this.msAll > 1e-12 ? this.msTop / this.msAll : 0;
      const over = this.msTop > this.floor ? Math.min(1, Math.max(0, (share - 0.4) / 0.3)) : 0;
      const target = maxCut * over;
      this.cut += (target - this.cut) * (target > this.cut ? this.attack : this.release);
      // update the dip every 16 samples (cheap, and fast enough to follow an "s")
      if ((i & 15) === 0 && Math.abs(this.cut - this.dip) > 0.05) this.setDip(this.cut);
      // the dip itself
      const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
      output[i] = y;
    }
    return true;
  }
}

registerProcessor("kairaok-deesser", DeEsser);

// Capture: hands this singer's voice to the page in blocks of 4096 samples,
// each with the audio clock time of its first sample, for the lyrics check.

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.t = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0][0];
    if (outputs[0][0]) outputs[0][0].fill(0);
    if (!input) return true;
    let i = 0;
    while (i < input.length) {
      if (this.n === 0) this.t = currentTime + i / sampleRate;
      const take = Math.min(input.length - i, this.buf.length - this.n);
      this.buf.set(input.subarray(i, i + take), this.n);
      this.n += take; i += take;
      if (this.n === this.buf.length) {
        this.port.postMessage({ t: this.t, data: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(4096);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("kairaok-capture", Capture);
