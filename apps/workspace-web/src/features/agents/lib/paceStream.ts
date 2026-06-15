// 🎯 Streaming pacer — CLIENT-RENDER ONLY.
//
// Decouples the **arrival** of `assistant_delta` events (bursty, shaped by the model's decoding
// rate + NATS hiccups + TCP buffer flushes) from the **rendering** of those characters into the
// chat bubble. Pushes are queued into an internal tail; ticks drain N chars per RAF frame at an
// adaptive rate. Result: even if 200 chars arrive in one network frame, they paint over ~10
// frames instead of one — a steady typewriter that matches the model's *intent*, not the wire's
// jitter.
//
// 🚨 DO NOT RELOCATE THIS PACING LOGIC UPSTREAM.
// Voice TTS consumes the same `assistant_delta` events SERVER-SIDE
// (`services/runtime-api/src/presentation/routes/voiceS2sRoutes.ts:88-111`) — it taps NATS
// directly, not the chat WS or this module. Voice MUST stay instant; any worker-side or
// NATS-side pacing would break the voice contract. This module lives in the browser only, and
// only smooths the *rendered* chat bubble. Worker-side coalescing (the 50ms DeltaCoalescer in
// `agent-runtime/agent-worker/src/engines/streamReply.ts`) is the ONLY upstream smoothing.
//
// Contract:
//   pacer.push(text)                  // delta arrived; queue it. No render side-effect.
//   pacer.tick(nowMs?)  -> string     // call on RAF; returns chars to flush to render state.
//   pacer.flush(nowMs?) -> string     // call on turn_result; drains remainder so the committed
//                                     // message swap doesn't show truncated text. Idempotent.
//   pacer.size()        -> number     // tail length (debug / dev metrics).
//
// Rate model:
//   steady state: TARGET_CHARS_PER_SEC chars/sec (~80, between Claude effective ~184 c/s and
//                 GPT-mini ~120 c/s — leads slow models, follows fast). At 60Hz that's ~1.3 c/frame.
//   catch-up:     when tail.length ≥ CATCHUP_THRESHOLD (50), drain ceil(tail/20) per tick. Drains
//                 a 200-char burst over ~10 frames (~160ms).
//   dump:         when tail.length ≥ DUMP_THRESHOLD (500), flush the whole tail this tick. Network
//                 catch-up / huge burst recovery — don't fall further behind.
//   underrun:     tail empty → tick returns '' (caller stops RAF; re-arms on next push).
//   reduced-motion: every tick flushes everything immediately. Cursor blink still works.
//
// Pure module, no React, no DOM, no RAF — all timing controlled by caller. Test in isolation.

export interface PacerConfig {
  /** Steady-state target rate, chars per second. Default 80. */
  targetCharsPerSec?: number;
  /** When tail length reaches this, switch to catch-up draining. Default 50. */
  catchUpThreshold?: number;
  /** When tail length reaches this, dump the whole tail in one tick. Default 500. */
  dumpThreshold?: number;
  /** Override reduced-motion detection. If true, every tick flushes the whole tail. Default reads matchMedia. */
  reducedMotion?: boolean;
}

const DEFAULTS = {
  targetCharsPerSec: 80,
  catchUpThreshold: 50,
  dumpThreshold: 500,
};

/** Cap on per-tick elapsed time to prevent a backgrounded tab (RAF paused for seconds) from
 *  bursting a huge chunk when it resumes. Worst case after a long pause: drain at the catch-up
 *  rate until the tail is consumed. 100ms ≈ 6 frames worth of budget. */
const ELAPSED_CAP_MS = 100;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
  } catch {
    return false;
  }
}

export class StreamPacer {
  private tail = '';
  private lastTickMs = 0;
  private readonly cfg: Required<Omit<PacerConfig, 'reducedMotion'>> & { reducedMotion: boolean };

  constructor(config: PacerConfig = {}) {
    this.cfg = {
      targetCharsPerSec: config.targetCharsPerSec ?? DEFAULTS.targetCharsPerSec,
      catchUpThreshold: config.catchUpThreshold ?? DEFAULTS.catchUpThreshold,
      dumpThreshold: config.dumpThreshold ?? DEFAULTS.dumpThreshold,
      reducedMotion: config.reducedMotion ?? prefersReducedMotion(),
    };
  }

  push(text: string): void {
    if (!text) return;
    this.tail += text;
  }

  tick(nowMs: number = Date.now()): string {
    if (!this.tail) {
      this.lastTickMs = nowMs;
      return '';
    }
    if (this.cfg.reducedMotion) return this.flushInternal(nowMs);
    if (this.tail.length >= this.cfg.dumpThreshold) return this.flushInternal(nowMs);

    const elapsed = this.lastTickMs === 0
      ? 16
      : Math.max(1, Math.min(ELAPSED_CAP_MS, nowMs - this.lastTickMs));
    let n = Math.max(1, Math.round((this.cfg.targetCharsPerSec * elapsed) / 1000));
    if (this.tail.length >= this.cfg.catchUpThreshold) {
      n = Math.max(n, Math.ceil(this.tail.length / 20));
    }
    const take = Math.min(n, this.tail.length);
    const out = this.tail.slice(0, take);
    this.tail = this.tail.slice(take);
    this.lastTickMs = nowMs;
    return out;
  }

  flush(nowMs: number = Date.now()): string {
    return this.flushInternal(nowMs);
  }

  size(): number {
    return this.tail.length;
  }

  isReducedMotion(): boolean {
    return this.cfg.reducedMotion;
  }

  private flushInternal(nowMs: number): string {
    const out = this.tail;
    this.tail = '';
    this.lastTickMs = nowMs;
    return out;
  }
}
