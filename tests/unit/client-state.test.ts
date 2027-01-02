import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../src/client/api";
import { computeSignalDrawMetrics } from "../../src/client/canvas/mapCanvas";
import { FramePriorityScheduler } from "../../src/client/controllers/framePriorityScheduler";
import { TRACK_SPACING_M } from "../../src/core/topology";
import {
  computeDocumentKey,
  isBaselineCompatibleWithGraph,
  parseStoredBaselineSnapshot,
  SimSnapshotHistory,
  UndoHistory,
  type BaselineSnapshot,
} from "../../src/client/state/appLifecycle";
import {
  applyWorkflowPresetState,
  createDefaultWorkspaceLayout,
  isWorkspaceViewVisible,
  parseUiPrefs,
  setLayoutModeState,
  setPrimaryViewState,
  setSecondaryViewState,
  swapPanesState,
  type PersistedUiPrefs,
} from "../../src/client/state/workspaceState";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { buildCrewRosters, type CrewConfig } from "../../src/core/crew";
import { generateProceduralDemandMap } from "../../src/core/demand";
import { exportOudiaText, parseOudiaText } from "../../src/core/oudia";
import { createInitialSimulationState } from "../../src/core/simulation";
import { parseTnet, TNET_MAX_BYTES } from "../../src/core/tnet";

