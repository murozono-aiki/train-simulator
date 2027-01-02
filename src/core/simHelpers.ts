import { getStationDisplayGroups } from "./topology";
import type {
  DepotRuntimeState,
  ParkedTrainset,
  SimulationState,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainRuntimeState,
} from "./types";

export interface SimGraphIndex {
  edgeById: Map<string, TrackEdge>;
  nodeById: Map<string, TrackNode>;
  signalsByEdge: Map<string, TrackSignal[]>;
}

const simGraphIndexCache = new WeakMap<TrackGraph, SimGraphIndex>();

export function getSimGraphIndex(graph: TrackGraph): SimGraphIndex {
  const hit = simGraphIndexCache.get(graph);
  if (hit) return hit;
  const edgeById = new Map<string, TrackEdge>();
  for (let i = 0; i < graph.edges.length; i++) {
    const e = graph.edges[i];
    edgeById.set(e.id, e);
  }
  const nodeById = new Map<string, TrackNode>();
  for (let i = 0; i < graph.nodes.length; i++) {
    const n = graph.nodes[i];
    nodeById.set(n.id, n);
  }
  const signalsByEdge = new Map<string, TrackSignal[]>();
  const sigs = graph.signals;
  if (sigs && sigs.length > 0) {
    for (let i = 0; i < sigs.length; i++) {
      const s = sigs[i];
      const list = signalsByEdge.get(s.edgeId);
      if (list) list.push(s);
      else signalsByEdge.set(s.edgeId, [s]);
    }
  }
  const idx: SimGraphIndex = { edgeById, nodeById, signalsByEdge };
  simGraphIndexCache.set(graph, idx);
  return idx;
}

export const ON_TIME_THRESHOLD_SEC = 120;
export const RECOVERY_ON_TIME_TARGET = 0.85;
export const RECOVERY_AVG_DELAY_MAX_SEC = 90;
export const RECOVERY_HOLD_REQUIRED_SEC = 120;

export const PLATFORM_STOP_MARGIN_M = 28;
export const DEPOT_BUMPER_MARGIN_M = 30;
export const MANUAL_REVERSE_SPEED_LIMIT_KMH = 25;
export const MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH = 25;
export const MANUAL_SUSPENDED_EVAC_SPEED_LIMIT_KMH = 15;

export function nextRand(state: SimulationState): { value: number; nextState: number } {
  let s = (state.rngState + 0x6d2b79f5) >>> 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return {
    value: ((t ^ (t >>> 14)) >>> 0) / 4294967296,
    nextState: s,
  };
}

export function appendLog(
  logs: SimulationState["logs"],
  timeSec: number,
  level: "info" | "warn" | "ok",
  message: string,
): SimulationState["logs"] {
  const next = [...logs, { timeSec: Math.round(timeSec), level, message }];
  return next.length > 60 ? next.slice(next.length - 60) : next;
}

/**
 * 各ユニーク編成（TrainsetSpec / trainsetId）につき現在非稼働（車庫または折返し駅待機）なら
 * 正確な物理ノード（留置スロット・番線）へ 1 編成ずつ留置位置を算出する。
 * 折返し待機中は到着ホーム端（arrivedEndSign）を維持したまま進行方向（facingSign）を次列車向きへ反転する。
 */
export function computeParkedTrainsets(
  graph: TrackGraph,
  trains: TrainRuntimeState[],
  timetable?: Timetable,
): ParkedTrainset[] {
  const bySet = new Map<string, TrainRuntimeState[]>();
  for (const tr of trains) {
    if (tr.awaitingTrainset) continue;
    const key = tr.trainsetId ?? tr.trainId;
    const list = bySet.get(key);
    if (list) list.push(tr);
    else bySet.set(key, [tr]);
  }

  const nodeById = new Map<string, TrackNode>();
  for (const n of graph.nodes) nodeById.set(n.id, n);

  const parked: ParkedTrainset[] = [];
  const handledSets = new Set<string>();

  for (const [setId, list] of bySet.entries()) {
    handledSets.add(setId);
    const active = list.some(
      (t) => !t.cancelled && t.status !== "scheduled" && t.status !== "returned",
    );
    if (active) continue;

    // 始発時刻順（帰着済みは実際の到着時刻順で最新の物理位置を採用）
    const ordered = [...list].sort(
      (a, b) => (a.effectiveStops[0]?.departureSec ?? 0) - (b.effectiveStops[0]?.departureSec ?? 0),
    );
    const finished = ordered
      .filter((t) => t.status === "returned")
      .sort(
        (a, b) =>
          (a.arrivedAtSec ?? a.effectiveStops[a.effectiveStops.length - 1]?.arrivalSec ?? 0) -
          (b.arrivedAtSec ?? b.effectiveStops[b.effectiveStops.length - 1]?.arrivalSec ?? 0),
      );
    const nextScheduled = ordered.find((t) => !t.cancelled && t.status === "scheduled");
    let refNodeId: string | undefined;
    let cars = ordered[0].cars;
    let trainClass = ordered[0].trainClass;
    let arrivedEndSign: 1 | -1 = 1;
    let facingSign: 1 | -1 = 1;

    if (finished.length > 0) {
      const lastDone = finished[finished.length - 1];
      refNodeId = lastDone.effectiveStops[lastDone.effectiveStops.length - 1]?.nodeId;
      cars = lastDone.cars;
      trainClass = lastDone.trainClass;
      arrivedEndSign = lastDone.direction === "outbound" ? 1 : -1;
      // 次列車が折返し予定なら、到着した瞬間に前照灯・進行方向表示を逆方向へ反転
      facingSign = nextScheduled ? (nextScheduled.direction === "outbound" ? 1 : -1) : arrivedEndSign;
    } else {
      refNodeId = ordered[0].effectiveStops[0]?.nodeId;
      arrivedEndSign = ordered[0].direction === "outbound" ? 1 : -1;
      facingSign = arrivedEndSign;
    }
    if (!refNodeId) continue;
    const node = nodeById.get(refNodeId);
    parked.push({
      trainsetId: setId,
      nodeId: refNodeId,
      cars,
      trainClass,
      depotGroupId: node?.depotGroupId,
      stablingSlot: node?.stablingSlot,
      facingSign,
      arrivedEndSign,
    });
  }

  // 担当列車0本の独立車両編成（空き編成）も所属ホーム/車庫に表示
  if (timetable?.trainsets) {
    for (const ts of timetable.trainsets) {
      if (handledSets.has(ts.id) || ts.assignedTrainIds.length > 0) continue;
      const node = nodeById.get(ts.homeNodeId);
      if (!node) continue;
      parked.push({
        trainsetId: ts.id,
        nodeId: node.id,
        cars: ts.cars,
        trainClass: "local",
        depotGroupId: node.depotGroupId,
        stablingSlot: node.stablingSlot,
        facingSign: 1,
        arrivedEndSign: 1,
      });
    }
  }

  return parked;
}

