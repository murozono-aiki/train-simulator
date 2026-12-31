import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap, sampleDemandField } from "../../src/core/demand";
import {
  appendDutyTrip,
  assignTrainToTrainset,
  createCustomTrainSchedule,
  createTrainset,
  deleteTrainset,
  ensureTrainsets,
  evaluateTimetableKpis,
  getTrainsetDuties,
  getUnassignedTrains,
  reorderTrainInDuty,
  updateTrainStopTimes,
} from "../../src/core/timetable";
import { extractDiagramLines, renderDiagramSvg } from "../../src/client/canvas/diagramSvg";
import { tryParseTimeToSec } from "../../src/client/format";
import { getStationDisplayGroups } from "../../src/core/topology";

describe("広域連続需要マップ・物理1線自動生成・経由地ダイヤ", () => {
  it("広域マップ(25.2x15.75km, 112x70)が異なるシードで異なる連続分布を生成する", () => {
    const mapA = generateProceduralDemandMap(1001);
    const mapB = generateProceduralDemandMap(9999);
    expect(mapA.widthMeters).toBe(25200);
    expect(mapA.heightMeters).toBe(15750);
    expect(mapA.demandField!.originGrid.length).toBe(112 * 70);
    expect(mapA.demandField!.towns.length).toBeGreaterThanOrEqual(9);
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

    const evalRes = evaluateTimetableKpis(demand, graph, timetable);
    expect(evalRes.conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    // 重複出庫・途中ワープ・始終配置不一致がすべて 0 件であること
    expect(evalRes.conflicts.filter((c) => c.kind === "depot_slot_overlap")).toHaveLength(0);
    expect(evalRes.conflicts.filter((c) => c.kind === "trainset_warp")).toHaveLength(0);
    expect(evalRes.conflicts.filter((c) => c.kind === "fleet_balance_mismatch")).toHaveLength(0);
    // 初期構成は本線＋支線1本のみのため未接続の南北都市が残る（支線・環状線増設で輸送率向上の余地）
    expect(evalRes.transportAchievementRate).toBeGreaterThan(0.05);
    expect(evalRes.transportAchievementRate).toBeLessThan(0.95);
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
    expect(tryParseTimeToSec("25:00")).toBeNull();
    expect(tryParseTimeToSec("abc")).toBeNull();
  });
});
