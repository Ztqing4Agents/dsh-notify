/**
 * Custom notification sound: a short, soft WebAudio chime synthesized with one
 * oscillator (no audio asset, no data URI). Only used in `soundMode === 'custom'`,
 * where the Notification itself is `silent: true` so no system sound plays on top.
 *
 * Failure to start audio (no AudioContext, autoplay policy, closed context) is
 * swallowed: the visual notification is the primary channel and must not be affected.
 */

/** Minimal AudioParam contract (frequency). */
export interface AudioParamLike {
  value: number;
  setValueAtTime?: ((value: number, when: number) => void) | undefined;
  exponentialRampToValueAtTime?: ((value: number, when: number) => void) | undefined;
}

/** Minimal oscillator node contract. */
export interface OscillatorLike {
  type: string;
  frequency: AudioParamLike;
  connect(destination: unknown): void;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
  onended: (() => void) | null;
}

/** Minimal gain node contract. */
export interface GainLike {
  gain: {
    value: number;
    setValueAtTime(value: number, when: number): void;
    exponentialRampToValueAtTime(value: number, when: number): void;
  };
  connect(destination: unknown): void;
}

/** Minimal audio context contract. */
export interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  close(): Promise<void>;
  createOscillator(): OscillatorLike;
  createGain(): GainLike;
}

/** Constructor shape of AudioContext. */
export interface AudioContextCtor {
  new (): AudioContextLike;
}

/** Injectable dependencies of the audio player. */
export interface AudioPlayerOptions {
  /** Resolver for the AudioContext constructor; defaults to the ambient one. */
  getAudioContextCtor?: (() => AudioContextCtor | undefined) | undefined;
  /** Observer for diagnostics (e.g. play attempts). */
  onDiagnostic?: ((message: string) => void) | undefined;
}

/** Audio player handle. */
export interface AudioPlayer {
  /** Whether a custom chime should play for this sound mode. */
  shouldPlay(soundMode: 'system' | 'off' | 'custom'): boolean;
  /** Play the chime once (only for `custom`); returns whether an oscillator was started. */
  play(soundMode: 'system' | 'off' | 'custom'): boolean;
  /** Close the audio context. Idempotent. */
  dispose(): void;
}

/** Tone parameters: a brief, quiet two-step chime. */
const TONE = {
  startHz: 880,
  endHz: 1318.5,
  durationSeconds: 0.16,
  gain: 0.05,
  fadeSeconds: 0.14,
} as const;

/** Resolve the ambient AudioContext constructor, or undefined. */
function ambientAudioContext(): AudioContextCtor | undefined {
  try {
    const scope = globalThis as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
    const ctor = scope.AudioContext ?? scope.webkitAudioContext;
    return ctor === undefined ? undefined : ctor;
  } catch {
    return undefined;
  }
}

/**
 * Create the audio player.
 *
 * @param options - injectable AudioContext constructor.
 * @returns the audio player.
 */
export function createAudioPlayer(options: AudioPlayerOptions = {}): AudioPlayer {
  const ctorOf = options.getAudioContextCtor ?? ambientAudioContext;
  let context: AudioContextLike | null = null;
  let disposed = false;

  const ensureContext = (): AudioContextLike | null => {
    if (context !== null) return context;
    const Ctor = ctorOf();
    if (Ctor === undefined) return null;
    try {
      context = new Ctor();
      return context;
    } catch {
      return null;
    }
  };

  return {
    shouldPlay(soundMode): boolean {
      return soundMode === 'custom';
    },
    play(soundMode): boolean {
      if (disposed || soundMode !== 'custom') return false;
      const ctx = ensureContext();
      if (ctx === null) {
        options.onDiagnostic?.('audio-unavailable');
        return false;
      }
      try {
        if (ctx.state === 'suspended') {
          // Autoplay policy may reject resume(); a rejected promise must not leak.
          void Promise.resolve(ctx.resume()).catch(() => undefined);
        }
        const start = ctx.currentTime + 0.01;
        const end = start + TONE.durationSeconds;
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = 'sine';
        oscillator.onended = (): void => {
          try {
            oscillator.disconnect();
          } catch {
            // already disconnected
          }
        };
        gain.gain.setValueAtTime(TONE.gain, start);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + TONE.fadeSeconds);
        // A gentle rise: the pitch ramps from startHz to endHz across the short chime.
        const frequency = oscillator.frequency;
        frequency.value = TONE.startHz;
        if (typeof frequency.setValueAtTime === 'function') {
          frequency.setValueAtTime(TONE.startHz, start);
          if (typeof frequency.exponentialRampToValueAtTime === 'function') {
            frequency.exponentialRampToValueAtTime(TONE.endHz, end);
          }
        }
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start(start);
        oscillator.stop(end);
        options.onDiagnostic?.('audio-played');
        return true;
      } catch {
        options.onDiagnostic?.('audio-failed');
        return false;
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (context !== null) {
        const current = context;
        context = null;
        try {
          void Promise.resolve(current.close()).catch(() => undefined);
        } catch {
          // Closing an already-closed context is harmless.
        }
      }
    },
  };
}
