/**
 * 優先度付き段階計算スケジューラ（Tier 1: 毎フレーム / Tier 2: 指令表 / Tier 3: スジ図動的層）。
 * トラブル発生・遅延連鎖時でも同一フレームへ重い UI 再描画が集中しないようフレームを分散し、
 * 処理負荷に応じて下位優先タスクの間隔を動的に緩和する。
 */
export interface FramePriorityBudgetConfig {
  dispatchBaseIntervalMs: number;
  diagramBaseIntervalMs: number;
}

export interface FramePriorityDecision {
  runDispatch: boolean;
  runDiagramDynamic: boolean;
}

export class FramePriorityScheduler {
  private lastDispatchTs = 0;
  private lastDiagramTs = 0;
  private emaWorkMs = 4;

  constructor(
    private readonly config: FramePriorityBudgetConfig = {
      dispatchBaseIntervalMs: 350,
      diagramBaseIntervalMs: 500,
    },
  ) {}

  public recordFrameWorkMs(workMs: number): void {
    this.emaWorkMs = this.emaWorkMs * 0.8 + Math.max(0, workMs) * 0.2;
  }

  public getLoadFactor(activeIncidentCount: number, delayedTrainCount: number): number {
    let factor = 1;
    if (this.emaWorkMs > 24) factor = 2.4;
    else if (this.emaWorkMs > 16) factor = 1.8;
    else if (this.emaWorkMs > 10) factor = 1.35;
    if (activeIncidentCount > 0 && delayedTrainCount >= 12) {
      factor = Math.max(factor, 1.5);
    }
    return factor;
  }

  /**
   * 同一フレームで Tier 2（運行整理）と Tier 3（スジ図動的層）を同時実行せず、
   * 優先順位順に 1 フレームあたり最大 1 タスクずつ段階実行する。
   */
  public decide(
    nowMs: number,
    opts: {
      dispatchVisible: boolean;
      diagramVisible: boolean;
      activeIncidentCount: number;
      delayedTrainCount: number;
    },
  ): FramePriorityDecision {
    const load = this.getLoadFactor(opts.activeIncidentCount, opts.delayedTrainCount);
    const dispatchInterval = this.config.dispatchBaseIntervalMs * load;
    const diagramInterval = this.config.diagramBaseIntervalMs * load;

    // 優先度 2: 運行整理パネル（指令操作に直結するためスジ図動的層より優先）
    if (opts.dispatchVisible && nowMs - this.lastDispatchTs >= dispatchInterval) {
      this.lastDispatchTs = nowMs;
      return { runDispatch: true, runDiagramDynamic: false };
    }

    // 優先度 3: スジ図動的層（実績スジ・予測スジ）を別フレームへ分散
    if (opts.diagramVisible && nowMs - this.lastDiagramTs >= diagramInterval) {
      this.lastDiagramTs = nowMs;
      return { runDispatch: false, runDiagramDynamic: true };
    }

    return { runDispatch: false, runDiagramDynamic: false };
  }

  public reset(): void {
    this.lastDispatchTs = 0;
    this.lastDiagramTs = 0;
    this.emaWorkMs = 4;
  }
}
