// Microphone: capture, karaoke vocal effect chain, and live pitch.
//
//   mic -> rumble filter -> +12 dB -> [pitch detector]
//                                  -> peak limiter -> [capture: the last 40 s of this singer's voice, for the lyrics check]
//                        -> second rumble filter -> mud cut -> noise gate -> compressor -> make-up gain
//                        -> de-esser -> presence EQ -> air -+-> dry -----------+
//                                               +-> reverb --------+-> volume -> monitor -> output bus
//                                               +-> echo (delay) --+
//
// The output bus (in stage.js) adds voice and music and has the one limiter,
// so the sum of both can never clip.
//
// The chain adds about 10 dB of gain, so the interface input can stay moderate.
// The noise gate keeps that gain from lifting hiss and room noise between phrases.
// Pitch detection gets the voice boosted by 12 dB but otherwise untouched (no
// compression, no EQ, no gate), so it also works with the interface turned down.

import { createDetector, hzToMidi } from "./pitch.js";

const SIZE = 2048;
const KEEP_SECONDS = 40;  // how much of the voice is kept for the lyrics check

function makeImpulse(ctx, seconds = 2.2, decay = 2.6) {
  // a synthetic hall: stereo noise that fades out
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const pre = i < ctx.sampleRate * 0.012 ? 0 : 1;           // short pre-delay
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * pre;
    }
  }
  return buf;
}