describe("client state management & maintainability invariants", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("manages workspace layout transitions, swaps, presets, and visibility without bottomTab", () => {
    let ws = createDefaultWorkspaceLayout();
    expect(ws.primaryView).toBe("map");
    expect(ws.secondaryView).toBe("diagram");

    // 副ペインと同じビューを主ペインに選ぶと自動で入れ替わる
    ws = setPrimaryViewState(ws, "diagram");
    expect(ws.primaryView).toBe("diagram");
    expect(ws.secondaryView).toBe("map");

    // 入替
    ws = swapPanesState(ws);
    expect(ws.primaryView).toBe("map");
    expect(ws.secondaryView).toBe("diagram");

    // 1画面モード時は副ペインが非表示だが、ポップアウト中なら描画対象のまま
    ws = setLayoutModeState(ws, "single");
    expect(isWorkspaceViewVisible(ws, "map", { isPoppedOut: false, isMobileViewport: false })).toBe(true);
    expect(isWorkspaceViewVisible(ws, "diagram", { isPoppedOut: false, isMobileViewport: false })).toBe(false);
    expect(isWorkspaceViewVisible(ws, "diagram", { isPoppedOut: true, isMobileViewport: false })).toBe(true);

    // ワークフロー切替で1画面から左右へ復帰し対象ビューが割り当たる
    ws = applyWorkflowPresetState(ws, "timetable");
    expect(ws.layoutMode).toBe("horizontal");
    expect(ws.primaryView).toBe("diagram");
    expect(ws.secondaryView).toBe("timetable");

    // 副ペイン選択は折りたたみも自動解除する
    ws = { ...ws, bottomCollapsed: true };
    ws = setSecondaryViewState(ws, "track");
    expect(ws.bottomCollapsed).toBe(false);
    expect(ws.secondaryView).toBe("track");

    // モバイル幅では mobileTab のみ可視
    ws = { ...ws, mobileTab: "dispatch" };
    expect(isWorkspaceViewVisible(ws, "dispatch", { isPoppedOut: false, isMobileViewport: true })).toBe(true);
    expect(isWorkspaceViewVisible(ws, "map", { isPoppedOut: false, isMobileViewport: true })).toBe(false);
  });

  it("sanitizes persisted UI prefs and prevents duplicate primary/secondary views", () => {
    const defaults: PersistedUiPrefs = {
      layoutMode: "horizontal",
      secondaryPanePct: 44,
      primaryView: "map",
      secondaryView: "diagram",
      showDemand: true,
      showSignals: true,
      showCurvatureGuides: true,
      showBlockMarkers: true,
      labelSettings: { station: "always", train: "always", signal: "always", track: "always" },
      selectFilter: "all",
      fpsMode: "auto",
      speedMultiplier: 15,
    };

    const dupRaw = JSON.stringify({
      primaryView: "diagram",
      secondaryView: "diagram",
      secondaryPanePct: 999,
      speedMultiplier: 777,
    });
    const parsed = parseUiPrefs(dupRaw, defaults);
    expect(parsed.primaryView).toBe("diagram");
    expect(parsed.secondaryView).toBe("map");
    expect(parsed.secondaryPanePct).toBe(84);
    expect(parsed.speedMultiplier).toBe(15);

    expect(parseUiPrefs("{invalid json", defaults)).toEqual(defaults);
  });

  it("isolates UndoHistory, SimSnapshotHistory, and rejects cross-map BaselineSnapshot", () => {
    const dmA = generateProceduralDemandMap(20261230);
    const graphA = autoGenerateTrackNetwork(dmA);
    const ttA = autoGenerateTimetable(dmA, graphA);

    const dmB = generateProceduralDemandMap(999111);
    const graphB = autoGenerateTrackNetwork(dmB);

    // Undo / Redo 履歴のクローン隔離と上限管理
    const history = new UndoHistory(2);
    history.push({
      label: "編集1",
      demandMap: dmA,
      trackGraph: graphA,
      timetable: ttA,
      selectedTrainId: ttA.trains[0]?.id ?? null,
      selectedTrainsetId: null,
    });
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    const undone = history.undo({
      demandMap: dmB,
      trackGraph: graphB,
      timetable: { startSec: 0, endSec: 0, trains: [] },
      selectedTrainId: null,
      selectedTrainsetId: null,
    });
    expect(undone?.label).toBe("編集1");
    expect(undone?.demandMap.id).toBe(dmA.id);
    expect(history.canRedo).toBe(true);

    const redone = history.redo({
      demandMap: dmA,
      trackGraph: graphA,
      timetable: ttA,
      selectedTrainId: null,
      selectedTrainsetId: null,
    });
    expect(redone?.demandMap.id).toBe(dmB.id);

    // SimSnapshotHistory のキャプチャとクリア
    const simHist = new SimSnapshotHistory(5);
    const simA = createInitialSimulationState(dmA, graphA, ttA);
    simHist.capture("s1", "開始", simA);
    expect(simHist.length).toBe(1);
    expect(simHist.getCloned("s1")?.state.timeSec).toBe(simA.timeSec);
    simHist.clear();
    expect(simHist.length).toBe(0);

    // BaselineSnapshot はマップ不一致を検知して無効化する
    const baselineA: BaselineSnapshot = {
      savedAt: "12:00:00",
      label: "基準案",
      documentKey: computeDocumentKey(dmA, graphA),
      timetable: ttA,
      metrics: {
        trainCount: ttA.trains.length,
        requiredFleetCount: 5,
        assignedTrainsetCount: 5,
        unassignedTrainCount: 0,
        maxSimultaneousTrains: 4,
        missingOutboundDepotIds: [],
        missingInboundDepotIds: [],
        warnings: { total: 0, headway: 0, platform: 0, turnback: 0, physics: 0, dutyContinuity: 0, uncertainPlatform: 0 },
        travelTimeAchieveRate: 80,
        transportAchieveRate: 80,
      },
    };
    expect(isBaselineCompatibleWithGraph(baselineA, dmA, graphA)).toBe(true);
    expect(isBaselineCompatibleWithGraph(baselineA, dmB, graphB)).toBe(false);
    expect(parseStoredBaselineSnapshot(JSON.stringify(baselineA), dmB, graphB)).toBeNull();
    expect(parseStoredBaselineSnapshot(JSON.stringify(baselineA), dmA, graphA)?.savedAt).toBe("12:00:00");
  });

  it("prevents crew teleportation across different stations in buildCrewRosters", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const stations = graph.nodes.filter((n) => n.kind === "station");
    const cfg: CrewConfig = {
      enabled: true,
      reliefStationGroupIds: Array.from(new Set(stations.map((s) => s.stationGroupId ?? s.id))),
      maxContinuousDriveMin: 180,
      minRestMin: 10,
    };
    const rosters = buildCrewRosters(graph, tt, cfg);
    for (const r of rosters) {
      for (let i = 1; i < r.assignments.length; i++) {
        expect(r.assignments[i].fromGroupId).toBe(r.assignments[i - 1].toGroupId);
      }
    }
  });

  it("exports OuDia (.oud) with a single Dia. block and parses single-time entries as departure", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const oud = exportOudiaText(graph, tt);

    const diaMatches = oud.match(/^Dia\.$/gm) ?? [];
    expect(diaMatches.length).toBe(1);
    expect(oud).toContain("Kudari.");
    expect(oud).toContain("Nobori.");

    // 単一時刻（スラッシュ無し）は発時刻として取り込まれる
    const stNames = Array.from(
      new Set(graph.nodes.filter((n) => n.kind === "station" && !(n.stationGroupId ?? "").startsWith("st-branch")).map((n) => n.name)),
    );
    const sampleOud = [
      "FileType=OuDia.1.02",
      "Rosen.",
      ...stNames.flatMap((nm) => ["Eki.", `Ekimei=${nm}`, "."]),
      "Dia.",
      "DiaName=テスト",
      "Kudari.",
      "Ressya.",
      "Houkou=Kudari",
      "Syubetsu=0",
      "Ressyabangou=101M",
      "Ressyamei=普通",
      `EkiJikoku=1;800,1;805`,
      ".",
      ".",
      ".",
      ".",
    ].join("\r\n");
    const parsed = parseOudiaText(sampleOud, graph, { startSec: 5 * 3600, endSec: 26 * 3600, trains: [] });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const tr = parsed.timetable.trains[0];
      expect(tr.stops[0].departureSec).toBe(8 * 3600);
      expect(tr.stops[1].departureSec).toBe(8 * 3600 + 5 * 60);
      expect(tr.stops[1].arrivalSec).toBeLessThanOrEqual(tr.stops[1].departureSec);
    }
  });

  it("reports accurate payload size error in parseTnet and preserves HTTP status on non-JSON API errors", async () => {
    const huge = "x".repeat(TNET_MAX_BYTES * 2 + 10);
    const parsed = await parseTnet(huge);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.code).toBe("PAYLOAD_TOO_LARGE");
      expect(parsed.error).not.toContain("512KB");
    }

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const res = await api.getMe();
    expect(res.ok).toBe(false);
    expect(res.status).toBe(502);
    expect(res.code).toBe("NON_JSON_ERROR");
  });

  it("v1.10.0: staggers dispatch and diagram dynamic updates across frames and scales signals on zoom-out without double-track overlap", () => {
    const sched = new FramePriorityScheduler({
      dispatchBaseIntervalMs: 350,
      diagramBaseIntervalMs: 500,
    });

    // 両方期限到達時でも同一フレームで同時実行せず、運行整理を優先して別フレームへ分散
    const d1 = sched.decide(1000, {
      dispatchVisible: true,
      diagramVisible: true,
      activeIncidentCount: 0,
      delayedTrainCount: 0,
    });
    expect(d1).toEqual({ runDispatch: true, runDiagramDynamic: false });

    const d2 = sched.decide(1016, {
      dispatchVisible: true,
      diagramVisible: true,
      activeIncidentCount: 0,
      delayedTrainCount: 0,
    });
    expect(d2).toEqual({ runDispatch: false, runDiagramDynamic: true });

    // 高負荷・支障発生時は負荷係数が増加し間隔を緩和
    for (let i = 0; i < 10; i++) sched.recordFrameWorkMs(30);
    expect(sched.getLoadFactor(1, 20)).toBeGreaterThan(1.5);

    // 信号サイズ: 拡大時は従来固定サイズ (scale=1)、縮小時は複線間隔の半分以内に収まる
    const zoomedInSingle = computeSignalDrawMetrics(0.4, false, false);
    const zoomedInBi = computeSignalDrawMetrics(0.4, false, true);
    expect(zoomedInSingle.scale).toBe(1);
    expect(zoomedInSingle.radius).toBeCloseTo(6.8, 3);
    expect(zoomedInBi.radius).toBeCloseTo(7.2, 3);

    for (const z of [0.2, 0.14, 0.1]) {
      const m = computeSignalDrawMetrics(z, false, false);
      const halfExtent = m.radius + m.haloOffset + m.haloWidth * 0.5;
      const halfDoubleTrackSpacing = TRACK_SPACING_M * z * 0.5;
      expect(m.scale).toBeLessThan(1);
      expect(halfExtent).toBeLessThanOrEqual(halfDoubleTrackSpacing + 0.5);
    }
  });
});
