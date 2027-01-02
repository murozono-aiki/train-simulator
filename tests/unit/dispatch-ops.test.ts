import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { computeTrainLengthM } from "../../src/core/control";
import { generateProceduralDemandMap } from "../../src/core/demand";
import {
  applyDispatchAction,
  computeTrainManualHazardOverlay,
  createInitialSimulationState,
  fastForwardSimulationTo,
  getParkedConsistDetails,
  getSwitchBranchOptions,
  getTrainEffectiveManualMode,
  getTrainTurnbackStopCandidates,
  getTurnbackDestinationCandidates,
  getTurnbackTakeoverCandidates,
  getUpcomingSwitchesForTrain,
  resolveManualTrainStationOrDepotNode,
  stepSimulation,
} from "../../src/core/simulation";
import { getNodeGroupId } from "../../src/core/topology";

describe("v1.6.0: anti-warp, future-station hold, turnback duty assignment, and manual special ops", () => {
  it("prevents reverse/warp on SHORT_TURN (rejects passed stops, maintains zero-warp continuity to turnback station)", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 7 * 3600 + 15 * 60);

    // 走行中で途中駅をまだ2駅以上残す列車を探す
    let runner = sim.trains.find(
      (t) =>
        t.status === "running" &&
        !t.cancelled &&
        t.currentStopIndex >= 1 &&
        t.currentStopIndex + 2 < t.effectiveStops.length,
    );
    for (let s = 0; !runner && s < 240; s++) {
      sim = stepSimulation(sim, graph, 2);
      runner = sim.trains.find(
        (t) =>
          t.status === "running" &&
          !t.cancelled &&
          t.currentStopIndex >= 1 &&
          t.currentStopIndex + 2 < t.effectiveStops.length,
      );
    }
    expect(runner).toBeTruthy();
    if (!runner) return;

    const beforeLen = runner.effectiveStops.length;
    // 1) すでに発車・通過済みの過去駅を指定した山切りは拒否され、駅リストが壊れない
    const passedNodeId = runner.effectiveStops[0].nodeId;
    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: runner.trainId,
      stopIndex: 0,
      turnbackNodeId: passedNodeId,
    });
    expect(sim.trains.find((t) => t.trainId === runner.trainId)!.effectiveStops.length).toBe(beforeLen);

    // 2) 先の途中駅で山切りすると、現在エッジ・進行方向を維持したままワープせず到着する
    const targetIdx = runner.currentStopIndex + 1;
    const targetNodeId = runner.effectiveStops[targetIdx].nodeId;
    const prevEdgeId = runner.edgeId;
    const prevReversed = runner.edgeReversed;
    let prevPos = { ...runner.position };

    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: runner.trainId,
      stopIndex: targetIdx,
      turnbackNodeId: targetNodeId,
    });
    const afterCmd = sim.trains.find((t) => t.trainId === runner.trainId)!;
    expect(afterCmd.effectiveStops.length).toBe(targetIdx + 1);
    expect(afterCmd.edgeId).toBe(prevEdgeId);
    expect(afterCmd.edgeReversed).toBe(prevReversed);

    // 1秒刻みで進めて、毎ステップの移動距離が物理上限（<= 60m/s）を超えない（ワープゼロ）ことを確認
    let reachedShortTurn = false;
    for (let s = 0; s < 480; s++) {
      sim = stepSimulation(sim, graph, 1);
      const cur = sim.trains.find((t) => t.trainId === runner.trainId)!;
      if (cur.status === "returned") {
        reachedShortTurn = true;
        break;
      }
      const stepDist = Math.hypot(cur.position.x - prevPos.x, cur.position.y - prevPos.y);
      expect(stepDist).toBeLessThan(65);
      prevPos = { ...cur.position };
    }
    expect(reachedShortTurn).toBe(true);
  }, 20000);

  it("holds a train automatically upon arriving at a specified future station (HOLD_AT_STATION / CANCEL_HOLD_AT_STATION)", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 6 * 3600 + 30 * 60);

    const runner = sim.trains.find(
      (t) =>
        t.status === "running" &&
        !t.cancelled &&
        t.currentStopIndex + 2 < t.effectiveStops.length &&
        !t.effectiveStops[t.currentStopIndex + 1].pass,
    );
    expect(runner).toBeTruthy();
    if (!runner) return;

    const targetIdx = runner.currentStopIndex + 1;
    // 予約→解除→再予約が正しく反映される
    sim = applyDispatchAction(sim, graph, {
      type: "HOLD_AT_STATION",
      trainId: runner.trainId,
      stopIndex: targetIdx,
    });
    expect(sim.trains.find((t) => t.trainId === runner.trainId)!.effectiveStops[targetIdx].holdOnArrival).toBe(true);

    sim = applyDispatchAction(sim, graph, {
      type: "CANCEL_HOLD_AT_STATION",
      trainId: runner.trainId,
      stopIndex: targetIdx,
    });
    expect(sim.trains.find((t) => t.trainId === runner.trainId)!.effectiveStops[targetIdx].holdOnArrival).toBe(false);

    sim = applyDispatchAction(sim, graph, {
      type: "HOLD_AT_STATION",
      trainId: runner.trainId,
      stopIndex: targetIdx,
    });

    // 到着するまで進めると自動で抑止（heldByUser=true, 速度0）になる
    let heldAtTarget = false;
    for (let s = 0; s < 420; s++) {
      sim = stepSimulation(sim, graph, 1);
      const cur = sim.trains.find((t) => t.trainId === runner.trainId)!;
      if (cur.currentStopIndex === targetIdx && cur.heldByUser) {
        heldAtTarget = true;
        expect(cur.speedKmh).toBe(0);
        break;
      }
    }
    expect(heldAtTarget).toBe(true);
  }, 20000);

  it("assigns a newly created return train or takes over an existing scheduled train after turnback without warping", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 7 * 3600 + 10 * 60);

    // 1) 新規折返し列車作成（create_new）の検証
    const runner = sim.trains.find(
      (t) =>
        t.status === "running" &&
        !t.cancelled &&
        !t.isDeadhead &&
        t.currentStopIndex + 2 < t.effectiveStops.length,
    );
    expect(runner).toBeTruthy();
    if (!runner) return;

    const tbIdx = runner.currentStopIndex + 1;
    const tbNodeId = runner.effectiveStops[tbIdx].nodeId;
    const destCands = getTurnbackDestinationCandidates(graph, tbNodeId);
    expect(destCands.length).toBeGreaterThan(0);

    const prevCount = sim.trains.length;
    const depSec = Math.max(sim.timeSec + 180, runner.effectiveStops[tbIdx].arrivalSec + 90);
    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: runner.trainId,
      stopIndex: tbIdx,
      turnbackNodeId: tbNodeId,
      assignment: {
        mode: "create_new",
        destinationNodeId: destCands[0].nodeId,
        departureSec: depSec,
        trainClass: "local",
      },
    });
    expect(sim.trains.length).toBe(prevCount + 1);
    const newTrain = sim.trains[sim.trains.length - 1];
    expect(newTrain.trainsetId).toBe(runner.trainsetId);
    expect(newTrain.effectiveStops[0].nodeId).toBe(tbNodeId);
    expect(newTrain.effectiveStops[newTrain.effectiveStops.length - 1].nodeId).toBe(destCands[0].nodeId);

    // 2) 既存運用引継ぎ（takeover・出発番線自動変更含む）の検証
    const secondRunner = sim.trains.find(
      (t) =>
        t.trainId !== runner.trainId &&
        t.status === "running" &&
        !t.cancelled &&
        !t.isDeadhead &&
        t.currentStopIndex + 1 < t.effectiveStops.length,
    );
    if (secondRunner) {
      const tbIdx2 = secondRunner.currentStopIndex + 1;
      const tbNodeId2 = secondRunner.effectiveStops[tbIdx2].nodeId;
      const takeCands = getTurnbackTakeoverCandidates(sim, graph, secondRunner.trainId, tbNodeId2);
      if (takeCands.length > 0) {
        const picked = takeCands[0];
        sim = applyDispatchAction(sim, graph, {
          type: "SHORT_TURN",
          trainId: secondRunner.trainId,
          stopIndex: tbIdx2,
          turnbackNodeId: tbNodeId2,
          assignment: {
            mode: "takeover",
            targetTrainId: picked.trainId,
            overrideDeparturePlatform: true,
          },
        });
        const taken = sim.trains.find((t) => t.trainId === picked.trainId)!;
        expect(taken.trainsetId).toBe(secondRunner.trainsetId);
        // 引継ぎ列車の発駅ノードが到着番線（tbNodeId2）と物理一致していること（ワープゼロ保証）
        expect(taken.effectiveStops[0].nodeId).toBe(tbNodeId2);
        expect(getNodeGroupId(graph, taken.effectiveStops[0].nodeId)).toBe(getNodeGroupId(graph, tbNodeId2));
      }
    }
  }, 20000);

  it("supports manual special ops: signal/switch overrides with interlocking, in-place reverse with 25km/h limit, and docking back at station", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 6 * 3600 + 45 * 60);

    // 走行中（速度 > 10km/h）の列車を選ぶ
    const runner = sim.trains.find(
      (t) => t.status === "running" && !t.cancelled && t.speedKmh > 10 && t.edgeId,
    );
    expect(runner).toBeTruthy();
    if (!runner) return;

    // 1) 走行中の進行方向反転は拒否される
    const revBefore = Boolean(runner.manualReverse);
    sim = applyDispatchAction(sim, graph, { type: "MANUAL_REVERSE_DIRECTION", trainId: runner.trainId });
    expect(Boolean(sim.trains.find((t) => t.trainId === runner.trainId)!.manualReverse)).toBe(revBefore);

    // 2) 手動運転ON → 停止させる
    sim = applyDispatchAction(sim, graph, { type: "TOGGLE_MANUAL_MODE", trainId: runner.trainId, enabled: true });
    for (let s = 0; s < 40; s++) {
      sim = stepSimulation(sim, graph, 1);
      if (sim.trains.find((t) => t.trainId === runner.trainId)!.speedKmh <= 0.1) break;
    }
    const stoppedTr = sim.trains.find((t) => t.trainId === runner.trainId)!;
    expect(stoppedTr.speedKmh).toBeLessThanOrEqual(0.5);
    const posBeforeRev = { ...stoppedTr.position };
    const edgeBeforeRev = stoppedTr.edgeId;

    // 3) 停車中に進行方向を反転 → 車体は動かず後尾運転台へ正確にエンド交換（直線距離 ≒ 編成全長、再反転で元の先頭座標へ完全一致）
    sim = applyDispatchAction(sim, graph, { type: "MANUAL_REVERSE_DIRECTION", trainId: runner.trainId });
    const afterRev = sim.trains.find((t) => t.trainId === runner.trainId)!;
    expect(afterRev.manualReverse).toBe(true);
    const trainLenM = computeTrainLengthM(stoppedTr.cars);
    const cabSwapDist = Math.hypot(afterRev.position.x - posBeforeRev.x, afterRev.position.y - posBeforeRev.y);
    expect(cabSwapDist).toBeLessThanOrEqual(trainLenM + 5);

    // 一度順方向へ戻すと先頭座標が元の位置近傍へ戻る（同一エッジ収容時）
    if (afterRev.edgeId === edgeBeforeRev) {
      expect(Math.abs(cabSwapDist - trainLenM)).toBeLessThan(15);
    }

    // 4) 信号無視（無閉塞）ON＋手動発車 → 自動で 25km/h 上限が適用されつつワープなく退行する
    sim = applyDispatchAction(sim, graph, { type: "TOGGLE_SIGNAL_OVERRIDE", trainId: runner.trainId, enabled: true });
    sim = applyDispatchAction(sim, graph, { type: "MANUAL_DRIVE_COMMAND", trainId: runner.trainId, command: "proceed" });

    let maxReverseSpeed = 0;
    let movedDistance = 0;
    let prevPos = { ...afterRev.position };
    for (let s = 0; s < 35; s++) {
      sim = stepSimulation(sim, graph, 1);
      const cur = sim.trains.find((t) => t.trainId === runner.trainId)!;
      maxReverseSpeed = Math.max(maxReverseSpeed, cur.speedKmh);
      const stepD = Math.hypot(cur.position.x - prevPos.x, cur.position.y - prevPos.y);
      expect(stepD).toBeLessThan(20); // 25km/h (~6.94m/s) 以下なので 1s で絶対に飛ばない
      movedDistance += stepD;
      prevPos = { ...cur.position };
      if (cur.manualArrivedNodeId) break;
    }
    expect(maxReverseSpeed).toBeGreaterThan(2);
    expect(maxReverseSpeed).toBeLessThanOrEqual(25.2);
    expect(movedDistance).toBeGreaterThan(15);

    // 5) 手動信号オーバーライド（R / YY / G / auto）の動作確認
    const anySignal = (graph.signals ?? [])[0];
    expect(anySignal).toBeTruthy();
    if (anySignal) {
      sim = applyDispatchAction(sim, graph, { type: "SET_MANUAL_SIGNAL", signalId: anySignal.id, mode: "R" });
      expect(sim.manualSignalOverrides?.[anySignal.id]).toBe("R");
      sim = stepSimulation(sim, graph, 1);
      expect(sim.signalAspects?.[anySignal.id]?.aspect).toBe("R");

      sim = applyDispatchAction(sim, graph, { type: "SET_MANUAL_SIGNAL", signalId: anySignal.id, mode: "auto" });
      expect(sim.manualSignalOverrides?.[anySignal.id]).toBeUndefined();
    }

    // 6) 手動分岐器オーバーライドの動作確認
    const swNode = graph.nodes.find((n) => getSwitchBranchOptions(graph, n.id).length >= 2);
    expect(swNode).toBeTruthy();
    if (swNode) {
      const opts = getSwitchBranchOptions(graph, swNode.id);
      sim = applyDispatchAction(sim, graph, {
        type: "SET_MANUAL_SWITCH",
        nodeId: swNode.id,
        targetEdgeId: opts[0].edgeId,
      });
      // 在線していなければ手動鎖錠される（在線中ならインターロックログが記録される）
      const locked = sim.manualSwitchOverrides?.[swNode.id];
      const interlockWarn = sim.logs[sim.logs.length - 1]?.message.includes("転換不可");
      expect(locked === opts[0].edgeId || interlockWarn).toBe(true);
    }
  }, 20000);
});

