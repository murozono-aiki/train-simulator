import { sampleDemandField } from "./demand";
import {
  computePhysicsLegTravelSec,
  computeRecommendedDwellSec,
  TIMETABLE_MAX_SEC,
  TIMETABLE_MIN_SEC,
} from "./scheduleModel";
import {
  computeBestStationRoute,
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getNodeById,
  getNodeGroupId,
  getStationDisplayGroups,
} from "./topology";
import type {
  DemandMap,
  DemandZone,
  OvertakeConnectionCandidate,
  PatternTimetableRule,
  RouteWaypoint,
  StationTimetableEntry,
  StationTimetableView,
  Timetable,
  TimetableComparisonMetrics,
  TimetableDiagnostic,
  TimetableEvaluation,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainClassPreset,
  TrainClassStationRule,
  TrainLegMargin,
  TrainSchedule,
  TrainsetSpec,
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
 * 通過時刻未設定の通過駅（pass && !passTimeSpecified）を前後の時刻確定アンカー間で線形補間する。
 */
export function interpolateUnspecifiedPassTimes(stops: TrainStop[]): TrainStop[] {
  if (stops.length < 3) return stops;
  const out = stops.map((s) => ({ ...s }));
  const isAnchor = (s: TrainStop) => !s.pass || Boolean(s.passTimeSpecified);

  let i = 1;
  while (i < out.length - 1) {
    if (isAnchor(out[i])) {
      i++;
      continue;
    }
    const runStart = i;
    while (i < out.length - 1 && !isAnchor(out[i])) {
      i++;
    }
    const runEnd = i - 1;
    const prevAnchor = out[runStart - 1];
    const nextAnchor = out[i];
    const t0 = prevAnchor.departureSec;
    const t1 = Math.max(t0, nextAnchor.arrivalSec);
    const count = runEnd - runStart + 1;
    for (let k = 0; k < count; k++) {
      const frac = (k + 1) / (count + 1);
      const t = Math.round(t0 + (t1 - t0) * frac);
      out[runStart + k].arrivalSec = t;
      out[runStart + k].departureSec = t;
    }
  }
  return out;
}

/**
 * 列車種別ごとのデフォルト停車駅・任意到着番線プリセットを構築し、timetable.classPresets とマージして返す。
 */
export function ensureClassPresets(
  graph: TrackGraph,
  timetable?: Timetable,
): Record<TrainClass, TrainClassPreset> {
  const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
  const mainStations = stations.filter((g) => !g.id.startsWith("st-branch")).sort((a, b) => a.km - b.km);
  const firstMainId = mainStations[0]?.id;
  const lastMainId = mainStations[mainStations.length - 1]?.id;

  const classes: TrainClass[] = ["local", "rapid", "express", "deadhead"];
  const out = {} as Record<TrainClass, TrainClassPreset>;

  for (const tc of classes) {
    const existing = timetable?.classPresets?.[tc]?.stationRules ?? {};
    const stationRules: Record<string, TrainClassStationRule> = {};
    for (const st of stations) {
      const isEndpoint = st.id === firstMainId || st.id === lastMainId;
      const isBranch = st.id.startsWith("st-branch");
      let defaultStop = true;
      if (tc === "deadhead") defaultStop = false;
      else if (tc === "express") defaultStop = isEndpoint || st.trackCount >= 4;
      else if (tc === "rapid") defaultStop = isEndpoint || isBranch || st.trackCount >= 3;

      const ov = existing[st.id];
      stationRules[st.id] = {
        stop: ov?.stop ?? defaultStop,
        outboundPlatform: ov?.outboundPlatform,
        inboundPlatform: ov?.inboundPlatform,
      };
    }
    out[tc] = { trainClass: tc, stationRules };
  }
  return out;
}

/**
 * 指定種別の1駅の停車・通過または任意到着番線を更新する。
 */
export function updateClassStationRule(
  graph: TrackGraph,
  timetable: Timetable,
  trainClass: TrainClass,
  stationGroupId: string,
  patch: Partial<TrainClassStationRule>,
): Timetable {
  const presets = ensureClassPresets(graph, timetable);
  const target = presets[trainClass];
  const prev = target.stationRules[stationGroupId] ?? { stop: true };
  presets[trainClass] = {
    ...target,
    stationRules: {
      ...target.stationRules,
      [stationGroupId]: {
        stop: patch.stop !== undefined ? patch.stop : prev.stop,
        outboundPlatform:
          "outboundPlatform" in patch ? patch.outboundPlatform : prev.outboundPlatform,
        inboundPlatform:
          "inboundPlatform" in patch ? patch.inboundPlatform : prev.inboundPlatform,
      },
    },
  };
  return { ...timetable, classPresets: presets };
}

function estimateLegTravelSec(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
  trainClass: TrainClass,
  fromStops: boolean,
  toStops: boolean,
  waypoints: RouteWaypoint[] = [],
): number {
  const path =
    computeRoutePathWithWaypoints(graph, fromNodeId, toNodeId, waypoints) ??
    computeBestStationRoute(graph, fromNodeId, toNodeId, waypoints)?.path;
  const factor =
    trainClass === "express"
      ? 0.84
      : trainClass === "rapid"
        ? 0.78
        : trainClass === "deadhead"
          ? 0.76
          : 0.72;
  let sec = 0;
  if (path && path.length > 0) {
    for (const st of path) {
      const cruiseKmh = Math.max(25, st.edge.maxSpeedKmh * factor);
      sec += (st.edge.lengthM / (cruiseKmh / 3.6)) * 1.08;
    }
  } else {
    sec = 90;
  }
  if (fromStops) sec += 15;
  if (toStops) sec += 18;
  return Math.max(20, Math.round(sec));
}

function collectStationPlatformOccupancy(
  graph: TrackGraph,
  trains: TrainSchedule[],
  excludeTrainId?: string,
): Map<string, Array<{ start: number; end: number }>> {
  const occ = new Map<string, Array<{ start: number; end: number }>>();
  for (const tr of trains) {
    if (tr.isSpare || tr.id === excludeTrainId) continue;
    for (const s of tr.stops) {
      if (s.pass) continue;
      const gId = getNodeGroupId(graph, s.nodeId);
      const key = `${gId}:${s.platform}`;
      const list = occ.get(key) ?? [];
      list.push({ start: s.arrivalSec - 45, end: s.departureSec + 45 });
      occ.set(key, list);
    }
  }
  return occ;
}

function isWindowFree(
  list: Array<{ start: number; end: number }> | undefined,
  start: number,
  end: number,
): boolean {
  if (!list || list.length === 0) return true;
  for (const it of list) {
    if (start < it.end && it.start < end) return false;
  }
  return true;
}

function pickFreePlatformNode(
  graph: TrackGraph,
  stationGroupId: string,
  preferredNode: TrackNode,
  direction: "outbound" | "inbound",
  isOvertake: boolean,
  arrSec: number,
  depSec: number,
  occ: Map<string, Array<{ start: number; end: number }>>,
  prevNodeId?: string,
  nextNodeId?: string,
): TrackNode {
  const members = graph.nodes
    .filter((n) => n.stationGroupId === stationGroupId && n.kind === "station")
    .sort((a, b) => (a.platformNumber ?? 0) - (b.platformNumber ?? 0));
  if (members.length <= 1) return preferredNode;

  const isReachable = (cand: TrackNode) => {
    const inOk = !prevNodeId || Boolean(computeRoutePathWithWaypoints(graph, prevNodeId, cand.id, []));
    const outOk = !nextNodeId || Boolean(computeRoutePathWithWaypoints(graph, cand.id, nextNodeId, []));
    return inOk && outOk;
  };

  // 待避指定なら内側番線を優先、通常は優先ノード→同方向番線→他番線の順
  const ranked: TrackNode[] = [];
  if (isOvertake && members.length >= 4) {
    const siding = direction === "outbound" ? members[1] : members[members.length - 2];
    ranked.push(siding);
  }
  if (!ranked.some((n) => n.id === preferredNode.id)) ranked.push(preferredNode);
  const dirOrdered = direction === "outbound" ? members : [...members].reverse();
  for (const m of dirOrdered) {
    if (!ranked.some((n) => n.id === m.id)) ranked.push(m);
  }

  for (const cand of ranked) {
    const pNum = cand.platformNumber ?? 1;
    const key = `${stationGroupId}:${pNum}`;
    if (isWindowFree(occ.get(key), arrSec, depSec) && isReachable(cand)) {
      return cand;
    }
  }
  return preferredNode;
}

/**
 * 始発駅または途中駅の指定時刻を基準に、以降全駅の時刻（時間帯別停車時分＋余裕時分）と
 * 他列車との競合を避ける空きホーム（番線）を自動で埋める。
 */
export function autoFillTrainFromStop(
  graph: TrackGraph,
  timetable: Timetable,
  trainId: string,
  fromStopIndex: number,
  options?: {
    anchorArrivalSec?: number;
    anchorDepartureSec?: number;
    autoAssignPlatforms?: boolean;
    /** "free-first"（空き番線優先）または "keep-fixed"（番線固定） */
    platformPolicy?: "free-first" | "keep-fixed";
    /** 手入力済みの時刻・通過指定およびスイッチバック駅停車時分を上書き保護する */
    preserveManualAndSwitchback?: boolean;
    /** 終着折返し駅で条件に合う未割当返り列車を同一編成へ自動ペアリングする */
    autoPairTurnback?: boolean;
  },
): { timetable: Timetable; updatedStops: number; reassignedPlatforms: number; pairedTrainNumber?: string } {
  const train = timetable.trains.find((t) => t.id === trainId);
  if (!train || train.stops.length < 2 || fromStopIndex < 0 || fromStopIndex >= train.stops.length) {
    return { timetable, updatedStops: 0, reassignedPlatforms: 0 };
  }

  const autoAssign =
    options?.platformPolicy !== undefined
      ? options.platformPolicy === "free-first"
      : options?.autoAssignPlatforms !== false;
  const preserveManual = Boolean(options?.preserveManualAndSwitchback);
  const occ = collectStationPlatformOccupancy(graph, timetable.trains, trainId);
  const stops = train.stops.map((s) => ({ ...s }));
  const anchor = stops[fromStopIndex];
  if (options?.anchorArrivalSec !== undefined) anchor.arrivalSec = options.anchorArrivalSec;
  if (options?.anchorDepartureSec !== undefined) anchor.departureSec = options.anchorDepartureSec;
  if (!anchor.pass && anchor.departureSec < anchor.arrivalSec) {
    anchor.departureSec = anchor.arrivalSec;
  }

  let cursorSec = anchor.pass ? anchor.arrivalSec : anchor.departureSec;
  let updatedStops = 0;
  let reassignedPlatforms = 0;

  for (let i = fromStopIndex + 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const cur = stops[i];
    const isLast = i === stops.length - 1;
    if (isLast) {
      cur.pass = false;
      cur.passTimeSpecified = undefined;
    }

    const wps = prev.viaWaypoints ?? (i === 1 && stops.length === 2 ? train.waypoints : undefined);
    const path =
      computeRoutePathWithWaypoints(graph, prev.nodeId, cur.nodeId, wps ?? []) ??
      computeBestStationRoute(graph, prev.nodeId, cur.nodeId, wps ?? [])?.path;

    const runSec =
      path && path.length > 0
        ? computePhysicsLegTravelSec(path, train.trainClass, !prev.pass, !cur.pass, cursorSec)
        : estimateLegTravelSec(graph, prev.nodeId, cur.nodeId, train.trainClass, !prev.pass, !cur.pass, wps ?? []);

    const arrSec = cursorSec + runSec;
    const curNode = getNodeById(graph, cur.nodeId);
    const gId = getNodeGroupId(graph, cur.nodeId);
    const isDepot = curNode?.kind === "depot";
    const isMajor = (curNode?.platformCount ?? 1) >= 2 || Boolean(curNode?.hasPassingSiding);

    // 手入力・明示通過時刻・スイッチバック保護モード
    if (preserveManual && cur.manuallyPinned && cur.arrivalSec >= arrSec - 30) {
      cur.departureSec = Math.max(cur.arrivalSec, cur.departureSec);
      const list = occ.get(`${gId}:${cur.platform}`) ?? [];
      list.push({ start: cur.arrivalSec - 45, end: cur.departureSec + 45 });
      occ.set(`${gId}:${cur.platform}`, list);
      cursorSec = cur.pass ? cur.arrivalSec : cur.departureSec;
      continue;
    }
    if (preserveManual && cur.pass && cur.passTimeSpecified && cur.departureSec >= arrSec - 30) {
      cur.arrivalSec = cur.departureSec;
      cursorSec = cur.departureSec;
      continue;
    }

    const origSbDwell = cur.switchback ? Math.max(15, cur.departureSec - cur.arrivalSec) : null;
    const dwell = cur.pass
      ? 0
      : preserveManual && origSbDwell !== null
        ? origSbDwell
        : computeRecommendedDwellSec({
            timeSec: arrSec,
            direction: train.direction,
            trainClass: train.trainClass,
            isMajorStation: isMajor,
            isEndpoint: isLast,
            isDepot,
            isOvertake: Boolean(cur.overtakeWait),
          });

    if (cur.pass) {
      cur.arrivalSec = arrSec;
      cur.departureSec = arrSec;
      cur.passTimeSpecified = false;
      cursorSec = arrSec;
    } else {
      cur.arrivalSec = arrSec;
      cur.departureSec = arrSec + dwell;
      if (autoAssign && curNode?.kind === "station" && curNode.stationGroupId && !(preserveManual && cur.switchback)) {
        const nextNodeId = i < stops.length - 1 ? stops[i + 1].nodeId : undefined;
        const picked = pickFreePlatformNode(
          graph,
          curNode.stationGroupId,
          curNode,
          train.direction,
          Boolean(cur.overtakeWait),
          cur.arrivalSec,
          cur.departureSec,
          occ,
          prev.nodeId,
          nextNodeId,
        );
        if (picked.id !== cur.nodeId) {
          cur.nodeId = picked.id;
          cur.platform = picked.platformNumber ?? cur.platform;
          reassignedPlatforms++;
        }
        cur.platformUncertain = undefined;
      }
      const list = occ.get(`${gId}:${cur.platform}`) ?? [];
      list.push({ start: cur.arrivalSec - 45, end: cur.departureSec + 45 });
      occ.set(`${gId}:${cur.platform}`, list);
      cursorSec = cur.departureSec;
    }
    updatedStops++;
  }

  const nextTrain: TrainSchedule = {
    ...train,
    stops: interpolateUnspecifiedPassTimes(stops),
  };

  let nextTt: Timetable = {
    ...timetable,
    trains: timetable.trains.map((t) => (t.id === trainId ? nextTrain : t)),
  };

  // 最終駅の番線が自動変更された場合、同一編成の次スジ出発番線も到達可能なら同期してワープ防止
  const finalStop = nextTrain.stops[nextTrain.stops.length - 1];
  if (reassignedPlatforms > 0 && train.trainsetId && finalStop) {
    nextTt = changeTrainStopPlatform(
      graph,
      nextTt,
      trainId,
      nextTrain.stops.length - 1,
      finalStop.platform,
    );
  }

  // 折返し駅での運用自動ペアリング（同一編成の終着駅に適合する未割当返り列車を自動連結）
  let pairedTrainNumber: string | undefined;
  if (options?.autoPairTurnback && train.trainsetId && finalStop) {
    const finalGroupId = getNodeGroupId(graph, finalStop.nodeId);
    const sameSetAfter = nextTt.trains.some(
      (t) =>
        t.id !== trainId &&
        !t.isSpare &&
        t.trainsetId === train.trainsetId &&
        (t.stops[0]?.departureSec ?? 0) >= finalStop.arrivalSec - 60,
    );
    if (!sameSetAfter) {
      const candidates = nextTt.trains
        .filter((t) => {
          if (t.id === trainId || t.isSpare || t.trainsetId || t.stops.length < 2) return false;
          if (t.direction === nextTrain.direction) return false;
          const first = t.stops[0];
          if (getNodeGroupId(graph, first.nodeId) !== finalGroupId) return false;
          const gap = first.departureSec - finalStop.arrivalSec;
          return gap >= 90 && gap <= 2400;
        })
        .sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
      const picked = candidates[0];
      if (picked) {
        nextTt = assignTrainToTrainset(graph, nextTt, picked.id, train.trainsetId);
        nextTt = changeTrainStopPlatform(graph, nextTt, picked.id, 0, finalStop.platform);
        pairedTrainNumber = picked.number;
      }
    }
  }

  return { timetable: nextTt, updatedStops, reassignedPlatforms, pairedTrainNumber };
}

/**
 * 既存列車の停車/通過設定に基づき、始発発車時刻を基準に後続駅の時刻を自動再計算する。
 * 通過駅は停車時分0秒・加減速ロスなしとし、通過時刻未指定駅は自動補間値で保持する。
 */
export function recalculateTrainStopTimes(graph: TrackGraph, train: TrainSchedule): TrainSchedule {
  if (train.stops.length < 2) return train;
  const stops: TrainStop[] = train.stops.map((s) => ({ ...s }));
  let cursorSec = stops[0].departureSec;
  stops[0].arrivalSec = cursorSec;
  stops[0].pass = false;
  stops[0].passTimeSpecified = undefined;

  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const cur = stops[i];
    const isLast = i === stops.length - 1;
    if (isLast) {
      cur.pass = false;
      cur.passTimeSpecified = undefined;
    }
    const wps = prev.viaWaypoints ?? (i === 1 && stops.length === 2 ? train.waypoints : undefined);
    const path =
      computeRoutePathWithWaypoints(graph, prev.nodeId, cur.nodeId, wps ?? []) ??
      computeBestStationRoute(graph, prev.nodeId, cur.nodeId, wps ?? [])?.path;
    const runSec =
      path && path.length > 0
        ? computePhysicsLegTravelSec(path, train.trainClass, !prev.pass, !cur.pass, cursorSec)
        : estimateLegTravelSec(
            graph,
            prev.nodeId,
            cur.nodeId,
            train.trainClass,
            !prev.pass,
            !cur.pass,
            wps ?? [],
          );
    const computedArr = cursorSec + runSec;
    if (cur.pass) {
      if (cur.passTimeSpecified) {
        const pinned = Math.max(cursorSec, cur.departureSec);
        cur.arrivalSec = pinned;
        cur.departureSec = pinned;
        cursorSec = pinned;
      } else {
        cur.arrivalSec = computedArr;
        cur.departureSec = computedArr;
        cursorSec = computedArr;
      }
    } else {
      const node = getNodeById(graph, cur.nodeId);
      const isMajor = (node?.platformCount ?? 1) >= 2 || Boolean(node?.hasPassingSiding);
      const dwell = computeRecommendedDwellSec({
        timeSec: computedArr,
        direction: train.direction,
        trainClass: train.trainClass,
        isMajorStation: isMajor,
        isEndpoint: isLast,
        isDepot: node?.kind === "depot",
        isOvertake: Boolean(cur.overtakeWait),
      });
      cur.arrivalSec = computedArr;
      cur.departureSec = computedArr + dwell;
      cursorSec = cur.departureSec;
    }
  }
  return { ...train, stops: interpolateUnspecifiedPassTimes(stops) };
}

