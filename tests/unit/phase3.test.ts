import { describe, expect, it } from "vitest";
import { renderBoxDutySvg } from "../../src/client/canvas/boxDutySvg";
import { renderDiagramDragGhostHtml, renderDiagramSvg } from "../../src/client/canvas/diagramSvg";
import { tryParseTimeToSec } from "../../src/client/format";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import { exportOudiaText, parseOudiaText } from "../../src/core/oudia";
import {
  addMissingDepotDeadhead,
  applyConnectionProposal,
  applyOvertakeProposal,
  applyPatternToTimetable,
  auditTimetableWarnings,
  autoFillTrainFromStop,
  buildStationTimetable,
  computeTimetableComparisonMetrics,
  computeTrainLegMargins,
  createCustomTrainSchedule,
  deletePatternGroup,
  deleteTrainsBatch,
  detectOvertakeAndConnectionCandidates,
  duplicateTrainsWithInterval,
  exportStationTimetableCsv,
  fadePatternGroupBoundaries,
  generatePatternPreviewTrains,
  replacePatternGroupClass,
  resolveUncertainPlatforms,
  shiftTrainsBatch,
  thinPatternGroup,
  updateTrainStopTimes,
} from "../../src/core/timetable";
import { getStationDisplayGroups } from "../../src/core/topology";

