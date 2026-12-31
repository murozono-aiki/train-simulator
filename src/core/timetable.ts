import { sampleDemandField } from "./demand";
import {
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getNodeById,
  getNodeGroupId,
  getStationDisplayGroups,
} from "./topology";
import type {
  DemandMap,
  DemandZone,
  RouteWaypoint,
  Timetable,
  TimetableEvaluation,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainSchedule,
  TrainStop,
} from "./types";

function findNearestStationGroupId(zone: DemandZone, graph: TrackGraph): string | null {
  const groups = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
  let best: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const g of groups) {
    const d = Math.hypot(g.position.x - zone.position.x, g.position.y - zone.position.y);
    if (d <= zone.radiusM * 1.45 && d < bestDist) {
      bestDist = d;
      best = g.id;
    }
  }
  return best;
}

/**
 * 徒歩・フィーダーバスによる駅アクセス所要時間 [秒]（Simutrans 的ラストワンマイル）。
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
 * 複数番線駅は StationGroup 単位で集約し、二重計上を防ぐ。
 */
export function evaluateTimetableKpis(
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
): TimetableEvaluation {
  const conflicts = detectNetworkConflicts(graph, timetable);
  const fatalConflicts = conflicts.filter((c) => c.severity === "fatal");

  const serviceTrains = timetable.trains.filter(
    (t) => !t.isSpare && !t.isDeadhead && t.trainClass !== "deadhead" && t.stops.length >= 2,
  );
  const windowHours = Math.max(0.5, (timetable.endSec - timetable.startSec) / 3600);
  const stationGroups = getStationDisplayGroups(graph).filter((g) => g.kind === "station");

  const bestTimeMap = new Map<string, number>();
  const capacityMap = new Map<string, number>();

  for (const train of serviceTrains) {
    for (let i = 0; i < train.stops.length; i++) {
      const sA = train.stops[i];
      if (sA.pass) continue;
      const gA = getNodeGroupId(graph, sA.nodeId);
      for (let j = i + 1; j < train.stops.length; j++) {
        const sB = train.stops[j];
        if (sB.pass) continue;
        const gB = getNodeGroupId(graph, sB.nodeId);
        if (gA === gB) continue;
        const travel = sB.arrivalSec - sA.departureSec;
        if (travel <= 0) continue;
        const key = `${gA}->${gB}`;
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

  if (demandMap.demandField && stationGroups.length >= 2) {
    const field = demandMap.demandField;
    // 25.2km × 15.75km 広域マップで約 1km 格子の 24×15 マクロセクタ
    const sxCount = 24;
    const syCount = 15;
    const sectors: Array<{
      x: number;
      y: number;
      origin: number;
      dest: number;
      stationGroupId: string;
      accessSec: number;
      willingness: number;
    }> = [];

    for (let sy = 0; sy < syCount; sy++) {
      for (let sx = 0; sx < sxCount; sx++) {
        const x = ((sx + 0.5) / sxCount) * demandMap.widthMeters;
        const y = ((sy + 0.5) / syCount) * demandMap.heightMeters;
        const val = sampleDemandField(field, x, y);
        if (val.origin < 14 && val.dest < 14) continue;

        let nearest = stationGroups[0];
        let minDist = Number.POSITIVE_INFINITY;
        for (const st of stationGroups) {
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
          stationGroupId: nearest.id,
          accessSec: acc.timeSec,
          willingness: acc.willingness,
        });
      }
    }

    const stationCapWeight = new Map<string, number>();
    for (const oSec of sectors) {
      if (oSec.origin < 18) continue;
      for (const dSec of sectors) {
        if (dSec.dest < 18 || oSec === dSec) continue;
        const crowM = Math.hypot(dSec.x - oSec.x, dSec.y - oSec.y);
        if (crowM < 1600) continue;

        const w = (oSec.origin * dSec.dest) / 1400;
        totalDemand += w;

        const doorDirectIdealSec = (crowM / 1000 / 50) * 3600 + 360;
        if (oSec.stationGroupId === dSec.stationGroupId) {
          servedDemand += w * Math.min(1, (oSec.willingness + dSec.willingness) / 2);
          timeMetWeight += w * 0.65;
          continue;
        }

        const key = `${oSec.stationGroupId}->${dSec.stationGroupId}`;
        const bestRail = bestTimeMap.get(key);
        const cap = capacityMap.get(key) ?? 0;
        const accessFactor = oSec.willingness * dSec.willingness;

        if (bestRail !== undefined && cap > 0) {
          const totalTripSec = oSec.accessSec + bestRail + dSec.accessSec + 180;
          const prevAcc = stationCapWeight.get(key) ?? 0;
          stationCapWeight.set(key, prevAcc + w);
          const capFactor = Math.min(1, cap / Math.max(40, (prevAcc + w) * 6));
          servedDemand += w * Math.min(1, accessFactor * 1.4) * capFactor;
          if (totalTripSec <= doorDirectIdealSec * 1.95) {
            timeMetWeight += w * Math.min(1, accessFactor * 1.4);
          }
        }
      }
    }
  }

  const stationByZone = new Map<string, string | null>();
  for (const z of demandMap.zones) {
    stationByZone.set(z.id, findNearestStationGroupId(z, graph));
  }
  let servedOdPairs = 0;
  let zoneDemand = 0;
  let zoneServed = 0;
  let zoneTimeMet = 0;

  const odDetails: TimetableEvaluation["odDetails"] = [];
  for (const od of demandMap.odPairs) {
    const fromZone = demandMap.zones.find((z) => z.id === od.fromZoneId);
    const toZone = demandMap.zones.find((z) => z.id === od.toZoneId);
    const fromGroupId = stationByZone.get(od.fromZoneId);
    const toGroupId = stationByZone.get(od.toZoneId);
    zoneDemand += od.passengersPerHour;

    let bestTravelTimeSec: number | null = null;
    let totalCapacity = 0;

    if (fromGroupId && toGroupId && fromGroupId !== toGroupId) {
      const key = `${fromGroupId}->${toGroupId}`;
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
 * 物理1線駅での停車番線変更時、stop.nodeId を同じ StationGroup の対応番線ノードへ差し替える。
 */
export function changeTrainStopPlatform(
  graph: TrackGraph,
  timetable: Timetable,
  trainId: string,
  stopIndex: number,
  newPlatformNumber: number,
): Timetable {
  return {
    ...timetable,
    trains: timetable.trains.map((tr) => {
      if (tr.id !== trainId) return tr;
      const stop = tr.stops[stopIndex];
      if (!stop) return tr;
      const curNode = getNodeById(graph, stop.nodeId);
      let nextNodeId = stop.nodeId;
      if (curNode?.stationGroupId) {
        const match = graph.nodes.find(
          (n) =>
            n.stationGroupId === curNode.stationGroupId &&
            n.kind === "station" &&
            n.platformNumber === newPlatformNumber,
        );
        if (match) nextNodeId = match.id;
      }
      return {
        ...tr,
        stops: tr.stops.map((s, idx) =>
          idx === stopIndex ? { ...s, nodeId: nextNodeId, platform: newPlatformNumber } : s,
        ),
      };
    }),
  };
}

/**
 * 列車の経由地（支線・環状線等の経路一意化）を更新する純粋関数。
 */
export function updateTrainWaypoints(
  timetable: Timetable,
  trainId: string,
  waypoints: RouteWaypoint[],
): Timetable {
  return {
    ...timetable,
    trains: timetable.trains.map((tr) =>
      tr.id === trainId ? { ...tr, waypoints: waypoints.map((w) => ({ ...w })) } : tr,
    ),
  };
}

function resolveStationEndpoint(graph: TrackGraph, refId: string): TrackNode | null {
  const exact = graph.nodes.find((n) => n.id === refId);
  if (exact) return exact;
  const byGroup = graph.nodes.find((n) => n.stationGroupId === refId && n.kind === "station");
  if (byGroup) return byGroup;
  const byDepot = graph.nodes.find((n) => n.depotGroupId === refId && n.kind === "depot");
  return byDepot ?? null;
}

export interface TrainsetDutySummary {
  trainsetId: string;
  dutyNumber: string;
  cars: number;
  trains: TrainSchedule[];
  startNodeId: string;
  endNodeId: string;
  isBalanced: boolean;
  hasWarp: boolean;
}

/**
 * 日本の鉄道方式に基づき、方向と種別から重複しない列車番号を提案する。
 * - 下り（outbound）= 奇数
 * - 上り（inbound）= 偶数
 * - 回送（deadhead）= 先頭「回」付与
 */
export function suggestTrainNumber(
  direction: "outbound" | "inbound",
  trainClass: TrainClass,
  existingNumbers: Iterable<string> = [],
): string {
  const used = new Set<string>(existingNumbers);
  const isDeadhead = trainClass === "deadhead";
  const prefix = isDeadhead ? "回" : "";
  const base =
    trainClass === "deadhead"
      ? 800
      : trainClass === "express"
        ? 900
        : trainClass === "rapid"
          ? 300
          : 100;
  const startNum = direction === "outbound" ? base + 1 : base + 2;
  for (let n = startNum; n < base + 200; n += 2) {
    const candidate = `${prefix}${n}M`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}${startNum}M`;
}

/**
 * 編成（trainsetId）ごとの終日運用シーケンス・始終一致・ワープ有無を集計する。
 */
export function getTrainsetDuties(graph: TrackGraph, timetable: Timetable): TrainsetDutySummary[] {
  const bySet = new Map<string, TrainSchedule[]>();
  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    const key = tr.trainsetId?.trim() || tr.id;
    const list = bySet.get(key) ?? [];
    list.push(tr);
    bySet.set(key, list);
  }

  const summaries: TrainsetDutySummary[] = [];
  for (const [trainsetId, list] of bySet.entries()) {
    const ordered = [...list].sort((a, b) => {
      const oa = a.dutyOrder ?? Number.POSITIVE_INFINITY;
      const ob = b.dutyOrder ?? Number.POSITIVE_INFINITY;
      if (oa !== ob) return oa - ob;
      return (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0);
    });
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const startNodeId = first.stops[0].nodeId;
    const endNodeId = last.stops[last.stops.length - 1].nodeId;
    const isBalanced = getNodeGroupId(graph, startNodeId) === getNodeGroupId(graph, endNodeId);

    let hasWarp = false;
    for (let i = 0; i < ordered.length - 1; i++) {
      const cur = ordered[i];
      const next = ordered[i + 1];
      const curEnd = cur.stops[cur.stops.length - 1];
      const nextStart = next.stops[0];
      if (
        getNodeGroupId(graph, curEnd.nodeId) !== getNodeGroupId(graph, nextStart.nodeId) ||
        nextStart.departureSec < curEnd.arrivalSec
      ) {
        hasWarp = true;
        break;
      }
    }

    const dutyNumber =
      ordered.find((t) => t.dutyNumber)?.dutyNumber ?? `${trainsetId.replace(/^F/i, "") || trainsetId}運用`;
    summaries.push({
      trainsetId,
      dutyNumber,
      cars: first.cars,
      trains: ordered,
      startNodeId,
      endNodeId,
      isBalanced,
      hasWarp,
    });
  }

  return summaries.sort((a, b) => a.dutyNumber.localeCompare(b.dutyNumber, "ja"));
}

/**
 * 同一編成の運用順序を入れ替え、dutyOrder を 1..N で振り直し始発時刻を相互スワップする。
 */
export function reorderTrainInDuty(
  timetable: Timetable,
  trainsetId: string,
  trainId: string,
  delta: -1 | 1,
): Timetable {
  const dutyTrains = timetable.trains
    .filter((t) => !t.isSpare && (t.trainsetId?.trim() || t.id) === trainsetId)
    .sort((a, b) => {
      const oa = a.dutyOrder ?? Number.POSITIVE_INFINITY;
      const ob = b.dutyOrder ?? Number.POSITIVE_INFINITY;
      if (oa !== ob) return oa - ob;
      return (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0);
    });

  const idx = dutyTrains.findIndex((t) => t.id === trainId);
  const swapIdx = idx + delta;
  if (idx < 0 || swapIdx < 0 || swapIdx >= dutyTrains.length) return timetable;

  const a = dutyTrains[idx];
  const b = dutyTrains[swapIdx];
  const aDep0 = a.stops[0]?.departureSec ?? 0;
  const bDep0 = b.stops[0]?.departureSec ?? 0;
  const shiftA = bDep0 - aDep0;
  const shiftB = aDep0 - bDep0;

  const reordered = [...dutyTrains];
  reordered[idx] = b;
  reordered[swapIdx] = a;
  const newOrderById = new Map<string, number>();
  reordered.forEach((t, i) => newOrderById.set(t.id, i + 1));

  return {
    ...timetable,
    trains: timetable.trains.map((tr) => {
      const newOrder = newOrderById.get(tr.id);
      if (newOrder === undefined) return tr;
      const shift = tr.id === a.id ? shiftA : tr.id === b.id ? shiftB : 0;
      return {
        ...tr,
        dutyOrder: newOrder,
        stops:
          shift === 0
            ? tr.stops
            : tr.stops.map((s) => ({
                ...s,
                arrivalSec: Math.max(0, s.arrivalSec + shift),
                departureSec: Math.max(0, s.departureSec + shift),
              })),
      };
    }),
  };
}

/**
 * 編成の末尾列車から連続する折返し・回送の次運用を追加し、列車番号を自動切替する。
 */
export function appendDutyTrip(
  graph: TrackGraph,
  timetable: Timetable,
  trainsetId: string,
  opts: {
    endNodeId: string;
    trainClass: TrainClass;
    turnbackDwellSec?: number;
    number?: string;
    waypoints?: RouteWaypoint[];
  },
): { timetable: Timetable; created: TrainSchedule } | null {
  const duty = getTrainsetDuties(graph, timetable).find((d) => d.trainsetId === trainsetId);
  if (!duty || duty.trains.length === 0) return null;

  const last = duty.trains[duty.trains.length - 1];
  const lastEndStop = last.stops[last.stops.length - 1];
  const startNode = resolveStationEndpoint(graph, lastEndStop.nodeId);
  const endNode = resolveStationEndpoint(graph, opts.endNodeId);
  if (!startNode || !endNode) return null;

  const direction: "outbound" | "inbound" = startNode.km <= endNode.km ? "outbound" : "inbound";
  const number =
    opts.number?.trim() ||
    suggestTrainNumber(
      direction,
      opts.trainClass,
      timetable.trains.map((t) => t.number),
    );
  const departSec = lastEndStop.arrivalSec + Math.max(60, opts.turnbackDwellSec ?? 240);
  const nextOrder = duty.trains.length + 1;
  const isDeadhead = opts.trainClass === "deadhead";
  const dirLabel = direction === "outbound" ? "下り" : "上り";
  const classLabel =
    isDeadhead ? "回送" : opts.trainClass === "express" ? "特急" : opts.trainClass === "rapid" ? "快速" : "普通";

  const created = createCustomTrainSchedule(graph, {
    id: `tr-${trainsetId}-${nextOrder}-${Date.now().toString(36)}`,
    number,
    name: `${classLabel} ${dirLabel}（${trainsetId}）`,
    trainClass: opts.trainClass,
    cars: duty.cars,
    startNodeId: startNode.id,
    endNodeId: endNode.id,
    departSec,
    originDepotNodeId: last.originDepotNodeId,
    returnDepotNodeId: isDeadhead && endNode.kind === "depot" ? endNode.id : last.returnDepotNodeId,
    trainsetId,
    isDeadhead,
    waypoints: opts.waypoints,
    dutyNumber: duty.dutyNumber,
    dutyOrder: nextOrder,
  });
  if (!created) return null;

  return {
    timetable: {
      ...timetable,
      endSec: Math.max(timetable.endSec, created.stops[created.stops.length - 1].departureSec + 300),
      trains: [...timetable.trains, created],
    },
    created,
  };
}

/**
 * 列車番号・運用番号・編成IDを更新する（dutyNumber 変更時は同一編成の全列車へ一括反映）。
 */
export function updateTrainIdentity(
  timetable: Timetable,
  trainId: string,
  patch: { number?: string; dutyNumber?: string; trainsetId?: string },
): Timetable {
  const target = timetable.trains.find((t) => t.id === trainId);
  if (!target) return timetable;
  const oldSetId = target.trainsetId?.trim() || target.id;
  const nextSetId = patch.trainsetId !== undefined ? patch.trainsetId.trim() || undefined : target.trainsetId;
  const nextDuty = patch.dutyNumber !== undefined ? patch.dutyNumber.trim() || undefined : undefined;

  return {
    ...timetable,
    trains: timetable.trains.map((tr) => {
      const sameSet = (tr.trainsetId?.trim() || tr.id) === oldSetId;
      if (tr.id === trainId) {
        return {
          ...tr,
          number: patch.number !== undefined ? patch.number.trim() || tr.number : tr.number,
          trainsetId: nextSetId,
          dutyNumber: nextDuty !== undefined ? nextDuty : tr.dutyNumber,
        };
      }
      if (nextDuty !== undefined && sameSet) {
        return { ...tr, dutyNumber: nextDuty };
      }
      return tr;
    }),
  };
}

/**
 * 任意の始発駅/車庫〜終着駅/車庫（および環状線・支線の経由地リスト）で列車スケジュールを生成する。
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
    waypoints?: RouteWaypoint[];
    dutyNumber?: string;
    dutyOrder?: number;
  },
): TrainSchedule | null {
  const startNode = resolveStationEndpoint(graph, params.startNodeId);
  const endNode = resolveStationEndpoint(graph, params.endNodeId);
  if (!startNode || !endNode) return null;

  const wps = params.waypoints ?? [];
  const path = computeRoutePathWithWaypoints(graph, startNode.id, endNode.id, wps);
  if (!path || path.length === 0) return null;

  const direction: "outbound" | "inbound" = startNode.km <= endNode.km ? "outbound" : "inbound";
  const isDeadhead = params.isDeadhead || params.trainClass === "deadhead";

  // 通過ノード列から主要駅・車庫および終端を停車リスト化（駅グループ連続重複は排除）
  const stops: TrainStop[] = [];
  let t = params.departSec;
  let lastGroupId = "";

  const pushStop = (node: TrackNode, isEnd: boolean, addRunSec: number) => {
    t += addRunSec;
    const pass =
      isDeadhead ? !isEnd : params.trainClass === "express" && !isEnd && !node.hasPassingSiding;
    const dwell = isEnd ? (node.kind === "depot" ? 15 : 40) : pass ? 0 : 30;
    stops.push({
      nodeId: node.id,
      arrivalSec: t,
      departureSec: t + dwell,
      pass,
      platform: node.platformNumber ?? (direction === "outbound" ? 2 : 3),
      turnback: isEnd && stops.length > 0,
    });
    t += dwell;
    lastGroupId = getNodeGroupId(graph, node.id);
  };

  pushStop(startNode, true, 0);

  let accumSec = 0;
  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    const edge = step.edge;
    const factor =
      params.trainClass === "express"
        ? 0.84
        : params.trainClass === "rapid"
          ? 0.78
          : params.trainClass === "deadhead"
            ? 0.76
            : 0.72;
    const cruiseKmh = Math.max(25, edge.maxSpeedKmh * factor);
    accumSec += Math.max(20, Math.round((edge.lengthM / (cruiseKmh / 3.6)) * 1.13));

    const toNode = getNodeById(graph, step.toNodeId);
    if (!toNode) continue;
    const isLast = i === path.length - 1;
    const gId = getNodeGroupId(graph, toNode.id);

    if (isLast || (toNode.kind === "station" && gId !== lastGroupId)) {
      pushStop(toNode, isLast, Math.max(30, accumSec));
      accumSec = 0;
    }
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
    waypoints: wps.length > 0 ? wps.map((w) => ({ ...w })) : undefined,
    dutyNumber: params.dutyNumber,
    dutyOrder: params.dutyOrder,
  };
}
