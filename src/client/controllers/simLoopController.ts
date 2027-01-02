import type { FpsMode } from "../state/workspaceState";

export interface SimLoopCallbacks {
  getFpsMode(): FpsMode;
  getSpeedMultiplier(): number;
  onStep(dtSim: number, nowMs: number): void;
  onEffectiveFpsChange(fps: 60 | 30 | 20 | 15): void;
}

export class SimLoopController {
  public playing = false;
  public effectiveFps: 60 | 30 | 20 | 15 = 60;
  private emaFrameWorkMs = 4;
  private fpsOverStreak = 0;
  private fpsUnderStreak = 0;
  private rafId: number | null = null;
  private lastFrameTs = 0;

  constructor(private readonly callbacks: SimLoopCallbacks) {}

  public resetAdaptiveCounters(fps: 60 | 30 | 20 | 15 = 60): void {
    this.effectiveFps = fps;
    this.fpsOverStreak = 0;
    this.fpsUnderStreak = 0;
  }

  public start(): void {
    if (this.playing) return;
    this.playing = true;
    this.lastFrameTs = performance.now();

    const tick = (now: number) => {
      if (!this.playing) return;
      const mode = this.callbacks.getFpsMode();
      const targetFps = mode === "auto" ? this.effectiveFps : mode;
      const elapsedMs = now - this.lastFrameTs;
      if (elapsedMs < 1000 / targetFps) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.lastFrameTs = now;
      const workStart = performance.now();
      const dtSim = Math.min(elapsedMs / 1000, 0.2) * this.callbacks.getSpeedMultiplier();

      this.callbacks.onStep(dtSim, now);
      this.updateAdaptiveFps(mode, performance.now() - workStart);
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  public stop(): void {
    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private updateAdaptiveFps(mode: FpsMode, workMs: number): void {
    if (mode !== "auto") return;
    this.emaFrameWorkMs = this.emaFrameWorkMs * 0.85 + workMs * 0.15;
    let nextFps = this.effectiveFps;
    if (
      (this.effectiveFps === 60 && this.emaFrameWorkMs > 12) ||
      (this.effectiveFps === 30 && this.emaFrameWorkMs > 22) ||
      (this.effectiveFps === 20 && this.emaFrameWorkMs > 34)
    ) {
      this.fpsOverStreak++;
      this.fpsUnderStreak = 0;
      if (this.fpsOverStreak >= 8) {
        nextFps = this.effectiveFps === 60 ? 30 : this.effectiveFps === 30 ? 20 : 15;
        this.fpsOverStreak = 0;
      }
    } else if (
      (this.effectiveFps === 30 && this.emaFrameWorkMs < 5) ||
      (this.effectiveFps === 20 && this.emaFrameWorkMs < 11) ||
      (this.effectiveFps === 15 && this.emaFrameWorkMs < 18)
    ) {
      this.fpsUnderStreak++;
      this.fpsOverStreak = 0;
      if (this.fpsUnderStreak >= 25) {
        nextFps = this.effectiveFps === 15 ? 20 : this.effectiveFps === 20 ? 30 : 60;
        this.fpsUnderStreak = 0;
      }
    } else {
      this.fpsOverStreak = 0;
      this.fpsUnderStreak = 0;
    }
    if (nextFps !== this.effectiveFps) {
      this.effectiveFps = nextFps;
      this.callbacks.onEffectiveFpsChange(nextFps);
    }
  }
}
