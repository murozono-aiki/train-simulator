import { sampleDemandField } from "./demand";
import { computeRoutePath, detectNetworkConflicts, getNodeById } from "./topology";
import type {
  DemandMap,
  DemandZone,
  Timetable,
  TimetableEvaluation,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainSchedule,
  TrainStop,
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
 * 徒歩・フィーダーバスによる駅アクセス所要時間 [秒]（Simutrans 的ラストワンマイル）。
 * - 600m 以下: 徒歩（1.25 m/s）
 * - 600m〜2,600m: バス等（5.0 m/s + 乗換・待ち 210秒）
 * - 2,600m 超: 距離に応じて利用効率が滑らかに低下（ただし駅があっても溢れは発生させない）
 */
export function estimateAccessTravel(distanceM: number): {
  timeSec: number;
  willingness: number;
  mode: "walk" | "bus";
} {
  if (distanceM <= 600) {
    return { timeSec: distanceM / 1.25, willingness: 1.0, mode: "walk" };
  }
  if (distanceM <= 2600) {
    const busTime = 210 + distanceM / 5.0;
    const willingness = Math.max(0.45, 1.0 - (distanceM - 600) / 3600);
    return { timeSec: busTime, willingness, mode: "bus" };
  }
  const busTime = 260 + distanceM / 4.5;
  const willingness = Math.max(0.12, 0.45 * Math.exp(-(distanceM - 2600) / 2200));
  return { timeSec: busTime, willingness, mode: "bus" };
}

/**
 * 需要マップに対する輸送達成率・移動時間目標達成率・競合検出・フェーズ1完了判定を行う。
 * demandField がある場合はマップ全体の連続分布（22×9 セクタ）と徒歩/バスアクセスを評価し、
 * 存在しない場合は zones/odPairs ベースの互換評価を行う。
 */
export function evaluateTimetableKpis(
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
): TimetableEvaluation {
  const conflicts = detectNetworkConflicts(graph, timetable);
  const fatalConflicts = conflicts.filter((c) => c.severity === "fatal");

  // 回送（isDeadhead）と予備編成（isSpare）は旅客輸送カウントから除外
  const serviceTrains = timetable.trains.filter(
    (t) => !t.isSpare && !t.isDeadhead && t.trainClass !== "deadhead" && t.stops.length >= 2,
  );
  const windowHours = Math.max(0.5, (timetable.endSec - timetable.startSec) / 3600);
  const stations = graph.nodes.filter((n) => n.kind === "station");

  // 駅ペア (fromId->toId) ごとの供給容量/h と最短乗車時間 [秒]
  const bestTimeMap = new Map<string, number>();
  const capacityMap = new Map<string, number>();

  for (const train of serviceTrains) {
    for (let i = 0; i < train.stops.length; i++) {
      const sA = train.stops[i];
      if (sA.pass) continue;
      for (let j = i + 1; j < train.stops.length; j++) {
        const sB = train.stops[j];
        if (sB.pass) continue;
        const travel = sB.arrivalSec - sA.departureSec;
        if (travel <= 0) continue;
        const key = `${sA.nodeId}->${sB.nodeId}`;
        capacityMap.set(key, (capacityMap.get(key) ?? 0) + train.capacity / windowHours);
        const prev = bestTimeMap.get(key);
        if (prev === undefined || travel < prev) {
          bestTimeMap.set(key, travel);
        }
      }
    }
  }

  let totalDemand = 0;
  let servedDemand = 0;
  let timeMetWeight = 0;

  if (demandMap.demandField && stations.length >= 2) {
    const field = demandMap.demandField;
    // マップ全体を滑らかにカバーするマクロセクタ（22×9 = 198）
    const sxCount = 22;
    const syCount = 9;
    const sectors: Array<{
      x: number;
      y: number;
      origin: number;
      dest: number;
      stationId: string;
      accessSec: number;
      willingness: number;
    }> = [];

    for (let sy = 0; sy < syCount; sy++) {
      for (let sx = 0; sx < sxCount; sx++) {
        const x = ((sx + 0.5) / sxCount) * demandMap.widthMeters;
        const y = ((sy + 0.5) / syCount) * demandMap.heightMeters;
        const val = sampleDemandField(field, x, y);
        if (val.origin < 14 && val.dest < 14) continue;

        let nearest = stations[0];
        let minDist = Number.POSITIVE_INFINITY;
        for (const st of stations) {
          const d = Math.hypot(st.position.x - x, st.position.y - y);
          if (d < minDist) {
            minDist = d;
            nearest = st;
          }
        }
        const acc = estimateAccessTravel(minDist);
        sectors.push({
          x,
          y,
          origin: val.origin,
          dest: val.dest,
          stationId: nearest.id,
          accessSec: acc.timeSec,
          willingness: acc.willingness,
        });
      }
    }

    // 代表駅ペアに対する平均需要バランス
    const stationCapWeight = new Map<string, number>();
    for (const oSec of sectors) {
      if (oSec.origin < 18) continue;
      for (const dSec of sectors) {
        if (dSec.dest < 18 || oSec === dSec) continue;
        const crowM = Math.hypot(dSec.x - oSec.x, dSec.y - oSec.y);
        if (crowM < 1200) continue;

        const w = (oSec.origin * dSec.dest) / 1400;
        totalDemand += w;

        const doorDirectIdealSec = (crowM / 1000 / 50) * 3600 + 360;
        if (oSec.stationId === dSec.stationId) {
          // 同一駅圏は徒歩/バス短距離として部分カバー扱い
          servedDemand += w * Math.min(1, (oSec.willingness + dSec.willingness) / 2);
          timeMetWeight += w * 0.65;
          continue;
        }

        const key = `${oSec.stationId}->${dSec.stationId}`;
        const bestRail = bestTimeMap.get(key);
        const cap = capacityMap.get(key) ?? 0;
        const accessFactor = oSec.willingness * dSec.willingness;

        if (bestRail !== undefined && cap > 0) {
          const totalTripSec = oSec.accessSec + bestRail + dSec.accessSec + 180;
          const prevAcc = stationCapWeight.get(key) ?? 0;
          stationCapWeight.set(key, prevAcc + w);
          const capFactor = Math.min(1, cap / Math.max(40, (prevAcc + w) * 6));
          servedDemand += w * Math.min(1, accessFactor * 1.35) * capFactor;
          if (totalTripSec <= doorDirectIdealSec * 1.85) {
            timeMetWeight += w * Math.min(1, accessFactor * 1.35);
          }
        }
      }
    }
  }

  // OD詳細テーブル（概要表示・旧互換兼用）
  const stationByZone = new Map<string, TrackNode | null>();
  for (const z of demandMap.zones) {
    stationByZone.set(z.id, findNearestStation(z, graph.nodes));
  }
  let servedOdPairs = 0;
  let zoneDemand = 0;
  let zoneServed = 0;
  let zoneTimeMet = 0;

  const odDetails: TimetableEvaluation["odDetails"] = [];
  for (const od of demandMap.odPairs) {
    const fromZone = demandMap.zones.find((z) => z.id === od.fromZoneId);
    const toZone = demandMap.zones.find((z) => z.id === od.toZoneId);
    const fromNode = stationByZone.get(od.fromZoneId);
    const toNode = stationByZone.get(od.toZoneId);
    zoneDemand += od.passengersPerHour;

    let bestTravelTimeSec: number | null = null;
    let totalCapacity = 0;

    if (fromNode && toNode && fromNode.id !== toNode.id) {
      const key = `${fromNode.id}->${toNode.id}`;
      bestTravelTimeSec = bestTimeMap.get(key) ?? null;
      totalCapacity = capacityMap.get(key) ?? 0;
    }

    const transportRatio = Math.min(1, totalCapacity / Math.max(1, od.passengersPerHour));
    const travelTimeMet =
      bestTravelTimeSec !== null && bestTravelTimeSec <= od.targetTravelTimeSec;

    if (bestTravelTimeSec !== null) servedOdPairs++;
    zoneServed += od.passengersPerHour * transportRatio;
    if (travelTimeMet) zoneTimeMet += od.passengersPerHour;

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
    totalDemand > 0
      ? Math.min(1, servedDemand / totalDemand)
      : zoneDemand > 0
        ? Math.min(1, zoneServed / zoneDemand)
        : 0;
  const travelTimeAchievementRate =
    totalDemand > 0
      ? Math.min(1, timeMetWeight / totalDemand)
      : zoneDemand > 0
        ? Math.min(1, zoneTimeMet / zoneDemand)
        : 0;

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

/**
 * 指定列車・指定駅の着時刻/発時刻/通過/番線/待避を更新する純粋関数。
 * cascadeShift=true の場合、発時刻の変化量を後続駅の着発時刻へ連動適用する。
 */
export function updateTrainStopTimes(
  timetable: Timetable,
  trainId: string,
  stopIndex: number,
  patch: Partial<Pick<TrainStop, "arrivalSec" | "departureSec" | "pass" | "platform" | "overtakeWait">>,
  cascadeShift = false,
): Timetable {
  return {
    ...timetable,
    trains: timetable.trains.map((tr) => {
      if (tr.id !== trainId) return tr;
      const oldStop = tr.stops[stopIndex];
      if (!oldStop) return tr;

      const nextArr = patch.arrivalSec ?? oldStop.arrivalSec;
      const nextDep = Math.max(nextArr, patch.departureSec ?? oldStop.departureSec);
      const deltaDep = nextDep - oldStop.departureSec;

      const stops = tr.stops.map((s, idx) => {
        if (idx === stopIndex) {
          return {
            ...s,
            ...patch,
            arrivalSec: nextArr,
            departureSec: nextDep,
          };
        }
        if (cascadeShift && idx > stopIndex && deltaDep !== 0) {
          return {
            ...s,
            arrivalSec: Math.max(0, s.arrivalSec + deltaDep),
            departureSec: Math.max(0, s.departureSec + deltaDep),
          };
        }
        return s;
      });

      return { ...tr, stops };
    }),
  };
}

/**
 * 任意の始発駅（または車庫）〜終着駅（または車庫）間の列車スケジュールを生成する。
 * 途中駅始発・途中駅終着および回送（deadhead）に対応。
 */
export function createCustomTrainSchedule(
  graph: TrackGraph,
  params: {
    id?: string;
    number: string;
    name?: string;
    trainClass: TrainClass;
    cars: number;
    startNodeId: string;
    endNodeId: string;
    departSec: number;
    originDepotNodeId?: string;
    returnDepotNodeId?: string;
    trainsetId?: string;
    isDeadhead?: boolean;
  },
): TrainSchedule | null {
  const path = computeRoutePath(graph, params.startNodeId, params.endNodeId);
  if (!path || path.length === 0) return null;

  const startNode = getNodeById(graph, params.startNodeId);
  const endNode = getNodeById(graph, params.endNodeId);
  const direction: "outbound" | "inbound" =
    (startNode?.km ?? 0) <= (endNode?.km ?? 0) ? "outbound" : "inbound";
  const isDeadhead = params.isDeadhead || params.trainClass === "deadhead";

  const nodeIds = [params.startNodeId, ...path.map((step) => step.toNodeId)];
  const stops: TrainStop[] = [];
  let t = params.departSec;

  for (let i = 0; i < nodeIds.length; i++) {
    const node = getNodeById(graph, nodeIds[i]);
    const isEnd = i === 0 || i === nodeIds.length - 1;
    const isDepot = node?.kind === "depot";
    const pass =
      isDeadhead
        ? !isEnd
        : params.trainClass === "express" && !isEnd && !node?.hasPassingSiding;
    const dwell = isEnd ? (isDepot ? 15 : 40) : pass ? 0 : 30;

    if (i > 0) {
      const edge = path[i - 1].edge;
      const factor =
        params.trainClass === "express"
          ? 0.84
          : params.trainClass === "rapid"
            ? 0.78
            : params.trainClass === "deadhead"
              ? 0.76
              : 0.72;
      const cruiseKmh = Math.max(30, edge.maxSpeedKmh * factor);
      // 12〜15% の余裕時分を含めて早着を防止し回復余力を確保
      const runSec = Math.max(45, Math.round((edge.lengthM / (cruiseKmh / 3.6)) * 1.13 + (pass ? 0 : 28)));
      t += runSec;
    }

    stops.push({
      nodeId: nodeIds[i],
      arrivalSec: t,
      departureSec: t + dwell,
      pass,
      platform: direction === "outbound" ? 2 : 3,
      turnback: i === nodeIds.length - 1,
    });
    t += dwell;
  }

  return {
    id: params.id ?? `tr-custom-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    number: params.number,
    name: params.name ?? `${isDeadhead ? "回送" : params.number}`,
    trainClass: isDeadhead ? "deadhead" : params.trainClass,
    direction,
    cars: Math.max(1, Math.min(12, Math.round(params.cars))),
    capacity: isDeadhead ? 0 : Math.max(1, params.cars) * 145,
    originDepotNodeId: params.originDepotNodeId,
    returnDepotNodeId: params.returnDepotNodeId,
    trainsetId: params.trainsetId,
    isDeadhead,
    stops,
  };
}
