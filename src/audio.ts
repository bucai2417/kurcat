// Mirrors src/handoverLite/yowl.json (inlined to avoid a JSON import in the test loader chain).
const SIAMESE_YOWL = {
  cueSeconds: 0.76,
  sourceRate: 22050,
  leftCenter: 28082,
  rightCenter: 57802,
  crossfadeSamples: 224,
} as const;

export class CatAudio {
  private ctx: AudioContext | null = null;
  private enabled = true;
  private graphReady = false;
  private masterGain: GainNode | null = null;
  private currentIntensity = 0;
  private outputConnected = false;
  private purrSampleBuffer: AudioBuffer | null = null;
  private purrSampleSource: AudioBufferSourceNode | null = null;
  private purrSampleGain: GainNode | null = null;
  private purrSampleDecode: Promise<void> | null = null;
  private purrSampleFailed = false;
  // Handover (老吴换班) yowl recording playback
  private yowlBuffer: AudioBuffer | null = null;
  private shortYowlBuffer: AudioBuffer | null = null;
  private yowlDecodePromise: Promise<void> | null = null;
  private yowlDecodeFailedCtx: AudioContext | null = null;
  private yowlSource: AudioBufferSourceNode | null = null;
  private yowlGain: GainNode | null = null;
  private yowlRequest = 0;
  private handoverOut: GainNode | null = null;

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.stopHandoverYowl();
      this.stopPurrSample();
      this.currentIntensity = 0;
      if (this.masterGain && this.ctx) {
        this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.masterGain.gain.setValueAtTime(0, this.ctx.currentTime);
        this.masterGain.disconnect();
      }
    } else if (this.masterGain && this.ctx) {
      // Re-enabling must start silent; setPurrIntensity is the only thing that raises the level.
      this.stopPurrSample();
      this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
      this.masterGain.gain.setValueAtTime(0, this.ctx.currentTime);
      if (!this.outputConnected) this.masterGain.connect(this.ctx.destination);
      this.currentIntensity = 0;
    }
    this.outputConnected = enabled && this.graphReady;
  }

  public getContext(): AudioContext | null {
    if (!this.ctx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      try { this.ctx = new AC(); } catch { return null; }
    }
    return this.ctx;
  }

  public unlock(): void {
    const ctx = this.getContext();
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => {});
  }

  private ensurePurrGraph(): boolean {
    if (!this.enabled || !this.getContext() || !this.ctx) return false;    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    if (this.graphReady) return true;

    const ctx = this.ctx;
    const sampleRate = ctx.sampleRate;
    const bufLen = Math.floor(sampleRate * 3.0);
    const noiseBuf = ctx.createBuffer(1, bufLen, sampleRate);
    const data = noiseBuf.getChannelData(0);
    // Smooth warm noise buffer for organic feline throat & breath texture
    for (let i = 0; i < bufLen; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = noiseBuf;
    noiseSrc.loop = true;

    // Layer 1: Warm chest rumble (~190 Hz)
    const warmFilter = ctx.createBiquadFilter();
    warmFilter.type = 'bandpass';
    warmFilter.frequency.value = 190;
    warmFilter.Q.value = 1.15;
    const warmGain = ctx.createGain();
    warmGain.gain.value = 1.45;

    // Layer 2: Soft breathy throat resonance (~520 Hz)
    const breathFilter = ctx.createBiquadFilter();
    breathFilter.type = 'bandpass';
    breathFilter.frequency.value = 520;
    breathFilter.Q.value = 1.4;
    const breathGain = ctx.createGain();
    breathGain.gain.value = 0.34;

    // 24.5 Hz feline purr flutter amplitude modulation (0.30 .. 1.00)
    const flutterGain = ctx.createGain();
    flutterGain.gain.value = 0.65;
    const flutterLfo = ctx.createOscillator();
    flutterLfo.type = 'sine';
    flutterLfo.frequency.value = 24.5;
    const flutterDepth = ctx.createGain();
    flutterDepth.gain.value = 0.35;
    flutterLfo.connect(flutterDepth);
    flutterDepth.connect(flutterGain.gain);

    // Slow cozy breathing cadence (~0.68 Hz: inhale/exhale swell)
    const breathCycleGain = ctx.createGain();
    breathCycleGain.gain.value = 0.76;
    const breathLfo = ctx.createOscillator();
    breathLfo.type = 'sine';
    breathLfo.frequency.value = 0.68;
    const breathDepth = ctx.createGain();
    breathDepth.gain.value = 0.24;
    breathLfo.connect(breathDepth);
    breathDepth.connect(breathCycleGain.gain);

    // Soft lowpass polish so it sounds cozy on both speakers & headphones
    const polishFilter = ctx.createBiquadFilter();
    polishFilter.type = 'lowpass';
    polishFilter.frequency.value = 1400;

    // Master output gain (starts silent, ramps smoothly during petting)
    const master = ctx.createGain();
    master.gain.value = 0;

    noiseSrc.connect(warmFilter);
    warmFilter.connect(warmGain);
    warmGain.connect(flutterGain);

    noiseSrc.connect(breathFilter);
    breathFilter.connect(breathGain);
    breathGain.connect(flutterGain);

    flutterGain.connect(breathCycleGain);
    breathCycleGain.connect(polishFilter);
    polishFilter.connect(master);
    master.connect(ctx.destination);

    noiseSrc.start();
    flutterLfo.start();
    breathLfo.start();

    this.masterGain = master;
    this.graphReady = true;
    this.outputConnected = true;
    return true;
  }

  /**
   * Smoothly drives real-time organic cat purring (0 = silent, 1 = full cozy purr).
   */
  public setPurrIntensity(intensity: number): void {
    const target = this.enabled ? Math.max(0, Math.min(1, intensity)) : 0;
    // Real sampled purr (purr.mp3) takes priority once decoded; else fall back to synth graph.
    if (this.purrSampleBuffer) {
      this.drivePurrSample(target);
      return;
    }
    if (!this.purrSampleFailed && target > 0.01 && this.ctx) {
      // Kick off lazy decode; once ready it will take over on the next intensity update.
      this.loadPurrSample();
    }
    if (target <= 0.01 && !this.graphReady) return;
    if (Math.abs(target - this.currentIntensity) < 0.005) return;
    if (target > 0.01 && !this.ensurePurrGraph()) return;
    this.currentIntensity = target;
    if (!this.ctx || !this.masterGain) return;

    if (target > 0.01 && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    const now = this.ctx.currentTime;
    const targetGain = target * 0.26;
    const timeConst = target > 0.01 ? 0.14 : 0.22;
    this.masterGain.gain.setTargetAtTime(targetGain, now, timeConst);
  }

  /** Lazily decode the bundled purr.mp3 into a seamless loop buffer. */
  private loadPurrSample(): void {
    if (this.purrSampleDecode || this.purrSampleBuffer || this.purrSampleFailed) return;
    const ctx = this.getContext();
    if (!ctx) return;
    this.purrSampleDecode = (async () => {
      try {
        const url = new URL('./assets/audio/purr.mp3', import.meta.url).href;
        const res = await fetch(url);
        const arr = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        this.purrSampleBuffer = CatAudio.buildSeamlessPurrBuffer(ctx, decoded);
      } catch {
        this.purrSampleFailed = true;
      } finally {
        this.purrSampleDecode = null;
      }
    })();
  }

  private static buildSeamlessPurrBuffer(ctx: AudioContext, decoded: AudioBuffer): AudioBuffer {
    const sr = decoded.sampleRate;
    const raw = decoded.getChannelData(0);
    const trim = Math.min(Math.floor(sr * 0.12), Math.floor(raw.length * 0.08));
    const usableLen = Math.max(1024, raw.length - trim * 2);
    const xfade = Math.min(Math.floor(sr * 0.55), Math.floor(usableLen * 0.22));
    const loopLen = Math.max(512, usableLen - xfade);
    const outBuf = ctx.createBuffer(1, loopLen, sr);
    const out = outBuf.getChannelData(0);
    for (let i = 0; i < loopLen; i++) out[i] = raw[trim + i];
    for (let i = 0; i < xfade; i++) {
      const angle = (i / xfade) * Math.PI * 0.5;
      out[i] = out[i] * Math.sin(angle) + raw[trim + loopLen + i] * Math.cos(angle);
    }
    return outBuf;
  }

  private drivePurrSample(target: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.purrSampleBuffer) return;
    if (target > 0.01 && ctx.state === 'suspended') void ctx.resume().catch(() => {});
    if (target > 0.01) {
      if (!this.purrSampleSource) {
        const src = ctx.createBufferSource();
        src.buffer = this.purrSampleBuffer;
        src.loop = true;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start();
        this.purrSampleSource = src;
        this.purrSampleGain = gain;
      }
      if (!this.purrSampleGain) return;
      this.currentIntensity = target;
      this.purrSampleGain.gain.setTargetAtTime(target * 0.5, ctx.currentTime, 0.14);
    } else {
      this.stopPurrSample();
    }
  }

  /** Fully stops and tears down the sampled purr loop (safe to call repeatedly). */
  private stopPurrSample(): void {
    this.currentIntensity = 0;
    const src = this.purrSampleSource;
    const gain = this.purrSampleGain;
    this.purrSampleSource = null;
    this.purrSampleGain = null;
    if (src) {
      try { src.onended = null; src.stop(); src.disconnect(); } catch { /* already stopped */ }
    }
    if (gain) {
      try { gain.disconnect(); } catch { /* ignore */ }
    }
  }


  /**
   * Gentle synthesized chime for the AI coding companion status changes.
   * `done` = rising two-note; `waiting` = soft single note; `error` = descending muted tone.
   */
  public playAgentNotice(kind: 'done' | 'waiting' | 'error'): void {
    if (!this.enabled) return;
    const ctx = this.getContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    try {
      const out = this.masterGain ?? ctx.destination;
      const t0 = ctx.currentTime + 0.01;
      const playNote = (freq: number, start: number, dur: number, type: OscillatorType, peak: number) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(peak, start + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(gain);
        gain.connect(out);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      if (kind === 'done') {
        playNote(587.33, t0, 0.16, 'sine', 0.09);
        playNote(880.0, t0 + 0.13, 0.22, 'sine', 0.085);
      } else if (kind === 'waiting') {
        playNote(659.25, t0, 0.24, 'sine', 0.075);
      } else {
        playNote(311.13, t0, 0.18, 'triangle', 0.085);
        playNote(246.94, t0 + 0.15, 0.26, 'triangle', 0.08);
      }
    } catch {
      // Autoplay blocked or audio graph unavailable — stay silent.
    }
  }

  // ---- Handover (老吴换班) yowl recording ----
  private getReadyContext(): AudioContext | null {
    if (!this.enabled) return null;
    const ctx = this.getContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    return ctx;
  }

  /** Independent output node for handover yowl so the purr masterGain (muted to 0 when idle) never silences it. */
  private getMasterOutput(ctx: AudioContext): AudioNode {
    if (!this.handoverOut) {
      this.handoverOut = ctx.createGain();
      this.handoverOut.gain.value = 1;
      this.handoverOut.connect(ctx.destination);
    }
    return this.handoverOut;
  }

  // ---- Churu treat (喂猫条) synthesized SFX ----
  private treatBlip(freq: number, dur: number, type: OscillatorType, peak: number, startFreq?: number): void {
    const ctx = this.getReadyContext();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + 0.005;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      if (startFreq !== undefined) {
        osc.frequency.setValueAtTime(startFreq, t0);
        osc.frequency.exponentialRampToValueAtTime(freq, t0 + dur);
      } else {
        osc.frequency.setValueAtTime(freq, t0);
      }
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(peak, t0 + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(this.getMasterOutput(ctx));
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    } catch {
      // Autoplay blocked — stay silent.
    }
  }

  /** Short wet "lick" tick. */
  public playTreatLick(): void {
    if (!this.enabled) return;
    this.treatBlip(880 + Math.random() * 260, 0.07, 'sine', 0.05, 520);
  }

  /** Satisfied rising finish. */
  public playTreatFinish(): void {
    if (!this.enabled) return;
    this.treatBlip(660, 0.16, 'sine', 0.07, 440);
    window.setTimeout(() => this.treatBlip(990, 0.2, 'sine', 0.06, 780), 90);
  }

  /** Playful paw swat. */
  public playTreatSwat(): void {
    if (!this.enabled) return;
    this.treatBlip(300, 0.1, 'triangle', 0.08, 460);
  }

  /** Short cartoon burp after eating a file. */
  public playBurp(): void {
    if (!this.enabled) return;
    this.treatBlip(120, 0.18, 'sawtooth', 0.09, 220);
    window.setTimeout(() => this.treatBlip(95, 0.22, 'sawtooth', 0.07, 180), 120);
  }

  private static async fetchAudioArrayBuffer(url: string): Promise<ArrayBuffer> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`audio fetch ${res.status}`);
    return res.arrayBuffer();
  }

  public prewarmHandoverYowl(): void {
    const ctx = this.getReadyContext();
    if (!ctx) return;
    this.prewarmHandoverYowlBuffer(ctx);
  }

  private prewarmHandoverYowlBuffer(ctx: AudioContext): void {
    if (this.yowlBuffer || this.yowlDecodePromise || this.yowlDecodeFailedCtx === ctx) return;
    const targetCtx = ctx;
    const task = (async () => {
      try {
        const url = new URL('./assets/audio/handover_yowl.mp3', import.meta.url).href;
        const ab = await CatAudio.fetchAudioArrayBuffer(url);
        const decoded = await targetCtx.decodeAudioData(ab);
        if (this.ctx !== targetCtx) return;
        this.yowlBuffer = decoded;
      } catch {
        if (this.ctx === targetCtx) this.yowlDecodeFailedCtx = targetCtx;
      }
    })().catch(() => {}).finally(() => {
      if (this.yowlDecodePromise === task) this.yowlDecodePromise = null;
    });
    this.yowlDecodePromise = task;
  }

  public stopHandoverYowl(): void {
    this.yowlRequest++;
    const src = this.yowlSource;
    const gain = this.yowlGain;
    this.yowlSource = null;
    this.yowlGain = null;
    if (src) {
      try { src.onended = null; src.stop(); src.disconnect(); } catch { /* already stopped */ }
    }
    if (gain) {
      try { gain.disconnect(); } catch { /* ignore */ }
    }
  }

  // Join the two quiet troughs around the repeated middle calls (source-sample positions at any device rate).
  private shortYowl(ctx: AudioContext, full: AudioBuffer): AudioBuffer {
    if (this.shortYowlBuffer) return this.shortYowlBuffer;
    const { sourceRate, leftCenter, rightCenter, crossfadeSamples } = SIAMESE_YOWL;
    const ratio = full.sampleRate / sourceRate;
    const left = Math.round((leftCenter - crossfadeSamples / 2) * ratio);
    const right = Math.round((rightCenter - crossfadeSamples / 2) * ratio);
    const fade = Math.round(crossfadeSamples * ratio);
    const result = ctx.createBuffer(full.numberOfChannels, full.length - (right - left), full.sampleRate);
    for (let channel = 0; channel < full.numberOfChannels; channel++) {
      const input = full.getChannelData(channel);
      const output = result.getChannelData(channel);
      output.set(input.subarray(0, left));
      for (let i = 0; i < fade; i++) {
        const blend = (1 - Math.cos(Math.PI * i / (fade - 1))) / 2;
        output[left + i] = input[left + i] * (1 - blend) + input[right + i] * blend;
      }
      output.set(input.subarray(right + fade), left + fade);
    }
    this.shortYowlBuffer = result;
    return result;
  }

  private playDecodedYowlBuffer(ctx: AudioContext, recording: AudioBuffer, shortTake: boolean): void {
    const buf = shortTake ? this.shortYowl(ctx, recording) : recording;
    const offset = 0.03;
    const t0 = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(0.46, t0 + 0.006);
    gain.gain.setValueAtTime(0.46, t0 + Math.max(0.05, buf.duration - offset - 0.14));
    gain.gain.linearRampToValueAtTime(0.0001, t0 + buf.duration - offset);
    src.connect(gain);
    gain.connect(this.getMasterOutput(ctx));
    this.yowlSource = src;
    this.yowlGain = gain;
    src.onended = () => {
      if (this.yowlSource === src) {
        this.yowlSource = null;
        this.yowlGain = null;
      }
      try { src.disconnect(); gain.disconnect(); } catch { /* ignore */ }
    };
    src.start(t0, offset);
  }

  /** Start the recorded warble on the first tail contact. Silently no-ops if the clip is unavailable. */
  public playHandoverSquabble(
    _newSpecies: 'cat' | 'other' = 'cat',
    _oldSpecies: 'cat' | 'other' = 'cat',
    recording: 'full' | 'short' = 'full',
  ): void {
    const ctx = this.getReadyContext();
    if (!ctx) return;
    this.stopHandoverYowl();
    const request = this.yowlRequest;
    try {
      if (this.yowlBuffer) {
        this.playDecodedYowlBuffer(ctx, this.yowlBuffer, recording === 'short');
        return;
      }
      if (this.yowlDecodeFailedCtx !== ctx) {
        this.prewarmHandoverYowlBuffer(ctx);
        const pending = this.yowlDecodePromise;
        if (pending) {
          void pending.then(() => {
            if (this.yowlRequest === request && this.enabled && this.ctx === ctx && this.yowlBuffer) {
              this.playDecodedYowlBuffer(ctx, this.yowlBuffer, recording === 'short');
            }
          });
        }
      }
    } catch {
      // Never throw on blocked autoplay or missing audio hardware.
    }
  }
}

export const catAudio = new CatAudio();
