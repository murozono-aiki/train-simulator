import { describe, expect, it } from "vitest";
import { renderBoxDutySvg } from "../../src/client/canvas/boxDutySvg";
import { renderDiagramSvg } from "../../src/client/canvas/diagramSvg";
import { tryParseTimeToSec } from "../../src/client/format";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import {
  applyPatternToTimetable,
  auditTimetableWarnings,
  buildStationTimetable,
  computeTrainLegMargins,
  deletePatternGroup,
  deleteTrainsBatch,
  duplicateTrainsWithInterval,
  exportStationTimetableCsv,
  generatePatternPreviewTrains,
  shiftTrainsBatch,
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
});
