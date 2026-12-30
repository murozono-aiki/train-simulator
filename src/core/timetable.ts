import { detectNetworkConflicts } from "./topology";
import type {
  DemandMap,
  DemandZone,
  Timetable,
  TimetableEvaluation,
  TrackGraph,
  TrackNode,
} from "./types";

function findNearestStation(zone: DemandZone, nodes: TrackNode[]): TrackNode | null {
  let best: TrackNode | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    if (node.kind !== "station") continue;
    const d = Math.hypot(node.position.x - zone.position.x, node.position.y - zone.position.y);
    if (d <= zone.radiusM * 1.45 && d < bestDist) {
      bestDist = d;
      best = node;
    }
  }
  return best;
}

/**
 * 需要 OD に対する輸送達成率・移動時間目標達成率・競合検出・フェーズ1完了判定を行う。
 */
export function evaluateTimetableKpis(
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
): TimetableEvaluation {
  const conflicts = detectNetworkConflicts(graph, timetable);
  const fatalConflicts = conflicts.filter((c) => c.severity === "fatal");

  const stationByZone = new Map<string, TrackNode | null>();
  for (const z of demandMap.zones) {
    stationByZone.set(z.id, findNearestStation(z, graph.nodes));
  }

  const activeTrains = timetable.trains.filter((t) => !t.isSpare && t.stops.length >= 2);
  const windowHours = Math.max(0.5, (timetable.endSec - timetable.startSec) / 3600);

  let totalDemand = 0;
  let servedDemand = 0;
  let timeMetWeight = 0;
  let servedOdPairs = 0;

  const odDetails: TimetableEvaluation["odDetails"] = [];

  for (const od of demandMap.odPairs) {
    const fromZone = demandMap.zones.find((z) => z.id === od.fromZoneId);
    const toZone = demandMap.zones.find((z) => z.id === od.toZoneId);
    const fromNode = stationByZone.get(od.fromZoneId);
    const toNode = stationByZone.get(od.toZoneId);
    totalDemand += od.passengersPerHour;

    let bestTravelTimeSec: number | null = null;
    let totalCapacity = 0;

    if (fromNode && toNode && fromNode.id !== toNode.id) {
      for (const train of activeTrains) {
        const fromIdx = train.stops.findIndex((s) => s.nodeId === fromNode.id && !s.pass);
        const toIdx = train.stops.findIndex((s) => s.nodeId === toNode.id && !s.pass);
        if (fromIdx === -1 || toIdx === -1 || fromIdx >= toIdx) continue;
        const travelSec = train.stops[toIdx].arrivalSec - train.stops[fromIdx].departureSec;
        if (travelSec <= 0) continue;
        totalCapacity += train.capacity / windowHours;
        if (bestTravelTimeSec === null || travelSec < bestTravelTimeSec) {
          bestTravelTimeSec = travelSec;
        }
      }
    }

    const transportRatio = Math.min(1, totalCapacity / Math.max(1, od.passengersPerHour));
    const travelTimeMet =
      bestTravelTimeSec !== null && bestTravelTimeSec <= od.targetTravelTimeSec;

    if (bestTravelTimeSec !== null) {
      servedOdPairs++;
    }
    servedDemand += od.passengersPerHour * transportRatio;
    if (travelTimeMet) {
      timeMetWeight += od.passengersPerHour;
    }

    odDetails.push({
      odId: od.id,
      fromZoneName: fromZone?.name ?? od.fromZoneId,
      toZoneName: toZone?.name ?? od.toZoneId,
      demandPph: od.passengersPerHour,
      capacityPph: Math.round(totalCapacity),
      targetTravelTimeSec: od.targetTravelTimeSec,
      bestTravelTimeSec,
      transportRatio,
      travelTimeMet,
    });
  }

  const transportAchievementRate =
    totalDemand > 0 ? Math.min(1, servedDemand / totalDemand) : 0;
  const travelTimeAchievementRate =
    totalDemand > 0 ? Math.min(1, timeMetWeight / totalDemand) : 0;

  const isPhase1Complete =
    transportAchievementRate >= demandMap.targetTransportRate &&
    travelTimeAchievementRate >= demandMap.targetTravelTimeRate &&
    fatalConflicts.length === 0;

  return {
    transportAchievementRate,
    travelTimeAchievementRate,
    servedOdPairs,
    totalOdPairs: demandMap.odPairs.length,
    conflicts,
    isPhase1Complete,
    odDetails,
  };
}
