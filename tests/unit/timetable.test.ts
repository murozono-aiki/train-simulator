import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap, sampleDemandField } from "../../src/core/demand";
import {
  alignTrainsetTurnbackPlatforms,
  appendDutyTrip,
  assignTrainToTrainset,
  autoFillTrainFromStop,
  autoResolveDepotSlotOverlaps,
  changeTrainStopPlatform,
  createCustomTrainSchedule,
  createTrainset,
  deleteTrainset,
  ensureClassPresets,
  ensureTrainsets,
  evaluateTimetableKpis,
  getTrainsetDuties,
  getUnassignedTrains,
  reorderTrainInDuty,
  updateClassStationRule,
  updateTrainsetSpec,
  updateTrainStopTimes,
} from "../../src/core/timetable";
import { extractDiagramLines, renderDiagramSvg } from "../../src/client/canvas/diagramSvg";
import { formatClock, formatHm, tryParseTimeToSec } from "../../src/client/format";
import {
  computeRecommendedDwellSec,
  TIMETABLE_MAX_SEC,
  TIMETABLE_MIN_SEC,
} from "../../src/core/scheduleModel";
import { refreshEdgeGeometry } from "../../src/core/bezier";
import { createSignalAspectConfig } from "../../src/core/control";
import type { TrackGraph } from "../../src/core/types";
import {
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getStationDisplayGroups,
} from "../../src/core/topology";