export function computeDepotsState(
  graph: TrackGraph,
  parkedTrainsets: ParkedTrainset[],
): DepotRuntimeState[] {
  const depots = getStationDisplayGroups(graph).filter((g) => g.kind === "depot");
  return depots.map((d) => {
    const cap = d.stablingCapacity ?? d.trackCount ?? 4;
    const stabledIds = parkedTrainsets
      .filter((p) => p.depotGroupId === d.id || p.nodeId === d.id)
      .map((p) => p.trainsetId);
    return {
      depotNodeId: d.id,
      capacity: cap,
      stabledTrainsetIds: stabledIds,
      overflow: stabledIds.length > cap,
    };
  });
}

/**
 * 運行中の軽量 KPI 更新（evaluateTimetableKpis を呼ばず O(T) で完了する）。
 */
export function computeFastKpis(state: SimulationState): SimulationState["kpi"] {
  let activeCount = 0;
  let completedCount = 0;
  let cancelledCount = 0;
  let measuredCount = 0;
  let onTimeCount = 0;
  let totalDelay = 0;
  let maxDelay = 0;

  for (const t of state.trains) {
    if (t.cancelled) {
      cancelledCount++;
      continue;
    }
    if (t.status === "returned") {
      completedCount++;
    } else if (t.status !== "scheduled") {
      activeCount++;
    }
    if (t.status !== "scheduled") {
      measuredCount++;
      const d = Math.max(0, t.delaySec);
      if (d <= ON_TIME_THRESHOLD_SEC) onTimeCount++;
      totalDelay += d;
      if (d > maxDelay) maxDelay = d;
    }
  }

  let activeInc = 0;
  for (const i of state.incidents) if (!i.resolved) activeInc++;

  return {
    onTimeRate: measuredCount > 0 ? onTimeCount / measuredCount : 1,
    avgDelaySec: measuredCount > 0 ? totalDelay / measuredCount : 0,
    maxDelaySec: maxDelay,
    activeTrainCount: activeCount,
    completedTrainCount: completedCount,
    cancelledTrainCount: cancelledCount,
    transportAchievementRate: state.kpi.transportAchievementRate,
    travelTimeAchievementRate: state.kpi.travelTimeAchievementRate,
    activeIncidentCount: activeInc,
    totalIncidentsTriggered: state.incidents.length,
  };
}

export interface OperationReport {
  onTimeRate: number;
  avgDelaySec: number;
  maxDelaySec: number;
  delayedTrainCount: number;
  cancelledCount: number;
  shortTurnCount: number;
  activeIncidentCount: number;
  estimatedPassengers: number;
  connectionMet: number;
  connectionMissed: number;
  fleetUtilizationPct: number;
}

/**
 * 運行終了後・または任意時点の評価レポートを集計する。
 */
export function computeOperationReport(
  sim: SimulationState,
  timetable: Timetable,
): OperationReport {
  let maxDelay = 0;
  let delayedCount = 0;
  let cancelledCount = 0;
  let shortTurnCount = 0;
  let estPassengers = 0;
  const usedSets = new Set<string>();

  for (const t of sim.trains) {
    if (t.cancelled) {
      cancelledCount++;
      continue;
    }
    if (t.shortTurnNodeId) shortTurnCount++;
    if (t.delaySec > maxDelay) maxDelay = t.delaySec;
    if (t.delaySec >= 120) delayedCount++;
    if (t.status !== "scheduled" && !t.isDeadhead) {
      const loadFactor = Math.max(0.25, (t.congestionPct ?? 65) / 100);
      estPassengers += Math.round(t.cars * 145 * loadFactor);
      if (t.trainsetId) usedSets.add(t.trainsetId);
    }
  }

  const totalSets = Math.max(1, timetable.trainsets?.length ?? usedSets.size);
  return {
    onTimeRate: sim.kpi.onTimeRate,
    avgDelaySec: Math.round(sim.kpi.avgDelaySec),
    maxDelaySec: Math.round(maxDelay),
    delayedTrainCount: delayedCount,
    cancelledCount,
    shortTurnCount,
    activeIncidentCount: sim.kpi.activeIncidentCount,
    estimatedPassengers: estPassengers,
    connectionMet: sim.connectionStats?.met ?? 0,
    connectionMissed: sim.connectionStats?.missed ?? 0,
    fleetUtilizationPct: Math.min(100, Math.round((usedSets.size / totalSets) * 100)),
  };
}

