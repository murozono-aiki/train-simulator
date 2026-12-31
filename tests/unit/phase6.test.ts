import { describe, expect, it } from "vitest";
import { renderDiagramDynamicLayerHtml } from "../../src/client/canvas/diagramSvg";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { buildCrewRosters, evaluateCrewWarnings, type CrewConfig } from "../../src/core/crew";
import { generateProceduralDemandMap } from "../../src/core/demand";
import { exportOudiaText, parseOudiaText } from "../../src/core/oudia";
import {
  applyDispatchAction,
  canChangePlatformLive,
  computeOperationReport,
  createInitialSimulationState,
  fastForwardSimulationTo,
  stepSimulation,
  triggerRandomIncident,
} from "../../src/core/simulation";

describe("Phase 6: dispatch extensions, prediction trails, reports, crew, and OuDia I/O", () => {
  it("supports EXTRA_STOP, SKIP_STOP, DELAY_DEPARTURE, CHANGE_PLATFORM_LIVE, and prediction trails", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = fastForwardSimulationTo(sim, graph, 7 * 3600 + 20 * 60);

    // 快速または特急で今後の通過駅のある列車を探す（すでに通過済み・運行終了列車は対象外）
    const rapid = sim.trains.find(
      (t) => !t.cancelled && t.status !== "returned" && t.effectiveStops.some((s, idx) => idx > t.currentStopIndex && s.pass),
    );
    expect(rapid).toBeTruthy();
    if (rapid) {
      const passIdx = rapid.effectiveStops.findIndex((s, idx) => idx > rapid.currentStopIndex && s.pass);
      sim = applyDispatchAction(sim, graph, { type: "EXTRA_STOP", trainId: rapid.trainId, stopIndex: passIdx });
      expect(sim.trains.find((t) => t.trainId === rapid.trainId)!.effectiveStops[passIdx].pass).toBe(false);

      sim = applyDispatchAction(sim, graph, { type: "SKIP_STOP", trainId: rapid.trainId, stopIndex: passIdx });
      expect(sim.trains.find((t) => t.trainId === rapid.trainId)!.effectiveStops[passIdx].pass).toBe(true);
    }

    const active = sim.trains.find((t) => t.status === "running" || t.status === "stopped") ?? sim.trains[0];
    sim = applyDispatchAction(sim, graph, {
      type: "DELAY_DEPARTURE",
      trainId: active.trainId,
      stopIndex: Math.min(active.currentStopIndex, active.effectiveStops.length - 1),
      delaySec: 120,
    });
    sim = applyDispatchAction(sim, graph, { type: "HOLD_TRAIN", trainId: active.trainId });
    sim = stepSimulation(sim, graph, 5);

    // 予測スジ（オレンジ点線）が動的レイヤへ描かれる
    const dyn = renderDiagramDynamicLayerHtml({
      graph,
      timetable: tt,
      sim,
      conflicts: [],
      selectedTrainId: null,
      viewRange: { minT: 3 * 3600, maxT: 26 * 3600 },
    });
    expect(dyn).toContain("data-predicted-train-id=");

    // 駅前番線変更の不可理由チェック（終了済み列車や存在しない番線）
    const badCheck = canChangePlatformLive(sim, graph, active.trainId, 0, 99);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.reason).toBeTruthy();

    // 評価レポート
    const report = computeOperationReport(sim, tt);
    expect(report.onTimeRate).toBeGreaterThanOrEqual(0);
    expect(report.onTimeRate).toBeLessThanOrEqual(1);
    expect(report.fleetUtilizationPct).toBeGreaterThanOrEqual(0);
  }, 20000);

  it("produces deterministic incidents with seedOverride", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const base = createInitialSimulationState(dm, graph, tt, 20261230);

    const a = triggerRandomIncident(base, graph, undefined, 424242);
    const b = triggerRandomIncident(base, graph, undefined, 424242);
    expect(a.incidents[0].type).toBe(b.incidents[0].type);
    expect(a.incidents[0].title).toBe(b.incidents[0].title);
  });

  it("evaluates optional crew rosters and warnings", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const sim = createInitialSimulationState(dm, graph, tt, 20261230);

    const offCfg: CrewConfig = { enabled: false, reliefStationGroupIds: [], maxContinuousDriveMin: 60, minRestMin: 10 };
    expect(buildCrewRosters(graph, tt, offCfg).length).toBe(0);

    const onCfg: CrewConfig = { enabled: true, reliefStationGroupIds: [], maxContinuousDriveMin: 20, minRestMin: 15 };
    const rosters = buildCrewRosters(graph, tt, onCfg);
    expect(rosters.length).toBeGreaterThan(0);
    const warns = evaluateCrewWarnings(sim, rosters, onCfg);
    expect(warns.some((w) => w.kind === "continuous_limit")).toBe(true);
  });

  it("round-trips timetable through OuDia (.oud) text export and import", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);

    const oud = exportOudiaText(graph, tt);
    expect(oud).toContain("FileType=OuDia.1.02");
    expect(oud).toContain("Ressya.");

    const emptyTt = { startSec: 5 * 3600, endSec: 26 * 3600, trains: [] };
    const parsed = parseOudiaText(oud, graph, emptyTt);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.importedCount).toBeGreaterThan(10);
      expect(parsed.timetable.trains.length).toBe(parsed.importedCount);
    }
  });
});