describe("v1.7.0: specific-train manual drive modes, guardrails, auto-revert, bulk clear, and hazard overlay", () => {
  it("enforces non_block guardrails (confirmation & <=25km/h) and allows 25km/h red-signal bypass when confirmed", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 6 * 3600 + 45 * 60);

    // 1) 高速走行中（> 30km/h）の列車で無閉塞切替を試みると確認未了・速度超過のどちらでも拒否される
    const fastRunner = sim.trains.find((t) => t.status === "running" && !t.cancelled && t.speedKmh > 30);
    expect(fastRunner).toBeTruthy();
    if (!fastRunner) return;

    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: fastRunner.trainId,
      mode: "non_block",
      scope: "timed",
      durationSec: 60,
      confirmed: false,
    });
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === fastRunner.trainId)!)).toBe("auto");

    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: fastRunner.trainId,
      mode: "non_block",
      scope: "timed",
      durationSec: 60,
      confirmed: true,
    });
    // 高速走行中のためガードレールで拒否される
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === fastRunner.trainId)!)).toBe("auto");
    expect(sim.logs[sim.logs.length - 1]?.message).toContain("指令拒否");

    // 2) 手動進路（manual_route）は走行中でも即座に切替可能
    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: fastRunner.trainId,
      mode: "manual_route",
      scope: "until_turnback",
    });
    const afterMr = sim.trains.find((t) => t.trainId === fastRunner.trainId)!;
    expect(getTrainEffectiveManualMode(afterMr)).toBe("manual_route");
    expect(afterMr.manualScope).toBe("until_turnback");

    // 3) 停車中・低速列車に対して confirmed: true で non_block へ切替すると、赤信号でも 25km/h 上限で徐行進行できる
    const stoppedOrSlow = sim.trains.find(
      (t) =>
        t.trainId !== fastRunner.trainId &&
        !t.cancelled &&
        (t.status === "stopped" || (t.status === "running" && t.speedKmh <= 25)) &&
        t.edgeId,
    );
    expect(stoppedOrSlow).toBeTruthy();
    if (!stoppedOrSlow) return;

    // 対象列車の前方信号をすべて手動赤(R)にする
    const curEdgeSignals = (graph.signals ?? []).filter((s) => s.edgeId === stoppedOrSlow.edgeId);
    for (const sig of curEdgeSignals) {
      sim = applyDispatchAction(sim, graph, { type: "SET_MANUAL_SIGNAL", signalId: sig.id, mode: "R" });
    }

    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: stoppedOrSlow.trainId,
      mode: "non_block",
      scope: "timed",
      durationSec: 25,
      confirmed: true,
    });
    const nbTrain = sim.trains.find((t) => t.trainId === stoppedOrSlow.trainId)!;
    expect(getTrainEffectiveManualMode(nbTrain)).toBe("non_block");
    expect(nbTrain.manualOverrideUntilSec).toBe(sim.timeSec + 25);

    // 10秒進めて 25km/h 上限が守られることを確認
    let maxSpeed = 0;
    for (let s = 0; s < 10; s++) {
      sim = stepSimulation(sim, graph, 1);
      const cur = sim.trains.find((t) => t.trainId === stoppedOrSlow.trainId)!;
      maxSpeed = Math.max(maxSpeed, cur.speedKmh);
    }
    expect(maxSpeed).toBeLessThanOrEqual(25.5);

    // 残り 18 秒以上進めると時限自動復帰（[自動復帰] ログ出力 & AUTO 復帰 & バイパス解除）が発生すること
    for (let s = 0; s < 20; s++) {
      sim = stepSimulation(sim, graph, 1);
    }
    const reverted = sim.trains.find((t) => t.trainId === stoppedOrSlow.trainId)!;
    expect(getTrainEffectiveManualMode(reverted)).toBe("auto");
    expect(reverted.manualOverrideUntilSec).toBeUndefined();
    expect(reverted.autoOvertakeBypassUntilSec).toBeUndefined();
    expect(sim.logs.some((l) => l.message.includes("[自動復帰]") && l.message.includes(reverted.number))).toBe(true);
  }, 20000);

  it("auto-reverts next_station scope on arrival, supports bulk clear actions, and computes hazard overlay", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 6 * 3600 + 35 * 60);

    const active = sim.trains.filter((t) => !t.cancelled && (t.status === "running" || t.status === "stopped") && t.edgeId);
    expect(active.length).toBeGreaterThanOrEqual(2);
    const tA = active[0];
    const tB = active.find((t) => t.trainId !== tA.trainId && t.speedKmh <= 25) ?? active[1];

    // tA を manual_route (next_station) に、tB を停車→non_block (train) に設定
    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: tA.trainId,
      mode: "manual_route",
      scope: "next_station",
    });

    // ハザードオーバーレイ取得確認
    const ovA = computeTrainManualHazardOverlay(sim, graph, tA.trainId);
    expect(ovA).toBeTruthy();
    expect(ovA!.mode).toBe("manual_route");
    expect(ovA!.plannedEdgeIds.length).toBeGreaterThanOrEqual(1);
    expect(ovA!.cautionEdgeIds.length).toBe(0);

    // tB が走行中なら抑止/手動停止させてから non_block に切替
    if (sim.trains.find((t) => t.trainId === tB.trainId)!.speedKmh > 25) {
      sim = applyDispatchAction(sim, graph, { type: "TOGGLE_MANUAL_MODE", trainId: tB.trainId, enabled: true });
      for (let s = 0; s < 40; s++) {
        sim = stepSimulation(sim, graph, 1);
        if (sim.trains.find((t) => t.trainId === tB.trainId)!.speedKmh <= 0.5) break;
      }
      sim = applyDispatchAction(sim, graph, { type: "TOGGLE_MANUAL_MODE", trainId: tB.trainId, enabled: false });
    }
    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: tB.trainId,
      mode: "non_block",
      scope: "train",
      confirmed: true,
    });
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === tB.trainId)!)).toBe("non_block");

    const ovB = computeTrainManualHazardOverlay(sim, graph, tB.trainId);
    expect(ovB).toBeTruthy();
    expect(ovB!.mode).toBe("non_block");
    expect(ovB!.cautionEdgeIds.length).toBeGreaterThanOrEqual(1);

    // CLEAR_ALL_NON_BLOCK: non_block のみ解除し、manual_route (tA) は維持される
    sim = applyDispatchAction(sim, graph, { type: "CLEAR_ALL_NON_BLOCK" });
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === tB.trainId)!)).toBe("auto");
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === tA.trainId)!)).toBe("manual_route");

    // REVERT_ALL_MANUAL_TO_AUTO: 残りの manual_route も全て自動復帰する
    sim = applyDispatchAction(sim, graph, { type: "REVERT_ALL_MANUAL_TO_AUTO" });
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === tA.trainId)!)).toBe("auto");

    // next_station スコープ: 次停車駅へ到着すると自動復帰すること
    const runner = sim.trains.find(
      (t) =>
        t.status === "running" &&
        !t.cancelled &&
        t.currentStopIndex + 1 < t.effectiveStops.length &&
        !t.effectiveStops[t.currentStopIndex + 1].pass,
    );
    expect(runner).toBeTruthy();
    if (!runner) return;
    sim = applyDispatchAction(sim, graph, {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: runner.trainId,
      mode: "manual_route",
      scope: "next_station",
    });
    expect(getTrainEffectiveManualMode(sim.trains.find((t) => t.trainId === runner.trainId)!)).toBe("manual_route");

    let revertedOnArrival = false;
    for (let s = 0; s < 420; s++) {
      sim = stepSimulation(sim, graph, 1);
      const cur = sim.trains.find((t) => t.trainId === runner.trainId)!;
      if (getTrainEffectiveManualMode(cur) === "auto") {
        revertedOnArrival = true;
        break;
      }
    }
    expect(revertedOnArrival).toBe(true);
    expect(sim.logs.some((l) => l.message.includes("[自動復帰]") && l.message.includes(runner.number))).toBe(true);
  }, 20000);
});

