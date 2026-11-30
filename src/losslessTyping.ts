/**
 * Lossless sampled typing / click sounds (ported from upstream KuroCat v5.1.x `audio.ts`).
 *
 * Loads the bundled mp3 samples in `assets/audio/typing/` via Vite's `import.meta.glob` and
 * plays them with light randomisation + stereo panning. Independent from the synthesised
 * switch-feel sounds in `inputSounds.ts`; callers pick whichever set the user enabled.
 */

export type TypingSoundSlot =
  | 'k0' | 'k1' | 'k2' | 'k3' | 'k4' | 'k5' | 'k6' | 'k7'
  | 'up0' | 'up1' | 'up2' | 'up3'
  | 'space0' | 'space1' | 'space_up'
  | 'enter' | 'enter_up' | 'backspace'
  | 'mouse_down0' | 'mouse_up0' | 'mouse_down1';

const KEY_DOWN_SLOTS: readonly TypingSoundSlot[] = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7'];
const KEY_UP_SLOTS: readonly TypingSoundSlot[] = ['up0', 'up1', 'up2', 'up3'];

const TYPING_SOUND_URLS = import.meta.glob<string>('./assets/audio/typing/*.mp3', {
  eager: true,
  import: 'default',
  query: '?url',
});

function getTypingSoundUrl(slot: TypingSoundSlot): string | undefined {
  return TYPING_SOUND_URLS[`./assets/audio/typing/${slot}.mp3`];
}

function randRange(a: number, b: number): number {
  return a + Math.random() * (b - a);
}

export class LosslessTyping {
  private buffers: Map<TypingSoundSlot, AudioBuffer> | null = null;
  private loading: Promise<void> | null = null;
  private keyDownIndex = 0;
  private keyUpIndex = 0;
  private spaceIndex = 0;
  private volume = 1;
  private privacy = false;

  constructor(private readonly context: () => AudioContext | null) {}

  public setVolume(v: number): void {
    this.volume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
  }

  public setPrivacy(active: boolean): void {
    this.privacy = active;
  }

  /** Decode all bundled samples once; safe to call repeatedly. */
  public prewarm(): void {
    if (this.buffers || this.loading) return;
    const ctx = this.context();
    if (!ctx) return;
    const buffers = new Map<TypingSoundSlot, AudioBuffer>();
    this.buffers = buffers;
    const slots = Object.keys(TYPING_SOUND_URLS)
      .map((p) => p.replace('./assets/audio/typing/', '').replace('.mp3', '') as TypingSoundSlot);
    this.loading = Promise.all(
      slots.map(async (slot) => {
        const url = getTypingSoundUrl(slot);
        if (!url) return;
        try {
          const res = await fetch(url);
          const arr = await res.arrayBuffer();
          const buf = await ctx.decodeAudioData(arr);
          buffers.set(slot, buf);
        } catch {
          // Skip a missing/corrupt sample; other slots still work.
        }
      }),
    ).then(() => {
      this.loading = null;
    });
  }

  public playKeyDown(vk: number, pan = 0): void {
    let slot: TypingSoundSlot;
    if (vk === 0x20) slot = this.spaceIndex++ % 2 === 0 ? 'space0' : 'space1';
    else if (vk === 0x0d || vk === 0x10d) slot = 'enter';
    else if (vk === 0x08) slot = 'backspace';
    else slot = KEY_DOWN_SLOTS[this.keyDownIndex++ % KEY_DOWN_SLOTS.length];
    this.play(slot, 0.58 * randRange(0.93, 1.05), randRange(0.985, 1.015), pan);
  }

  public playKeyUp(vk: number, pan = 0): void {
    let slot: TypingSoundSlot;
    if (vk === 0x20) slot = 'space_up';
    else if (vk === 0x0d || vk === 0x10d) slot = 'enter_up';
    else slot = KEY_UP_SLOTS[this.keyUpIndex++ % KEY_UP_SLOTS.length];
    this.play(slot, 0.52 * randRange(0.93, 1.05), randRange(0.985, 1.015), pan);
  }

  public playMouseDown(button: string): void {
    const isAlt = button === 'right' || button === 'middle';
    const slot: TypingSoundSlot = isAlt ? 'mouse_down1' : 'mouse_down0';
    const rate = isAlt ? randRange(0.96, 0.99) : randRange(0.985, 1.015);
    this.play(slot, 0.44 * randRange(0.94, 1.04), rate, 0.24);
  }

  public playMouseUp(_button: string): void {
    this.play('mouse_up0', 0.48 * randRange(0.94, 1.04), randRange(0.985, 1.015), 0.24);
  }

  private play(slot: TypingSoundSlot, gain: number, playbackRate: number, pan: number): void {
    if (this.privacy || this.volume === 0) return;
    const ctx = this.context();
    if (!ctx || ctx.state !== 'running') return;
    if (!this.buffers) {
      this.prewarm();
      return;
    }
    const buf = this.buffers.get(slot);
    if (!buf) return;
    try {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = playbackRate;
      const gainNode = ctx.createGain();
      gainNode.gain.value = gain * this.volume;
      let panNode: StereoPannerNode | null = null;
      const clampedPan = Number.isFinite(pan) ? Math.max(-0.38, Math.min(0.38, pan)) : 0;
      if (Math.abs(clampedPan) > 0.001 && typeof ctx.createStereoPanner === 'function') {
        try {
          panNode = ctx.createStereoPanner();
          panNode.pan.value = clampedPan;
        } catch {
          panNode = null;
        }
      }
      src.connect(gainNode);
      if (panNode) {
        gainNode.connect(panNode);
        panNode.connect(ctx.destination);
      } else {
        gainNode.connect(ctx.destination);
      }
      src.onended = () => {
        try {
          src.disconnect();
          gainNode.disconnect();
          panNode?.disconnect();
        } catch {
          // ignore
        }
      };
      src.start();
    } catch {
      // Never throw on blocked autoplay or missing audio hardware.
    }
  }
}