/**
 * 種別プリセット（停車/通過・任意到着番線）を既存列車へ一括反映し、時刻を自動再計算する。
 */
export function applyClassPresetsToTrains(
  graph: TrackGraph,
  timetable: Timetable,
  targetClass?: TrainClass,
): Timetable {
  const presets = ensureClassPresets(graph, timetable);
  const trains = timetable.trains.map((tr) => {
    if (tr.isSpare || tr.stops.length < 2) return tr;
    if (targetClass && tr.trainClass !== targetClass) return tr;
    const preset = presets[tr.trainClass];
    if (!preset) return tr;

    const updatedStops = tr.stops.map((s, idx) => {
      const isEnd = idx === 0 || idx === tr.stops.length - 1;
      const gId = getNodeGroupId(graph, s.nodeId);
      const rule = preset.stationRules[gId];
      if (!rule) return s;

      const prefPlat = tr.direction === "outbound" ? rule.outboundPlatform : rule.inboundPlatform;
      let nextNodeId = s.nodeId;
      let nextPlatform = s.platform;
      if (prefPlat !== undefined) {
        const cand = graph.nodes.find(
          (n) => n.stationGroupId === gId && n.kind === "station" && n.platformNumber === prefPlat,
        );
        if (cand) {
          const prevStop = idx > 0 ? tr.stops[idx - 1] : null;
          const nextStop = idx < tr.stops.length - 1 ? tr.stops[idx + 1] : null;
          const inOk = !prevStop || Boolean(computeRoutePathWithWaypoints(graph, prevStop.nodeId, cand.id, []));
          const outOk = !nextStop || Boolean(computeRoutePathWithWaypoints(graph, cand.id, nextStop.nodeId, []));
          if (inOk && outOk) {
            nextNodeId = cand.id;
            nextPlatform = prefPlat;
          }
        }
      }

      if (isEnd) {
        return { ...s, nodeId: nextNodeId, platform: nextPlatform };
      }
      const nextPass = !rule.stop;
      return {
        ...s,
        nodeId: nextNodeId,
        platform: nextPlatform,
        pass: nextPass,
        passTimeSpecified: nextPass ? (s.pass ? s.passTimeSpecified : false) : undefined,
      };
    });

    return recalculateTrainStopTimes(graph, { ...tr, stops: updatedStops });
  });
  return { ...timetable, classPresets: presets, trains };
}

/**
 * 指定列車・指定駅の着時刻/発時刻/通過/通過時刻指定/番線/待避を更新する純粋関数。
 */