describe("v1.9.1: route-ordered manual switches & 2-platform-3-track physical turnback candidates", () => {
  it("lists upcoming facing switches in traversal order with relative left/right/straight labels and no raw edge IDs", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 6 * 3600 + 30 * 60);

    const runner = sim.trains.find(
      (t) =>
        t.status === "running" &&
        !t.cancelled &&
        !t.isDeadhead &&
        t.currentStopIndex + 2 < t.effectiveStops.length,
    );
    expect(runner).toBeTruthy();
    if (!runner) return;

    const upcoming = getUpcomingSwitchesForTrain(graph, runner, sim.manualSwitchOverrides, 6);
    expect(upcoming.length).toBeGreaterThan(0);

    // 通過順（前方距離の昇順）かつ order が 1..N 連番であること
    for (let i = 0; i < upcoming.length; i++) {
      expect(upcoming[i].order).toBe(i + 1);
      if (i > 0) {
        expect(upcoming[i].distanceAheadM).toBeGreaterThanOrEqual(upcoming[i - 1].distanceAheadM);
      }
      expect(upcoming[i].options.length).toBeGreaterThanOrEqual(2);
      for (const opt of upcoming[i].options) {
        expect(["直進", "左へ", "右へ", "左外", "右外"]).toContain(opt.directionLabel);
        expect(opt.label).toMatch(/^(直進|左へ|右へ|左外|右外): /);
        // 自動生成の英字エッジ ID（e-m-12, st-6-thw-out-1 等）が露出していないこと
        expect(opt.label).not.toMatch(/\((?:e-|st-)/);
      }
    }
  });

  it("includes 2-platform-3-track middle track (platform 2) as a turnback candidate and excludes physically non-turnback stations", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);

    // st-1 発 st-8 行き（1番線経由）の下り本線列車を取得（st-6 は 2面3線の中線折返し駅、st-2/st-4/st-7 は折返し不可）
    const outboundFull = sim.trains.find(
      (t) =>
        !t.cancelled &&
        !t.isDeadhead &&
        t.direction === "outbound" &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-6") &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-7") &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-8"),
    );
    expect(outboundFull).toBeTruthy();
    if (!outboundFull) return;

    const cands = getTrainTurnbackStopCandidates(graph, outboundFull);
    const candGroupIds = cands.map((c) => c.stationGroupId);

    // 2面3線の st-6 は 2番線（中線）折返し候補として必ず含まれる
    const st6Cand = cands.find((c) => c.stationGroupId === "st-6");
    expect(st6Cand).toBeTruthy();
    expect(st6Cand!.turnbackPlatform).toBe(2);
    expect(st6Cand!.turnbackNodeId).toBe("st-6-p2");
    expect(st6Cand!.requiresPlatformChange).toBe(true);

    // 折返し設備のない st-2 / st-4 / st-7 は候補に含まれない
    expect(candGroupIds).not.toContain("st-2");
    expect(candGroupIds).not.toContain("st-4");
    expect(candGroupIds).not.toContain("st-7");

    // 折返し先の行先候補では元来た方面（逆方向）の駅が先頭になる
    const dests = getTurnbackDestinationCandidates(graph, st6Cand!.turnbackNodeId, "outbound");
    expect(dests.length).toBeGreaterThan(0);
    expect(dests[0].isReverseDirection).toBe(true);
    expect(dests[0].groupId).toBe("st-1");

    // st-6 2番線で山切り＋新規折返し列車作成がワープなしで成功すること
    const prevCount = sim.trains.length;
    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: outboundFull.trainId,
      stopIndex: st6Cand!.stopIndex,
      turnbackNodeId: st6Cand!.turnbackNodeId,
      assignment: {
        mode: "create_new",
        destinationNodeId: dests[0].nodeId,
        departureSec: st6Cand!.arrivalSec + 180,
        trainClass: "local",
      },
    });
    const updated = sim.trains.find((t) => t.trainId === outboundFull.trainId)!;
    expect(updated.shortTurnNodeId).toBe("st-6-p2");
    expect(updated.effectiveStops[updated.effectiveStops.length - 1].nodeId).toBe("st-6-p2");
    expect(sim.trains.length).toBe(prevCount + 1);
    expect(sim.trains[sim.trains.length - 1].effectiveStops[0].nodeId).toBe("st-6-p2");
  });

  it("v1.10.0: selects parked/unassigned consists, starts manual mode, performs station passenger service with door interlock, and assigns duty", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);

    const sampleStationNode = graph.nodes.find((n) => n.kind === "station" && n.stationGroupId === "st-1");
    expect(sampleStationNode).toBeTruthy();
    const spareSetId = "SPARE-UNASSIGNED-1";
    const ttWithSpare = {
      ...tt,
      trainsets: [
        ...(tt.trainsets ?? []),
        {
          id: spareSetId,
          name: "予備01",
          dutyNumber: "99予備",
          cars: 4,
          capacity: 580,
          homeNodeId: sampleStationNode!.id,
          assignedTrainIds: [],
        },
      ],
    };

    let sim = createInitialSimulationState(dm, graph, ttWithSpare, 20261230);
    const parkedDetails = getParkedConsistDetails(sim, graph);
    const spareDetail = parkedDetails.find((p) => p.trainsetId === spareSetId);
    expect(spareDetail).toBeTruthy();
    expect(spareDetail!.kind).toBe("unassigned_spare");

    const beforeTrainCount = sim.trains.length;
    sim = applyDispatchAction(sim, graph, {
      type: "START_MANUAL_FOR_PARKED_TRAINSET",
      trainsetId: spareSetId,
    });
    expect(sim.trains.length).toBe(beforeTrainCount + 1);
    const manualTr = sim.trains[sim.trains.length - 1];
    expect(manualTr.isUnassignedConsist).toBe(true);
    expect(manualTr.manualMode).toBe(true);
    expect(manualTr.edgeId).toBeTruthy();
    expect(sim.parkedTrainsets?.some((p) => p.trainsetId === spareSetId)).toBe(false);

    const loc = resolveManualTrainStationOrDepotNode(graph, manualTr);
    expect(loc?.isStationPlatform).toBe(true);
    expect(loc?.node.id).toBe(sampleStationNode!.id);

    sim = applyDispatchAction(sim, graph, {
      type: "MANUAL_PASSENGER_SERVICE",
      trainId: manualTr.trainId,
      action: "open",
    });
    let cur = sim.trains.find((t) => t.trainId === manualTr.trainId)!;
    expect(cur.manualDoorState).toBe("open");
    expect(cur.passengers).toBeGreaterThan(0);

    sim = applyDispatchAction(sim, graph, {
      type: "MANUAL_DRIVE_COMMAND",
      trainId: manualTr.trainId,
      command: "proceed",
    });
    cur = sim.trains.find((t) => t.trainId === manualTr.trainId)!;
    expect(cur.manualCommand).toBe("stop");

    sim = stepSimulation(sim, graph, 90);
    cur = sim.trains.find((t) => t.trainId === manualTr.trainId)!;
    expect(cur.manualDoorState).toBe("closed");

    const dests = getTurnbackDestinationCandidates(graph, sampleStationNode!.id);
    expect(dests.length).toBeGreaterThan(0);
    const countBeforeAssign = sim.trains.length;
    sim = applyDispatchAction(sim, graph, {
      type: "ASSIGN_TURNBACK_DUTY",
      trainId: manualTr.trainId,
      assignment: {
        mode: "create_new",
        destinationNodeId: dests[0].nodeId,
        departureSec: Math.round(sim.timeSec) + 60,
        trainClass: "local",
      },
    });
    expect(sim.trains.length).toBe(countBeforeAssign + 1);
    const assigned = sim.trains[sim.trains.length - 1];
    expect(assigned.trainsetId).toBe(spareSetId);
    expect(assigned.effectiveStops[0].nodeId).toBe(sampleStationNode!.id);
    expect(assigned.effectiveStops[assigned.effectiveStops.length - 1].nodeId).toBe(dests[0].nodeId);
  });

  it("v1.10.0: directly assigns duty to a depot-stabled consist via ASSIGN_PARKED_TRAINSET_DUTY", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);

    const depotParked = getParkedConsistDetails(sim, graph).find((p) => p.parked.depotGroupId);
    expect(depotParked).toBeTruthy();
    if (!depotParked) return;

    const dests = getTurnbackDestinationCandidates(graph, depotParked.nodeId);
    expect(dests.length).toBeGreaterThan(0);
    const prevCount = sim.trains.length;
    sim = applyDispatchAction(sim, graph, {
      type: "ASSIGN_PARKED_TRAINSET_DUTY",
      trainsetId: depotParked.trainsetId,
      assignment: {
        mode: "create_new",
        destinationNodeId: dests[0].nodeId,
        departureSec: Math.round(sim.timeSec) + 120,
        trainClass: "deadhead",
      },
    });
    expect(sim.trains.length).toBe(prevCount + 1);
    const created = sim.trains[sim.trains.length - 1];
    expect(created.trainsetId).toBe(depotParked.trainsetId);
    expect(created.effectiveStops[0].nodeId).toBe(depotParked.nodeId);
  });

  it("v1.10.1: places intermediate single crossovers on the longer-line side with stop markers and executes opposite-direction stop-marker turnback", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);

    const singleXos = (graph.crossovers ?? []).filter((c) => c.kind === "single");
    expect(singleXos.length).toBeGreaterThanOrEqual(2);
    const stopMarkers = graph.nodes.filter((n) => n.kind === "stop_marker" && n.canTurnback !== false);
    expect(stopMarkers.length).toBeGreaterThanOrEqual(2);

    // 上り本線列車（st-8→st-1）は st-5（西側が長い→西に片渡り＋停目）で停目折返し候補が出る
    const inboundFull = sim.trains.find(
      (t) =>
        !t.cancelled &&
        !t.isDeadhead &&
        t.direction === "inbound" &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-5") &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-3"),
    );
    expect(inboundFull).toBeTruthy();
    if (!inboundFull) return;

    const inCands = getTrainTurnbackStopCandidates(graph, inboundFull);
    const st5InCand = inCands.find((c) => c.stationGroupId === "st-5");
    expect(st5InCand).toBeTruthy();
    expect(st5InCand!.stopMarkerNodeId).toBeTruthy();
    expect(st5InCand!.reasonLabel).toContain("停目折返");

    // 同じ上り列車でも st-3（東側が長い→東に片渡り）は直接折返しできる
    const st3InCand = inCands.find((c) => c.stationGroupId === "st-3");
    expect(st3InCand).toBeTruthy();
    expect(st3InCand!.stopMarkerNodeId).toBeUndefined();

    // 下り本線列車（st-1→st-8）は逆に st-5 で直接折返し、st-3 で停目折返し候補が出る
    const outboundFull = sim.trains.find(
      (t) =>
        !t.cancelled &&
        !t.isDeadhead &&
        t.direction === "outbound" &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-5") &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-3"),
    );
    expect(outboundFull).toBeTruthy();
    if (outboundFull) {
      const outCands = getTrainTurnbackStopCandidates(graph, outboundFull);
      const st5OutCand = outCands.find((c) => c.stationGroupId === "st-5");
      const st3OutCand = outCands.find((c) => c.stationGroupId === "st-3");
      expect(st5OutCand).toBeTruthy();
      expect(st5OutCand!.stopMarkerNodeId).toBeUndefined();
      expect(st3OutCand).toBeTruthy();
      expect(st3OutCand!.stopMarkerNodeId).toBeTruthy();
    }

    // 停止目標からの引継候補・行先候補が取得でき、st-5 自体は行先から除外されること
    const smId = st5InCand!.stopMarkerNodeId!;
    const dests = getTurnbackDestinationCandidates(graph, smId, "inbound", "st-5");
    expect(dests.length).toBeGreaterThan(0);
    expect(dests.some((d) => d.groupId === "st-5")).toBe(false);
    expect(dests[0].isReverseDirection).toBe(true);

    const takeovers = getTurnbackTakeoverCandidates(sim, graph, inboundFull.trainId, smId, "st-5");
    expect(takeovers.length).toBeGreaterThan(0);

    // 停目折返し＋新規折返し列車作成を実行し、停止目標への引上げ→反転→st-5→東方面出発までワープ無しで完了すること
    const prevCount = sim.trains.length;
    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: inboundFull.trainId,
      stopIndex: st5InCand!.stopIndex,
      turnbackNodeId: st5InCand!.turnbackNodeId,
      stopMarkerNodeId: smId,
      assignment: {
        mode: "create_new",
        destinationNodeId: dests[0].nodeId,
        departureSec: st5InCand!.arrivalSec + 240,
        trainClass: "local",
      },
    });
    expect(sim.trains.length).toBe(prevCount + 1);
    const updatedIn = sim.trains.find((t) => t.trainId === inboundFull.trainId)!;
    const createdReturn = sim.trains[sim.trains.length - 1];
    expect(updatedIn.shortTurnNodeId).toBe(smId);
    expect(createdReturn.effectiveStops[0].nodeId).toBe(smId);
    expect(createdReturn.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-5")).toBe(true);

    // 停止目標到着→折返し列車発車→st-5発車まで進めてワープ・スタックが無いことを検証
    const simEnd = st5InCand!.arrivalSec + 720;
    while (sim.timeSec < simEnd) {
      sim = stepSimulation(sim, graph, 15);
      const retNow = sim.trains.find((t) => t.trainId === createdReturn.trainId)!;
      expect(retNow.limitReason).not.toContain("ワープ");
      expect(retNow.limitReason).not.toContain("番線不一致");
      if (retNow.currentStopIndex >= 2) break;
    }
    const finalIn = sim.trains.find((t) => t.trainId === inboundFull.trainId)!;
    const finalRet = sim.trains.find((t) => t.trainId === createdReturn.trainId)!;
    expect(finalIn.status).toBe("returned");
    expect(finalIn.arrivedPlatformEdgeId).toBeTruthy();
    expect(finalRet.status).not.toBe("scheduled");
    expect(finalRet.currentStopIndex).toBeGreaterThanOrEqual(1);
  });

  it("v1.10.1: prevents phantom consist warp and home-signal false clear when turning back on 2-platform-3-track platform 2 with future takeover departure", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);

    // st-6-p2 を終着（2番線折返し）にできる下り全線列車（元次運用あり）を探す
    const outboundTr = sim.trains.find(
      (t) =>
        !t.cancelled &&
        !t.isDeadhead &&
        t.direction === "outbound" &&
        Boolean(t.nextTrainId) &&
        Boolean(t.trainsetId) &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-6") &&
        t.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === "st-8"),
    );
    expect(outboundTr).toBeTruthy();
    if (!outboundTr) return;

    const oldNextId = outboundTr.nextTrainId!;
    const st6Idx = outboundTr.effectiveStops.findIndex((s) => getNodeGroupId(graph, s.nodeId) === "st-6");
    const st6ArrSec = outboundTr.effectiveStops[st6Idx].arrivalSec;

    // 到着時刻より十分未来に st-6 を発車する「別運用」の既存上り列車を引き継ぎ先に選ぶ
    const takeCands = getTurnbackTakeoverCandidates(sim, graph, outboundTr.trainId, "st-6-p2");
    const futureTakeover = takeCands.find(
      (c) => c.trainId !== oldNextId && c.direction === "inbound" && c.departureSec >= st6ArrSec + 300,
    );
    expect(futureTakeover).toBeTruthy();
    if (!futureTakeover) return;

    // st-6-p2 で山切り＋未来発車の既存運用を引継
    sim = applyDispatchAction(sim, graph, {
      type: "SHORT_TURN",
      trainId: outboundTr.trainId,
      stopIndex: st6Idx,
      turnbackNodeId: "st-6-p2",
      assignment: {
        mode: "takeover",
        targetTrainId: futureTakeover.trainId,
        overrideDeparturePlatform: true,
      },
    });

    // 切り離された旧次列車は編成未割当（awaitingTrainset）となり、抑止解除も拒否されること
    const oldNextAfter = sim.trains.find((t) => t.trainId === oldNextId)!;
    expect(oldNextAfter.awaitingTrainset).toBe(true);
    expect(oldNextAfter.heldByUser).toBe(true);
    expect(oldNextAfter.trainsetId).toBeUndefined();
    sim = applyDispatchAction(sim, graph, { type: "RELEASE_HOLD", trainId: oldNextId });
    expect(sim.trains.find((t) => t.trainId === oldNextId)!.heldByUser).toBe(true);

    // 別の下り列車が st-6-p2 へ入線待ち、さらにその後方に st-6-p1 行きの後続列車がいる状況でも
    // 場内信号が誤って青にならず、st-6-p2 待機編成が消滅（ワープ）しないことを検証
    const trainsetId = outboundTr.trainsetId!;
    const oldNextDepSec = oldNextAfter.effectiveStops[0]?.departureSec ?? st6ArrSec + 600;
    const waitUntilSec = Math.max(futureTakeover.departureSec + 180, oldNextDepSec + 180);

    let sawParkedAtSt6P2 = false;
    let sawTakeoverDeparted = false;
    const stepSize = 5;
    while (sim.timeSec < waitUntilSec) {
      sim = stepSimulation(sim, graph, stepSize);
      const ob = sim.trains.find((t) => t.trainId === outboundTr.trainId)!;
      const tk = sim.trains.find((t) => t.trainId === futureTakeover.trainId)!;
      const oldN = sim.trains.find((t) => t.trainId === oldNextId)!;

      // 切り離された旧次列車は絶対に線路上へ幽霊出庫しない
      expect(oldN.status).toBe("scheduled");
      expect(oldN.edgeId).toBeNull();

      // 同一編成が2本の稼働列車へ同時出現（ワープ複製）しないこと
      const activeSameSet = sim.trains.filter(
        (t) => !t.cancelled && t.status !== "scheduled" && t.status !== "returned" && t.trainsetId === trainsetId,
      );
      expect(activeSameSet.length).toBeLessThanOrEqual(1);

      // ob 到着〜tk 発車前の待機期間中、編成は必ず st-6-p2 に留置され続け、消滅しないこと
      if (ob.status === "returned" && tk.status === "scheduled") {
        const parkedHere = sim.parkedTrainsets?.find((p) => p.trainsetId === trainsetId);
        expect(parkedHere).toBeTruthy();
        expect(parkedHere!.nodeId).toBe("st-6-p2");
        sawParkedAtSt6P2 = true;

        // st-6-p2 が占有されている間、他列車が逆向き出発信号手前（st-6-thw-out-1 / st-6-epw2）へ誤進入しないこと
        const intruder = sim.trains.find(
          (t) =>
            !t.cancelled &&
            t.status !== "scheduled" &&
            t.status !== "returned" &&
            t.direction === "outbound" &&
            (t.edgeId === "st-6-thw-out-1" || t.edgeId === "st-6-epw2"),
        );
        expect(intruder).toBeUndefined();
      }

      if (tk.status === "running") {
        expect(tk.limitReason).not.toContain("番線不一致");
        expect(tk.limitReason).not.toContain("ワープ");
        sawTakeoverDeparted = true;
      }
    }

    expect(sawParkedAtSt6P2).toBe(true);
    expect(sawTakeoverDeparted).toBe(true);
  });
});