export class Mic {
  constructor(ctx, output) {
    this.ctx = ctx;
    this.stream = null;
    this.source = null;
    this.active = false;
    this.buf = new Float32Array(SIZE);
    this.detect = createDetector(ctx.sampleRate, SIZE);
    this.recent = [];

    // Audio interfaces often deliver two channels with the microphone on the
    // first one only, which would play on the left speaker alone. Add all input
    // channels into one, so the voice is mono and comes out of both speakers.
    this.splitter = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
    this.mono = new GainNode(ctx, { gain: 1, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "discrete" });
    this.setChannel("sum");

    this.highpass = new BiquadFilterNode(ctx, { type: "highpass", frequency: 90, Q: 0.7 });
    this.analyser = new AnalyserNode(ctx, { fftSize: SIZE, smoothingTimeConstant: 0 });
    this.levelGain = new GainNode(ctx, { gain: 4 });                   // +12 dB
    // the lyrics recording gets the same boost; this only catches peaks so it cannot clip
    this.tapLimiter = new DynamicsCompressorNode(ctx, { threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.1 });
    // what you hear: a steeper low cut (24 dB per octave with the first filter)
    // and a dip in the low mids, where a close microphone sounds boomy and muddy
    this.lowcut = new BiquadFilterNode(ctx, { type: "highpass", frequency: 130, Q: 0.6 });
    this.mud = new BiquadFilterNode(ctx, { type: "peaking", frequency: 250, Q: 0.8, gain: -4.5 });
    this.gateSlot = new GainNode(ctx, { gain: 1 });                    // the gate goes in here once loaded
    this.preGain = new GainNode(ctx, { gain: 2.5 });                   // +8 dB into the compressor
    this.comp = new DynamicsCompressorNode(ctx, { threshold: -26, knee: 10, ratio: 3.5, attack: 0.004, release: 0.14 });
    this.makeup = new GainNode(ctx, { gain: 1.25 });                   // +2 dB back after compressing
    this.deessSlot = new GainNode(ctx, { gain: 1 });                   // the de-esser goes in here once loaded
    this.deessOn = true;
    this.presence = new BiquadFilterNode(ctx, { type: "peaking", frequency: 3400, Q: 0.9, gain: 4 });
    this.air = new BiquadFilterNode(ctx, { type: "highshelf", frequency: 10000, gain: 3 });

    this.dry = new GainNode(ctx, { gain: 1 });
    this.reverb = new ConvolverNode(ctx, { buffer: makeImpulse(ctx) });
    this.reverbGain = new GainNode(ctx, { gain: 0.3 });
    this.delay = new DelayNode(ctx, { delayTime: 0.24, maxDelayTime: 1 });
    this.feedback = new GainNode(ctx, { gain: 0.3 });
    this.echoTone = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 3500 });
    this.echoGain = new GainNode(ctx, { gain: 0.15 });
    this.volume = new GainNode(ctx, { gain: 1 });
    this.monitor = new GainNode(ctx, { gain: 0 });
    // This singer's voice alone (their input only, no effects) is kept for the
    // last 40 seconds, so each sung line can be checked against its lyrics.
    this.captured = [];                             // [{ t: audio clock time of first sample, data }]
    this.silent = new GainNode(ctx, { gain: 0 });   // keeps the capture running without being heard
    this.silent.connect(output);

    this.mono.connect(this.highpass);
    this.highpass.connect(this.levelGain);
    this.levelGain.connect(this.analyser);
    this.levelGain.connect(this.tapLimiter);
    this.highpass.connect(this.lowcut).connect(this.mud).connect(this.gateSlot).connect(this.preGain)
      .connect(this.comp).connect(this.makeup).connect(this.deessSlot).connect(this.presence).connect(this.air);
    this.air.connect(this.dry).connect(this.volume);
    this.air.connect(this.reverb).connect(this.reverbGain).connect(this.volume);
    this.air.connect(this.delay).connect(this.echoTone).connect(this.echoGain).connect(this.volume);
    this.echoTone.connect(this.feedback).connect(this.delay);
    this.volume.connect(this.monitor).connect(output);
    Mic.loadGate(ctx).then((ok) => {
      if (!ok) return;                              // without the gate the voice still works
      this.gate = new AudioWorkletNode(ctx, "kairaok-gate", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
      this.gateSlot.disconnect();
      this.gateSlot.connect(this.gate).connect(this.preGain);
      this.deesser = new AudioWorkletNode(ctx, "kairaok-deesser", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
      this.deesser.connect(this.presence);
      this.routeDeess();
      this.capture = new AudioWorkletNode(ctx, "kairaok-capture", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
      this.capture.port.onmessage = (e) => this.keep(e.data);
      this.tapLimiter.connect(this.capture).connect(this.silent);
    });
  }

  static loadGate(ctx) {
    if (!ctx.audioWorklet) return Promise.resolve(false);
    Mic._gates ||= new WeakMap();
    if (!Mic._gates.has(ctx)) {
      Mic._gates.set(ctx, ctx.audioWorklet.addModule(new URL("./gate-worklet.js", import.meta.url))
        .then(() => true, () => false));
    }
    return Mic._gates.get(ctx);
  }

  // Which input of the device to listen to: "sum" (all of them), 0 or 1.
  setChannel(channel) {
    this.splitter.disconnect();
    if (channel === "sum" || channel === 0) this.splitter.connect(this.mono, 0);
    if (channel === "sum" || channel === 1) this.splitter.connect(this.mono, 1);
    this.channel = channel;
  }

  // strict: fail instead of falling back to the default microphone
  async start(deviceId, speakerMode, channel = this.channel, strict = false) {
    this.stop();
    this.setChannel(channel);
    const audio = {
      channelCount: { ideal: 2 },                               // keep both inputs of an interface apart
      // raw voice for headphones; filtered when the song plays over speakers
      echoCancellation: !!speakerMode,
      noiseSuppression: !!speakerMode,
      autoGainControl: false,
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (err) {
      if (!deviceId || strict || err.name === "NotAllowedError") throw err;
      delete audio.deviceId;                                    // saved mic is gone: use the default
      this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    }
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.source.connect(this.splitter);
    this.active = true;
    return this.stream.getAudioTracks()[0]?.getSettings().deviceId || "";
  }

  keep(block) {
    if (!this.active) return;
    this.captured.push(block);
    const oldest = block.t - KEEP_SECONDS;
    while (this.captured.length && this.captured[0].t < oldest) this.captured.shift();
  }

  /** This singer's voice between two audio clock times, or null if it was not
   *  all captured (microphone off for part of it). */
  audioBetween(from, to) {
    const sr = this.ctx.sampleRate;
    const blocks = this.captured;
    if (!blocks.length || blocks[0].t > from + 0.05) return null;
    const last = blocks[blocks.length - 1];
    if (last.t + last.data.length / sr < to - 0.05) return null;
    const out = new Float32Array(Math.max(0, Math.round((to - from) * sr)));
    for (const b of blocks) {
      const start = Math.round((b.t - from) * sr);          // where this block lands in the output
      if (start >= out.length || start + b.data.length <= 0) continue;
      const a = Math.max(0, -start), z = Math.min(b.data.length, out.length - start);
      out.set(b.data.subarray(a, z), start + a);
    }
    return out;
  }

  routeDeess() {
    if (!this.deesser) return;                      // not loaded: the voice goes straight on
    this.deessSlot.disconnect();
    this.deessSlot.connect(this.deessOn ? this.deesser : this.presence);
  }

  stop() {
    if (this.source) this.source.disconnect();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.source = this.stream = null;
    this.active = false;
    this.recent.length = 0;
    this.captured = [];
  }

  static async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === "audioinput" && d.deviceId);
  }

  ramp(param, value) {
    param.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }
  setMonitor(on) { this.ramp(this.monitor.gain, on ? 1 : 0); }
  setVolume(v) { this.ramp(this.volume.gain, v); }
  setReverb(v) { this.ramp(this.reverbGain.gain, v * 0.9); }
  setEcho(v) {
    this.ramp(this.echoGain.gain, v * 0.6);
    this.ramp(this.feedback.gain, 0.2 + v * 0.35);
  }

  // Current sung pitch. Returns { midi, level } with midi = null when not singing.
  read() {
    if (!this.active) return { midi: null, level: 0 };
    this.analyser.getFloatTimeDomainData(this.buf);
    const r = this.detect(this.buf);
    const level = Math.min(1, r.rms * 6);
    if (!r.hz || r.clarity < 0.8) {
      this.recent.length = 0;
      return { midi: null, level };
    }
    // median of the last three readings removes single-frame octave slips
    this.recent.push(hzToMidi(r.hz));
    if (this.recent.length > 3) this.recent.shift();
    const sorted = [...this.recent].sort((a, b) => a - b);
    return { midi: sorted[sorted.length >> 1], level };
  }
}