describe("Phase 3: timetable efficiency features", () => {
  it("parses 4-digit and 6-digit numpad time inputs up to 26:00", () => {
    expect(tryParseTimeToSec("0730")).toBe(7 * 3600 + 30 * 60);
    expect(tryParseTimeToSec("2415")).toBe(24 * 3600 + 15 * 60);
    expect(tryParseTimeToSec("2600")).toBe(26 * 3600);
    expect(tryParseTimeToSec("073015")).toBe(7 * 3600 + 30 * 60 + 15);
    expect(tryParseTimeToSec("2601")).toBeNull();
    expect(tryParseTimeToSec("0799")).toBeNull();
  });

  it("previews, applies, updates, and deletes pattern timetable groups", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
    expect(stations.length).toBeGreaterThanOrEqual(2);

    const rule = {
      id: "pat-test-1",
      name: "日中テスト",
      trainClass: "local" as const,
      startNodeId: stations[0].representativeNodeId,
      endNodeId: stations[stations.length - 1].representativeNodeId,
      firstDepSec: 11 * 3600,
      lastDepSec: 12 * 3600,
      headwaySec: 1200,
      roundTrip: true,
      turnbackDwellSec: 240,
    };

    const preview = generatePatternPreviewTrains(graph, tt, rule);
    expect(preview.trains.length).toBe(8); // 4 outbound + 4 inbound
    expect(preview.requiredFleetCount).toBeGreaterThanOrEqual(1);

    // スジ図にプレビュー層が出る
    const svg = renderDiagramSvg({
      graph,
      timetable: tt,
      sim: null,
      conflicts: [],
      selectedTrainId: null,
      previewTrains: preview.trains,
    });
    expect(svg).toContain('id="diagram-preview-layer"');

    // 展開
    const applied = applyPatternToTimetable(graph, tt, rule);
    expect(applied.addedCount).toBe(8);
    expect(applied.timetable.trains.length).toBe(tt.trains.length + 8);

    // 同一ID再展開で一括差し替え（重複しない）
    const updated = applyPatternToTimetable(graph, applied.timetable, {
      ...rule,
      lastDepSec: 11 * 3600 + 1200,
    });
    expect(updated.addedCount).toBe(4);
    expect(updated.timetable.trains.length).toBe(tt.trains.length + 4);

    // グループ削除
    const deleted = deletePatternGroup(updated.timetable, rule.id);
    expect(deleted.trains.length).toBe(tt.trains.length);
  });

  it("supports batch shift, interval duplicate, and batch delete", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const t0 = tt.trains[0];
    const origDep = t0.stops[0].departureSec;

    const shifted = shiftTrainsBatch(tt, [t0.id], 300);
    expect(shifted.trains.find((t) => t.id === t0.id)!.stops[0].departureSec).toBe(origDep + 300);

    const dup = duplicateTrainsWithInterval(graph, shifted, [t0.id], 600, 2);
    expect(dup.createdIds.length).toBe(2);
    expect(dup.timetable.trains.length).toBe(tt.trains.length + 2);
    const dupTrain = dup.timetable.trains.find((t) => t.id === dup.createdIds[0])!;
    expect(dupTrain.trainsetId).toBeUndefined();

    const deleted = deleteTrainsBatch(dup.timetable, dup.createdIds);
    expect(deleted.trains.length).toBe(tt.trains.length);
  });

  it("audits timetable warnings, computes leg margins, exports station CSV, and renders box duty SVG", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const t0 = tt.trains[0];

    const margins = computeTrainLegMargins(graph, t0);
    expect(margins.length).toBe(t0.stops.length - 1);

    // 意図的に同じ列車をコピーして時隔・番線競合を発生させる
    const clone = {
      ...t0,
      id: "tr-conflict-clone",
      number: "9999M",
      trainsetId: "OTHER-SET",
    };
    const badTt = { ...tt, trains: [...tt.trains, clone] };
    const diags = auditTimetableWarnings(graph, badTt);
    expect(diags.some((d) => d.kind === "headway")).toBe(true);
    expect(diags.some((d) => d.kind === "platform")).toBe(true);

    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
    const stView = buildStationTimetable(graph, tt, stations[0].id);
    expect(stView.allEntries.length).toBeGreaterThan(0);

    const csv = exportStationTimetableCsv(graph, tt, stations[0].id);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("駅名,方面,発車時刻,種別,列車番号,行先,番線");

    const boxSvg = renderBoxDutySvg({
      graph,
      timetable: tt,
      selectedTrainId: t0.id,
      selectedTrainsetId: t0.trainsetId ?? null,
      diagnostics: diags,
    });
    expect(boxSvg).toContain('id="box-duty-svg"');
    expect(boxSvg).toContain("data-box-train-id=");
  });

  it("v1.8.0: supports pattern thinning, class replacement, and boundary fading", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");

    const applied = applyPatternToTimetable(graph, tt, {
      id: "pat-ext-1",
      name: "拡張テスト",
      trainClass: "local",
      startNodeId: stations[0].representativeNodeId,
      endNodeId: stations[stations.length - 1].representativeNodeId,
      firstDepSec: 10 * 3600,
      lastDepSec: 12 * 3600,
      headwaySec: 1200,
      roundTrip: true,
      turnbackDwellSec: 240,
    });
    expect(applied.addedCount).toBe(14); // 7 outbound + 7 inbound

    // 2本に1本間引き
    const thinned = thinPatternGroup(applied.timetable, "pat-ext-1", 2);
    expect(thinned.removedCount).toBe(6); // 各方向 7→4本 (計8本残存、6本削除)
    const remainingPat = thinned.timetable.trains.filter((t) => t.patternGroupId === "pat-ext-1");
    expect(remainingPat.length).toBe(8);

    // 種別一括置換
    const replaced = replacePatternGroupClass(graph, thinned.timetable, "pat-ext-1", "rapid");
    expect(replaced.updatedCount).toBe(8);
    expect(
      replaced.timetable.trains
        .filter((t) => t.patternGroupId === "pat-ext-1")
        .every((t) => t.trainClass === "rapid"),
    ).toBe(true);

    // 時間帯境界整理（10:30〜11:30の範囲外を削除）
    const faded = fadePatternGroupBoundaries(replaced.timetable, "pat-ext-1", 10.5 * 3600, 11.5 * 3600);
    expect(faded.removedCount).toBeGreaterThan(0);
    expect(
      faded.timetable.trains
        .filter((t) => t.patternGroupId === "pat-ext-1")
        .every((t) => t.stops[0].departureSec >= 10.5 * 3600 && t.stops[0].departureSec <= 11.5 * 3600),
    ).toBe(true);
  });

  it("v1.8.0: protects manual pins & switchback stops in autoFill and supports keep-fixed / autoPairTurnback", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const baseTrain = tt.trains.find((t) => !t.isDeadhead && t.stops.length >= 4)!;

    // 手動で3駅目を遅い時刻へ固定（manuallyPinned = true が立つ）
    const pinnedArr = baseTrain.stops[2].arrivalSec + 600;
    const pinnedDep = pinnedArr + 90;
    const editedTt = updateTrainStopTimes(tt, baseTrain.id, 2, { arrivalSec: pinnedArr, departureSec: pinnedDep }, false);
    const pinnedStop = editedTt.trains.find((t) => t.id === baseTrain.id)!.stops[2];
    expect(pinnedStop.manuallyPinned).toBe(true);

    // 手入力・SB保護 + 番線固定で以降自動を実行しても固定時刻・番線が維持される
    const origPlat = editedTt.trains.find((t) => t.id === baseTrain.id)!.stops[1].platform;
    const filled = autoFillTrainFromStop(graph, editedTt, baseTrain.id, 0, {
      platformPolicy: "keep-fixed",
      preserveManualAndSwitchback: true,
    });
    const afterTrain = filled.timetable.trains.find((t) => t.id === baseTrain.id)!;
    expect(filled.reassignedPlatforms).toBe(0);
    expect(afterTrain.stops[1].platform).toBe(origPlat);
    expect(afterTrain.stops[2].arrivalSec).toBe(pinnedArr);
    expect(afterTrain.stops[2].departureSec).toBe(pinnedDep);

    // autoPairTurnback: 終着駅で発車する未割当逆方向列車が同一編成へペアリングされる
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
    const lastSt = stations[stations.length - 1];
    const firstSt = stations[0];
    const outTr = createCustomTrainSchedule(graph, {
      id: "tr-pair-out",
      number: "701M",
      trainClass: "local",
      startNodeId: firstSt.representativeNodeId,
      endNodeId: lastSt.representativeNodeId,
      departSec: 13 * 3600,
      trainsetId: "F99",
      dutyNumber: "99運用",
    })!;
    const outArr = outTr.stops[outTr.stops.length - 1].arrivalSec;
    const inTr = createCustomTrainSchedule(graph, {
      id: "tr-pair-in",
      number: "702M",
      trainClass: "local",
      startNodeId: lastSt.representativeNodeId,
      endNodeId: firstSt.representativeNodeId,
      departSec: outArr + 300,
    })!;
    const pairTt = {
      ...tt,
      trains: [...tt.trains, outTr, inTr],
      trainsets: [
        ...(tt.trainsets ?? []),
        { id: "F99", name: "F99編成", dutyNumber: "99運用", cars: 4, capacity: 580, homeNodeId: firstSt.representativeNodeId, assignedTrainIds: [outTr.id] },
      ],
    };
    const paired = autoFillTrainFromStop(graph, pairTt, outTr.id, 0, {
      platformPolicy: "keep-fixed",
      autoPairTurnback: true,
    });
    expect(paired.pairedTrainNumber).toBe("702M");
    expect(paired.timetable.trains.find((t) => t.id === inTr.id)?.trainsetId).toBe("F99");
  });

  it("v1.8.0: flags uncertain platforms on .oud import and resolves them in one step", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);

    const oudText = exportOudiaText(graph, tt);
    const parsed = parseOudiaText(oudText, graph, tt);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const uncertainCount = parsed.timetable.trains.reduce(
      (sum, tr) => sum + tr.stops.filter((s) => s.platformUncertain).length,
      0,
    );
    expect(uncertainCount).toBeGreaterThan(0);

    const diags = auditTimetableWarnings(graph, parsed.timetable);
    expect(diags.some((d) => d.kind === "uncertain_platform")).toBe(true);

    const resolved = resolveUncertainPlatforms(graph, parsed.timetable);
    expect(resolved.resolvedStops).toBe(uncertainCount);
    const remainingUncertain = resolved.timetable.trains.reduce(
      (sum, tr) => sum + tr.stops.filter((s) => s.platformUncertain).length,
      0,
    );
    expect(remainingUncertain).toBe(0);
  });

  it("v1.8.0: detects overtake/connection candidates, applies 1-click proposals, and renders drag ghost SVG", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");

    // 緩行の直後に優等を出発させて追い越し交差候補を確実に生成
    const slow = createCustomTrainSchedule(graph, {
      id: "tr-ov-slow",
      number: "801M",
      trainClass: "local",
      startNodeId: stations[0].representativeNodeId,
      endNodeId: stations[stations.length - 1].representativeNodeId,
      departSec: 14 * 3600,
    })!;
    const fast = createCustomTrainSchedule(graph, {
      id: "tr-ov-fast",
      number: "803M",
      trainClass: "express",
      startNodeId: stations[0].representativeNodeId,
      endNodeId: stations[stations.length - 1].representativeNodeId,
      departSec: 14 * 3600 + 60,
    })!;
    const testTt = { ...tt, trains: [slow, fast] };

    const cands = detectOvertakeAndConnectionCandidates(graph, testTt);
    expect(cands.length).toBeGreaterThan(0);
    const cand = cands[0];
    expect(cand.slowTrainId).toBe(slow.id);
    expect(cand.fastTrainId).toBe(fast.id);

    // SVG に待避候補層とドラッグハンドルが出力されること
    const svg = renderDiagramSvg({
      graph,
      timetable: testTt,
      sim: null,
      conflicts: [],
      selectedTrainId: slow.id,
      overtakeCandidates: cands,
      selectedOvertakeCandidateId: cand.id,
    });
    expect(svg).toContain('id="diagram-overtake-layer"');
    expect(svg).toContain(`data-overtake-cand-id="${cand.id}"`);
    expect(svg).toContain(`data-drag-stop-idx="0"`);

    // ゴーストスジ単体生成（軽量パス）
    const ghostHtml = renderDiagramDragGhostHtml({
      graph,
      timetable: testTt,
      ghostStops: slow.stops,
      labelText: "801M 14:05 (+300s)",
    });
    expect(ghostHtml).toContain('data-drag-ghost="1"');

    // ワンクリック待避適用
    const ovRes = applyOvertakeProposal(graph, testTt, cand);
    expect(ovRes.applied).toBe(true);
    const slowAfterOv = ovRes.timetable.trains.find((t) => t.id === slow.id)!;
    const preStop = slowAfterOv.stops.find((s) => s.overtakeWait);
    expect(preStop).toBeDefined();

    // ワンクリック接続適用
    const connRes = applyConnectionProposal(graph, testTt, cand);
    expect(connRes.applied).toBe(true);
  });

  it("v1.8.0: computes comparison metrics and adds missing depot deadhead legs", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");

    // 駅始発・駅終着（出庫・入庫回送が欠損）の編成を追加
    const solo = createCustomTrainSchedule(graph, {
      id: "tr-no-depot",
      number: "851M",
      trainClass: "local",
      startNodeId: stations[0].representativeNodeId,
      endNodeId: stations[stations.length - 1].representativeNodeId,
      departSec: 15 * 3600,
      trainsetId: "F88",
      dutyNumber: "88運用",
    })!;
    const modTt = {
      ...tt,
      trains: [...tt.trains, solo],
      trainsets: [
        ...(tt.trainsets ?? []),
        { id: "F88", name: "F88編成", dutyNumber: "88運用", cars: 4, capacity: 580, homeNodeId: stations[0].representativeNodeId, assignedTrainIds: [solo.id] },
      ],
    };

    const metrics = computeTimetableComparisonMetrics(dm, graph, modTt);
    expect(metrics.trainCount).toBeGreaterThan(0);
    expect(metrics.requiredFleetCount).toBeGreaterThanOrEqual(metrics.maxSimultaneousTrains);
    expect(metrics.missingOutboundDepotIds).toContain("F88");
    expect(metrics.missingInboundDepotIds).toContain("F88");

    const addOut = addMissingDepotDeadhead(graph, modTt, "F88", "outbound");
    expect(addOut.error).toBeUndefined();
    expect(addOut.createdTrainNumber).toBeTruthy();

    const addIn = addMissingDepotDeadhead(graph, addOut.timetable, "F88", "inbound");
    expect(addIn.error).toBeUndefined();
    expect(addIn.createdTrainNumber).toBeTruthy();

    const afterMetrics = computeTimetableComparisonMetrics(dm, graph, addIn.timetable);
    expect(afterMetrics.missingOutboundDepotIds).not.toContain("F88");
    expect(afterMetrics.missingInboundDepotIds).not.toContain("F88");
  });
});