export function updateTrainStopTimes(
  timetable: Timetable,
  trainId: string,
  stopIndex: number,
  patch: Partial<
    Pick<TrainStop, "arrivalSec" | "departureSec" | "pass" | "passTimeSpecified" | "platform" | "overtakeWait">
  >,
  cascadeShift = false,
): Timetable {
  return {
    ...timetable,
    trains: timetable.trains.map((tr) => {
      if (tr.id !== trainId) return tr;
      const oldStop = tr.stops[stopIndex];
      if (!oldStop) return tr;

      const nextPass = oldStop.switchback
        ? false
        : patch.pass !== undefined
          ? patch.pass
          : oldStop.pass;
      let nextPassSpec = patch.passTimeSpecified !== undefined ? patch.passTimeSpecified : oldStop.passTimeSpecified;
      let nextArr = patch.arrivalSec ?? oldStop.arrivalSec;
      let nextDep = patch.departureSec ?? oldStop.departureSec;

      if (patch.pass === true && !oldStop.pass) {
        nextPassSpec = patch.passTimeSpecified ?? false;
        nextDep = nextArr;
      } else if (patch.pass === false && oldStop.pass) {
        nextPassSpec = undefined;
        nextDep = Math.max(nextArr + 30, nextDep);
      } else if (nextPass && patch.passTimeSpecified === true) {
        const pinned = patch.departureSec ?? patch.arrivalSec ?? oldStop.departureSec;
        nextArr = pinned;
        nextDep = pinned;
      } else if (!nextPass) {
        nextPassSpec = undefined;
        nextDep = Math.max(nextArr, nextDep);
      }

      const deltaDep = nextDep - oldStop.departureSec;

      const stops = tr.stops.map((s, idx) => {
        if (idx === stopIndex) {
          const timeEdited = patch.arrivalSec !== undefined || patch.departureSec !== undefined;
          return {
            ...s,
            ...patch,
            pass: nextPass,
            passTimeSpecified: nextPassSpec,
            arrivalSec: nextArr,
            departureSec: nextDep,
            manuallyPinned: timeEdited ? true : s.manuallyPinned,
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

      return { ...tr, stops: interpolateUnspecifiedPassTimes(stops) };
    }),
  };
}

/**
 * 物理1線駅・車庫での番線/留置線変更時、stop.nodeId を同じ駅または車庫グループの対応ノードへ差し替える。
 * 車庫留置番線を変更した場合は originDepotNodeId / returnDepotNodeId および編成の homeNodeId も同期する。
 */
export function changeTrainStopPlatform(
  graph: TrackGraph,
  timetable: Timetable,
  trainId: string,
  stopIndex: number,
  newPlatformNumber: number,
): Timetable {
  let updatedHomeTrainsetId: string | null = null;
  let updatedHomeNodeId: string | null = null;
  let editedTrainsetId: string | null = null;
  let editedStopRole: "first" | "last" | null = null;
  let editedNewNodeId: string | null = null;
  let editedNewPlatform = newPlatformNumber;

  const trains = timetable.trains.map((tr) => {
    if (tr.id !== trainId) return tr;
    const stop = tr.stops[stopIndex];
    if (!stop) return tr;
    const curNode = getNodeById(graph, stop.nodeId);
    let nextNodeId = stop.nodeId;
    let isDepotSlotChange = false;

    if (curNode?.stationGroupId) {
      const match = graph.nodes.find(
        (n) =>
          n.stationGroupId === curNode.stationGroupId &&
          n.kind === "station" &&
          n.platformNumber === newPlatformNumber,
      );
      if (match) nextNodeId = match.id;
    } else if (curNode?.depotGroupId) {
      const match = graph.nodes.find(
        (n) =>
          n.depotGroupId === curNode.depotGroupId &&
          n.kind === "depot" &&
          n.stablingSlot === newPlatformNumber,
      );
      if (match) {
        nextNodeId = match.id;
        isDepotSlotChange = true;
      }
    }

    if (isDepotSlotChange && tr.trainsetId) {
      if (stopIndex === 0 || stopIndex === tr.stops.length - 1) {
        updatedHomeTrainsetId = tr.trainsetId;
        updatedHomeNodeId = nextNodeId;
      }
    }

    if (tr.trainsetId && (stopIndex === 0 || stopIndex === tr.stops.length - 1)) {
      editedTrainsetId = tr.trainsetId;
      editedStopRole = stopIndex === 0 ? "first" : "last";
      editedNewNodeId = nextNodeId;
      editedNewPlatform = newPlatformNumber;
    }

    return {
      ...tr,
      originDepotNodeId: isDepotSlotChange && stopIndex === 0 ? nextNodeId : tr.originDepotNodeId,
      returnDepotNodeId:
        isDepotSlotChange && stopIndex === tr.stops.length - 1 ? nextNodeId : tr.returnDepotNodeId,
      stops: tr.stops.map((s, idx) =>
        idx === stopIndex ? { ...s, nodeId: nextNodeId, platform: newPlatformNumber, platformUncertain: undefined } : s,
      ),
    };
  });

  let nextTrainsets = timetable.trainsets;
  if (updatedHomeTrainsetId && updatedHomeNodeId && nextTrainsets) {
    nextTrainsets = nextTrainsets.map((ts) =>
      ts.id === updatedHomeTrainsetId ? { ...ts, homeNodeId: updatedHomeNodeId! } : ts,
    );
  }

  let nextTimetable: Timetable = { ...timetable, trains, trainsets: nextTrainsets };

  // 同一編成の隣接スジ（前スジ到着番線⇔次スジ出発番線）が到達可能なら自動同期してワープを防ぐ
  if (editedTrainsetId && editedStopRole && editedNewNodeId) {
    const chain = nextTimetable.trains
      .filter((t) => !t.isSpare && t.trainsetId === editedTrainsetId && t.stops.length >= 2)
      .sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
    const curIdx = chain.findIndex((t) => t.id === trainId);
    const editedNode = getNodeById(graph, editedNewNodeId);
    const isDepot = editedNode?.kind === "depot";

    if (curIdx >= 0 && editedStopRole === "last" && curIdx < chain.length - 1) {
      const nextTr = chain[curIdx + 1];
      const nextStart = nextTr.stops[0];
      if (
        getNodeGroupId(graph, nextStart.nodeId) === getNodeGroupId(graph, editedNewNodeId) &&
        nextStart.nodeId !== editedNewNodeId &&
        computeRoutePathWithWaypoints(
          graph,
          editedNewNodeId,
          nextTr.stops[1].nodeId,
          nextStart.viaWaypoints ?? [],
        )
      ) {
        nextTimetable = {
          ...nextTimetable,
          trains: nextTimetable.trains.map((t) =>
            t.id === nextTr.id
              ? {
                  ...t,
                  originDepotNodeId: isDepot ? editedNewNodeId! : t.originDepotNodeId,
                  stops: t.stops.map((s, idx) =>
                    idx === 0 ? { ...s, nodeId: editedNewNodeId!, platform: editedNewPlatform } : s,
                  ),
                }
              : t,
          ),
        };
      }
    } else if (curIdx > 0 && editedStopRole === "first") {
      const prevTr = chain[curIdx - 1];
      const prevEndIdx = prevTr.stops.length - 1;
      const prevEnd = prevTr.stops[prevEndIdx];
      const prevPenult = prevTr.stops[prevEndIdx - 1];
      if (
        getNodeGroupId(graph, prevEnd.nodeId) === getNodeGroupId(graph, editedNewNodeId) &&
        prevEnd.nodeId !== editedNewNodeId &&
        computeRoutePathWithWaypoints(
          graph,
          prevPenult.nodeId,
          editedNewNodeId,
          prevPenult.viaWaypoints ?? [],
        )
      ) {
        nextTimetable = {
          ...nextTimetable,
          trains: nextTimetable.trains.map((t) =>
            t.id === prevTr.id
              ? {
                  ...t,
                  returnDepotNodeId: isDepot ? editedNewNodeId! : t.returnDepotNodeId,
                  stops: t.stops.map((s, idx) =>
                    idx === prevEndIdx
                      ? { ...s, nodeId: editedNewNodeId!, platform: editedNewPlatform }
                      : s,
                  ),
                }
              : t,
          ),
        };
      }
    }
  }

  return nextTimetable;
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
  name: string;
  dutyNumber: string;
  cars: number;
  homeNodeId: string;
  trains: TrainSchedule[];
  startNodeId: string;
  endNodeId: string;
  isBalanced: boolean;
  hasWarp: boolean;
  platformMismatchCount: number;
}

/**
 * 既存ダイヤ（旧 .tnet 互換含む）から独立した車両編成（TrainsetSpec）配列を導出・正規化する。
 */
export function ensureTrainsets(graph: TrackGraph, timetable: Timetable): TrainsetSpec[] {
  const trainById = new Map<string, TrainSchedule>();
  for (const t of timetable.trains) {
    if (!t.isSpare) trainById.set(t.id, t);
  }

  if (timetable.trainsets) {
    return timetable.trainsets.map((ts) => ({
      ...ts,
      assignedTrainIds: ts.assignedTrainIds.filter((id) => trainById.has(id)),
    }));
  }

  const fallbackHome =
    graph.nodes.find((n) => n.kind === "depot")?.id ??
    graph.nodes.find((n) => n.kind === "station")?.id ??
    "";

  const bySet = new Map<string, TrainSchedule[]>();
  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    const key = tr.trainsetId?.trim();
    if (!key) continue;
    const list = bySet.get(key) ?? [];
    list.push(tr);
    bySet.set(key, list);
  }

  const out: TrainsetSpec[] = [];
  for (const [id, list] of bySet.entries()) {
    const ordered = [...list].sort((a, b) => {
      const oa = a.dutyOrder ?? Number.POSITIVE_INFINITY;
      const ob = b.dutyOrder ?? Number.POSITIVE_INFINITY;
      if (oa !== ob) return oa - ob;
      return (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0);
    });
    const first = ordered[0];
    const dutyNumber =
      ordered.find((t) => t.dutyNumber)?.dutyNumber ?? `${id.replace(/^F/i, "") || id}運用`;
    out.push({
      id,
      name: `${id}編成`,
      dutyNumber,
      cars: first.cars,
      capacity: first.cars * 145,
      homeNodeId: first.originDepotNodeId ?? first.stops[0]?.nodeId ?? fallbackHome,
      assignedTrainIds: ordered.map((t) => t.id),
    });
  }

  return out.sort((a, b) => a.dutyNumber.localeCompare(b.dutyNumber, "ja"));
}

/**
 * 車両編成側の割当（trainsets[].assignedTrainIds）を列車（trains[]）側へ単一ソース同期する。
 * 編成未割当の列車は削除せず trainsetId / dutyNumber / dutyOrder をクリアして保持する。
 */
export function syncTrainsetAssignments(
  timetable: Timetable,
  trainsets: TrainsetSpec[],
): Timetable {
  const assignMeta = new Map<string, { ts: TrainsetSpec; order: number }>();
  const normalizedSets: TrainsetSpec[] = trainsets.map((ts) => {
    const seen = new Set<string>();
    const uniqueIds: string[] = [];
    for (const id of ts.assignedTrainIds) {
      if (seen.has(id) || assignMeta.has(id)) continue;
      if (!timetable.trains.some((t) => t.id === id)) continue;
      seen.add(id);
      uniqueIds.push(id);
      assignMeta.set(id, { ts, order: uniqueIds.length });
    }
    return { ...ts, capacity: ts.cars * 145, assignedTrainIds: uniqueIds };
  });

  const trains = timetable.trains.map((tr) => {
    if (tr.isSpare) return tr;
    const meta = assignMeta.get(tr.id);
    if (!meta) {
      // 未割当スジは車両未割当として両数・定員を 0 に保つ（両数は割当編成で決まる）
      if (
        !tr.trainsetId &&
        !tr.dutyNumber &&
        tr.dutyOrder === undefined &&
        tr.cars === 0 &&
        tr.capacity === 0
      ) {
        return tr;
      }
      return {
        ...tr,
        trainsetId: undefined,
        dutyNumber: undefined,
        dutyOrder: undefined,
        cars: 0,
        capacity: 0,
      };
    }
    const isDeadhead = Boolean(tr.isDeadhead || tr.trainClass === "deadhead");
    return {
      ...tr,
      trainsetId: meta.ts.id,
      dutyNumber: meta.ts.dutyNumber,
      dutyOrder: meta.order,
      cars: meta.ts.cars,
      capacity: isDeadhead ? 0 : meta.ts.cars * 145,
      originDepotNodeId: meta.ts.homeNodeId || tr.originDepotNodeId,
      returnDepotNodeId: meta.ts.homeNodeId || tr.returnDepotNodeId,
    };
  });

  return {
    ...timetable,
    trainsets: normalizedSets,
    trains,
  };
}

/**
 * 新規車両編成を追加する（担当スジ0本から作成でき、後から既存スジを割り当て可能）。
 */
export function createTrainset(
  graph: TrackGraph,
  timetable: Timetable,
  spec: { id?: string; name?: string; dutyNumber?: string; cars: number; homeNodeId: string },
): { timetable: Timetable; created: TrainsetSpec } {
  const trainsets = ensureTrainsets(graph, timetable);
  const usedIds = new Set(trainsets.map((t) => t.id));
  let id = spec.id?.trim() || "";
  if (!id || usedIds.has(id)) {
    for (let n = trainsets.length + 1; n < 999; n++) {
      const cand = `F${String(n).padStart(2, "0")}`;
      if (!usedIds.has(cand)) {
        id = cand;
        break;
      }
    }
  }
  const cars = Math.max(1, Math.min(12, Math.round(spec.cars)));
  const created: TrainsetSpec = {
    id,
    name: spec.name?.trim() || `${id}編成`,
    dutyNumber: spec.dutyNumber?.trim() || `${id.replace(/^F/i, "") || id}運用`,
    cars,
    capacity: cars * 145,
    homeNodeId: spec.homeNodeId,
    assignedTrainIds: [],
  };
  return {
    timetable: syncTrainsetAssignments(timetable, [...trainsets, created]),
    created,
  };
}

/**
 * 車両編成を削除する（担当していた片道列車ダイヤは消さず「未割当スジ」として保持）。
 */
export function deleteTrainset(
  graph: TrackGraph,
  timetable: Timetable,
  trainsetId: string,
): Timetable {
  const nextSets = ensureTrainsets(graph, timetable).filter((t) => t.id !== trainsetId);
  return syncTrainsetAssignments(timetable, nextSets);
}

/**
 * 指定車庫グループ内でまだ他編成に割り当てられていない最初の留置スロットノードIDを返す。
 */
export function findAvailableDepotSlot(
  graph: TrackGraph,
  timetable: Timetable,
  preferredNodeId: string,
  excludeTrainsetId?: string,
): string {
  const prefNode = getNodeById(graph, preferredNodeId);
  if (!prefNode?.depotGroupId) return preferredNodeId;
  const used = new Set<string>();
  for (const ts of ensureTrainsets(graph, timetable)) {
    if (excludeTrainsetId && ts.id === excludeTrainsetId) continue;
    used.add(ts.homeNodeId);
  }
  for (const tr of timetable.trains) {
    if (tr.isSpare || (excludeTrainsetId && tr.trainsetId === excludeTrainsetId)) continue;
    const firstId = tr.stops[0]?.nodeId;
    if (firstId) used.add(firstId);
  }
  if (!used.has(preferredNodeId)) return preferredNodeId;
  const slots = graph.nodes
    .filter((n) => n.depotGroupId === prefNode.depotGroupId && n.kind === "depot")
    .sort((a, b) => (a.stablingSlot ?? 0) - (b.stablingSlot ?? 0));
  const free = slots.find((s) => !used.has(s.id));
  return free?.id ?? preferredNodeId;
}

/**
 * 車両編成の属性（名称・運用番号・両数・所属車庫/留置番線）を更新し、割当済み列車へ反映する。
 * homeNodeId を同じ車庫内の別留置番線へ変更した場合は、出庫・入庫スジの端駅ノードも自動追従する。
 */
export function updateTrainsetSpec(
  graph: TrackGraph,
  timetable: Timetable,
  trainsetId: string,
  patch: Partial<Pick<TrainsetSpec, "name" | "dutyNumber" | "cars" | "homeNodeId">>,
): Timetable {
  const nextSets = ensureTrainsets(graph, timetable).map((ts) => {
    if (ts.id !== trainsetId) return ts;
    const cars = patch.cars !== undefined ? Math.max(1, Math.min(12, Math.round(patch.cars))) : ts.cars;
    return {
      ...ts,
      name: patch.name !== undefined ? patch.name.trim() || ts.name : ts.name,
      dutyNumber: patch.dutyNumber !== undefined ? patch.dutyNumber.trim() || ts.dutyNumber : ts.dutyNumber,
      cars,
      capacity: cars * 145,
      homeNodeId: patch.homeNodeId !== undefined ? patch.homeNodeId : ts.homeNodeId,
    };
  });
  let updated = syncTrainsetAssignments(timetable, nextSets);

  if (patch.homeNodeId) {
    const newNode = getNodeById(graph, patch.homeNodeId);
    const ts = updated.trainsets?.find((t) => t.id === trainsetId);
    if (newNode?.depotGroupId && ts && ts.assignedTrainIds.length > 0) {
      const firstId = ts.assignedTrainIds[0];
      const lastId = ts.assignedTrainIds[ts.assignedTrainIds.length - 1];
      const newSlot = newNode.stablingSlot ?? 1;
      updated = {
        ...updated,
        trains: updated.trains.map((tr) => {
          if (tr.id !== firstId && tr.id !== lastId) return tr;
          let stops = tr.stops;
          let changed = false;
          if (tr.id === firstId && stops[0]) {
            const sn = getNodeById(graph, stops[0].nodeId);
            if (sn && sn.depotGroupId === newNode.depotGroupId && sn.kind === "depot") {
              stops = stops.map((s, idx) =>
                idx === 0 ? { ...s, nodeId: newNode.id, platform: newSlot } : s,
              );
              changed = true;
            }
          }
          if (tr.id === lastId && stops.length > 0) {
            const lastIdx = stops.length - 1;
            const en = getNodeById(graph, stops[lastIdx].nodeId);
            if (en && en.depotGroupId === newNode.depotGroupId && en.kind === "depot") {
              stops = stops.map((s, idx) =>
                idx === lastIdx ? { ...s, nodeId: newNode.id, platform: newSlot } : s,
              );
              changed = true;
            }
          }
          return changed ? { ...tr, stops } : tr;
        }),
      };
    }
  }

  return updated;
}

/**
 * 同一車庫留置線に重複配置された編成を空き留置番線へ自動再配置し、出庫・入庫スジも同期する。
 */
export function autoResolveDepotSlotOverlaps(
  graph: TrackGraph,
  timetable: Timetable,
): { timetable: Timetable; movedCount: number } {
  const trainsets = ensureTrainsets(graph, timetable).sort((a, b) =>
    a.dutyNumber.localeCompare(b.dutyNumber, "ja"),
  );
  const usedSlots = new Set<string>();
  let current = timetable;
  let movedCount = 0;

  for (const ts of trainsets) {
    const firstTrain = ts.assignedTrainIds.length > 0
      ? current.trains.find((t) => t.id === ts.assignedTrainIds[0])
      : undefined;
    const slotNodeId = firstTrain?.stops[0]?.nodeId ?? ts.homeNodeId;
    const node = getNodeById(graph, slotNodeId);
    if (!node?.depotGroupId || node.kind !== "depot") continue;

    if (!usedSlots.has(node.id)) {
      usedSlots.add(node.id);
      continue;
    }

    const candidates = graph.nodes
      .filter((n) => n.depotGroupId === node.depotGroupId && n.kind === "depot")
      .sort((a, b) => (a.stablingSlot ?? 0) - (b.stablingSlot ?? 0));
    const free = candidates.find((c) => !usedSlots.has(c.id));
    if (free) {
      current = updateTrainsetSpec(graph, current, ts.id, { homeNodeId: free.id });
      usedSlots.add(free.id);
      movedCount++;
    }
  }

  return { timetable: current, movedCount };
}

/**
 * 既存の片道列車（スジ）を任意の車両編成へ割当・移管・割当解除（null）する。
 */
export function assignTrainToTrainset(
  graph: TrackGraph,
  timetable: Timetable,
  trainId: string,
  targetTrainsetId: string | null,
): Timetable {
  const train = timetable.trains.find((t) => t.id === trainId);
  if (!train) return timetable;
  const depSec = train.stops[0]?.departureSec ?? 0;
  const trainById = new Map(timetable.trains.map((t) => [t.id, t]));

  const nextSets = ensureTrainsets(graph, timetable).map((ts) => {
    const filtered = ts.assignedTrainIds.filter((id) => id !== trainId);
    if (targetTrainsetId && ts.id === targetTrainsetId) {
      // 発車時刻順に自然な位置へ挿入
      const inserted = [...filtered, trainId].sort(
        (a, b) => (trainById.get(a)?.stops[0]?.departureSec ?? depSec) - (trainById.get(b)?.stops[0]?.departureSec ?? depSec),
      );
      return { ...ts, assignedTrainIds: inserted };
    }
    return { ...ts, assignedTrainIds: filtered };
  });

  const synced = syncTrainsetAssignments(timetable, nextSets);
  if (!targetTrainsetId) return synced;
  return alignTrainsetTurnbackPlatforms(graph, synced, targetTrainsetId).timetable;
}

/**
 * 同一編成で連続するスジの到着番線と次スジの出発番線が一致しない箇所を、到達可能性を検証した上で自動修正する。
 */
export function alignTrainsetTurnbackPlatforms(
  graph: TrackGraph,
  timetable: Timetable,
  targetTrainsetId?: string,
): { timetable: Timetable; fixedCount: number; unresolvedCount: number } {
  let fixedCount = 0;
  let unresolvedCount = 0;
  const trains = timetable.trains.map((t) => ({
    ...t,
    stops: t.stops.map((s) => ({ ...s })),
  }));
  const trainById = new Map(trains.map((t) => [t.id, t]));
  let nextTrainsets = timetable.trainsets ? timetable.trainsets.map((ts) => ({ ...ts })) : undefined;

  const sets = ensureTrainsets(graph, timetable).filter(
    (ts) => !targetTrainsetId || ts.id === targetTrainsetId,
  );

  for (const ts of sets) {
    const ordered = ts.assignedTrainIds
      .map((id) => trainById.get(id))
      .filter((t): t is TrainSchedule => Boolean(t && !t.isSpare && t.stops.length >= 2))
      .sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));

    for (let i = 0; i < ordered.length - 1; i++) {
      const cur = ordered[i];
      const next = ordered[i + 1];
      const curEndIdx = cur.stops.length - 1;
      const curEnd = cur.stops[curEndIdx];
      const nextStart = next.stops[0];
      const curGroup = getNodeGroupId(graph, curEnd.nodeId);
      const nextGroup = getNodeGroupId(graph, nextStart.nodeId);
      if (curGroup !== nextGroup || curEnd.nodeId === nextStart.nodeId) continue;

      const curEndNode = getNodeById(graph, curEnd.nodeId);
      const nextStartNode = getNodeById(graph, nextStart.nodeId);
      const curPenult = cur.stops[curEndIdx - 1];
      const nextSecond = next.stops[1];

      // 戦略1: 次スジの出発番線を前スジの到着番線に合わせる
      if (
        computeRoutePathWithWaypoints(
          graph,
          curEnd.nodeId,
          nextSecond.nodeId,
          nextStart.viaWaypoints ?? [],
        )
      ) {
        const platNum = curEndNode?.stablingSlot ?? curEndNode?.platformNumber ?? curEnd.platform;
        next.stops[0] = { ...nextStart, nodeId: curEnd.nodeId, platform: platNum };
        if (curEndNode?.kind === "depot") next.originDepotNodeId = curEnd.nodeId;
        fixedCount++;
        continue;
      }

      // 戦略2: 前スジの到着番線を次スジの出発番線に合わせる
      if (
        computeRoutePathWithWaypoints(
          graph,
          curPenult.nodeId,
          nextStart.nodeId,
          curPenult.viaWaypoints ?? [],
        )
      ) {
        const platNum = nextStartNode?.stablingSlot ?? nextStartNode?.platformNumber ?? nextStart.platform;
        cur.stops[curEndIdx] = { ...curEnd, nodeId: nextStart.nodeId, platform: platNum };
        if (nextStartNode?.kind === "depot") cur.returnDepotNodeId = nextStart.nodeId;
        fixedCount++;
        continue;
      }

      // 戦略3: 同一駅/車庫グループ内で双方から到達可能な共通番線・留置線を探す
      const candidates = graph.nodes.filter(
        (n) =>
          (n.stationGroupId === curGroup && n.kind === "station") ||
          (n.depotGroupId === curGroup && n.kind === "depot"),
      );
      const common = candidates.find(
        (cand) =>
          computeRoutePathWithWaypoints(
            graph,
            curPenult.nodeId,
            cand.id,
            curPenult.viaWaypoints ?? [],
          ) &&
          computeRoutePathWithWaypoints(
            graph,
            cand.id,
            nextSecond.nodeId,
            nextStart.viaWaypoints ?? [],
          ),
      );
      if (common) {
        const platNum = common.stablingSlot ?? common.platformNumber ?? curEnd.platform;
        cur.stops[curEndIdx] = { ...curEnd, nodeId: common.id, platform: platNum };
        next.stops[0] = { ...nextStart, nodeId: common.id, platform: platNum };
        if (common.kind === "depot") {
          cur.returnDepotNodeId = common.id;
          next.originDepotNodeId = common.id;
        }
        fixedCount++;
        continue;
      }

      unresolvedCount++;
    }

    if (ordered.length > 0 && nextTrainsets) {
      const firstNode = getNodeById(graph, ordered[0].stops[0].nodeId);
      if (firstNode?.kind === "depot") {
        const tsEntry = nextTrainsets.find((s) => s.id === ts.id);
        if (tsEntry) tsEntry.homeNodeId = firstNode.id;
      }
    }
  }

  return {
    timetable: { ...timetable, trains, trainsets: nextTrainsets },
    fixedCount,
    unresolvedCount,
  };
}

/**
 * どの車両編成にも割り当てられていない片道列車（スジ）一覧を返す。
 */
export function getUnassignedTrains(graph: TrackGraph, timetable: Timetable): TrainSchedule[] {
  const assigned = new Set<string>();
  for (const ts of ensureTrainsets(graph, timetable)) {
    for (const id of ts.assignedTrainIds) assigned.add(id);
  }
  return timetable.trains
    .filter((t) => !t.isSpare && !assigned.has(t.id))
    .sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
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
 * 編成（TrainsetSpec）ごとの終日運用シーケンス・始終一致・ワープ有無を集計する。
 * 担当列車 0 本の空き編成も含めて返す。
 */
export function getTrainsetDuties(graph: TrackGraph, timetable: Timetable): TrainsetDutySummary[] {
  const trainsets = ensureTrainsets(graph, timetable);
  const trainById = new Map(timetable.trains.map((t) => [t.id, t]));

  const summaries: TrainsetDutySummary[] = [];
  for (const ts of trainsets) {
    const ordered = ts.assignedTrainIds
      .map((id) => trainById.get(id))
      .filter((t): t is TrainSchedule => Boolean(t && !t.isSpare && t.stops.length >= 2));

    if (ordered.length === 0) {
      summaries.push({
        trainsetId: ts.id,
        name: ts.name,
        dutyNumber: ts.dutyNumber,
        cars: ts.cars,
        homeNodeId: ts.homeNodeId,
        trains: [],
        startNodeId: ts.homeNodeId,
        endNodeId: ts.homeNodeId,
        isBalanced: true,
        hasWarp: false,
        platformMismatchCount: 0,
      });
      continue;
    }

    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const startNodeId = first.stops[0].nodeId;
    const endNodeId = last.stops[last.stops.length - 1].nodeId;
    const isBalanced = getNodeGroupId(graph, startNodeId) === getNodeGroupId(graph, endNodeId);

    let hasWarp = false;
    let platformMismatchCount = 0;
    for (let i = 0; i < ordered.length - 1; i++) {
      const cur = ordered[i];
      const next = ordered[i + 1];
      const curEnd = cur.stops[cur.stops.length - 1];
      const nextStart = next.stops[0];
      const sameGroup =
        getNodeGroupId(graph, curEnd.nodeId) === getNodeGroupId(graph, nextStart.nodeId);
      if (!sameGroup) {
        hasWarp = true;
      } else if (curEnd.nodeId !== nextStart.nodeId) {
        hasWarp = true;
        platformMismatchCount++;
      }
      if (nextStart.departureSec < curEnd.arrivalSec) {
        hasWarp = true;
      }
    }

    summaries.push({
      trainsetId: ts.id,
      name: ts.name,
      dutyNumber: ts.dutyNumber,
      cars: ts.cars,
      homeNodeId: ts.homeNodeId,
      trains: ordered,
      startNodeId,
      endNodeId,
      isBalanced,
      hasWarp,
      platformMismatchCount,
    });
  }

  return summaries.sort((a, b) => a.dutyNumber.localeCompare(b.dutyNumber, "ja"));
}

/**
 * 同一編成の運用順序を入れ替え、dutyOrder / assignedTrainIds を振り直し始発時刻を相互スワップする。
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

  const nextTrainsets = timetable.trainsets?.map((ts) =>
    ts.id === trainsetId ? { ...ts, assignedTrainIds: reordered.map((t) => t.id) } : ts,
  );

  return {
    ...timetable,
    trainsets: nextTrainsets,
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
 * 編成の末尾（または空き編成なら所属位置）から連続する折返し・回送の次運用を追加し、列車番号を自動切替する。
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
  if (!duty) return null;

  const last = duty.trains[duty.trains.length - 1];
  const lastEndStop = last?.stops[last.stops.length - 1];
  const startNode = resolveStationEndpoint(graph, lastEndStop?.nodeId ?? duty.homeNodeId);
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
  const departSec = lastEndStop
    ? lastEndStop.arrivalSec + Math.max(60, opts.turnbackDwellSec ?? 240)
    : timetable.startSec + 300;
  const nextOrder = duty.trains.length + 1;
  const isDeadhead = opts.trainClass === "deadhead";
  const dirLabel = direction === "outbound" ? "下り" : "上り";
  const classLabel =
    isDeadhead ? "回送" : opts.trainClass === "express" ? "特急" : opts.trainClass === "rapid" ? "快速" : "普通";

  const best = computeBestStationRoute(
    graph,
    startNode.id,
    endNode.id,
    opts.waypoints ?? [],
    { pinFromNode: duty.trains.length > 0 },
  );
  if (!best) return null;

  const created = createCustomTrainSchedule(graph, {
    id: `tr-${trainsetId}-${nextOrder}-${Date.now().toString(36)}`,
    number,
    name: `${classLabel} ${dirLabel}（${trainsetId}）`,
    trainClass: opts.trainClass,
    cars: duty.cars,
    startNodeId: best.fromNodeId,
    endNodeId: best.toNodeId,
    departSec,
    originDepotNodeId: duty.homeNodeId,
    returnDepotNodeId: isDeadhead && endNode.kind === "depot" ? best.toNodeId : duty.homeNodeId,
    trainsetId,
    isDeadhead,
    waypoints: opts.waypoints,
    dutyNumber: duty.dutyNumber,
    dutyOrder: nextOrder,
    classPreset: ensureClassPresets(graph, timetable)[opts.trainClass],
  });
  if (!created) return null;

  const nextSets = ensureTrainsets(graph, timetable).map((ts) =>
    ts.id === trainsetId
      ? { ...ts, assignedTrainIds: [...ts.assignedTrainIds, created.id] }
      : ts,
  );
  const merged: Timetable = {
    ...timetable,
    endSec: Math.max(timetable.endSec, created.stops[created.stops.length - 1].departureSec + 300),
    trains: [...timetable.trains, created],
  };

  return {
    timetable: syncTrainsetAssignments(merged, nextSets),
    created,
  };
}

/**
 * 列車番号・運用番号・編成IDを更新する（dutyNumber 変更時は同一編成の全列車および TrainsetSpec へ反映）。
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

  const nextTrainsets =
    nextDuty !== undefined && timetable.trainsets
      ? timetable.trainsets.map((ts) => (ts.id === oldSetId ? { ...ts, dutyNumber: nextDuty || ts.dutyNumber } : ts))
      : timetable.trainsets;

  return {
    ...timetable,
    trainsets: nextTrainsets,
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
 * cars 未指定時は 0（編成未割当）として生成し、車両編成を割り当てた際に両数・定員が自動決定される。
 * classPreset の停車/通過・任意到着番線設定を反映し、通過時は停車・加減速ロスなしの時刻を自動計算する。
 */
export function createCustomTrainSchedule(
  graph: TrackGraph,
  params: {
    id?: string;
    number: string;
    name?: string;
    trainClass: TrainClass;
    cars?: number;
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
    classPreset?: TrainClassPreset;
    existingTrains?: TrainSchedule[];
    /** 入換・スイッチバック・停止目標での停車時分（秒。未指定時は自動） */
    switchbackDwellSec?: number;
  },
): TrainSchedule | null {
  const startCandidate = resolveStationEndpoint(graph, params.startNodeId);
  const endCandidate = resolveStationEndpoint(graph, params.endNodeId);
  if (!startCandidate || !endCandidate) return null;

  const isDeadhead = Boolean(params.isDeadhead || params.trainClass === "deadhead");
  const effectiveClass: TrainClass = isDeadhead ? "deadhead" : params.trainClass;
  const preset = params.classPreset ?? ensureClassPresets(graph)[effectiveClass];
  const prelimDir: "outbound" | "inbound" = startCandidate.km <= endCandidate.km ? "outbound" : "inbound";

  const pickPreferredNode = (cand: TrackNode): TrackNode => {
    const gId = getNodeGroupId(graph, cand.id);
    const rule = preset.stationRules[gId];
    const prefPlat = prelimDir === "outbound" ? rule?.outboundPlatform : rule?.inboundPlatform;
    if (prefPlat === undefined) return cand;
    return (
      graph.nodes.find(
        (n) => n.stationGroupId === gId && n.kind === "station" && n.platformNumber === prefPlat,
      ) ?? cand
    );
  };

  const wps = params.waypoints ?? [];
  const prefStart = pickPreferredNode(startCandidate);
  const prefEnd = pickPreferredNode(endCandidate);
  const best =
    computeBestStationRoute(graph, prefStart.id, prefEnd.id, wps, {
      pinFromNode: prefStart.id !== startCandidate.id,
      pinToNode: prefEnd.id !== endCandidate.id,
    }) ?? computeBestStationRoute(graph, startCandidate.id, endCandidate.id, wps);
  if (!best || best.path.length === 0) return null;

  const startNode = getNodeById(graph, best.fromNodeId) ?? startCandidate;
  const endNode = getNodeById(graph, best.toNodeId) ?? endCandidate;
  const path = best.path;

  const direction: "outbound" | "inbound" = startNode.km <= endNode.km ? "outbound" : "inbound";
  const resolvedCars =
    params.cars !== undefined ? Math.max(0, Math.min(12, Math.round(params.cars))) : 0;

  // 通過ノード列から主要駅・車庫および終端を抽出（駅グループ連続重複は排除）
  const stopNodes: TrackNode[] = [startNode];
  let lastGroupId = getNodeGroupId(graph, startNode.id);
  for (let i = 0; i < path.length; i++) {
    const toNode = getNodeById(graph, path[i].toNodeId);
    if (!toNode) continue;
    const isLast = i === path.length - 1;
    const gId = getNodeGroupId(graph, toNode.id);
    const isSbMarkerStop =
      toNode.kind === "stop_marker" &&
      !isLast &&
      (Boolean(path[i + 1]?.switchbackAtStart) || wps.some((w) => w.kind === "node" && w.refId === toNode.id));
    if (isLast || isSbMarkerStop || (toNode.kind === "station" && gId !== lastGroupId)) {
      let picked = toNode;
      if (!isLast) {
        const rule = preset.stationRules[gId];
        const prefPlat = direction === "outbound" ? rule?.outboundPlatform : rule?.inboundPlatform;
        if (prefPlat !== undefined && prefPlat !== toNode.platformNumber) {
          const altNode = graph.nodes.find(
            (n) => n.stationGroupId === gId && n.kind === "station" && n.platformNumber === prefPlat,
          );
          if (altNode) {
            const prevStopNode = stopNodes[stopNodes.length - 1];
            const inOk = Boolean(computeRoutePathWithWaypoints(graph, prevStopNode.id, altNode.id, []));
            const outOk = Boolean(computeRoutePathWithWaypoints(graph, altNode.id, endNode.id, []));
            if (inOk && outOk) picked = altNode;
          }
        }
      }
      stopNodes.push(picked);
      lastGroupId = gId;
    }
  }

  // 停車/通過設定・時間帯別停車時分・空きホーム自動選択・物理運転時分による時刻自動計算
  const occ = params.existingTrains
    ? collectStationPlatformOccupancy(graph, params.existingTrains)
    : null;
  const stops: TrainStop[] = [];
  let cursorSec = params.departSec;
  for (let i = 0; i < stopNodes.length; i++) {
    let node = stopNodes[i];
    const isStart = i === 0;
    const isEnd = i === stopNodes.length - 1;
    const gId = getNodeGroupId(graph, node.id);
    const rule = preset.stationRules[gId];

    // 経路上でこの途中駅ノードにスイッチバック（方向転換）があるか判定
    let isSwitchbackHere = false;
    if (!isStart && !isEnd) {
      const idxInPath = path.findIndex((st) => st.fromNodeId === node.id && st.switchbackAtStart);
      if (idxInPath >= 0) {
        isSwitchbackHere = true;
      }
    }

    const isMarker = node.kind === "stop_marker";
    const pass =
      isStart || isEnd || isSwitchbackHere || isMarker
        ? false
        : rule
          ? !rule.stop
          : isDeadhead
            ? true
            : effectiveClass === "express" && !node.hasPassingSiding;

    if (!isStart) {
      const prev = stops[i - 1];
      const legPath = computeRoutePathWithWaypoints(graph, prev.nodeId, node.id, []);
      cursorSec +=
        legPath && legPath.length > 0
          ? computePhysicsLegTravelSec(legPath, effectiveClass, !prev.pass, !pass, cursorSec)
          : estimateLegTravelSec(graph, prev.nodeId, node.id, effectiveClass, !prev.pass, !pass);
    }

    const isMajor = (node.platformCount ?? 1) >= 2 || Boolean(node.hasPassingSiding);
    const baseDwell = pass
      ? 0
      : computeRecommendedDwellSec({
          timeSec: cursorSec,
          direction,
          trainClass: effectiveClass,
          isMajorStation: isMajor,
          isEndpoint: isStart || isEnd,
          isDepot: node.kind === "depot",
          isOvertake: false,
        });
    const customSb =
      params.switchbackDwellSec !== undefined
        ? Math.max(5, Math.round(params.switchbackDwellSec))
        : undefined;
    const dwell = isSwitchbackHere
      ? (customSb ?? (isMarker || isDeadhead ? 30 : Math.max(90, baseDwell)))
      : isMarker
        ? (customSb ?? 20)
        : baseDwell;

    if (occ && !pass && node.kind === "station" && node.stationGroupId) {
      const prevNodeId = !isStart ? stops[i - 1].nodeId : undefined;
      const nextNodeId = !isEnd ? stopNodes[i + 1].id : undefined;
      node = pickFreePlatformNode(
        graph,
        node.stationGroupId,
        node,
        direction,
        false,
        cursorSec,
        cursorSec + dwell,
        occ,
        prevNodeId,
        nextNodeId,
      );
      const pNum = node.platformNumber ?? (direction === "outbound" ? 2 : 3);
      const list = occ.get(`${node.stationGroupId}:${pNum}`) ?? [];
      list.push({ start: cursorSec - 45, end: cursorSec + dwell + 45 });
      occ.set(`${node.stationGroupId}:${pNum}`, list);
    }

    stops.push({
      nodeId: node.id,
      arrivalSec: cursorSec,
      departureSec: cursorSec + dwell,
      pass,
      passTimeSpecified: pass ? false : undefined,
      platform: node.stablingSlot ?? node.platformNumber ?? (direction === "outbound" ? 2 : 3),
      turnback: (isEnd && stops.length > 0) || isSwitchbackHere,
      ...(isSwitchbackHere ? { switchback: true } : {}),
    });
    cursorSec += dwell;
  }

  return {
    id: params.id ?? `tr-custom-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    number: params.number,
    name: params.name ?? `${isDeadhead ? "回送" : params.number}`,
    trainClass: effectiveClass,
    direction,
    cars: resolvedCars,
    capacity: isDeadhead || resolvedCars <= 0 ? 0 : resolvedCars * 145,
    originDepotNodeId: params.originDepotNodeId,
    returnDepotNodeId: params.returnDepotNodeId,
    trainsetId: params.trainsetId,
    isDeadhead,
    stops: interpolateUnspecifiedPassTimes(stops),
    waypoints: wps.length > 0 ? wps.map((w) => ({ ...w })) : undefined,
    dutyNumber: params.dutyNumber,
    dutyOrder: params.dutyOrder,
  };
}

// ============================================================
// Phase 3: パターンダイヤ・一括編集・リアルタイム警告・駅時刻表・余裕時分
// ============================================================

function shiftStopsClamped(stops: TrainStop[], deltaSec: number): TrainStop[] {
  return stops.map((s) => ({
    ...s,
    arrivalSec: Math.max(TIMETABLE_MIN_SEC, Math.min(TIMETABLE_MAX_SEC, s.arrivalSec + deltaSec)),
    departureSec: Math.max(TIMETABLE_MIN_SEC, Math.min(TIMETABLE_MAX_SEC, s.departureSec + deltaSec)),
  }));
}

function nextUniqueTrainNumber(
  used: Set<string>,
  trainClass: TrainClass,
  direction: "outbound" | "inbound",
  seedIdx: number,
): string {
  const base =
    trainClass === "express" ? 50 : trainClass === "rapid" ? 300 : trainClass === "deadhead" ? 900 : 100;
  const prefix = trainClass === "deadhead" ? "回" : "";
  for (let offset = 0; offset < 5000; offset++) {
    let n = base + seedIdx * 2 + offset * 2;
    if (direction === "outbound" && n % 2 === 0) n += 1;
    if (direction === "inbound" && n % 2 === 1) n += 1;
    const cand = `${prefix}${n}M`;
    if (!used.has(cand)) {
      used.add(cand);
      return cand;
    }
  }
  const fallback = `${prefix}${base + seedIdx}M`;
  used.add(fallback);
  return fallback;
}

/**
 * パターンダイヤルールから展開されるプレビュー列車群・必要編成数を生成する（既存ダイヤは変更しない）。
 */
export function generatePatternPreviewTrains(
  graph: TrackGraph,
  timetable: Timetable,
  rule: PatternTimetableRule,
): { trains: TrainSchedule[]; requiredFleetCount: number; warnings: string[] } {
  const warnings: string[] = [];
  const headwaySec = Math.max(120, Math.round(rule.headwaySec));
  const firstDep = Math.max(TIMETABLE_MIN_SEC, Math.min(TIMETABLE_MAX_SEC, Math.round(rule.firstDepSec)));
  const lastDep = Math.max(firstDep, Math.min(TIMETABLE_MAX_SEC, Math.round(rule.lastDepSec)));
  const turnbackDwell = Math.max(60, Math.round(rule.turnbackDwellSec ?? 240));
  const classPreset = ensureClassPresets(graph)[rule.trainClass];

  const baseOut = createCustomTrainSchedule(graph, {
    id: `${rule.id}-tpl-out`,
    number: "001M",
    name: rule.name || "パターン",
    trainClass: rule.trainClass,
    startNodeId: rule.startNodeId,
    endNodeId: rule.endNodeId,
    departSec: firstDep,
    waypoints: rule.waypoints,
    classPreset,
  });
  if (!baseOut || baseOut.stops.length < 2) {
    return { trains: [], requiredFleetCount: 0, warnings: ["指定した始発・終着間に到達可能な経路がありません。"] };
  }

  let baseIn: TrainSchedule | null = null;
  if (rule.roundTrip) {
    const outArr = baseOut.stops[baseOut.stops.length - 1].arrivalSec;
    baseIn = createCustomTrainSchedule(graph, {
      id: `${rule.id}-tpl-in`,
      number: "002M",
      name: rule.name || "パターン",
      trainClass: rule.trainClass,
      startNodeId: rule.endNodeId,
      endNodeId: rule.startNodeId,
      departSec: outArr + turnbackDwell,
      waypoints: rule.waypoints ? [...rule.waypoints].reverse() : undefined,
      classPreset,
    });
    if (!baseIn || baseIn.stops.length < 2) {
      warnings.push("復路の到達経路が見つからないため、片道のみで展開します。");
      baseIn = null;
    }
  }

  const outDur = baseOut.stops[baseOut.stops.length - 1].arrivalSec - baseOut.stops[0].departureSec;
  const inDur = baseIn
    ? baseIn.stops[baseIn.stops.length - 1].arrivalSec - baseIn.stops[0].departureSec
    : 0;
  const cycleSec = baseIn ? outDur + turnbackDwell + inDur + turnbackDwell : outDur + turnbackDwell;
  const requiredFleetCount = Math.max(1, Math.ceil(cycleSec / headwaySec));

  const usedNumbers = new Set(
    timetable.trains.filter((t) => t.patternGroupId !== rule.id).map((t) => t.number),
  );
  const trains: TrainSchedule[] = [];
  let seq = 1;

  for (let dep = firstDep; dep <= lastDep && trains.length < 240; dep += headwaySec) {
    const delta = dep - firstDep;
    const outStops = shiftStopsClamped(baseOut.stops, delta);
    const outNum = nextUniqueTrainNumber(usedNumbers, baseOut.trainClass, baseOut.direction, seq);
    trains.push({
      ...baseOut,
      id: `${rule.id}-o-${seq}`,
      number: outNum,
      name: rule.name || outNum,
      stops: outStops,
      patternGroupId: rule.id,
      trainsetId: undefined,
      dutyNumber: undefined,
      dutyOrder: undefined,
    });

    if (baseIn) {
      const inStops = shiftStopsClamped(baseIn.stops, delta);
      if (inStops[0].departureSec <= TIMETABLE_MAX_SEC) {
        const inNum = nextUniqueTrainNumber(usedNumbers, baseIn.trainClass, baseIn.direction, seq);
        trains.push({
          ...baseIn,
          id: `${rule.id}-i-${seq}`,
          number: inNum,
          name: rule.name || inNum,
          stops: inStops,
          patternGroupId: rule.id,
          trainsetId: undefined,
          dutyNumber: undefined,
          dutyOrder: undefined,
        });
      }
    }
    seq++;
  }

  return { trains, requiredFleetCount, warnings };
}

/**
 * パターンルールをダイヤへ一括展開する（同一 rule.id が既存にある場合は差し替えて一括修正）。
 */
export function applyPatternToTimetable(
  graph: TrackGraph,
  timetable: Timetable,
  rule: PatternTimetableRule,
): { timetable: Timetable; addedCount: number; requiredFleetCount: number; warnings: string[] } {
  const gen = generatePatternPreviewTrains(graph, timetable, rule);
  if (gen.trains.length === 0) {
    return { timetable, addedCount: 0, requiredFleetCount: 0, warnings: gen.warnings };
  }
  const kept = timetable.trains.filter((t) => t.patternGroupId !== rule.id);
  const nextTrains = [...kept, ...gen.trains].sort(
    (a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0),
  );
  return {
    timetable: { ...timetable, trains: nextTrains },
    addedCount: gen.trains.length,
    requiredFleetCount: gen.requiredFleetCount,
    warnings: gen.warnings,
  };
}

/**
 * パターンダイヤグループに属する列車を一括削除する。
 */
export function deletePatternGroup(timetable: Timetable, patternGroupId: string): Timetable {
  const nextTrains = timetable.trains.filter((t) => t.patternGroupId !== patternGroupId);
  return { ...timetable, trains: nextTrains };
}

/**
 * 複数列車の全駅時刻を一括シフトする。
 */
export function shiftTrainsBatch(
  timetable: Timetable,
  trainIds: string[],
  deltaSec: number,
): Timetable {
  if (trainIds.length === 0 || deltaSec === 0) return timetable;
  const target = new Set(trainIds);
  return {
    ...timetable,
    trains: timetable.trains.map((t) =>
      target.has(t.id) ? { ...t, stops: shiftStopsClamped(t.stops, deltaSec) } : t,
    ),
  };
}

/**
 * 選択列車群を指定間隔・回数で複製する（物理衝突を避けるため編成は未割当とする）。
 */
export function duplicateTrainsWithInterval(
  _graph: TrackGraph,
  timetable: Timetable,
  trainIds: string[],
  intervalSec: number,
  repeatCount = 1,
): { timetable: Timetable; createdIds: string[] } {
  if (trainIds.length === 0 || repeatCount <= 0) {
    return { timetable, createdIds: [] };
  }
  const target = new Set(trainIds);
  const templates = timetable.trains.filter((t) => target.has(t.id));
  if (templates.length === 0) {
    return { timetable, createdIds: [] };
  }
  const usedNumbers = new Set(timetable.trains.map((t) => t.number));
  const created: TrainSchedule[] = [];
  const createdIds: string[] = [];
  const stamp = Date.now().toString(36);
  let seq = 1;
  const reps = Math.max(1, Math.min(30, Math.round(repeatCount)));

  for (let r = 1; r <= reps; r++) {
    const delta = intervalSec * r;
    for (const tpl of templates) {
      const id = `tr-dup-${stamp}-${seq}`;
      const num = nextUniqueTrainNumber(usedNumbers, tpl.trainClass, tpl.direction, seq + timetable.trains.length);
      created.push({
        ...tpl,
        id,
        number: num,
        stops: shiftStopsClamped(tpl.stops, delta),
        trainsetId: undefined,
        dutyNumber: undefined,
        dutyOrder: undefined,
        patternGroupId: undefined,
      });
      createdIds.push(id);
      seq++;
    }
  }

  return {
    timetable: { ...timetable, trains: [...timetable.trains, ...created] },
    createdIds,
  };
}

/**
 * 選択列車群を一括削除する。
 */
export function deleteTrainsBatch(timetable: Timetable, trainIds: string[]): Timetable {
  if (trainIds.length === 0) return timetable;
  const target = new Set(trainIds);
  return {
    ...timetable,
    trains: timetable.trains.filter((t) => !target.has(t.id)),
  };
}

const legPhysicsCacheByGraph = new WeakMap<TrackGraph, Map<string, number | null>>();

/**
 * 列車の各駅間について、設定所要時間と物理基準運転時分（余裕係数なし）を比較する。
 */
export function computeTrainLegMargins(graph: TrackGraph, train: TrainSchedule): TrainLegMargin[] {
  let cache = legPhysicsCacheByGraph.get(graph);
  if (!cache) {
    cache = new Map();
    legPhysicsCacheByGraph.set(graph, cache);
  }
  const margins: TrainLegMargin[] = [];
  for (let i = 0; i < train.stops.length - 1; i++) {
    const a = train.stops[i];
    const b = train.stops[i + 1];
    const scheduledSec = Math.max(0, b.arrivalSec - a.departureSec);
    const wps = a.viaWaypoints ?? (i === 0 && train.stops.length === 2 ? train.waypoints : undefined);
    let basePhysicsSec: number | null = null;
    if (!wps || wps.length === 0) {
      const h = Math.max(3, Math.min(26, a.departureSec / 3600));
      const isRush = (h >= 7.0 && h <= 8.9) || (h >= 17.3 && h <= 19.8);
      const ck = `${a.nodeId}>${b.nodeId}|${train.trainClass}|${!a.pass ? 1 : 0}|${!b.pass ? 1 : 0}|${isRush ? 1 : 0}`;
      if (cache.has(ck)) {
        basePhysicsSec = cache.get(ck)!;
      } else {
        const path = computeRoutePathWithWaypoints(graph, a.nodeId, b.nodeId, []);
        if (path && path.length > 0) {
          const withMarginSec = computePhysicsLegTravelSec(path, train.trainClass, !a.pass, !b.pass, a.departureSec);
          basePhysicsSec = Math.max(30, Math.round(withMarginSec / 1.1));
        }
        cache.set(ck, basePhysicsSec);
      }
    } else {
      const path = computeRoutePathWithWaypoints(graph, a.nodeId, b.nodeId, wps);
      if (path && path.length > 0) {
        const withMarginSec = computePhysicsLegTravelSec(path, train.trainClass, !a.pass, !b.pass, a.departureSec);
        basePhysicsSec = Math.max(30, Math.round(withMarginSec / 1.1));
      }
    }
    if (basePhysicsSec === null) {
      margins.push({
        fromStopIndex: i,
        toStopIndex: i + 1,
        scheduledSec,
        basePhysicsSec: scheduledSec,
        marginSec: 0,
        marginPct: 0,
      });
      continue;
    }
    const marginSec = scheduledSec - basePhysicsSec;
    const marginPct = basePhysicsSec > 0 ? Math.round((marginSec / basePhysicsSec) * 100) : 0;
    margins.push({
      fromStopIndex: i,
      toStopIndex: i + 1,
      scheduledSec,
      basePhysicsSec,
      marginSec,
      marginPct,
    });
  }
  return margins;
}

/**
 * ダイヤ編集中のリアルタイム警告（運転時隔・番線競合・最小折返し・物理所要超過・運用不整合）を O(N log N) で診断する。
 */
export function auditTimetableWarnings(
  graph: TrackGraph,
  timetable: Timetable,
): TimetableDiagnostic[] {
  const diags: TimetableDiagnostic[] = [];
  const nodeGroupById = new Map<string, string>();
  const groupNameById = new Map<string, string>();
  for (const n of graph.nodes) {
    const gid = n.stationGroupId ?? n.depotGroupId ?? n.id;
    nodeGroupById.set(n.id, gid);
    if (!groupNameById.has(gid)) groupNameById.set(gid, n.name);
  }
  for (const g of graph.stationGroups ?? []) {
    groupNameById.set(g.id, g.name);
  }

  let seq = 1;
  const pushDiag = (d: Omit<TimetableDiagnostic, "id">) => {
    if (diags.length >= 120) return;
    diags.push({ ...d, id: `diag-${seq++}` });
  };

  // 1) 同一駅グループ・同方向の発車間隔（< 120s） / 同一番線の停車時間重複
  const depsByStationDir = new Map<string, Array<{ train: TrainSchedule; sec: number; gId: string }>>();
  const staysByPlatform = new Map<string, Array<{ train: TrainSchedule; arr: number; dep: number; gId: string; plat: number }>>();

  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    for (let i = 0; i < tr.stops.length; i++) {
      const s = tr.stops[i];
      if (s.pass) continue;
      const gId = nodeGroupById.get(s.nodeId) ?? s.nodeId;
      if (i < tr.stops.length - 1) {
        const key = `${gId}:${tr.direction}`;
        const list = depsByStationDir.get(key);
        if (list) list.push({ train: tr, sec: s.departureSec, gId });
        else depsByStationDir.set(key, [{ train: tr, sec: s.departureSec, gId }]);
      }
      const pKey = `${gId}:${s.platform}`;
      const pList = staysByPlatform.get(pKey);
      const item = { train: tr, arr: s.arrivalSec, dep: Math.max(s.arrivalSec + 10, s.departureSec), gId, plat: s.platform };
      if (pList) pList.push(item);
      else staysByPlatform.set(pKey, [item]);
    }
  }

  for (const list of depsByStationDir.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.sec - b.sec);
    for (let i = 0; i < list.length - 1; i++) {
      const cur = list[i];
      const nxt = list[i + 1];
      if (cur.train.id === nxt.train.id) continue;
      const gap = nxt.sec - cur.sec;
      if (gap < 120) {
        pushDiag({
          kind: "headway",
          severity: gap < 60 ? "error" : "warn",
          trainIds: [cur.train.id, nxt.train.id],
          stationGroupId: cur.gId,
          message: `時隔不足（${Math.round(gap)}秒）: ${groupNameById.get(cur.gId) ?? cur.gId} で ${cur.train.number} → ${nxt.train.number}`,
        });
      }
    }
  }

  for (const list of staysByPlatform.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.arr - b.arr);
    for (let i = 0; i < list.length - 1; i++) {
      const cur = list[i];
      const nxt = list[i + 1];
      if (cur.train.id === nxt.train.id) continue;
      if (cur.train.trainsetId && cur.train.trainsetId === nxt.train.trainsetId) continue;
      if (nxt.arr < cur.dep) {
        pushDiag({
          kind: "platform",
          severity: "error",
          trainIds: [cur.train.id, nxt.train.id],
          stationGroupId: cur.gId,
          message: `番線競合: ${groupNameById.get(cur.gId) ?? cur.gId} ${cur.plat}番線で ${cur.train.number} と ${nxt.train.number} が重複`,
        });
      }
    }
  }

  // 2) 同一編成の折返し時間不足・駅/番線不一致
  const bySet = new Map<string, TrainSchedule[]>();
  for (const tr of timetable.trains) {
    if (!tr.trainsetId || tr.isSpare || tr.stops.length < 2) continue;
    const list = bySet.get(tr.trainsetId);
    if (list) list.push(tr);
    else bySet.set(tr.trainsetId, [tr]);
  }
  for (const [setId, list] of bySet.entries()) {
    list.sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
    for (let i = 0; i < list.length - 1; i++) {
      const prevTr = list[i];
      const nextTr = list[i + 1];
      const prevLast = prevTr.stops[prevTr.stops.length - 1];
      const nextFirst = nextTr.stops[0];
      const gap = nextFirst.departureSec - prevLast.arrivalSec;
      const gA = nodeGroupById.get(prevLast.nodeId) ?? prevLast.nodeId;
      const gB = nodeGroupById.get(nextFirst.nodeId) ?? nextFirst.nodeId;
      if (prevLast.nodeId !== nextFirst.nodeId) {
        pushDiag({
          kind: "duty_continuity",
          severity: gA === gB ? "warn" : "error",
          trainIds: [prevTr.id, nextTr.id],
          stationGroupId: gA,
          message:
            gA === gB
              ? `折返し番線不一致（${setId}）: ${prevTr.number}(${prevLast.platform}番) → ${nextTr.number}(${nextFirst.platform}番)`
              : `運用駅不一致（${setId}）: ${prevTr.number}終着(${groupNameById.get(gA) ?? gA}) ≠ ${nextTr.number}始発(${groupNameById.get(gB) ?? gB})`,
        });
      }
      if (gap < 120) {
        pushDiag({
          kind: "turnback",
          severity: gap < 0 ? "error" : "warn",
          trainIds: [prevTr.id, nextTr.id],
          stationGroupId: gA,
          message:
            gap < 0
              ? `折返し時刻逆転（${setId}）: ${prevTr.number} → ${nextTr.number}（${Math.round(gap)}秒）`
              : `折返し時間不足（${setId}）: ${prevTr.number} → ${nextTr.number}（${Math.round(gap)}秒）`,
        });
      }
    }
  }

  // 3) 物理所要時間超過（設定所要時間が基準時分を下回る区間）
  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    if (diags.length >= 120) break;
    const margins = computeTrainLegMargins(graph, tr);
    const bad = margins.find((m) => m.marginSec < -5);
    if (bad) {
      pushDiag({
        kind: "physics_speed",
        severity: "warn",
        trainIds: [tr.id],
        message: `所要時間不足: ${tr.number} 第${bad.fromStopIndex + 1}区間（設定 ${bad.scheduledSec}秒 < 基準 ${bad.basePhysicsSec}秒）`,
      });
    }
  }

  // 4) 外部インポート由来の未確定番線（platformUncertain）— 前段の警告が120件に達しても必ず可視化する
  let uncertainTrainCount = 0;
  let uncertainStopTotal = 0;
  let firstUncertainTrainId = "";
  let firstUncertainStationGroupId: string | undefined;
  let emittedUncertain = 0;
  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    const uncStops = tr.stops.filter((s) => s.platformUncertain);
    if (uncStops.length === 0) continue;
    uncertainTrainCount++;
    uncertainStopTotal += uncStops.length;
    if (!firstUncertainTrainId) {
      firstUncertainTrainId = tr.id;
      firstUncertainStationGroupId = nodeGroupById.get(uncStops[0].nodeId);
    }
    if (diags.length < 120 && emittedUncertain < 20) {
      pushDiag({
        kind: "uncertain_platform",
        severity: "warn",
        trainIds: [tr.id],
        stationGroupId: nodeGroupById.get(uncStops[0].nodeId),
        message: `未確定番線: ${tr.number} に番線未確定の駅が ${uncStops.length} 箇所あります（外部インポート由来）`,
      });
      emittedUncertain++;
    }
  }
  if (uncertainTrainCount > 0 && emittedUncertain === 0) {
    diags.push({
      id: `diag-${seq++}`,
      kind: "uncertain_platform",
      severity: "warn",
      trainIds: [firstUncertainTrainId],
      stationGroupId: firstUncertainStationGroupId,
      message: `未確定番線: ${uncertainTrainCount} 列車（計 ${uncertainStopTotal} 箇所）に外部インポート由来の番線未確定駅があります`,
    });
  }

  return diags;
}

/**
 * 指定駅グループの発着時刻表（方面別・時間帯別）を構築する。
 */
export function buildStationTimetable(
  graph: TrackGraph,
  timetable: Timetable,
  stationGroupId: string,
  options?: { includeDeadhead?: boolean },
): StationTimetableView {
  const nodeGroupById = new Map<string, string>();
  const groupNameById = new Map<string, string>();
  for (const n of graph.nodes) {
    const gid = n.stationGroupId ?? n.depotGroupId ?? n.id;
    nodeGroupById.set(n.id, gid);
    if (!groupNameById.has(gid)) groupNameById.set(gid, n.name);
  }
  for (const g of graph.stationGroups ?? []) {
    groupNameById.set(g.id, g.name);
  }

  const outboundByHour: Record<number, StationTimetableEntry[]> = {};
  const inboundByHour: Record<number, StationTimetableEntry[]> = {};
  const allEntries: StationTimetableEntry[] = [];
  const includeDh = Boolean(options?.includeDeadhead);

  for (const tr of timetable.trains) {
    if (tr.isSpare || tr.stops.length < 2) continue;
    const isDh = Boolean(tr.isDeadhead || tr.trainClass === "deadhead");
    if (isDh && !includeDh) continue;
    const lastStop = tr.stops[tr.stops.length - 1];
    const destGid = nodeGroupById.get(lastStop.nodeId) ?? lastStop.nodeId;
    const destName = groupNameById.get(destGid) ?? destGid;

    for (let i = 0; i < tr.stops.length - 1; i++) {
      const s = tr.stops[i];
      if (s.pass) continue;
      const gId = nodeGroupById.get(s.nodeId) ?? s.nodeId;
      if (gId !== stationGroupId) continue;
      const depSec = Math.max(0, Math.floor(s.departureSec));
      const hour = Math.floor(depSec / 3600);
      const minute = Math.floor((depSec % 3600) / 60);
      const second = depSec % 60;
      const entry: StationTimetableEntry = {
        trainId: tr.id,
        number: tr.number,
        trainClass: tr.trainClass,
        direction: tr.direction,
        departureSec: depSec,
        hour,
        minute,
        second,
        destinationName: destName,
        platform: s.platform,
        isDeadhead: isDh,
      };
      allEntries.push(entry);
      const bucket = tr.direction === "outbound" ? outboundByHour : inboundByHour;
      if (!bucket[hour]) bucket[hour] = [];
      bucket[hour].push(entry);
    }
  }

  allEntries.sort((a, b) => a.departureSec - b.departureSec);
  for (const bucket of [outboundByHour, inboundByHour]) {
    for (const h of Object.keys(bucket)) {
      bucket[Number(h)].sort((a, b) => a.departureSec - b.departureSec);
    }
  }

  return {
    stationGroupId,
    stationName: groupNameById.get(stationGroupId) ?? stationGroupId,
    outboundByHour,
    inboundByHour,
    allEntries,
  };
}

/**
 * 駅時刻表を UTF-8 BOM 付き CSV 形式で出力する。
 */
export function exportStationTimetableCsv(
  graph: TrackGraph,
  timetable: Timetable,
  stationGroupId: string,
  options?: { includeDeadhead?: boolean },
): string {
  const view = buildStationTimetable(graph, timetable, stationGroupId, options);
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const lines = ["駅名,方面,発車時刻,種別,列車番号,行先,番線"];
  for (const e of view.allEntries) {
    const dirLbl = e.direction === "outbound" ? "下り" : "上り";
    const hhmmss = `${String(e.hour).padStart(2, "0")}:${String(e.minute).padStart(2, "0")}:${String(e.second).padStart(2, "0")}`;
    const clsLbl =
      e.trainClass === "express" ? "特急" : e.trainClass === "rapid" ? "快速" : e.trainClass === "deadhead" ? "回送" : "普通";
    lines.push(
      [view.stationName, dirLbl, hhmmss, clsLbl, e.number, e.destinationName, `${e.platform}番線`]
        .map(esc)
        .join(","),
    );
  }
  return `\uFEFF${lines.join("\r\n")}`;
}

/**
 * 外部インポート（.oud / .oud2）等で付与された「未確定番線（platformUncertain）」を
 * 空き番線優先で自動確定し、フラグをクリアする。
 */
export function resolveUncertainPlatforms(
  graph: TrackGraph,
  timetable: Timetable,
): { timetable: Timetable; resolvedStops: number; affectedTrains: number } {
  let resolvedStops = 0;
  let affectedTrains = 0;
  const occ = collectStationPlatformOccupancy(graph, timetable.trains);

  const trains = timetable.trains.map((tr) => {
    if (tr.isSpare || !tr.stops.some((s) => s.platformUncertain)) return tr;
    let touched = false;
    const nextStops = tr.stops.map((s, idx) => {
      if (!s.platformUncertain) return s;
      touched = true;
      resolvedStops++;
      const curNode = getNodeById(graph, s.nodeId);
      if (!curNode || curNode.kind !== "station" || !curNode.stationGroupId) {
        return { ...s, platformUncertain: undefined };
      }
      const prevNodeId = idx > 0 ? tr.stops[idx - 1].nodeId : undefined;
      const nextNodeId = idx < tr.stops.length - 1 ? tr.stops[idx + 1].nodeId : undefined;
      const picked = pickFreePlatformNode(
        graph,
        curNode.stationGroupId,
        curNode,
        tr.direction,
        Boolean(s.overtakeWait),
        s.arrivalSec,
        s.departureSec,
        occ,
        prevNodeId,
        nextNodeId,
      );
      const nextPlat = picked.platformNumber ?? s.platform;
      const gId = curNode.stationGroupId;
      const list = occ.get(`${gId}:${nextPlat}`) ?? [];
      list.push({ start: s.arrivalSec - 45, end: s.departureSec + 45 });
      occ.set(`${gId}:${nextPlat}`, list);
      return {
        ...s,
        nodeId: picked.id,
        platform: nextPlat,
        platformUncertain: undefined,
      };
    });
    if (touched) affectedTrains++;
    return touched ? { ...tr, stops: nextStops } : tr;
  });

  return { timetable: { ...timetable, trains }, resolvedStops, affectedTrains };
}

/**
 * パターンダイヤグループ（patternGroupId）を方面別に N 本中 1 本残す形で非破壊間引きする。
 * 例: keepEveryN = 2 → 各方面の 0, 2, 4... 番目を残し（2本に1本間引き）、先頭列車は必ず維持する。
 */
export function thinPatternGroup(
  timetable: Timetable,
  patternGroupId: string,
  keepEveryN = 2,
): { timetable: Timetable; removedCount: number; keptCount: number } {
  const step = Math.max(2, Math.min(6, Math.round(keepEveryN)));
  const groupTrains = timetable.trains.filter((t) => t.patternGroupId === patternGroupId);
  if (groupTrains.length <= 1) {
    return { timetable, removedCount: 0, keptCount: groupTrains.length };
  }
  const removeIds = new Set<string>();
  for (const dir of ["outbound", "inbound"] as const) {
    const dirList = groupTrains
      .filter((t) => t.direction === dir)
      .sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
    dirList.forEach((tr, idx) => {
      if (idx % step !== 0) removeIds.add(tr.id);
    });
  }
  const nextTrains = timetable.trains.filter((t) => !removeIds.has(t.id));
  const nextTrainsets = timetable.trainsets?.map((ts) => ({
    ...ts,
    assignedTrainIds: ts.assignedTrainIds.filter((id) => !removeIds.has(id)),
  }));
  return {
    timetable: { ...timetable, trains: nextTrains, trainsets: nextTrainsets },
    removedCount: removeIds.size,
    keptCount: groupTrains.length - removeIds.size,
  };
}

/**
 * パターンダイヤグループ（patternGroupId）の全列車種別を一括置換し、種別プリセットの停車/通過・所要時分を適用する。
 */
export function replacePatternGroupClass(
  graph: TrackGraph,
  timetable: Timetable,
  patternGroupId: string,
  newClass: TrainClass,
): { timetable: Timetable; updatedCount: number } {
  const presets = ensureClassPresets(graph, timetable);
  const preset = presets[newClass];
  let updatedCount = 0;
  const trains = timetable.trains.map((tr) => {
    if (tr.patternGroupId !== patternGroupId || tr.stops.length < 2) return tr;
    updatedCount++;
    const updatedStops = tr.stops.map((s, idx) => {
      const isEnd = idx === 0 || idx === tr.stops.length - 1;
      const gId = getNodeGroupId(graph, s.nodeId);
      const rule = preset.stationRules[gId];
      let nextNodeId = s.nodeId;
      let nextPlatform = s.platform;
      const prefPlat = tr.direction === "outbound" ? rule?.outboundPlatform : rule?.inboundPlatform;
      if (prefPlat !== undefined) {
        const match = graph.nodes.find(
          (n) => n.stationGroupId === gId && n.kind === "station" && n.platformNumber === prefPlat,
        );
        if (match) {
          nextNodeId = match.id;
          nextPlatform = prefPlat;
        }
      }
      if (isEnd || s.switchback || !rule) {
        return { ...s, nodeId: nextNodeId, platform: nextPlatform };
      }
      const nextPass = !rule.stop;
      return {
        ...s,
        nodeId: nextNodeId,
        platform: nextPlatform,
        pass: nextPass,
        passTimeSpecified: nextPass ? false : undefined,
      };
    });
    const replaced: TrainSchedule = {
      ...tr,
      trainClass: newClass,
      isDeadhead: newClass === "deadhead",
      capacity: newClass === "deadhead" ? 0 : tr.cars * 145,
      stops: updatedStops,
    };
    return recalculateTrainStopTimes(graph, replaced);
  });
  return {
    timetable: { ...timetable, classPresets: presets, trains },
    updatedCount,
  };
}

/**
 * パターンダイヤグループ（patternGroupId）の時間帯境界フェード（始発前・終電超過の端数整理）。
 * 始発が minStartSec 未満、または終着が maxEndSec を超える列車を取り除く。
 */
export function fadePatternGroupBoundaries(
  timetable: Timetable,
  patternGroupId: string,
  minStartSec: number,
  maxEndSec: number,
): { timetable: Timetable; removedCount: number } {
  const removeIds = new Set<string>();
  for (const tr of timetable.trains) {
    if (tr.patternGroupId !== patternGroupId || tr.stops.length < 2) continue;
    const dep = tr.stops[0].departureSec;
    const arr = tr.stops[tr.stops.length - 1].arrivalSec;
    if (dep < minStartSec || arr > maxEndSec) {
      removeIds.add(tr.id);
    }
  }
  if (removeIds.size === 0) return { timetable, removedCount: 0 };
  const nextTrains = timetable.trains.filter((t) => !removeIds.has(t.id));
  const nextTrainsets = timetable.trainsets?.map((ts) => ({
    ...ts,
    assignedTrainIds: ts.assignedTrainIds.filter((id) => !removeIds.has(id)),
  }));
  return {
    timetable: { ...timetable, trains: nextTrains, trainsets: nextTrainsets },
    removedCount: removeIds.size,
  };
}

function classSpeedRank(tc: TrainClass): number {
  if (tc === "express") return 3;
  if (tc === "rapid") return 2;
  if (tc === "local") return 1;
  return 0;
}

/**
 * 同方向で種別（速度）差のある列車スジの接近・交差点を検出し、
 * 「直前駅で待避」「次駅で接続」の候補リストを返す。
 */
export function detectOvertakeAndConnectionCandidates(
  graph: TrackGraph,
  timetable: Timetable,
  viewRange?: { minT: number; maxT: number },
): OvertakeConnectionCandidate[] {
  const groups = getStationDisplayGroups(graph);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const nodeGroupById = new Map<string, string>();
  for (const n of graph.nodes) {
    nodeGroupById.set(n.id, n.stationGroupId ?? n.depotGroupId ?? n.id);
  }

  const activeTrains = timetable.trains.filter((t) => {
    if (t.isSpare || t.isDeadhead || t.trainClass === "deadhead" || t.stops.length < 2) return false;
    if (viewRange) {
      const a = t.stops[0].departureSec;
      const b = t.stops[t.stops.length - 1].arrivalSec;
      if (b < viewRange.minT - 300 || a > viewRange.maxT + 300) return false;
    }
    return true;
  });

  // 列車ごとの駅グループ→停車インデックスマップを前計算
  const stopMapByTrain = new Map<string, Map<string, number>>();
  for (const tr of activeTrains) {
    const m = new Map<string, number>();
    tr.stops.forEach((s, idx) => {
      const g = nodeGroupById.get(s.nodeId) ?? s.nodeId;
      if (!m.has(g)) m.set(g, idx);
    });
    stopMapByTrain.set(tr.id, m);
  }

  const out: OvertakeConnectionCandidate[] = [];
  const seenPairs = new Set<string>();

  for (const dir of ["outbound", "inbound"] as const) {
    const dirTrains = activeTrains
      .filter((t) => t.direction === dir)
      .sort((a, b) => a.stops[0].departureSec - b.stops[0].departureSec);

    for (let i = 0; i < dirTrains.length; i++) {
      const t1 = dirTrains[i];
      const r1 = classSpeedRank(t1.trainClass);
      const t1End = t1.stops[t1.stops.length - 1].arrivalSec;
      const m1 = stopMapByTrain.get(t1.id)!;

      for (let j = i + 1; j < dirTrains.length; j++) {
        const t2 = dirTrains[j];
        if (t2.stops[0].departureSec > t1End + 600) break;
        const r2 = classSpeedRank(t2.trainClass);
        if (r1 === r2) continue;

        const slow = r1 < r2 ? t1 : t2;
        const fast = r1 < r2 ? t2 : t1;
        const pairKey = `${slow.id}|${fast.id}`;
        if (seenPairs.has(pairKey)) continue;

        const fastMap = fast === t1 ? m1 : stopMapByTrain.get(fast.id)!;

        // 緩行の連続停車駅 (A → B) で優等が接近・追い越しする区間を検出
        for (let si = 0; si < slow.stops.length - 1; si++) {
          const sA = slow.stops[si];
          const sB = slow.stops[si + 1];
          const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
          const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
          const fiA = fastMap.get(gA);
          const fiB = fastMap.get(gB);
          if (fiA === undefined || fiB === undefined || fiB <= fiA) continue;
          const fA = fast.stops[fiA];
          const fB = fast.stops[fiB];

          // A発で緩行が先行し、B着で優等が追いつく（交差または210秒以内へ接近）
          const depDiff = fA.departureSec - sA.departureSec;
          const arrDiff = fB.arrivalSec - sB.arrivalSec;
          const isCrossing = depDiff >= -30 && arrDiff <= 90;
          const isApproach = depDiff > 0 && depDiff <= 420 && arrDiff > 90 && arrDiff <= 210 && arrDiff < depDiff - 30;
          if (!isCrossing && !isApproach) continue;

          const grpA = groupById.get(gA);
          const grpB = groupById.get(gB);
          const canOvertakeAtPrecede = Boolean(
            grpA && grpA.kind === "station" && (grpA.hasPassingSiding || grpA.trackCount >= 3),
          );
          const canConnectAtNext = Boolean(grpB && grpB.kind === "station" && grpB.trackCount >= 2);
          if (!canOvertakeAtPrecede && !canConnectAtNext) continue;

          seenPairs.add(pairKey);
          const midT = Math.round((Math.max(sA.departureSec, fA.departureSec) + Math.min(sB.arrivalSec, fB.arrivalSec)) * 0.5);
          out.push({
            id: `ov-${slow.id}-${fast.id}-${gA}`,
            slowTrainId: slow.id,
            fastTrainId: fast.id,
            slowNumber: slow.number,
            fastNumber: fast.number,
            slowClass: slow.trainClass,
            fastClass: fast.trainClass,
            direction: dir,
            precedeStationGroupId: gA,
            precedeStationName: grpA?.name ?? gA,
            nextStationGroupId: gB,
            nextStationName: grpB?.name ?? gB,
            timeSec: midT,
            kind: isCrossing ? "overtake" : "connection",
            canOvertakeAtPrecede,
            canConnectAtNext,
          });
          break;
        }
        if (out.length >= 40) return out;
      }
    }
  }
  return out;
}

/**
 * 候補の「直前駅で待避」ワンクリック適用:
 * 緩行列車を直前駅（退避可能駅）で優等列車通過/発車 +90秒後まで停車延長し、空き待避番線へ振替える。
 */
export function applyOvertakeProposal(
  graph: TrackGraph,
  timetable: Timetable,
  cand: OvertakeConnectionCandidate,
): { timetable: Timetable; applied: boolean; message: string } {
  const slow = timetable.trains.find((t) => t.id === cand.slowTrainId);
  const fast = timetable.trains.find((t) => t.id === cand.fastTrainId);
  if (!slow || !fast) return { timetable, applied: false, message: "対象列車が見つかりません。" };

  const slowIdx = slow.stops.findIndex((s) => getNodeGroupId(graph, s.nodeId) === cand.precedeStationGroupId);
  const fastStop = fast.stops.find((s) => getNodeGroupId(graph, s.nodeId) === cand.precedeStationGroupId);
  if (slowIdx < 0 || !fastStop) {
    return { timetable, applied: false, message: "待避対象駅の停車情報が見つかりません。" };
  }

  const targetDep = Math.max(slow.stops[slowIdx].arrivalSec + 45, fastStop.departureSec + 90);
  let nextTt = updateTrainStopTimes(
    timetable,
    slow.id,
    slowIdx,
    { pass: false, departureSec: targetDep, overtakeWait: true },
    true,
  );

  // 同一番線で優等と重複しないよう待避番線（別番線）へ可能なら振替え
  const curStop = nextTt.trains.find((t) => t.id === slow.id)?.stops[slowIdx];
  if (curStop && curStop.platform === fastStop.platform) {
    const altNode = graph.nodes.find(
      (n) =>
        n.stationGroupId === cand.precedeStationGroupId &&
        n.kind === "station" &&
        n.platformNumber !== undefined &&
        n.platformNumber !== fastStop.platform,
    );
    if (altNode?.platformNumber !== undefined) {
      nextTt = changeTrainStopPlatform(graph, nextTt, slow.id, slowIdx, altNode.platformNumber);
    }
  }

  return {
    timetable: nextTt,
    applied: true,
    message: `${cand.precedeStationName}で ${cand.slowNumber} が ${cand.fastNumber} を待避するよう調整しました。`,
  };
}

/**
 * 候補の「次駅で接続」ワンクリック適用:
 * 次駅で優等列車到着後に緩急接続（+90秒乗換時分）できるよう緩行列車の発車時刻を調整する。
 */
export function applyConnectionProposal(
  graph: TrackGraph,
  timetable: Timetable,
  cand: OvertakeConnectionCandidate,
): { timetable: Timetable; applied: boolean; message: string } {
  const slow = timetable.trains.find((t) => t.id === cand.slowTrainId);
  const fast = timetable.trains.find((t) => t.id === cand.fastTrainId);
  if (!slow || !fast) return { timetable, applied: false, message: "対象列車が見つかりません。" };

  const slowIdx = slow.stops.findIndex((s) => getNodeGroupId(graph, s.nodeId) === cand.nextStationGroupId);
  const fastIdx = fast.stops.findIndex((s) => getNodeGroupId(graph, s.nodeId) === cand.nextStationGroupId);
  if (slowIdx < 0 || fastIdx < 0) {
    return { timetable, applied: false, message: "接続対象駅の停車情報が見つかりません。" };
  }

  let nextTt = timetable;
  const fastStop = fast.stops[fastIdx];
  // 優等が通過予定だった場合は停車へ切替えて緩急接続を成立させる
  if (fastStop.pass && fastIdx > 0 && fastIdx < fast.stops.length - 1) {
    nextTt = updateTrainStopTimes(
      nextTt,
      fast.id,
      fastIdx,
      { pass: false, departureSec: fastStop.arrivalSec + 45 },
      true,
    );
  }
  const updatedFastStop = nextTt.trains.find((t) => t.id === fast.id)!.stops[fastIdx];
  const slowStop = nextTt.trains.find((t) => t.id === slow.id)!.stops[slowIdx];
  const targetDep = Math.max(slowStop.arrivalSec + 45, updatedFastStop.arrivalSec + 90);
  nextTt = updateTrainStopTimes(
    nextTt,
    slow.id,
    slowIdx,
    { pass: false, departureSec: targetDep },
    true,
  );

  return {
    timetable: nextTt,
    applied: true,
    message: `${cand.nextStationName}で ${cand.fastNumber} と ${cand.slowNumber} の緩急接続（乗換90秒）を設定しました。`,
  };
}

/**
 * ダイヤ案比較（Before / After スナップショット）および箱ダイヤ集約ビュー向けの集計メトリクスを算出する。
 */
export function computeTimetableComparisonMetrics(
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
  precomputedEval?: TimetableEvaluation,
  precomputedDiagnostics?: TimetableDiagnostic[],
): TimetableComparisonMetrics {
  const active = timetable.trains.filter((t) => !t.isSpare && t.stops.length >= 2);
  const events: Array<{ t: number; delta: number }> = [];
  for (const tr of active) {
    const dep = tr.stops[0].departureSec;
    const arr = tr.stops[tr.stops.length - 1].arrivalSec;
    events.push({ t: dep, delta: 1 });
    events.push({ t: Math.max(dep + 60, arr + 120), delta: -1 });
  }
  events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
  let curActive = 0;
  let maxSimultaneousTrains = 0;
  for (const ev of events) {
    curActive += ev.delta;
    if (curActive > maxSimultaneousTrains) maxSimultaneousTrains = curActive;
  }

  const diags = precomputedDiagnostics ?? auditTimetableWarnings(graph, timetable);
  const warnings = {
    total: diags.length,
    headway: diags.filter((d) => d.kind === "headway").length,
    platform: diags.filter((d) => d.kind === "platform").length,
    turnback: diags.filter((d) => d.kind === "turnback").length,
    physics: diags.filter((d) => d.kind === "physics_speed").length,
    dutyContinuity: diags.filter((d) => d.kind === "duty_continuity").length,
    uncertainPlatform: diags.filter((d) => d.kind === "uncertain_platform").length,
  };

  const duties = getTrainsetDuties(graph, timetable);
  const unassignedTrainCount = active.filter((t) => !t.trainsetId).length;
  const missingOutboundDepotIds: string[] = [];
  const missingInboundDepotIds: string[] = [];
  for (const d of duties) {
    if (d.trains.length === 0) continue;
    const startNode = getNodeById(graph, d.startNodeId);
    const endNode = getNodeById(graph, d.endNodeId);
    if (startNode && startNode.kind !== "depot") missingOutboundDepotIds.push(d.trainsetId);
    if (endNode && endNode.kind !== "depot") missingInboundDepotIds.push(d.trainsetId);
  }

  const evalRes = precomputedEval ?? evaluateTimetableKpis(demandMap, graph, timetable);

  return {
    trainCount: active.length,
    assignedTrainsetCount: duties.filter((d) => d.trains.length > 0).length,
    unassignedTrainCount,
    maxSimultaneousTrains,
    requiredFleetCount: Math.max(maxSimultaneousTrains, duties.filter((d) => d.trains.length > 0).length),
    warnings,
    travelTimeAchieveRate: Math.round(evalRes.travelTimeAchievementRate * 100),
    transportAchieveRate: Math.round(evalRes.transportAchievementRate * 100),
    missingOutboundDepotIds,
    missingInboundDepotIds,
  };
}

/**
 * 編成の出庫回送または入庫回送が欠損している場合、ホーム車庫スロットから1クリックで補完回送を生成・連結する。
 */
export function addMissingDepotDeadhead(
  graph: TrackGraph,
  timetable: Timetable,
  trainsetId: string,
  legKind: "outbound" | "inbound",
): { timetable: Timetable; createdTrainNumber?: string; error?: string } {
  const trainsets = ensureTrainsets(graph, timetable);
  const ts = trainsets.find((s) => s.id === trainsetId);
  if (!ts) return { timetable, error: "対象編成が見つかりません。" };
  const duties = getTrainsetDuties(graph, timetable);
  const duty = duties.find((d) => d.trainsetId === trainsetId);
  if (!duty || duty.trains.length === 0) {
    return { timetable, error: "担当列車がない編成には回送を追加できません。" };
  }

  const depotNodes = graph.nodes.filter((n) => n.kind === "depot");
  if (depotNodes.length === 0) {
    return { timetable, error: "路線上に車庫ノードがありません。" };
  }
  const preferredDepot =
    (getNodeById(graph, ts.homeNodeId)?.kind === "depot" ? getNodeById(graph, ts.homeNodeId) : undefined) ??
    depotNodes[0];

  const usedNumbers = new Set(timetable.trains.map((t) => t.number));
  const seq = timetable.trains.length + 1;

  if (legKind === "outbound") {
    const firstTr = duty.trains[0];
    const firstStop = firstTr.stops[0];
    if (getNodeById(graph, firstStop.nodeId)?.kind === "depot") {
      return { timetable, error: "すでに出庫（車庫発）が設定されています。" };
    }
    const depotCand =
      computeBestStationRoute(graph, preferredDepot.id, firstStop.nodeId, [])
        ? preferredDepot
        : depotNodes.find((dn) => Boolean(computeBestStationRoute(graph, dn.id, firstStop.nodeId, [])));
    if (!depotCand) {
      return { timetable, error: "始発駅へ到達可能な車庫がありません。" };
    }
    const estPath = computeBestStationRoute(graph, depotCand.id, firstStop.nodeId, [])!.path;
    const runSec = computePhysicsLegTravelSec(estPath, "deadhead", true, true, Math.max(TIMETABLE_MIN_SEC, firstStop.departureSec - 600));
    const depSec = Math.max(TIMETABLE_MIN_SEC, firstStop.departureSec - runSec - 180);
    const num = nextUniqueTrainNumber(usedNumbers, "deadhead", "outbound", seq);
    const dh = createCustomTrainSchedule(graph, {
      id: `tr-dh-out-${Date.now().toString(36)}-${seq}`,
      number: num,
      name: `${depotCand.name}→始発 出庫回送`,
      trainClass: "deadhead",
      isDeadhead: true,
      cars: ts.cars,
      startNodeId: depotCand.id,
      endNodeId: firstStop.nodeId,
      departSec: depSec,
      originDepotNodeId: depotCand.id,
      returnDepotNodeId: depotCand.id,
      trainsetId: ts.id,
      dutyNumber: ts.dutyNumber,
      existingTrains: timetable.trains,
    });
    if (!dh) return { timetable, error: "出庫回送の生成に失敗しました。" };
    const nextSets = trainsets.map((s) =>
      s.id === ts.id ? { ...s, homeNodeId: depotCand.id, assignedTrainIds: [dh.id, ...s.assignedTrainIds] } : s,
    );
    const nextTt = syncTrainsetAssignments({ ...timetable, trains: [...timetable.trains, dh] }, nextSets);
    return { timetable: nextTt, createdTrainNumber: dh.number };
  } else {
    const lastTr = duty.trains[duty.trains.length - 1];
    const lastStop = lastTr.stops[lastTr.stops.length - 1];
    if (getNodeById(graph, lastStop.nodeId)?.kind === "depot") {
      return { timetable, error: "すでに入庫（車庫着）が設定されています。" };
    }
    const depotCand =
      computeBestStationRoute(graph, lastStop.nodeId, preferredDepot.id, [])
        ? preferredDepot
        : depotNodes.find((dn) => Boolean(computeBestStationRoute(graph, lastStop.nodeId, dn.id, [])));
    if (!depotCand) {
      return { timetable, error: "終着駅から到達可能な車庫がありません。" };
    }
    const depSec = Math.min(TIMETABLE_MAX_SEC - 300, lastStop.arrivalSec + 180);
    const num = nextUniqueTrainNumber(usedNumbers, "deadhead", "inbound", seq);
    const dh = createCustomTrainSchedule(graph, {
      id: `tr-dh-in-${Date.now().toString(36)}-${seq}`,
      number: num,
      name: `終着→${depotCand.name} 入庫回送`,
      trainClass: "deadhead",
      isDeadhead: true,
      cars: ts.cars,
      startNodeId: lastStop.nodeId,
      endNodeId: depotCand.id,
      departSec: depSec,
      originDepotNodeId: depotCand.id,
      returnDepotNodeId: depotCand.id,
      trainsetId: ts.id,
      dutyNumber: ts.dutyNumber,
      existingTrains: timetable.trains,
    });
    if (!dh) return { timetable, error: "入庫回送の生成に失敗しました。" };
    const nextSets = trainsets.map((s) =>
      s.id === ts.id ? { ...s, assignedTrainIds: [...s.assignedTrainIds, dh.id] } : s,
    );
    const nextTt = syncTrainsetAssignments({ ...timetable, trains: [...timetable.trains, dh] }, nextSets);
    return { timetable: nextTt, createdTrainNumber: dh.number };
  }
}