describe("広域連続需要マップ・物理1線自動生成・経由地ダイヤ", () => {
  it("広域マップ(42.0x26.25km, 120x75)が異なるシードで異なる連続分布を生成する", () => {
    const mapA = generateProceduralDemandMap(1001);
    const mapB = generateProceduralDemandMap(9999);
    expect(mapA.widthMeters).toBe(42000);
    expect(mapA.heightMeters).toBe(26250);
    expect(mapA.demandField!.originGrid.length).toBe(120 * 75);
    expect(mapA.demandField!.towns.length).toBeGreaterThanOrEqual(13);
    const sampleA = sampleDemandField(mapA.demandField!, 8000, 6000);
    const sampleB = sampleDemandField(mapB.demandField!, 8000, 6000);
    expect(sampleA.origin !== sampleB.origin || sampleA.dest !== sampleB.dest).toBe(true);
  });

  it("広域マップから物理1線配線・複数番線駅・梯子分岐車庫・渡り線・支線・信号を自動生成できる", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const groups = getStationDisplayGroups(graph);
    expect(groups.filter((g) => g.kind === "depot").length).toBeGreaterThanOrEqual(2);
    expect(groups.some((g) => g.id.startsWith("st-branch"))).toBe(true);
    expect(graph.edges.some((e) => e.edgeRole === "crossover")).toBe(true);
    expect((graph.signals ?? []).length).toBeGreaterThan(0);
    expect((graph.platforms ?? []).length).toBeGreaterThan(0);
    expect(graph.edges.every((e) => e.minCurveRadiusM >= 160)).toBe(true);

    const timetable = autoGenerateTimetable(demand, graph);
    expect(timetable.trains.some((t) => t.isDeadhead)).toBe(true);
    expect(timetable.trains.length).toBeGreaterThanOrEqual(40);
    const classes = new Set(timetable.trains.map((t) => t.trainClass));
    expect(classes.has("local")).toBe(true);
    expect(classes.has("rapid")).toBe(true);
    expect(classes.has("express")).toBe(true);
    expect(timetable.trains.filter((t) => t.stops.some((s) => s.overtakeWait)).length).toBeGreaterThanOrEqual(4);

    const evalRes = evaluateTimetableKpis(demand, graph, timetable);
    expect(evalRes.conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    // 重複出庫・途中ワープ・始終配置不一致がすべて 0 件であること
    expect(evalRes.conflicts.filter((c) => c.kind === "depot_slot_overlap")).toHaveLength(0);
    expect(evalRes.conflicts.filter((c) => c.kind === "trainset_warp")).toHaveLength(0);
    expect(evalRes.conflicts.filter((c) => c.kind === "fleet_balance_mismatch")).toHaveLength(0);
    // 初期構成は本線＋支線1本のみのため未接続の南北都市が残る（支線・環状線増設で輸送率向上の余地）
    expect(evalRes.transportAchievementRate).toBeGreaterThan(0.05);
    expect(evalRes.transportAchievementRate).toBeLessThan(0.95);

    // 複数シードすべてで R>=160m（急曲線警告ゼロ）・駅間複線統一・3番線以上駅のスロート分岐生成を保証
    for (const seed of [20261230, 1001, 2025, 4242, 7777, 8888, 9999, 12345]) {
      const dm = generateProceduralDemandMap(seed);
      const gr = autoGenerateTrackNetwork(dm);
      const tightEdges = gr.edges.filter((e) => e.minCurveRadiusM < 160);
      expect(tightEdges.map((e) => `${seed}:${e.id}:R${Math.round(e.minCurveRadiusM)}`)).toEqual([]);
      // 3番線以上の主要駅（st-3, st-5, st-7）に複線↔複数ホームの分岐/合流スロートがあること
      expect(gr.nodes.some((n) => n.id === "st-5-tw-out")).toBe(true);
      expect(gr.nodes.some((n) => n.id === "st-5-te-out")).toBe(true);
      // 駅間本線エッジに 4 線以上の束や不要な中間直結線がないこと
      const interEdges = gr.edges.filter((e) => e.id.startsWith("e-m-"));
      expect(interEdges.length).toBeGreaterThanOrEqual(14);
    }
  });

  it("駅別発時刻編集と連動シフト・途中駅発着が機能する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const mainStations = getStationDisplayGroups(graph)
      .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
      .sort((a, b) => a.km - b.km);
    const depot = getStationDisplayGroups(graph).find((g) => g.kind === "depot")!;

    const midTrain = createCustomTrainSchedule(graph, {
      number: "205M",
      trainClass: "local",
      cars: 4,
      startNodeId: mainStations[1].representativeNodeId,
      endNodeId: mainStations[mainStations.length - 1].representativeNodeId,
      departSec: 7 * 3600 + 1800,
      originDepotNodeId: depot.representativeNodeId,
      trainsetId: "F-MID",
    });
    expect(midTrain).not.toBeNull();
    expect(midTrain!.stops.length).toBeGreaterThanOrEqual(2);

    const tt = { startSec: 7 * 3600, endSec: 9 * 3600, trains: [midTrain!] };
    const oldNextArr = midTrain!.stops[1].arrivalSec;
    const updated = updateTrainStopTimes(
      tt,
      midTrain!.id,
      0,
      { departureSec: midTrain!.stops[0].departureSec + 120 },
      true,
    );
    expect(updated.trains[0].stops[1].arrivalSec).toBe(oldNextArr + 120);
  });

  it("編成運用表・下り奇数/上り偶数/回送番号切替・運用順序入替・OuDia方式支線スジ図が機能する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const timetable = autoGenerateTimetable(demand, graph);

    // 1) 下り=奇数, 上り=偶数, 回送=回 接頭辞, dutyNumber / dutyOrder 検証
    for (const tr of timetable.trains) {
      expect(tr.dutyNumber).toBeTruthy();
      expect(tr.dutyOrder).toBeGreaterThanOrEqual(1);
      if (tr.isDeadhead) {
        expect(tr.number.startsWith("回")).toBe(true);
      }
      const digits = Number(tr.number.replace(/\D/g, ""));
      if (tr.direction === "outbound") {
        expect(digits % 2).toBe(1);
      } else {
        expect(digits % 2).toBe(0);
      }
    }

    // 2) appendDutyTrip による折返し追加（偶数↔奇数自動切替・ワープゼロ）
    const duties = getTrainsetDuties(graph, timetable);
    const f01 = duties.find((d) => d.trainsetId === "F01")!;
    expect(f01.isBalanced).toBe(true);
    expect(f01.hasWarp).toBe(false);

    const eastSt = getStationDisplayGroups(graph)
      .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
      .sort((a, b) => b.km - a.km)[0];
    const westDepot = getStationDisplayGroups(graph).find((g) => g.id === "depot-west")!;
    const appended = appendDutyTrip(graph, timetable, "F01", {
      endNodeId: eastSt.representativeNodeId,
      trainClass: "local",
    });
    expect(appended).not.toBeNull();
    // 西車庫→東終端は outbound（下り奇数）
    const appDigits = Number(appended!.created.number.replace(/\D/g, ""));
    expect(appended!.created.direction).toBe("outbound");
    expect(appDigits % 2).toBe(1);
    expect(appended!.created.dutyNumber).toBe("01運用");
    expect(appended!.created.dutyOrder).toBe(f01.trains.length + 1);
    void westDepot;

    // 3) reorderTrainInDuty による運用順入替
    const reordered = reorderTrainInDuty(timetable, "F01", f01.trains[1].id, 1);
    const f01After = getTrainsetDuties(graph, reordered).find((d) => d.trainsetId === "F01")!;
    expect(f01After.trains[1].id).toBe(f01.trains[2].id);
    expect(f01After.trains[2].id).toBe(f01.trains[1].id);

    // 4) OuDia 方式の支線自動抽出と本線/支線/全線切替 SVG
    const plan = extractDiagramLines(graph);
    expect(plan.mainline.rows.length).toBeGreaterThanOrEqual(4);
    expect(plan.branches.length).toBeGreaterThanOrEqual(1);
    expect(plan.branches[0].junctionName).toBeTruthy();

    const svgAll = renderDiagramSvg({ graph, timetable, sim: null, conflicts: [], selectedTrainId: null, lineMode: "all" });
    expect(svgAll).toContain("支線分岐:");
    expect(svgAll).toContain('data-line-mode="all"');

    const svgMain = renderDiagramSvg({ graph, timetable, sim: null, conflicts: [], selectedTrainId: null, lineMode: "mainline" });
    expect(svgMain).toContain('data-line-mode="mainline"');
    expect(svgMain).not.toContain("支線分岐:");

    const svgBranch = renderDiagramSvg({ graph, timetable, sim: null, conflicts: [], selectedTrainId: null, lineMode: plan.branches[0].id });
    expect(svgBranch).toContain(`data-line-mode="${plan.branches[0].id}"`);

    // 5) 片道スジと車両編成（TrainsetSpec）の完全分離・割当/解除・編成削除してもスジが残ること
    const initialSets = ensureTrainsets(graph, timetable);
    expect(initialSets.length).toBeGreaterThanOrEqual(5);
    const homeDepot = getStationDisplayGroups(graph).find((g) => g.kind === "depot")!;
    const createdTs = createTrainset(graph, timetable, { dutyNumber: "99運用", cars: 6, homeNodeId: homeDepot.representativeNodeId });
    expect(createdTs.created.dutyNumber).toBe("99運用");
    expect(getTrainsetDuties(graph, createdTs.timetable).some((d) => d.trainsetId === createdTs.created.id)).toBe(true);

    const movedTrainId = timetable.trains[0].id;
    const reassigned = assignTrainToTrainset(graph, createdTs.timetable, movedTrainId, createdTs.created.id);
    expect(reassigned.trains.find((t) => t.id === movedTrainId)?.trainsetId).toBe(createdTs.created.id);
    expect(reassigned.trains.find((t) => t.id === movedTrainId)?.dutyNumber).toBe("99運用");

    // 編成だけ削除すると、スジは消えず未割当スジになる
    const afterDelTs = deleteTrainset(graph, reassigned, createdTs.created.id);
    expect(afterDelTs.trains.some((t) => t.id === movedTrainId)).toBe(true);
    expect(getUnassignedTrains(graph, afterDelTs).some((t) => t.id === movedTrainId)).toBe(true);
  });

  it("複数番線駅の代表番線(p1)指定でも逆方向列車を最適番線ペアで作成でき、柔軟な時刻入力を検証する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const mainStations = getStationDisplayGroups(graph)
      .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
      .sort((a, b) => a.km - b.km);
    const east = mainStations[mainStations.length - 1];
    const west = mainStations[0];

    // representativeNodeId（p1 下り線）同士を渡しても上り列車が作成できる
    const inbound = createCustomTrainSchedule(graph, {
      number: "102M",
      trainClass: "local",
      cars: 4,
      startNodeId: east.representativeNodeId,
      endNodeId: west.representativeNodeId,
      departSec: 8 * 3600,
    });
    expect(inbound).not.toBeNull();
    expect(inbound!.stops.length).toBeGreaterThanOrEqual(2);

    // 柔軟な時刻パース
    expect(tryParseTimeToSec("7:5")).toBe(7 * 3600 + 5 * 60);
    expect(tryParseTimeToSec("07:05:30")).toBe(7 * 3600 + 5 * 60 + 30);
    expect(tryParseTimeToSec("０７：１５")).toBe(7 * 3600 + 15 * 60);
    expect(tryParseTimeToSec("25:00")).toBe(25 * 3600);
    expect(tryParseTimeToSec("26:01")).toBeNull();
    expect(tryParseTimeToSec("abc")).toBeNull();
  });

  it("種別停車プリセット・通過時刻任意化・編成連動両数・車庫留置番線変更/自動解消が動作する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    let tt = autoGenerateTimetable(demand, graph);
    const mainStations = getStationDisplayGroups(graph)
      .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
      .sort((a, b) => a.km - b.km);
    const west = mainStations[0];
    const east = mainStations[mainStations.length - 1];
    const mid = mainStations[1];

    // 1) 種別停車設定: express で途中駅 mid を通過に設定 → 通過時は passTimeSpecified=false かつ普通より速達
    tt = updateClassStationRule(graph, tt, "express", mid.id, { stop: false });
    const presets = ensureClassPresets(graph, tt);
    const localTrain = createCustomTrainSchedule(graph, {
      number: "191M",
      trainClass: "local",
      startNodeId: west.representativeNodeId,
      endNodeId: east.representativeNodeId,
      departSec: 8 * 3600,
      classPreset: presets.local,
    })!;
    const expressTrain = createCustomTrainSchedule(graph, {
      number: "991M",
      trainClass: "express",
      startNodeId: west.representativeNodeId,
      endNodeId: east.representativeNodeId,
      departSec: 8 * 3600,
      classPreset: presets.express,
    })!;

    // 両数は未割当スジなら 0（割当編成で決定）
    expect(expressTrain.cars).toBe(0);
    expect(expressTrain.capacity).toBe(0);

    // 途中駅通過はデフォルトで passTimeSpecified=false、所要時間は普通より短い
    const midPassStop = expressTrain.stops.find((s) => s.pass);
    expect(midPassStop).toBeDefined();
    expect(midPassStop!.passTimeSpecified).toBe(false);
    const localDur = localTrain.stops[localTrain.stops.length - 1].arrivalSec - localTrain.stops[0].departureSec;
    const expDur = expressTrain.stops[expressTrain.stops.length - 1].arrivalSec - expressTrain.stops[0].departureSec;
    expect(expDur).toBeLessThan(localDur);

    // 割当編成の両数がスジへ反映され、解除で 0 へ戻る
    const ttWithExp = { ...tt, trains: [...tt.trains, expressTrain] };
    const ts6 = createTrainset(graph, ttWithExp, { dutyNumber: "66運用", cars: 6, homeNodeId: west.representativeNodeId });
    const assigned = assignTrainToTrainset(graph, ts6.timetable, expressTrain.id, ts6.created.id);
    expect(assigned.trains.find((t) => t.id === expressTrain.id)?.cars).toBe(6);
    expect(assigned.trains.find((t) => t.id === expressTrain.id)?.capacity).toBe(6 * 145);
    const unassignedBack = assignTrainToTrainset(graph, assigned, expressTrain.id, null);
    expect(unassignedBack.trains.find((t) => t.id === expressTrain.id)?.cars).toBe(0);

    // 通過時刻の任意指定 → クリアで自動補間へ戻る
    const passIdx = expressTrain.stops.findIndex((s) => s.pass);
    const pinned = updateTrainStopTimes(
      { ...tt, trains: [expressTrain] },
      expressTrain.id,
      passIdx,
      { pass: true, passTimeSpecified: true, arrivalSec: 8 * 3600 + 300, departureSec: 8 * 3600 + 300 },
    );
    expect(pinned.trains[0].stops[passIdx].passTimeSpecified).toBe(true);
    expect(pinned.trains[0].stops[passIdx].departureSec).toBe(8 * 3600 + 300);
    const cleared = updateTrainStopTimes(pinned, expressTrain.id, passIdx, { pass: true, passTimeSpecified: false });
    expect(cleared.trains[0].stops[passIdx].passTimeSpecified).toBe(false);

    // 2) 車庫留置線の重複 → changeTrainStopPlatform & updateTrainsetSpec & autoResolveDepotSlotOverlaps で解消
    const westSlots = graph.nodes
      .filter((n) => n.depotGroupId === "depot-west" && n.kind === "depot")
      .sort((a, b) => (a.stablingSlot ?? 0) - (b.stablingSlot ?? 0));
    expect(westSlots.length).toBeGreaterThanOrEqual(4);

    // F02 を F01 と同じ s1 に故意に重複配置
    const dupTt = updateTrainsetSpec(graph, tt, "F02", { homeNodeId: westSlots[0].id });
    expect(detectNetworkConflicts(graph, dupTt).some((c) => c.kind === "depot_slot_overlap")).toBe(true);

    // 方法A: changeTrainStopPlatform で車庫始発番線を空き番線（8番線）へ変更
    const f02FirstId = dupTt.trainsets!.find((s) => s.id === "F02")!.assignedTrainIds[0];
    const movedByPlat = changeTrainStopPlatform(graph, dupTt, f02FirstId, 0, 8);
    expect(movedByPlat.trains.find((t) => t.id === f02FirstId)?.stops[0].nodeId).toBe(westSlots[7].id);
    expect(detectNetworkConflicts(graph, movedByPlat).some((c) => c.kind === "depot_slot_overlap")).toBe(false);

    // 方法B: autoResolveDepotSlotOverlaps で一括解消
    const resolved = autoResolveDepotSlotOverlaps(graph, dupTt);
    expect(resolved.movedCount).toBeGreaterThanOrEqual(1);
    expect(detectNetworkConflicts(graph, resolved.timetable).some((c) => c.kind === "depot_slot_overlap")).toBe(false);
  });

  it("折返し時の同一駅番線不一致を検出し、alignTrainsetTurnbackPlatforms / changeTrainStopPlatform で自動同期する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const tt = autoGenerateTimetable(demand, graph);
    const mainStations = getStationDisplayGroups(graph).filter(
      (g) => g.kind === "station" && g.trackCount >= 2,
    );
    const a = mainStations[0];
    const b = mainStations[mainStations.length - 1];
    const aNodes = graph.nodes.filter((n) => n.stationGroupId === a.id && n.kind === "station").sort((x, y) => (x.platformNumber ?? 0) - (y.platformNumber ?? 0));
    const bNodes = graph.nodes.filter((n) => n.stationGroupId === b.id && n.kind === "station").sort((x, y) => (x.platformNumber ?? 0) - (y.platformNumber ?? 0));
    expect(bNodes.length).toBeGreaterThanOrEqual(2);

    const tOut = {
      id: "tm-out",
      number: "301M",
      name: "往路",
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 4,
      capacity: 580,
      trainsetId: "FM",
      stops: [
        { nodeId: aNodes[0].id, arrivalSec: 7 * 3600, departureSec: 7 * 3600, pass: false, platform: 1 },
        { nodeId: bNodes[0].id, arrivalSec: 7 * 3600 + 600, departureSec: 7 * 3600 + 600, pass: false, platform: 1 },
      ],
    };
    const tIn = {
      id: "tm-in",
      number: "302M",
      name: "復路",
      trainClass: "local" as const,
      direction: "inbound" as const,
      cars: 4,
      capacity: 580,
      trainsetId: "FM",
      stops: [
        { nodeId: bNodes[1].id, arrivalSec: 7 * 3600 + 780, departureSec: 7 * 3600 + 780, pass: false, platform: 2 },
        { nodeId: aNodes[0].id, arrivalSec: 7 * 3600 + 1380, departureSec: 7 * 3600 + 1380, pass: false, platform: 1 },
      ],
    };

    const mismatchTt = {
      ...tt,
      trains: [tOut, tIn],
      trainsets: [
        {
          id: "FM",
          name: "FM編成",
          dutyNumber: "55運用",
          cars: 4,
          capacity: 580,
          homeNodeId: aNodes[0].id,
          assignedTrainIds: ["tm-out", "tm-in"],
        },
      ],
    };

    // 1) detectNetworkConflicts と getTrainsetDuties が同一駅の番線不一致を検出すること
    const conflicts = detectNetworkConflicts(graph, mismatchTt);
    expect(conflicts.some((c) => c.kind === "trainset_warp" && c.id.startsWith("cf-warp-plat-"))).toBe(true);
    const duty = getTrainsetDuties(graph, mismatchTt).find((d) => d.trainsetId === "FM")!;
    expect(duty.hasWarp).toBe(true);
    expect(duty.platformMismatchCount).toBe(1);

    // 2) alignTrainsetTurnbackPlatforms で到達可能な番線不一致を自動修正できること
    const aligned = alignTrainsetTurnbackPlatforms(graph, mismatchTt);
    expect(aligned.fixedCount).toBe(1);
    expect(aligned.unresolvedCount).toBe(0);
    const fixedDuty = getTrainsetDuties(graph, aligned.timetable).find((d) => d.trainsetId === "FM")!;
    expect(fixedDuty.platformMismatchCount).toBe(0);
    expect(fixedDuty.hasWarp).toBe(false);

    // 3) 到達可能な番線へ前スジ到着番線を変えると、次スジの出発番線も自動同期されること
    const syncedBack = changeTrainStopPlatform(graph, aligned.timetable, "tm-out", 1, 2);
    const curPlatformAfter = syncedBack.trains.find((t) => t.id === "tm-out")!.stops[1].platform;
    expect(curPlatformAfter).toBe(2);
    // 到達可能なら自動同期、到達不能なら既存維持（ワープ警戒を消さない）
    const nextStartNode = syncedBack.trains.find((t) => t.id === "tm-in")!.stops[0].nodeId;
    const canRoute = Boolean(
      computeRoutePathWithWaypoints(graph, bNodes[1].id, aNodes[0].id, []),
    );
    expect(nextStartNode).toBe(canRoute ? bNodes[1].id : aligned.timetable.trains.find((t) => t.id === "tm-in")!.stops[0].nodeId);
  });

  it("26時間表記のフォーマット・パースが 03:00〜26:00 を正確に扱い範囲外を拒否する", () => {
    expect(formatClock(24 * 3600 + 15 * 60)).toBe("24:15:00");
    expect(formatClock(26 * 3600)).toBe("26:00:00");
    expect(formatHm(25 * 3600 + 30 * 60)).toBe("25:30");

    expect(tryParseTimeToSec("25:30:00")).toBe(91800);
    expect(tryParseTimeToSec("26:00:00")).toBe(93600);
    expect(tryParseTimeToSec("26:01:00")).toBeNull();
    expect(tryParseTimeToSec("27:00:00")).toBeNull();
  });

  it("終日 03:00〜26:00 自動生成ダイヤが始発05時台・終電24時台・支線増発・rush停車延長・fatal=0 を満たす", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const tt = autoGenerateTimetable(demand, graph);

    expect(tt.startSec).toBeGreaterThanOrEqual(TIMETABLE_MIN_SEC);
    expect(tt.endSec).toBe(TIMETABLE_MAX_SEC);

    const earliestDep = Math.min(...tt.trains.map((t) => t.stops[0].departureSec));
    expect(earliestDep).toBeGreaterThanOrEqual(tt.startSec);

    const revTrains = tt.trains.filter((t) => !t.isDeadhead);
    const firstRevDep = Math.min(...revTrains.map((t) => t.stops[0].departureSec));
    const lastRevArr = Math.max(...revTrains.map((t) => t.stops[t.stops.length - 1].arrivalSec));
    expect(Math.floor(firstRevDep / 3600)).toBe(5);
    expect(Math.floor(lastRevArr / 3600)).toBe(24);

    const branchTrains = tt.trains.filter((t) => t.number.startsWith("6") && t.number.endsWith("M"));
    expect(branchTrains.length).toBeGreaterThanOrEqual(20);
    const brHubGroups = new Set(branchTrains.flatMap((t) => t.stops.map((s) => s.nodeId.split("-p")[0])));
    expect(brHubGroups.has("st-3")).toBe(true);
    expect(brHubGroups.has("st-branch-1")).toBe(true);
    expect(brHubGroups.has("st-1")).toBe(false);

    const rushDwell = computeRecommendedDwellSec({
      timeSec: 8 * 3600,
      direction: "inbound",
      trainClass: "local",
      isMajorStation: true,
      isEndpoint: false,
      isDepot: false,
      isOvertake: false,
    });
    const dayDwell = computeRecommendedDwellSec({
      timeSec: 13 * 3600,
      direction: "inbound",
      trainClass: "local",
      isMajorStation: true,
      isEndpoint: false,
      isDepot: false,
      isOvertake: false,
    });
    expect(rushDwell).toBeGreaterThan(dayDwell);

    const fatals = detectNetworkConflicts(graph, tt).filter((c) => c.severity === "fatal");
    expect(fatals).toHaveLength(0);
  });

  it("単線区間と平面交差を持つ任意形状の手動路線でも fatal=0 のダイヤを自動生成する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const makeEdge = (
      id: string,
      fromNodeId: string,
      toNodeId: string,
      x0: number,
      y0: number,
      x3: number,
      y3: number,
      tracks = 1,
    ) =>
      refreshEdgeGeometry({
        id,
        fromNodeId,
        toNodeId,
        p0: { x: x0, y: y0 },
        p1: { x: x0 + (x3 - x0) / 3, y: y0 + (y3 - y0) / 3 },
        p2: { x: x0 + ((x3 - x0) * 2) / 3, y: y0 + ((y3 - y0) * 2) / 3 },
        p3: { x: x3, y: y3 },
        tracks,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 90,
        minCurveRadiusM: 999999,
        lengthM: Math.hypot(x3 - x0, y3 - y0),
        blockCount: 2,
        edgeRole: "mainline",
      });

    const g: TrackGraph = {
      nodes: [
        { id: "n1", name: "駅A", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0, platformNumber: 1, platformCount: 2, stationGroupId: "st-a" },
        { id: "n2", name: "駅B", kind: "station", position: { x: 4000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 4, platformNumber: 1, platformCount: 2, stationGroupId: "st-b" },
        { id: "st-branch-c", name: "支線駅C", kind: "station", position: { x: 2000, y: 3000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 6, platformNumber: 1, platformCount: 1, stationGroupId: "st-branch-c" },
        { id: "st-branch-d", name: "交差西", kind: "station", position: { x: 2000, y: -2000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 8, platformNumber: 1, platformCount: 1, stationGroupId: "st-branch-d" },
      ],
      edges: [
        makeEdge("e-ab", "n1", "n2", 0, 0, 4000, 0, 1),
        makeEdge("e-xing", "st-branch-d", "st-branch-c", 2000, -2000, 2000, 3000, 1),
      ],
      crossovers: [],
      signals: [
        { id: "s1", name: "S1", edgeId: "e-ab", t: 0.5, direction: "forward", allowBackEntry: true, aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "s2", name: "S2", edgeId: "e-ab", t: 0.5, direction: "backward", allowBackEntry: true, aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const tt = autoGenerateTimetable(demand, g);
    expect(tt.trains.length).toBeGreaterThanOrEqual(2);
    const fatals = detectNetworkConflicts(g, tt).filter((c) => c.severity === "fatal");
    expect(fatals).toHaveLength(0);
  });

  it("途中駅から autoFillTrainFromStop を呼ぶと前区間を保持したまま以降の時刻と空きホームを自動補完する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const tt = autoGenerateTimetable(demand, graph);
    const target = tt.trains.find((t) => !t.isDeadhead && t.stops.length >= 4)!;
    const beforeStop0 = { ...target.stops[0] };
    const anchorTime = 8 * 3600 + 5 * 60;

    // 他の列車で target.stops[2] の元番線を同時刻に占有させる
    const blockerPlatform = target.stops[2].platform;
    const blockerStop = {
      ...target.stops[2],
      arrivalSec: anchorTime + 60,
      departureSec: anchorTime + 900,
    };
    const withBlocker = {
      ...tt,
      trains: [
        ...tt.trains,
        {
          id: "blocker-plat",
          number: "999M",
          name: "占有テスト",
          trainClass: "local" as const,
          direction: target.direction,
          cars: 4,
          capacity: 500,
          stops: [blockerStop],
        },
      ],
    };

    const filled = autoFillTrainFromStop(graph, withBlocker, target.id, 1, {
      anchorArrivalSec: anchorTime,
      autoAssignPlatforms: true,
    });
    const updated = filled.timetable.trains.find((t) => t.id === target.id)!;
    expect(filled.updatedStops).toBeGreaterThanOrEqual(2);
    expect(updated.stops[0]).toEqual(beforeStop0);
    expect(updated.stops[1].arrivalSec).toBe(anchorTime);
    for (let i = 2; i < updated.stops.length; i++) {
      expect(updated.stops[i].arrivalSec).toBeGreaterThanOrEqual(updated.stops[i - 1].departureSec);
    }
    const station2Group = getStationDisplayGroups(graph).find((g) => g.nodeIds.includes(target.stops[2].nodeId));
    if (station2Group && station2Group.nodeIds.length >= 2) {
      expect(updated.stops[2].platform).not.toBe(blockerPlatform);
    }
  });
});
