import { getCachedArcLengthTable, sampleByDistance } from "./bezier";
import {
  computeDynamicBoardingDwellSec,
  getTimeOfDayDemandFactor,
  TIMETABLE_MIN_SEC,
} from "./scheduleModel";
import {
  buildBlockOccupancies,
  computeEffectiveSpeedLimitKmh,
  computeSafeTargetSpeedKmh,
  computeSignalAspects,
  computeTrainLengthM,
  EMERGENCY_DECEL_MPS2,
  evaluateControlAuthority,
  kmhToMps,
  mpsToKmh,
  SERVICE_ACCEL_MPS2,
  SERVICE_DECEL_MPS2,
} from "./control";
import { ensureTrainsets, evaluateTimetableKpis } from "./timetable";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getEdgeBetween,
  getNodeById,
  getNodeGroupId,
  getStationDisplayGroups,
} from "./topology";
import type {
  DemandMap,
  DepotRuntimeState,
  DispatchAction,
  Incident,
  IncidentType,
  ParkedTrainset,
  RouteWaypoint,
  SimulationState,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainRuntimeState,
  TrainStop,
} from "./types";

const ON_TIME_THRESHOLD_SEC = 120;
const RECOVERY_ON_TIME_TARGET = 0.85;
const RECOVERY_AVG_DELAY_MAX_SEC = 90;
const RECOVERY_HOLD_REQUIRED_SEC = 120;

const PLATFORM_STOP_MARGIN_M = 28;
const DEPOT_BUMPER_MARGIN_M = 30;

/**
 * 物理ホームエッジ上での停止目標進行距離 [m] を算出する。
 * 前方に出発信号機等がある場合は、信号位置の確実に手前（18m）で停止できるようクランプする。
 */
function computePlatformStopProgressM(
  graph: TrackGraph,
  edge: TrackEdge,
  reversed: boolean,
): number {
  let stopProg = Math.max(0, edge.lengthM - PLATFORM_STOP_MARGIN_M);
  const signals = graph.signals;
  if (signals && signals.length > 0) {
    const matchDir: "forward" | "backward" = reversed ? "backward" : "forward";
    for (const s of signals) {
      if (s.edgeId !== edge.id || s.direction !== matchDir) continue;
      const sigProg = reversed ? edge.lengthM - s.t * edge.lengthM : s.t * edge.lengthM;
      if (sigProg >= 40) {
        stopProg = Math.min(stopProg, Math.max(20, sigProg - 18));
      }
    }
  }
  return stopProg;
}

type LegStep = {
  edgeId: string;
  reversed: boolean;
  fromNodeId: string;
  toNodeId: string;
  stopAtProgressM?: number;
};

/**
 * 物理1線ホーム（epw / epe）で停車する際、中央ノード（p_k）で止まらずに
 * 進行方向側のホーム端（e_k / w_k の 28m 手前）まで延伸して全車両をホーム内に収める。
 */
function findPlatformContinuation(
  graph: TrackGraph,
  stopNodeId: string,
  incomingEdgeId: string,
): { edge: TrackEdge; reversed: boolean; toNodeId: string; stopAtProgressM: number } | null {
  const stopNode = graph.nodes.find((n) => n.id === stopNodeId);
  if (!stopNode || stopNode.kind !== "station") return null;
  const inEdge = graph.edges.find((e) => e.id === incomingEdgeId);
  if (!inEdge || inEdge.edgeRole !== "platform") return null;

  const pair = graph.edges.find(
    (e) =>
      e.id !== inEdge.id &&
      e.edgeRole === "platform" &&
      e.stationGroupId === inEdge.stationGroupId &&
      e.platformNumber === inEdge.platformNumber &&
      (e.fromNodeId === stopNodeId || e.toNodeId === stopNodeId),
  );
  if (!pair) return null;

  const reversed = pair.toNodeId === stopNodeId;
  const toNodeId = reversed ? pair.fromNodeId : pair.toNodeId;
  return {
    edge: pair,
    reversed,
    toNodeId,
    stopAtProgressM: computePlatformStopProgressM(graph, pair, reversed),
  };
}

function resolveTrainLegPaths(
  graph: TrackGraph,
  stops: TrainStop[],
  trainWaypoints?: RouteWaypoint[],
): LegStep[][] {
  const legs: LegStep[][] = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const wps = a.viaWaypoints ?? (i === 0 && stops.length === 2 ? trainWaypoints : undefined);
    const path = computeRoutePathWithWaypoints(graph, a.nodeId, b.nodeId, wps ?? []);
    let steps: LegStep[];
    if (path && path.length > 0) {
      steps = path.map((s) => ({
        edgeId: s.edge.id,
        reversed: s.reversed,
        fromNodeId: s.fromNodeId,
        toNodeId: s.toNodeId,
      }));
    } else {
      const fallback = getEdgeBetween(graph, a.nodeId, b.nodeId);
      if (fallback) {
        steps = [
          {
            edgeId: fallback.edge.id,
            reversed: fallback.reversed,
            fromNodeId: a.nodeId,
            toNodeId: b.nodeId,
          },
        ];
      } else {
        steps = [];
      }
    }

    // 停車駅（!b.pass）で物理ホームエッジを使う場合、ホーム進行方向先端まで停車目標を延伸する
    if (steps.length > 0 && !b.pass) {
      const last = steps[steps.length - 1];
      const cont = findPlatformContinuation(graph, b.nodeId, last.edgeId);
      if (cont) {
        steps.push({
          edgeId: cont.edge.id,
          reversed: cont.reversed,
          fromNodeId: b.nodeId,
          toNodeId: cont.toNodeId,
          stopAtProgressM: cont.stopAtProgressM,
        });
      }
    }

    legs.push(steps);
  }
  return legs;
}

function nextRand(state: SimulationState): { value: number; nextState: number } {
  let s = (state.rngState + 0x6d2b79f5) >>> 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return {
    value: ((t ^ (t >>> 14)) >>> 0) / 4294967296,
    nextState: s,
  };
}

function appendLog(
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

    // 始発時刻順
    const ordered = [...list].sort(
      (a, b) => (a.effectiveStops[0]?.departureSec ?? 0) - (b.effectiveStops[0]?.departureSec ?? 0),
    );
    const finished = ordered.filter((t) => t.status === "returned");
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

function computeDepotsState(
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
function computeFastKpis(state: SimulationState): SimulationState["kpi"] {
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

export function createInitialSimulationState(
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
  seed = 20261230,
): SimulationState {
  const trains: TrainRuntimeState[] = timetable.trains
    .filter((t) => !t.isSpare && t.stops.length >= 2)
    .map((t) => {
      const firstStop = t.stops[0];
      const firstNode = getNodeById(graph, firstStop.nodeId);
      const legPaths = resolveTrainLegPaths(graph, t.stops, t.waypoints);
      return {
        trainId: t.id,
        number: t.number,
        trainClass: t.trainClass,
        direction: t.direction,
        cars: t.cars > 0 ? t.cars : 4,
        trainsetId: t.trainsetId,
        dutyNumber: t.dutyNumber,
        isDeadhead: t.isDeadhead,
        originDepotNodeId: t.originDepotNodeId,
        returnDepotNodeId: t.returnDepotNodeId,
        status: "scheduled",
        edgeId: null,
        edgeReversed: false,
        edgeT: 0,
        distanceOnEdgeM: 0,
        km: firstNode?.km ?? 0,
        speedKmh: 0,
        targetSpeedKmh: 0,
        delaySec: 0,
        currentStopIndex: 0,
        dwellRemainingSec: 0,
        pacingActive: false,
        heldByUser: false,
        faulted: false,
        cancelled: false,
        effectiveStops: t.stops.map((s) => ({ ...s })),
        actualTrail: [],
        signalLimitKmh: 0,
        limitReason: "発車待機",
        position: firstNode ? { ...firstNode.position } : { x: 0, y: 0 },
        headingRad: firstNode?.orientationRad ?? (t.direction === "outbound" ? 0 : Math.PI),
        passengers: t.isDeadhead ? 0 : Math.round(t.capacity * 0.65),
        legPaths,
        currentLegStepIndex: 0,
        traveledEdges: [],
        passedSignalSinceStation: false,
      };
    });

  // 同一 trainsetId の列車チェーン（previousTrainId / nextTrainId）を構築してワープを防止
  const bySet = new Map<string, TrainRuntimeState[]>();
  for (const tr of trains) {
    if (!tr.trainsetId) continue;
    const list = bySet.get(tr.trainsetId) ?? [];
    list.push(tr);
    bySet.set(tr.trainsetId, list);
  }
  for (const list of bySet.values()) {
    list.sort(
      (a, b) => (a.effectiveStops[0]?.departureSec ?? 0) - (b.effectiveStops[0]?.departureSec ?? 0),
    );
    for (let i = 0; i < list.length; i++) {
      if (i > 0) list[i].previousTrainId = list[i - 1].trainId;
      if (i < list.length - 1) list[i].nextTrainId = list[i + 1].trainId;
    }
    // 同一駅・車庫グループ内で前列車到着番線と次列車出発番線が食い違う場合、到達可能なら起動時に自動補正（ワープ防止）
    for (let i = 0; i < list.length - 1; i++) {
      const prevTr = list[i];
      const nextTr = list[i + 1];
      const prevEnd = prevTr.effectiveStops[prevTr.effectiveStops.length - 1];
      const nextStart = nextTr.effectiveStops[0];
      if (!prevEnd || !nextStart) continue;
      if (
        getNodeGroupId(graph, prevEnd.nodeId) === getNodeGroupId(graph, nextStart.nodeId) &&
        prevEnd.nodeId !== nextStart.nodeId &&
        nextTr.effectiveStops.length >= 2
      ) {
        const altPath = computeRoutePathWithWaypoints(
          graph,
          prevEnd.nodeId,
          nextTr.effectiveStops[1].nodeId,
          nextStart.viaWaypoints ?? [],
        );
        if (altPath && altPath.length > 0) {
          nextTr.effectiveStops[0] = {
            ...nextStart,
            nodeId: prevEnd.nodeId,
            platform: prevEnd.platform,
          };
          nextTr.legPaths = resolveTrainLegPaths(graph, nextTr.effectiveStops, undefined);
          const alignedNode = getNodeById(graph, prevEnd.nodeId);
          if (alignedNode) {
            nextTr.position = { ...alignedNode.position };
            nextTr.km = alignedNode.km;
          }
        }
      }
    }
  }

  const normalizedTrainsets = ensureTrainsets(graph, timetable);
  const effectiveTimetable: Timetable = { ...timetable, trainsets: normalizedTrainsets };
  const parkedTrainsets = computeParkedTrainsets(graph, trains, effectiveTimetable);
  const ttEval = evaluateTimetableKpis(demandMap, graph, effectiveTimetable);

  let earliestDepSec = Number.POSITIVE_INFINITY;
  for (const t of trains) {
    const dep = t.effectiveStops[0]?.departureSec;
    if (dep !== undefined && dep < earliestDepSec) earliestDepSec = dep;
  }
  const initialTimeSec = Number.isFinite(earliestDepSec)
    ? Math.min(timetable.startSec, Math.max(TIMETABLE_MIN_SEC, earliestDepSec - 60))
    : timetable.startSec;

  const base: SimulationState = {
    timeSec: initialTimeSec,
    lastStationDepartureSec: {},
    demandMap,
    timetable: effectiveTimetable,
    trains,
    depots: computeDepotsState(graph, parkedTrainsets),
    parkedTrainsets,
    blocks: buildBlockOccupancies(graph.edges, trains),
    signalAspects: computeSignalAspects(graph, trains, []),
    incidents: [],
    kpi: {
      onTimeRate: 1,
      avgDelaySec: 0,
      maxDelaySec: 0,
      activeTrainCount: 0,
      completedTrainCount: 0,
      cancelledTrainCount: 0,
      transportAchievementRate: ttEval.transportAchievementRate,
      travelTimeAchievementRate: ttEval.travelTimeAchievementRate,
      activeIncidentCount: 0,
      totalIncidentsTriggered: 0,
    },
    phase2Complete: false,
    phase2Reason: null,
    recoveryHoldSec: 0,
    nextIncidentSeq: 1,
    logs: [{ timeSec: timetable.startSec, level: "info", message: "運行シミュレーション初期化完了。" }],
    rngState: seed >>> 0,
  };

  return base;
}

interface SimGraphIndex {
  edgeById: Map<string, TrackEdge>;
  nodeById: Map<string, TrackNode>;
  signalsByEdge: Map<string, TrackSignal[]>;
}

const simGraphIndexCache = new WeakMap<TrackGraph, SimGraphIndex>();

function getSimGraphIndex(graph: TrackGraph): SimGraphIndex {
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

/**
 * 高速化済みシミュレーション更新（WeakMap 索引キャッシュ・構造共有・稼働中/発車対象絞り込み・留置ダーティ管理）。
 */
export function stepSimulation(
  prev: SimulationState,
  graph: TrackGraph,
  dtSec: number,
): SimulationState {
  if (dtSec <= 0) return prev;

  const clampedDt = Math.min(dtSec, 600);
  const targetEndSec = prev.timeSec + clampedDt;

  // 支障対象列車は復旧時に書き換わる可能性があるため必ずクローン対象に含める
  const incidentTrainIds = new Set<string>();
  for (let i = 0; i < prev.incidents.length; i++) {
    const inc = prev.incidents[i];
    if (!inc.resolved && inc.targetTrainId) {
      incidentTrainIds.add(inc.targetTrainId);
    }
  }

  const nextTrains: TrainRuntimeState[] = new Array(prev.trains.length);
  const workingTrains: TrainRuntimeState[] = [];
  const trainById = new Map<string, TrainRuntimeState>();

  for (let i = 0; i < prev.trains.length; i++) {
    const t = prev.trains[i];
    const isActive = !t.cancelled && t.status !== "scheduled" && t.status !== "returned";
    const mayStart =
      !t.cancelled &&
      t.status === "scheduled" &&
      (t.effectiveStops.length < 2 || t.effectiveStops[0].departureSec <= targetEndSec);
    if (isActive || mayStart || incidentTrainIds.has(t.trainId)) {
      const cloned: TrainRuntimeState = {
        ...t,
        traveledEdges: t.traveledEdges ? [...t.traveledEdges] : [],
      };
      nextTrains[i] = cloned;
      workingTrains.push(cloned);
      trainById.set(cloned.trainId, cloned);
    } else {
      nextTrains[i] = t;
      trainById.set(t.trainId, t);
    }
  }

  const state: SimulationState = {
    ...prev,
    lastStationDepartureSec: { ...(prev.lastStationDepartureSec ?? {}) },
    trains: nextTrains,
    incidents: prev.incidents.map((i) => ({ ...i })),
    logs: prev.logs,
  };

  const { edgeById, nodeById, signalsByEdge } = getSimGraphIndex(graph);
  let fleetTopologyChanged = !prev.parkedTrainsets || !prev.depots;
  const activeForSignal: TrainRuntimeState[] = [];
  const workingInitialStatuses = workingTrains.map((wt) => wt.status);
  const substepPrevStatuses = [...workingInitialStatuses];

  let signalAspects = state.signalAspects ?? computeSignalAspects(graph, state.trains, state.incidents);

  /**
   * 物理ホームでの折返し時、編成の占有位置（最後尾＝ホーム端28m手前）を 1mm も動かさずに
   * 運転台・前照灯・進行方向だけを逆側へ切り替え、次の出発経路へシームレスに接続する（ワープゼロ）。
   */
  const applyInPlacePlatformTurnback = (
    train: TrainRuntimeState,
    arrivedEdge: TrackEdge,
    arrivedReversed: boolean,
    arrivedProgM: number,
    legIdx: number,
  ): boolean => {
    const leg = train.legPaths?.[legIdx];
    if (!leg || leg.length === 0) return false;
    const firstStep = leg[0];
    const nextEdge = edgeById.get(firstStep.edgeId);
    const arrStopForTurn = train.effectiveStops[legIdx];
    const arrNodeForTurn = arrStopForTurn ? nodeById.get(arrStopForTurn.nodeId) : undefined;
    const allowNonPlatformTurn = Boolean(arrStopForTurn?.switchback || arrNodeForTurn?.kind === "stop_marker");
    if (!nextEdge) return false;
    if (nextEdge.edgeRole !== "platform" && !allowNonPlatformTurn) return false;
    // スイッチバック・停止目標: 別エッジへ逆向きで退出（Z型）
    if (
      allowNonPlatformTurn &&
      nextEdge.id !== arrivedEdge.id &&
      firstStep.fromNodeId === arrStopForTurn?.nodeId &&
      nextEdge.edgeRole !== "platform"
    ) {
      train.edgeId = nextEdge.id;
      train.edgeReversed = firstStep.reversed;
      train.distanceOnEdgeM = firstStep.reversed ? nextEdge.lengthM : 0;
      train.currentLegStepIndex = 0;
      train.traveledEdges = [];
      const lutZ = getCachedArcLengthTable(nextEdge);
      const sampZ = sampleByDistance(lutZ, train.distanceOnEdgeM);
      train.edgeT = sampZ.t;
      train.position = sampZ.point;
      train.headingRad = Math.atan2(
        train.edgeReversed ? -sampZ.tangent.y : sampZ.tangent.y,
        train.edgeReversed ? -sampZ.tangent.x : sampZ.tangent.x,
      );
      return true;
    }
    // 同一ホーム半エッジ・同一方向への続行発車（例: 出庫回送→始発列車）
    if (nextEdge.id === arrivedEdge.id && firstStep.reversed === arrivedReversed) {
      train.edgeId = arrivedEdge.id;
      train.edgeReversed = arrivedReversed;
      train.distanceOnEdgeM = arrivedReversed ? arrivedEdge.lengthM - arrivedProgM : arrivedProgM;
      train.currentLegStepIndex = 0;
      const opp = graph.edges.find(
        (e) =>
          e.id !== arrivedEdge.id &&
          e.edgeRole === "platform" &&
          e.stationGroupId === arrivedEdge.stationGroupId &&
          e.platformNumber === arrivedEdge.platformNumber &&
          (e.fromNodeId === firstStep.fromNodeId || e.toNodeId === firstStep.fromNodeId),
      );
      train.traveledEdges = opp
        ? [{ edgeId: opp.id, reversed: opp.fromNodeId === firstStep.fromNodeId, lengthM: opp.lengthM }]
        : [];
      const lut = getCachedArcLengthTable(arrivedEdge);
      const samp = sampleByDistance(lut, train.distanceOnEdgeM);
      train.edgeT = samp.t;
      train.position = samp.point;
      train.headingRad = Math.atan2(
        train.edgeReversed ? -samp.tangent.y : samp.tangent.y,
        train.edgeReversed ? -samp.tangent.x : samp.tangent.x,
      );
      return true;
    }
    // 同一エッジ逆向き退出（単一ホーム・頭端式引上線・Z型スイッチバック）
    if (nextEdge.id === arrivedEdge.id && firstStep.reversed === !arrivedReversed) {
      const trainLenM = computeTrainLengthM(train.cars);
      const newHeadProgRev = Math.max(0, Math.min(arrivedEdge.lengthM - 1, arrivedEdge.lengthM - Math.max(0, arrivedProgM - trainLenM)));
      train.edgeId = arrivedEdge.id;
      train.edgeReversed = firstStep.reversed;
      train.distanceOnEdgeM = train.edgeReversed ? arrivedEdge.lengthM - newHeadProgRev : newHeadProgRev;
      train.currentLegStepIndex = 0;
      train.traveledEdges = [];
      const lut = getCachedArcLengthTable(arrivedEdge);
      const samp = sampleByDistance(lut, train.distanceOnEdgeM);
      train.edgeT = samp.t;
      train.position = samp.point;
      train.headingRad = Math.atan2(
        train.edgeReversed ? -samp.tangent.y : samp.tangent.y,
        train.edgeReversed ? -samp.tangent.x : samp.tangent.x,
      );
      return true;
    }
    if (
      nextEdge.id === arrivedEdge.id ||
      nextEdge.stationGroupId !== arrivedEdge.stationGroupId ||
      nextEdge.platformNumber !== arrivedEdge.platformNumber
    ) {
      return false;
    }

    const trainLenM = computeTrainLengthM(train.cars);
    const newHeadProgOnNext = trainLenM - arrivedProgM;

    if (newHeadProgOnNext >= 0) {
      // Case A: 4両以上等 — 逆向きの新先頭がすでに反対側ホーム半エッジ上にある
      const clampedProg = Math.min(Math.max(0, nextEdge.lengthM - 1), newHeadProgOnNext);
      train.edgeId = nextEdge.id;
      train.edgeReversed = firstStep.reversed;
      train.distanceOnEdgeM = firstStep.reversed ? nextEdge.lengthM - clampedProg : clampedProg;
      train.currentLegStepIndex = 0;
      train.traveledEdges = [
        { edgeId: arrivedEdge.id, reversed: !arrivedReversed, lengthM: arrivedEdge.lengthM },
      ];
    } else {
      // Case B: 2両等 — 逆向きの新先頭がまだ到着側ホーム半エッジ上にある（先頭ステップに逆向き挿入）
      const backFromMid = -newHeadProgOnNext; // 中央ノードから到着端側への距離
      const headProgOnArrRev = Math.max(0, Math.min(arrivedEdge.lengthM - 1, arrivedEdge.lengthM - backFromMid));
      const arrEndNodeId = arrivedReversed ? arrivedEdge.fromNodeId : arrivedEdge.toNodeId;
      const midNodeId = arrivedReversed ? arrivedEdge.toNodeId : arrivedEdge.fromNodeId;
      if (train.legPaths) {
        train.legPaths = train.legPaths.map((lg, idx) =>
          idx === legIdx
            ? [{ edgeId: arrivedEdge.id, reversed: !arrivedReversed, fromNodeId: arrEndNodeId, toNodeId: midNodeId }, ...lg]
            : lg,
        );
      }
      train.edgeId = arrivedEdge.id;
      train.edgeReversed = !arrivedReversed;
      train.distanceOnEdgeM = train.edgeReversed ? arrivedEdge.lengthM - headProgOnArrRev : headProgOnArrRev;
      train.currentLegStepIndex = 0;
      train.traveledEdges = [];
    }

    const activeEdge = edgeById.get(train.edgeId);
    if (activeEdge) {
      const lut = getCachedArcLengthTable(activeEdge);
      const samp = sampleByDistance(lut, train.distanceOnEdgeM);
      train.edgeT = samp.t;
      train.position = samp.point;
      train.headingRad = Math.atan2(
        train.edgeReversed ? -samp.tangent.y : samp.tangent.y,
        train.edgeReversed ? -samp.tangent.x : samp.tangent.x,
      );
    }
    return true;
  };

  const enterLegStart = (train: TrainRuntimeState, legIdx: number, isFreshDeparture = false): boolean => {
    const leg = train.legPaths?.[legIdx];
    if (!leg || leg.length === 0) return false;
    const firstStep = leg[0];
    const edge = edgeById.get(firstStep.edgeId);
    if (!edge) return false;

    // 1) 直通発車 / 折返し反転済発車: 同じエッジ・同じ向きからそのまま加速発車（ワープゼロ）
    if (
      !isFreshDeparture &&
      train.edgeId === edge.id &&
      train.edgeReversed === firstStep.reversed
    ) {
      train.currentLegStepIndex = 0;
      return true;
    }

    // 2) 新規出立（scheduled -> running）
    if (isFreshDeparture) {
      // 前列車が到着している場合は、番線一致・物理連続性を検証しワープを絶対に発生させない
      if (train.previousTrainId) {
        const prevTr = trainById.get(train.previousTrainId);
        if (prevTr && !prevTr.cancelled) {
          const prevEndNodeId = prevTr.effectiveStops[prevTr.effectiveStops.length - 1]?.nodeId;
          const curStartNodeId = train.effectiveStops[0]?.nodeId;

          if (
            prevTr.arrivedPlatformEdgeId &&
            prevTr.arrivedPlatformReversed !== undefined &&
            prevTr.arrivedPlatformProgM !== undefined
          ) {
            const prevEdge = edgeById.get(prevTr.arrivedPlatformEdgeId);
            if (
              prevEdge &&
              applyInPlacePlatformTurnback(
                train,
                prevEdge,
                prevTr.arrivedPlatformReversed,
                prevTr.arrivedPlatformProgM,
                legIdx,
              )
            ) {
              return true;
            }
            const nextReason = "番線不一致（ワープ防止抑止）";
            if (train.limitReason !== nextReason) {
              train.limitReason = nextReason;
              state.logs = appendLog(
                state.logs,
                state.timeSec,
                "warn",
                `列車 ${train.number} は前列車 ${prevTr.number} の到着番線（${formatNodeDisplayName(graph, prevEndNodeId ?? "")}）と出発番線（${formatNodeDisplayName(graph, curStartNodeId ?? "")}）が一致しないため発車を抑止しました。`,
              );
            }
            return false;
          }

          if (prevEndNodeId && curStartNodeId && prevEndNodeId !== curStartNodeId) {
            const nextReason = "番線不一致（ワープ防止抑止）";
            if (train.limitReason !== nextReason) {
              train.limitReason = nextReason;
              state.logs = appendLog(
                state.logs,
                state.timeSec,
                "warn",
                `列車 ${train.number} は前列車 ${prevTr.number} の到着位置（${formatNodeDisplayName(graph, prevEndNodeId)}）と出発位置（${formatNodeDisplayName(graph, curStartNodeId)}）が一致しないため発車を抑止しました。`,
              );
            }
            return false;
          }
        }
      }

      const trainLenM = computeTrainLengthM(train.cars);
      if (edge.edgeRole === "stabling") {
        // 車庫終端車止めから DEPOT_BUMPER_MARGIN_M 内側に後尾を合わせた先頭位置で出庫
        const headProg = Math.min(edge.lengthM - 10, DEPOT_BUMPER_MARGIN_M + trainLenM);
        train.edgeId = edge.id;
        train.edgeReversed = firstStep.reversed;
        train.distanceOnEdgeM = firstStep.reversed ? edge.lengthM - headProg : headProg;
        train.edgeT = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;
        train.currentLegStepIndex = 0;
        train.traveledEdges = [];
        return true;
      }
      if (edge.edgeRole === "platform") {
        const headProg = computePlatformStopProgressM(graph, edge, firstStep.reversed);
        train.edgeId = edge.id;
        train.edgeReversed = firstStep.reversed;
        train.distanceOnEdgeM = firstStep.reversed ? edge.lengthM - headProg : headProg;
        train.edgeT = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;
        train.currentLegStepIndex = 0;
        const opp = graph.edges.find(
          (e) =>
            e.id !== edge.id &&
            e.edgeRole === "platform" &&
            e.stationGroupId === edge.stationGroupId &&
            e.platformNumber === edge.platformNumber &&
            (e.fromNodeId === firstStep.fromNodeId || e.toNodeId === firstStep.fromNodeId),
        );
        train.traveledEdges = opp
          ? [{ edgeId: opp.id, reversed: opp.fromNodeId === firstStep.fromNodeId, lengthM: opp.lengthM }]
          : [];
        return true;
      }
    }

    // 3) 通常遷移 / 折返し発車
    train.edgeId = edge.id;
    train.edgeReversed = firstStep.reversed;
    train.distanceOnEdgeM = firstStep.reversed ? edge.lengthM : 0;
    train.edgeT = firstStep.reversed ? 1 : 0;
    train.currentLegStepIndex = 0;
    return true;
  };

  const groupIdOfNode = (nodeId: string): string => {
    const n = nodeById.get(nodeId);
    return n?.stationGroupId ?? n?.depotGroupId ?? nodeId;
  };
  const nonPlatformEdgeKeysOfLeg = (tr: TrainRuntimeState, stopIdx: number): Set<string> | null => {
    const leg = tr.legPaths?.[stopIdx];
    if (!leg || leg.length === 0) return null;
    const keys = new Set<string>();
    for (const st of leg) {
      const e = edgeById.get(st.edgeId);
      if (e && e.edgeRole !== "platform") keys.add(`${st.edgeId}|${st.reversed ? 1 : 0}`);
    }
    return keys.size > 0 ? keys : null;
  };
  /**
   * この列車より先に同じ駅を発車・通過する予定で、同一の合流線路へ向かう未通過列車を返す。
   */
  const findPendingScheduledOvertaker = (train: TrainRuntimeState, stop: TrainStop): TrainRuntimeState | null => {
    const myKeys = nonPlatformEdgeKeysOfLeg(train, train.currentStopIndex);
    if (!myKeys) return null;
    const gId = groupIdOfNode(stop.nodeId);
    for (let i = 0; i < state.trains.length; i++) {
      const x = trainById.get(state.trains[i].trainId) ?? state.trains[i];
      if (x.trainId === train.trainId || x.cancelled || x.status === "returned") continue;
      if (x.heldByUser || x.faulted || x.status === "held" || x.status === "faulted") continue;
      if (x.trainsetId && x.trainsetId === train.trainsetId) continue;
      const xs = x.effectiveStops;
      for (let sxIdx = 0; sxIdx < xs.length - 1; sxIdx++) {
        const sx = xs[sxIdx];
        if (groupIdOfNode(sx.nodeId) !== gId) continue;
        const txSec = sx.departureSec;
        if (!(txSec >= stop.arrivalSec && txSec < stop.departureSec)) continue;
        const passed =
          x.currentStopIndex > sxIdx || (x.currentStopIndex === sxIdx && x.status === "running");
        if (passed) continue;
        const xLeg = x.legPaths?.[sxIdx];
        if (!xLeg || xLeg.length === 0) continue;
        let sharesMerge = false;
        for (let k = 0; k < xLeg.length; k++) {
          const st = xLeg[k];
          if (myKeys.has(`${st.edgeId}|${st.reversed ? 1 : 0}`)) {
            sharesMerge = true;
            break;
          }
        }
        if (!sharesMerge) continue;
        return x;
      }
    }
    return null;
  };

  let remaining = Math.min(dtSec, 600);
  while (remaining > 1e-6) {
    const step = Math.min(remaining, 1.0);
    remaining -= step;
    const prevTimeSec = state.timeSec;
    state.timeSec += step;

    // 1) 時限インシデント自動復旧 & 非常停止安全確認完了通知
    for (const inc of state.incidents) {
      if (inc.resolved) continue;
      if (
        inc.type === "EMERGENCY_STOP" &&
        inc.confirmAvailableAtSec !== undefined &&
        prevTimeSec < inc.confirmAvailableAtSec &&
        state.timeSec >= inc.confirmAvailableAtSec
      ) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          "現場の安全確認が完了しました。「安全確認・抑止解除」から運行を再開できます。",
        );
      }
      if (inc.requiresManualConfirm) continue;
      if (state.timeSec >= inc.estimatedClearAtSec) {
        inc.resolved = true;
        if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId) {
          const ft = trainById.get(inc.targetTrainId);
          if (ft) {
            ft.faulted = false;
            if (ft.status === "faulted") {
              ft.status = ft.heldByUser ? "held" : ft.edgeId ? "running" : "scheduled";
            }
          }
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "ok",
            `支障「${inc.title}」は応急処置完了により運転再開可能になりました。`,
          );
        } else {
          state.logs = appendLog(state.logs, state.timeSec, "ok", `支障「${inc.title}」は復旧しました。`);
        }
      }
    }

    // 毎サブステップ（1秒）で最新の信号現示を再計算し、駅滞泊・連動鎖錠・交差鎖錠を反映
    activeForSignal.length = 0;
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const wt = workingTrains[wi];
      if (!wt.cancelled && wt.status !== "scheduled" && wt.status !== "returned" && wt.edgeId) {
        activeForSignal.push(wt);
      }
    }
    signalAspects = computeSignalAspects(
      graph,
      state.trains,
      state.incidents,
      state.parkedTrainsets,
      activeForSignal,
    );

    const emgActive = state.incidents.some((inc) => !inc.resolved && inc.type === "EMERGENCY_STOP");

    // 2) 各列車の状態更新（稼働中＋対象時間内に発車する可能性のある列車のみ走査）
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const train = workingTrains[wi];
      if (train.cancelled || train.status === "returned") continue;

      const stops = train.effectiveStops;
      if (stops.length < 2) {
        train.status = "returned";
        continue;
      }

      // 始発待機（早発防止 + 前列車到着後の折返し待ちによるワープ防止）
      if (train.status === "scheduled") {
        const firstStop = stops[0];
        if (train.previousTrainId) {
          const prevTr = trainById.get(train.previousTrainId);
          if (prevTr && !prevTr.cancelled && prevTr.status !== "returned") {
            train.limitReason = "前列車到着待ち";
            continue;
          }
          if (prevTr && prevTr.arrivedAtSec !== undefined && state.timeSec < prevTr.arrivedAtSec + 30) {
            train.limitReason = "折返し整備中";
            continue;
          }
        }
        if (state.timeSec >= firstStop.departureSec && !emgActive) {
          if (enterLegStart(train, 0, true)) {
            train.status = train.heldByUser ? "held" : "running";
            train.currentStopIndex = 0;
            train.lastPassedSignalSpeedKmh = undefined;
            train.lastPassedSignalAspect = undefined;
            train.delaySec = Math.max(0, state.timeSec - firstStop.departureSec);
            const node = nodeById.get(firstStop.nodeId);
            train.actualTrail = [
              ...train.actualTrail,
              { timeSec: state.timeSec, km: node?.km ?? train.km, nodeId: firstStop.nodeId },
            ];
          }
        }
        continue;
      }

      if (train.heldByUser || train.faulted) {
        train.status = train.faulted ? "faulted" : "held";
        train.pacingActive = false;
        train.speedKmh = Math.max(0, train.speedKmh - mpsToKmh(EMERGENCY_DECEL_MPS2 * step));
        train.targetSpeedKmh = 0;
        train.limitReason = train.faulted ? "車両故障抑止" : "指令抑止中";
        const refStop = stops[Math.min(train.currentStopIndex, stops.length - 1)];
        train.delaySec = Math.max(train.delaySec, state.timeSec - refStop.departureSec);
        continue;
      }

      if (train.status === "stopped") {
        train.speedKmh = 0;
        train.pacingActive = false;
        const stop = stops[train.currentStopIndex];
        const surgeInc = state.incidents.some(
          (inc) => !inc.resolved && inc.type === "PASSENGER_SURGE" && inc.targetNodeId === stop.nodeId,
        );
        const baseDwell = train.requiredDwellSec ?? 20;
        const minDwellSec = surgeInc ? Math.max(baseDwell, 60) : baseDwell;
        const arrivedAt = train.arrivedAtSec ?? state.timeSec;
        let earliestDepartSec = Math.max(arrivedAt + minDwellSec, stop.departureSec);

        // 接続待ち判定（Phase 6: 指定列車到着まで最大 maxWaitSec 待機）
        if (stop.connectionWait && !emgActive) {
          const targetTr = trainById.get(stop.connectionWait.waitForTrainId);
          const maxWait = Math.max(0, Math.min(900, stop.connectionWait.maxWaitSec));
          if (targetTr && !targetTr.cancelled && targetTr.status !== "returned") {
            const targetArrHere = targetTr.actualTrail.some((pt) => pt.nodeId === stop.nodeId);
            const limitWaitSec = stop.departureSec + maxWait;
            if (!targetArrHere && state.timeSec < limitWaitSec) {
              earliestDepartSec = Math.max(earliestDepartSec, limitWaitSec);
              train.limitReason = `接続待ち（${targetTr.number}）`;
            }
            if (targetArrHere && Math.abs(state.timeSec - earliestDepartSec) <= 2) {
              state.connectionStats = {
                met: (state.connectionStats?.met ?? 0) + 1,
                missed: state.connectionStats?.missed ?? 0,
              };
            } else if (!targetArrHere && state.timeSec >= limitWaitSec && Math.abs(state.timeSec - limitWaitSec) <= 2) {
              state.connectionStats = {
                met: state.connectionStats?.met ?? 0,
                missed: (state.connectionStats?.missed ?? 0) + 1,
              };
            }
          }
        }

        train.dwellRemainingSec = Math.max(0, earliestDepartSec - state.timeSec);
        train.delaySec = Math.max(0, state.timeSec - stop.departureSec);

        if (state.timeSec < stop.departureSec && !emgActive) {
          train.limitReason = stop.switchback ? "スイッチバック折返し中" : "発車時刻待ち";
        } else if (emgActive) {
          train.limitReason = "防護無線抑止";
        } else if (state.timeSec > stop.departureSec && state.timeSec < earliestDepartSec) {
          const reason = surgeInc ? "surge" : train.dwellDelayReason;
          train.limitReason =
            reason === "surge"
              ? "乗降遅延（旅客集中）"
              : reason === "bunching"
                ? "間隔拡大・乗降集中遅延"
                : reason === "rush"
                  ? "ラッシュ乗降遅延"
                  : "停車取扱中";
        } else {
          train.limitReason = surgeInc ? "乗降遅延（旅客集中）" : "停車取扱中";
        }

        // 時刻表と合流線路に基づく自動追抜き待ち（複数本の通過待ちにも対応。手動先発指示で解除可）
        if (
          state.timeSec >= earliestDepartSec &&
          !emgActive &&
          !train.heldByUser &&
          train.currentStopIndex < stops.length - 1 &&
          !(train.autoOvertakeBypassUntilSec && state.timeSec < train.autoOvertakeBypassUntilSec) &&
          state.timeSec < stop.departureSec + 300
        ) {
          const waitFor = findPendingScheduledOvertaker(train, stop);
          if (waitFor) {
            train.limitReason = `追抜き待ち（${waitFor.number}）`;
            continue;
          }
        }

        if (state.timeSec >= earliestDepartSec && !emgActive) {
          if (train.currentStopIndex >= stops.length - 1) {
            train.status = "returned";
            train.edgeId = null;
            train.actualTrail = [
              ...train.actualTrail,
              { timeSec: state.timeSec, km: train.km, nodeId: stop.nodeId },
            ];
            continue;
          }
          if (enterLegStart(train, train.currentStopIndex, false)) {
            const depNode = nodeById.get(stop.nodeId);
            if (!train.isDeadhead && depNode?.kind === "station") {
              const gId = depNode.stationGroupId ?? depNode.id;
              state.lastStationDepartureSec![`${gId}:${train.direction}`] = state.timeSec;
            }
            train.status = "running";
            train.requiredDwellSec = undefined;
            train.dwellDelayReason = undefined;
            train.lastPassedSignalSpeedKmh = undefined;
            train.lastPassedSignalAspect = undefined;
            train.passedSignalSinceStation = false;
            train.actualTrail = [
              ...train.actualTrail,
              { timeSec: state.timeSec, km: train.km, nodeId: stop.nodeId },
            ];
          } else {
            train.status = "returned";
          }
        }
        continue;
      }

      // 走行中
      if (!train.edgeId) continue;
      let edge = edgeById.get(train.edgeId);
      if (!edge) continue;

      let leg = train.legPaths?.[train.currentStopIndex] ?? [];
      let legStepIdx = train.currentLegStepIndex ?? 0;
      const curLegStep = leg[legStepIdx];
      if (curLegStep) {
        train.edgeReversed = curLegStep.reversed;
      }
      const nextStop = stops[Math.min(train.currentStopIndex + 1, stops.length - 1)];

      const lut = getCachedArcLengthTable(edge);
      const sample = sampleByDistance(lut, train.distanceOnEdgeM);

      // 通過駅を越えた先の信号・交差・先行列車も先読みする
      const upcomingSteps: LegStep[] = leg.slice(legStepIdx + 1);
      let scanStopIdx = train.currentStopIndex + 1;
      if (scanStopIdx < stops.length - 1 && stops[scanStopIdx].pass) {
        let accumLookaheadM = 0;
        for (const st of upcomingSteps) {
          const le = edgeById.get(st.edgeId);
          if (le) accumLookaheadM += le.lengthM;
        }
        while (
          scanStopIdx < stops.length - 1 &&
          stops[scanStopIdx].pass &&
          accumLookaheadM < 1800
        ) {
          const nextLegSteps = train.legPaths?.[scanStopIdx];
          if (!nextLegSteps || nextLegSteps.length === 0) break;
          for (const st of nextLegSteps) {
            upcomingSteps.push(st);
            const le = edgeById.get(st.edgeId);
            if (le) accumLookaheadM += le.lengthM;
          }
          scanStopIdx++;
        }
      }

      const authority = evaluateControlAuthority(
        train,
        state.trains,
        edge,
        state.incidents,
        graph,
        signalAspects,
        upcomingSteps[0]?.edgeId,
        upcomingSteps,
        state.parkedTrainsets,
      );

      const curStepEndProg = curLegStep?.stopAtProgressM ?? edge.lengthM;
      const curProgM = train.edgeReversed
        ? edge.lengthM - train.distanceOnEdgeM
        : train.distanceOnEdgeM;
      let remLegDistM = Math.max(0, curStepEndProg - curProgM);
      for (let k = legStepIdx + 1; k < leg.length; k++) {
        const le = edgeById.get(leg[k].edgeId);
        if (le) remLegDistM += leg[k].stopAtProgressM ?? le.lengthM;
      }

      const eff = computeEffectiveSpeedLimitKmh({
        edge,
        radiusM: sample.radiusM,
        signalAspectKmh: authority.signalLimitKmh,
        incidentSlowKmh: authority.incidentSlowKmh,
        passingStation: nextStop.pass && (edge.edgeRole === "platform" || remLegDistM <= 200),
      });

      // 通過時刻未設定の通過駅はスキップし、次の停車または時刻指定通過駅を定時調整目標とする
      let paceStopIdx = Math.min(train.currentStopIndex + 1, stops.length - 1);
      let paceDistM = remLegDistM;
      while (
        paceStopIdx < stops.length - 1 &&
        stops[paceStopIdx].pass &&
        !stops[paceStopIdx].passTimeSpecified
      ) {
        const nextLeg = train.legPaths?.[paceStopIdx];
        if (nextLeg) {
          for (const st of nextLeg) {
            const le = edgeById.get(st.edgeId);
            if (le) paceDistM += st.stopAtProgressM ?? le.lengthM;
          }
        }
        paceStopIdx++;
      }
      const paceStop = stops[paceStopIdx];
      const remSchedSec = paceStop.arrivalSec - state.timeSec;
      let targetSpeedKmh = eff.limitKmh;
      let limitReason = eff.reason;
      if (authority.activeSignalAspect && authority.signalLimitKmh <= eff.limitKmh + 1) {
        limitReason =
          authority.activeSignalAspect === "R"
            ? "停止現示(R)"
            : `信号現示(${authority.activeSignalAspect} ${authority.signalLimitKmh}k)`;
      }
      train.activeSignalAspect = authority.activeSignalAspect;
      let pacingActive = false;

      if (!nextStop.pass && remLegDistM < 900) {
        const approachCap = Math.max(
          12,
          computeSafeTargetSpeedKmh(remLegDistM, SERVICE_DECEL_MPS2 * 0.85),
        );
        if (approachCap < targetSpeedKmh) {
          targetSpeedKmh = approachCap;
          limitReason = "停車減速";
        }
      }

      if (!authority.blockedByIncident && remSchedSec > 8 && train.delaySec <= 15 && paceDistM > 60) {
        const reqMps = paceDistM / Math.max(6, remSchedSec - 4);
        const pacingKmh = Math.max(28, Math.round(mpsToKmh(reqMps) * 1.12));
        if (pacingKmh < targetSpeedKmh) {
          targetSpeedKmh = pacingKmh;
          limitReason = "定時調整（余裕時分）";
          pacingActive = true;
        }
      }

      train.signalLimitKmh = authority.signalLimitKmh;
      train.targetSpeedKmh = targetSpeedKmh;
      train.limitReason = limitReason;
      train.pacingActive = pacingActive;

      const decel =
        authority.blockedByIncident || authority.activeSignalAspect === "R"
          ? EMERGENCY_DECEL_MPS2
          : SERVICE_DECEL_MPS2;
      if (train.speedKmh < train.targetSpeedKmh) {
        train.speedKmh = Math.min(
          train.targetSpeedKmh,
          train.speedKmh + mpsToKmh(SERVICE_ACCEL_MPS2 * step),
        );
      } else if (train.speedKmh > train.targetSpeedKmh) {
        train.speedKmh = Math.max(train.targetSpeedKmh, train.speedKmh - mpsToKmh(decel * step));
      }

      let moveLeftM = kmhToMps(train.speedKmh) * step;

      // 絶対 SPAD・交差衝突防止ハードクランプ: 赤信号（R）手前 6m / 交差支障手前を絶対に越えない
      if (authority.redSignalDistM !== undefined) {
        const maxSafeMove = Math.max(0, authority.redSignalDistM - 6);
        if (moveLeftM >= maxSafeMove) {
          moveLeftM = maxSafeMove;
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.limitReason = "停止現示(R) 機外停止";
          train.activeSignalAspect = "R";
        }
      }
      if (authority.crossingStopDistM !== undefined) {
        const maxXMove = Math.max(0, authority.crossingStopDistM - 4);
        if (moveLeftM >= maxXMove) {
          moveLeftM = maxXMove;
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.limitReason = "平面交差 支障停止";
          train.activeSignalAspect = "R";
        }
      }
      if (authority.obstacleStopDistM !== undefined) {
        const maxObsMove = Math.max(0, authority.obstacleStopDistM - 4);
        if (moveLeftM >= maxObsMove) {
          moveLeftM = maxObsMove;
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.limitReason = "前方在線・同番線占有（閉塞停止）";
          train.activeSignalAspect = "R";
        }
      }
      if (authority.unprotectedTurnoutStopDistM !== undefined) {
        const maxUTMove = Math.max(0, authority.unprotectedTurnoutStopDistM - 4);
        if (moveLeftM >= maxUTMove) {
          moveLeftM = maxUTMove;
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.limitReason = "分岐手前信号なし（進入不可）";
          train.activeSignalAspect = "R";
        }
      }

      const latchSignalsOnEdge = (
        e: TrackEdge,
        reversed: boolean,
        fromProg: number,
        toProg: number,
      ) => {
        const edgeSigs = signalsByEdge.get(e.id);
        if (!edgeSigs) return;
        const matchDir: "forward" | "backward" = reversed ? "backward" : "forward";
        for (const sig of edgeSigs) {
          if (sig.direction !== matchDir) continue;
          const sigProg = reversed ? e.lengthM - sig.t * e.lengthM : sig.t * e.lengthM;
          if (sigProg > fromProg && sigProg <= toProg + 0.5) {
            const asp = signalAspects[sig.id];
            if (asp && asp.aspect !== "R") {
              train.lastPassedSignalSpeedKmh = asp.speedLimitKmh;
              train.lastPassedSignalAspect = asp.aspect;
              train.passedSignalSinceStation = true;
            } else if (train.speedKmh > 0.1) {
              // 進行現示で進入した直後の1サブステップで信号が占有赤復帰した場合も通過済み防護フラグを維持する
              train.passedSignalSinceStation = true;
            }
          }
        }
      };

      let reachedStation = false;
      let passLegMissing = false;

      while (moveLeftM > 0.01) {
        const stepEndProg = leg[legStepIdx]?.stopAtProgressM ?? edge.lengthM;
        const curProg = train.edgeReversed
          ? edge.lengthM - train.distanceOnEdgeM
          : train.distanceOnEdgeM;
        const curRem = Math.max(0, stepEndProg - curProg);
        if (moveLeftM < curRem - 0.5) {
          train.distanceOnEdgeM = train.edgeReversed
            ? Math.max(0, train.distanceOnEdgeM - moveLeftM)
            : Math.min(edge.lengthM, train.distanceOnEdgeM + moveLeftM);
          const endProg = train.edgeReversed
            ? edge.lengthM - train.distanceOnEdgeM
            : train.distanceOnEdgeM;
          latchSignalsOnEdge(edge, train.edgeReversed, curProg, endProg);
          moveLeftM = 0;
          break;
        }

        latchSignalsOnEdge(edge, train.edgeReversed, curProg, stepEndProg);
        moveLeftM = Math.max(0, moveLeftM - curRem);
        if (legStepIdx < leg.length - 1) {
          train.traveledEdges = [
            { edgeId: edge.id, reversed: train.edgeReversed, lengthM: edge.lengthM },
            ...(train.traveledEdges ?? []),
          ].slice(0, 6);
          legStepIdx++;
          train.currentLegStepIndex = legStepIdx;
          const nextStep = leg[legStepIdx];
          const nextEdge = edgeById.get(nextStep.edgeId);
          if (!nextEdge) {
            reachedStation = true;
            break;
          }
          edge = nextEdge;
          train.edgeId = nextEdge.id;
          train.edgeReversed = nextStep.reversed;
          train.distanceOnEdgeM = nextStep.reversed ? nextEdge.lengthM : 0;
        } else {
          const targetStopIdx = train.currentStopIndex + 1;
          const targetStop = stops[targetStopIdx];
          const isIntermediatePass =
            targetStopIdx < stops.length - 1 && Boolean(targetStop?.pass) && !targetStop?.switchback;
          if (isIntermediatePass && targetStop) {
            // 通過駅は停止・座標スナップ・残り距離破棄を行わず、そのまま次区間の走行へシームレスに接続する
            train.traveledEdges = [
              { edgeId: edge.id, reversed: train.edgeReversed, lengthM: edge.lengthM },
              ...(train.traveledEdges ?? []),
            ].slice(0, 6);
            train.currentStopIndex = targetStopIdx;
            train.arrivedAtSec = state.timeSec;
            train.delaySec = Math.max(0, state.timeSec - targetStop.arrivalSec);
            const passNode = nodeById.get(targetStop.nodeId);
            if (passNode) {
              const lastTrail = train.actualTrail[train.actualTrail.length - 1];
              if (
                !lastTrail ||
                lastTrail.nodeId !== targetStop.nodeId ||
                state.timeSec - lastTrail.timeSec >= 10
              ) {
                train.actualTrail = [
                  ...train.actualTrail,
                  { timeSec: state.timeSec, km: passNode.km, nodeId: targetStop.nodeId },
                ];
              }
            }
            const nextLeg = train.legPaths?.[train.currentStopIndex] ?? [];
            const nextFirstStep = nextLeg[0];
            const nextEdge = nextFirstStep ? edgeById.get(nextFirstStep.edgeId) : undefined;
            if (!nextFirstStep || !nextEdge) {
              passLegMissing = true;
              moveLeftM = 0;
              break;
            }
            leg = nextLeg;
            legStepIdx = 0;
            train.currentLegStepIndex = 0;
            edge = nextEdge;
            train.edgeId = nextEdge.id;
            train.edgeReversed = nextFirstStep.reversed;
            train.distanceOnEdgeM = nextFirstStep.reversed ? nextEdge.lengthM : 0;
            continue;
          }

          const finalDist = train.edgeReversed
            ? Math.max(0, edge.lengthM - stepEndProg)
            : Math.min(edge.lengthM, stepEndProg);
          train.distanceOnEdgeM = finalDist;
          reachedStation = true;
          moveLeftM = 0;
          break;
        }
      }

      if (passLegMissing) {
        train.status = "returned";
        train.speedKmh = 0;
        train.edgeId = null;
        fleetTopologyChanged = true;
        continue;
      }

      const finalLut = getCachedArcLengthTable(edge);
      const updatedSample = sampleByDistance(finalLut, train.distanceOnEdgeM);
      train.edgeT = updatedSample.t;
      train.position = updatedSample.point;
      train.headingRad = Math.atan2(
        train.edgeReversed ? -updatedSample.tangent.y : updatedSample.tangent.y,
        train.edgeReversed ? -updatedSample.tangent.x : updatedSample.tangent.x,
      );

      const fromNode = nodeById.get(edge.fromNodeId);
      const toNode = nodeById.get(edge.toNodeId);
      if (fromNode && toNode) {
        const frac = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;
        train.km = Number((fromNode.km + (toNode.km - fromNode.km) * frac).toFixed(2));
      }

      if (reachedStation) {
        train.currentStopIndex = Math.min(train.currentStopIndex + 1, stops.length - 1);
        const arrivedStop = stops[train.currentStopIndex];
        const arrivedNode = nodeById.get(arrivedStop.nodeId);
        // 物理ホーム先端停車（stopAtProgressM 付き）の場合は先端座標をそのまま維持し、中央へ巻き戻さない
        const stoppedAtPlatformEnd = leg[legStepIdx]?.stopAtProgressM !== undefined;
        if (arrivedNode) {
          if (!stoppedAtPlatformEnd) {
            train.position = { ...arrivedNode.position };
          }
          train.km = arrivedNode.km;
        }
        train.arrivedAtSec = state.timeSec;
        train.delaySec = Math.max(0, state.timeSec - arrivedStop.arrivalSec);

        if (
          train.actualTrail.length === 0 ||
          state.timeSec - train.actualTrail[train.actualTrail.length - 1].timeSec >= 20
        ) {
          train.actualTrail = [
            ...train.actualTrail,
            { timeSec: state.timeSec, km: train.km, nodeId: arrivedStop.nodeId },
          ];
        }

        if (train.currentStopIndex >= stops.length - 1) {
          // 物理ホーム終着位置を記録（次列車への無ワープ折返し引継ぎ用）
          if (edge.edgeRole === "platform") {
            const arrProg = train.edgeReversed
              ? edge.lengthM - train.distanceOnEdgeM
              : train.distanceOnEdgeM;
            train.arrivedPlatformEdgeId = edge.id;
            train.arrivedPlatformReversed = train.edgeReversed;
            train.arrivedPlatformProgM = arrProg;
          }
          train.status = "returned";
          train.speedKmh = 0;
          train.edgeId = null;
          train.lastPassedSignalSpeedKmh = undefined;
          train.lastPassedSignalAspect = undefined;
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "info",
            `列車 ${train.number} が終点到着・入庫完了。`,
          );
        } else if (arrivedStop.pass) {
          train.traveledEdges = [
            { edgeId: edge.id, reversed: train.edgeReversed, lengthM: edge.lengthM },
            ...(train.traveledEdges ?? []),
          ].slice(0, 6);
          if (!enterLegStart(train, train.currentStopIndex, false)) {
            train.status = "returned";
          }
        } else {
          // 途中駅折返しなら到着した瞬間に前照灯・向きを反転し、最後尾＝ホーム端に据え置く
          let turnedBack = false;
          if (edge.edgeRole === "platform" || arrivedStop.switchback || arrivedNode?.kind === "stop_marker") {
            const arrProg = train.edgeReversed
              ? edge.lengthM - train.distanceOnEdgeM
              : train.distanceOnEdgeM;
            turnedBack = applyInPlacePlatformTurnback(
              train,
              edge,
              train.edgeReversed,
              arrProg,
              train.currentStopIndex,
            );
          }
          if (!turnedBack) {
            const nextLeg = train.legPaths?.[train.currentStopIndex];
            if (
              nextLeg &&
              nextLeg.length > 0 &&
              nextLeg[0].edgeId === train.edgeId &&
              nextLeg[0].reversed === train.edgeReversed
            ) {
              train.currentLegStepIndex = 0;
            }
          }
          train.status = "stopped";
          train.speedKmh = 0;
          if (!train.isDeadhead && arrivedNode?.kind === "station") {
            const gId = arrivedNode.stationGroupId ?? arrivedNode.id;
            const prevDepSec = state.lastStationDepartureSec?.[`${gId}:${train.direction}`];
            const hasSurge = state.incidents.some(
              (inc) => !inc.resolved && inc.type === "PASSENGER_SURGE" && inc.targetNodeId === arrivedStop.nodeId,
            );
            const dyn = computeDynamicBoardingDwellSec({
              timeSec: state.timeSec,
              direction: train.direction,
              isMajorStation: (arrivedNode.platformCount ?? 1) >= 2 || Boolean(arrivedNode.hasPassingSiding),
              prevDepartureSec: prevDepSec,
              hasSurgeIncident: hasSurge,
              jitterSeed: (train.trainId.length * 31 + train.currentStopIndex * 17 + Math.floor(state.timeSec / 60)) | 0,
            });
            train.requiredDwellSec = dyn.minDwellSec;
            train.dwellDelayReason = dyn.reason;
            const demand = getTimeOfDayDemandFactor(state.timeSec, train.direction, (arrivedNode.platformCount ?? 1) >= 2);
            const hwMult = dyn.headwayRatio > 1 ? Math.min(1.8, dyn.headwayRatio) : 1;
            const capFactor = Math.max(0.5, 4 / Math.max(1, train.cars));
            train.congestionPct = Math.max(15, Math.min(220, Math.round(demand * 68 * hwMult * capFactor)));
          } else {
            train.requiredDwellSec = 20;
            train.dwellDelayReason = "normal";
          }
          train.lastPassedSignalSpeedKmh = undefined;
          train.lastPassedSignalAspect = undefined;
          train.passedSignalSinceStation = false;
          train.dwellRemainingSec = Math.max(20, arrivedStop.departureSec - state.timeSec);
        }
      }
    }

    // サブステップ内の出庫・帰着遷移を即時反映し、1秒×N回と一括ステップで computeSignalAspects の参照状態を完全一致させる
    let substepFleetChanged = false;
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const wt = workingTrains[wi];
      const prevSt = substepPrevStatuses[wi];
      if (wt.status !== prevSt) {
        if (prevSt === "scheduled" || wt.status === "returned") {
          substepFleetChanged = true;
        }
        substepPrevStatuses[wi] = wt.status;
      }
    }
    if (substepFleetChanged) {
      state.parkedTrainsets = computeParkedTrainsets(graph, state.trains, state.timetable);
      fleetTopologyChanged = true;
    }

    // フェーズ2完了の軽量判定（サブステップ内では KPI/閉塞全体の再構築は行わない）
    if (state.incidents.length > 0 && !state.phase2Complete) {
      const allSettled = state.trains.every((t) => t.cancelled || t.status === "returned");
      if (allSettled) {
        state.phase2Complete = true;
        state.phase2Reason = "all_returned";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          "全列車の運行終了・車庫帰着により運行整理フェーズを完了しました。",
        );
      } else {
        const fastKpi = computeFastKpis(state);
        if (
          fastKpi.activeIncidentCount === 0 &&
          fastKpi.onTimeRate >= RECOVERY_ON_TIME_TARGET &&
          fastKpi.avgDelaySec <= RECOVERY_AVG_DELAY_MAX_SEC
        ) {
          state.recoveryHoldSec += step;
          if (state.recoveryHoldSec >= RECOVERY_HOLD_REQUIRED_SEC) {
            state.phase2Complete = true;
            state.phase2Reason = "recovered";
            state.logs = appendLog(
              state.logs,
              state.timeSec,
              "ok",
              "定時運行率85%以上・平均遅延90秒以内を維持し、定時復帰完了と判定しました。",
            );
          }
        } else {
          state.recoveryHoldSec = 0;
        }
      }
    }
  }

  // ループ終了後に1回だけ閉塞・留置・信号・KPI を集約更新
  activeForSignal.length = 0;
  for (let wi = 0; wi < workingTrains.length; wi++) {
    const wt = workingTrains[wi];
    const initSt = workingInitialStatuses[wi];
    if (
      wt.status !== initSt &&
      (initSt === "scheduled" || wt.status === "returned")
    ) {
      fleetTopologyChanged = true;
    }
    if (!wt.cancelled && wt.status !== "scheduled" && wt.status !== "returned" && wt.edgeId) {
      activeForSignal.push(wt);
    }
  }
  state.signalAspects = signalAspects;
  state.blocks = buildBlockOccupancies(graph.edges, state.trains, activeForSignal);
  if (fleetTopologyChanged) {
    state.parkedTrainsets = computeParkedTrainsets(graph, state.trains, state.timetable);
    state.depots = computeDepotsState(graph, state.parkedTrainsets);
  }
  state.kpi = computeFastKpis(state);

  return state;
}

const INCIDENT_TYPES: IncidentType[] = [
  "PASSENGER_SURGE",
  "VEHICLE_FAULT",
  "EMERGENCY_STOP",
  "SIGNAL_POINT_FAULT",
  "LINE_SUSPENSION",
];

/**
 * 5種類の支障事象をランダム（または種別指定）に発生させる。
 */
export function triggerRandomIncident(
  prev: SimulationState,
  graph: TrackGraph,
  forcedType?: IncidentType,
  seedOverride?: number,
): SimulationState {
  const state: SimulationState = {
    ...prev,
    incidents: [...prev.incidents],
    trains: prev.trains.map((t) => ({ ...t })),
    logs: prev.logs,
    incidentSeed: seedOverride !== undefined ? (seedOverride >>> 0) : prev.incidentSeed,
    rngState: seedOverride !== undefined ? (seedOverride >>> 0) : prev.rngState,
  };

  let pick: IncidentType;
  if (forcedType) {
    pick = forcedType;
  } else {
    const r = nextRand(state);
    state.rngState = r.nextState;
    pick = INCIDENT_TYPES[Math.floor(r.value * INCIDENT_TYPES.length)];
  }

  const stations = graph.nodes.filter((n) => n.kind === "station");
  const runningEdges = graph.edges.filter((e) => e.edgeRole !== "stabling" && e.edgeRole !== "depot_lead");
  const activeTrains = state.trains.filter(
    (t) => !t.cancelled && t.status !== "returned" && t.status !== "scheduled",
  );
  const candidateTrain =
    activeTrains[0] ?? state.trains.find((t) => !t.cancelled && t.status !== "returned");

  const rTarget = nextRand(state);
  state.rngState = rTarget.nextState;
  const targetStation =
    stations[Math.floor(rTarget.value * Math.max(1, stations.length))] ?? graph.nodes[0];
  const targetEdge =
    runningEdges[Math.floor(rTarget.value * Math.max(1, runningEdges.length))] ?? graph.edges[0];
  const targetCrossover = graph.crossovers[0];

  const id = `inc-${state.nextIncidentSeq++}`;
  let incident: Incident;

  switch (pick) {
    case "PASSENGER_SURGE":
      incident = {
        id,
        type: pick,
        title: `旅客集中（${targetStation?.name ?? "主要駅"}）`,
        description: `${targetStation?.name ?? "主要駅"}で乗降遅延が発生。最低停車時分を60秒へ延長中（約8分で緩和）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 480,
        resolved: false,
        targetNodeId: targetStation?.id,
      };
      break;
    case "VEHICLE_FAULT":
      incident = {
        id,
        type: pick,
        title: `車両故障（列車 ${candidateTrain?.number ?? "-"}）`,
        description: `列車 ${candidateTrain?.number ?? "-"} が車両故障で抑止中。約10分で応急復旧し運転再開可能（車両差替で即時復旧・全運休も可）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 600,
        resolved: false,
        targetTrainId: candidateTrain?.trainId,
      };
      if (candidateTrain) {
        candidateTrain.faulted = true;
        candidateTrain.status = "faulted";
        candidateTrain.speedKmh = 0;
      }
      break;
    case "EMERGENCY_STOP": {
      const confirmWaitSec = 180;
      incident = {
        id,
        type: pick,
        title: "非常停止ボタン（防護無線）",
        description:
          "防護無線発報により区間一斉停止中。現場の安全確認（約3分間）が完了すると「安全確認・抑止解除」で運行再開できます。",
        startedAtSec: state.timeSec,
        confirmAvailableAtSec: state.timeSec + confirmWaitSec,
        estimatedClearAtSec: state.timeSec + 86400,
        resolved: false,
        requiresManualConfirm: true,
      };
      break;
    }
    case "SIGNAL_POINT_FAULT":
      incident = {
        id,
        type: pick,
        title: `信号・ポイント不転換（${targetEdge?.id ?? "本線"}）`,
        description: `区間 ${targetEdge?.id ?? "本線"} で進路鎖錠故障。手信号代用・徐行 25km/h 規制（約12分で復旧見込）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 720,
        resolved: false,
        targetEdgeId: targetEdge?.id,
        targetCrossoverId: targetCrossover?.id,
        slowLimitKmh: 25,
      };
      break;
    case "LINE_SUSPENSION": {
      const mainlinePool = graph.edges.filter(
        (e) => e.edgeRole === "mainline" || e.edgeRole === "crossover",
      );
      const zoneEdge =
        mainlinePool.length > 0
          ? mainlinePool[Math.floor(rTarget.value * mainlinePool.length)]
          : targetEdge;
      const evalBez = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        return {
          x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
          y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
        };
      };
      const center = zoneEdge ? evalBez(zoneEdge, 0.5) : { x: 21000, y: 13125 };
      const rRad = nextRand(state);
      state.rngState = rRad.nextState;
      const radiusM = 2800 + Math.round(rRad.value * 1400);
      const rDur = nextRand(state);
      state.rngState = rDur.nextState;
      const durationHours = 12 + Math.floor(rDur.value * 13); // 12〜24時間（半日〜1日）

      const affectedSet = new Set<string>();
      for (const e of graph.edges) {
        const samples = [e.p0, evalBez(e, 0.25), evalBez(e, 0.5), evalBez(e, 0.75), e.p3];
        if (samples.some((pt) => Math.hypot(pt.x - center.x, pt.y - center.y) <= radiusM)) {
          affectedSet.add(e.id);
        }
      }
      if (zoneEdge) affectedSet.add(zoneEdge.id);
      const affectedEdgeIds = Array.from(affectedSet);

      incident = {
        id,
        type: pick,
        title: `強風規制・線区不通（半径${(radiusM / 1000).toFixed(1)}km・${affectedEdgeIds.length}線）`,
        description: `強風のため指定範囲内の全${affectedEdgeIds.length}線路が通行止め。天候回復まで約${durationHours}時間（半日〜1日）運行再開不可のため、手前駅での山切り（途中折返し）または運休で整理してください。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + durationHours * 3600,
        resolved: false,
        targetEdgeId: zoneEdge?.id,
        affectedEdgeIds,
        affectedZone: { center, radiusM, label: "強風規制エリア" },
        slowLimitKmh: 0,
      };
      break;
    }
  }

  state.incidents.push(incident);
  state.phase2Complete = false;
  state.phase2Reason = null;
  state.recoveryHoldSec = 0;
  state.logs = appendLog(state.logs, state.timeSec, "warn", `支障発生: ${incident.title}`);
  state.kpi = computeFastKpis(state);
  return state;
}

/**
 * 運行整理コマンドを純粋関数で適用する。
 */
export function applyDispatchAction(
  prev: SimulationState,
  graph: TrackGraph,
  action: DispatchAction,
): SimulationState {
  const state: SimulationState = {
    ...prev,
    lastStationDepartureSec: { ...(prev.lastStationDepartureSec ?? {}) },
    trains: prev.trains.map((t) => ({
      ...t,
      effectiveStops: t.effectiveStops.map((s) => ({ ...s })),
    })),
    incidents: prev.incidents.map((i) => ({ ...i })),
    logs: prev.logs,
  };

  switch (action.type) {
    case "HOLD_TRAIN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr && !tr.cancelled && tr.status !== "returned") {
        tr.heldByUser = true;
        tr.status = "held";
        tr.speedKmh = 0;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number} を抑止しました${action.reason ? `（${action.reason}）` : ""}。`,
        );
      }
      break;
    }

    case "RELEASE_HOLD": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr && !tr.cancelled && tr.status !== "returned") {
        tr.heldByUser = false;
        tr.autoOvertakeBypassUntilSec = state.timeSec + 600;
        if (!tr.faulted && tr.status === "held") {
          tr.status = tr.edgeId ? "running" : "scheduled";
        }
        state.logs = appendLog(state.logs, state.timeSec, "ok", `列車 ${tr.number} の抑止を解除。`);
      }
      break;
    }

    case "CHANGE_PASSING_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = getNodeById(graph, action.stationNodeId);
      if (tr && st && st.hasPassingSiding) {
        const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
        tr.effectiveStops = tr.effectiveStops.map((s) => {
          const sn = getNodeById(graph, s.nodeId);
          const sg = sn?.stationGroupId ?? sn?.depotGroupId ?? s.nodeId;
          if (sg === targetGroupId) {
            return {
              ...s,
              pass: false,
              overtakeWait: true,
              departureSec: Math.max(s.departureSec, s.arrivalSec + 120),
            };
          }
          return { ...s, overtakeWait: false };
        });
        tr.legPaths = resolveTrainLegPaths(graph, tr.effectiveStops);
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `列車 ${tr.number} の待避駅を「${st.name}」へ変更。`,
        );
      }
      break;
    }

    case "REORDER_TRAINS": {
      const lead = state.trains.find((t) => t.trainId === action.leadTrainId);
      const yieldTr = state.trains.find((t) => t.trainId === action.yieldTrainId);
      if (lead && yieldTr) {
        lead.heldByUser = false;
        lead.autoOvertakeBypassUntilSec = state.timeSec + 600;
        if (lead.status === "held" && !lead.faulted) lead.status = "running";
        yieldTr.heldByUser = true;
        yieldTr.status = "held";
        yieldTr.speedKmh = 0;
        const stName = getNodeById(graph, action.stationNodeId)?.name ?? "指定駅";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `${stName}で運行順序変更: ${lead.number} を先発、${yieldTr.number} を後発待避。`,
        );
      }
      break;
    }

    case "SHORT_TURN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = getNodeById(graph, action.turnbackNodeId);
      if (tr && st) {
        const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
        const idx = tr.effectiveStops.findIndex((s) => {
          const sn = getNodeById(graph, s.nodeId);
          return (sn?.stationGroupId ?? sn?.depotGroupId ?? s.nodeId) === targetGroupId;
        });
        if (idx >= 1) {
          tr.effectiveStops = tr.effectiveStops.slice(0, idx + 1).map((s, i, arr) => ({
            ...s,
            pass: i === arr.length - 1 ? false : s.pass,
            turnback: i === arr.length - 1,
          }));
          tr.shortTurnNodeId = tr.effectiveStops[idx].nodeId;
          tr.legPaths = resolveTrainLegPaths(graph, tr.effectiveStops);
          tr.delaySec = Math.max(0, tr.delaySec - 60);
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "info",
            `列車 ${tr.number} を「${st.name}」で山切り（途中折返し）に設定。`,
          );
        }
      }
      break;
    }

    case "CANCEL_TRAIN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr) {
        tr.cancelled = true;
        tr.status = "cancelled";
        tr.speedKmh = 0;
        tr.edgeId = null;
        tr.faulted = false;
        for (const inc of state.incidents) {
          if (inc.targetTrainId === tr.trainId && !inc.resolved) {
            inc.resolved = true;
          }
        }
        state.logs = appendLog(state.logs, state.timeSec, "warn", `列車 ${tr.number} を運休・入庫手配。`);
      }
      break;
    }

    case "SWAP_VEHICLE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr) {
        tr.faulted = false;
        tr.heldByUser = false;
        if (tr.status === "faulted" || tr.status === "held") {
          tr.status = tr.edgeId ? "running" : "scheduled";
        }
        for (const inc of state.incidents) {
          if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId === tr.trainId && !inc.resolved) {
            inc.resolved = true;
          }
        }
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `列車 ${tr.number} へ予備編成を差し替え（回送手配済）し運転再開可能にしました。`,
        );
      }
      break;
    }

    case "CONFIRM_SAFETY_CLEAR": {
      let clearedCount = 0;
      let waitingRemainSec = 0;
      for (const inc of state.incidents) {
        if (!inc.resolved && inc.type === "EMERGENCY_STOP") {
          if (!action.incidentId || inc.id === action.incidentId) {
            if (inc.confirmAvailableAtSec !== undefined && state.timeSec < inc.confirmAvailableAtSec) {
              waitingRemainSec = Math.max(
                waitingRemainSec,
                Math.ceil(inc.confirmAvailableAtSec - state.timeSec),
              );
              continue;
            }
            inc.resolved = true;
            clearedCount++;
          }
        }
      }
      if (clearedCount > 0) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `安全確認を完了し、防護無線・非常停止抑止を解除しました（${clearedCount}件）。`,
        );
      } else if (waitingRemainSec > 0) {
        const m = Math.floor(waitingRemainSec / 60);
        const s = waitingRemainSec % 60;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `残り ${m}分${s}秒 の現場安全確認が完了するまで運行を再開できません。`,
        );
      }
      break;
    }

    case "EXTRA_STOP": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (tr && st && st.pass) {
        st.pass = false;
        st.departureSec = Math.max(st.arrivalSec + (action.dwellSec ?? 35), st.departureSec);
        tr.legPaths = resolveTrainLegPaths(graph, tr.effectiveStops);
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "info", `臨時停車指令: ${tr.number} を「${nm}」に停車。`);
      }
      break;
    }

    case "SKIP_STOP": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (
        tr &&
        st &&
        !st.pass &&
        !st.switchback &&
        action.stopIndex > 0 &&
        action.stopIndex < tr.effectiveStops.length - 1
      ) {
        st.pass = true;
        st.departureSec = st.arrivalSec;
        tr.legPaths = resolveTrainLegPaths(graph, tr.effectiveStops);
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "info", `臨時通過指令: ${tr.number} が「${nm}」を通過。`);
      }
      break;
    }

    case "DELAY_DEPARTURE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (tr && st && action.delaySec > 0) {
        const d = Math.min(3600, Math.round(action.delaySec));
        st.departureSec += d;
        for (let i = action.stopIndex + 1; i < tr.effectiveStops.length; i++) {
          tr.effectiveStops[i].arrivalSec += d;
          tr.effectiveStops[i].departureSec += d;
        }
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `延発指令: ${tr.number} 「${nm}」発を +${Math.round(d / 60)}分 繰下げ。`);
      }
      break;
    }

    case "CHANGE_PLATFORM_LIVE": {
      const check = canChangePlatformLive(state, graph, action.trainId, action.stopIndex, action.platform);
      if (!check.ok) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", `番線変更不可: ${check.reason ?? "条件未達"}`);
        break;
      }
      const tr = state.trains.find((t) => t.trainId === action.trainId)!;
      const curStop = tr.effectiveStops[action.stopIndex];
      const curNode = getNodeById(graph, curStop.nodeId);
      const gId = curNode?.stationGroupId ?? curNode?.depotGroupId ?? curStop.nodeId;
      const targetNode = graph.nodes.find(
        (n) => (n.stationGroupId === gId || n.depotGroupId === gId) && (n.platformNumber === action.platform || n.stablingSlot === action.platform),
      );
      if (targetNode) {
        curStop.nodeId = targetNode.id;
        curStop.platform = action.platform;
        tr.legPaths = resolveTrainLegPaths(graph, tr.effectiveStops);
        state.logs = appendLog(state.logs, state.timeSec, "info", `番線変更: ${tr.number} を ${targetNode.name} ${action.platform}番線 へ変更。`);
      }
      break;
    }
  }

  state.blocks = buildBlockOccupancies(graph.edges, state.trains);
  state.parkedTrainsets = computeParkedTrainsets(graph, state.trains, state.timetable);
  state.depots = computeDepotsState(graph, state.parkedTrainsets);
  state.signalAspects = computeSignalAspects(graph, state.trains, state.incidents, state.parkedTrainsets);
  state.kpi = computeFastKpis(state);

  if (state.incidents.length > 0 && !state.phase2Complete) {
    const allSettled = state.trains.every((t) => t.cancelled || t.status === "returned");
    if (allSettled) {
      state.phase2Complete = true;
      state.phase2Reason = "all_returned";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "ok",
        "全列車の運行終了・車庫帰着により運行整理フェーズを完了しました。",
      );
    }
  }

  return state;
}

/**
 * 運行中の駅前番線変更が可能か判定し、不可の場合は理由を返す。
 */
export function canChangePlatformLive(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
  stopIndex: number,
  platform: number,
): { ok: boolean; reason?: string } {
  const tr = sim.trains.find((t) => t.trainId === trainId);
  if (!tr) return { ok: false, reason: "対象列車が存在しません。" };
  if (tr.cancelled || tr.status === "returned") return { ok: false, reason: "終了・運休済みの列車です。" };
  const stop = tr.effectiveStops[stopIndex];
  if (!stop) return { ok: false, reason: "指定の停車駅が存在しません。" };
  if (stopIndex < tr.currentStopIndex) return { ok: false, reason: "すでに通過・発車済みの駅です。" };
  if (stopIndex === tr.currentStopIndex && tr.status === "stopped") {
    return { ok: false, reason: "すでにホームへ入線・停車中です。" };
  }
  const curNode = getNodeById(graph, stop.nodeId);
  const gId = curNode?.stationGroupId ?? curNode?.depotGroupId ?? stop.nodeId;
  const targetNode = graph.nodes.find(
    (n) => (n.stationGroupId === gId || n.depotGroupId === gId) && (n.platformNumber === platform || n.stablingSlot === platform),
  );
  if (!targetNode) return { ok: false, reason: `${platform}番線が存在しません。` };
  if (stopIndex > 0) {
    const prevNodeId = tr.effectiveStops[stopIndex - 1].nodeId;
    const p = computeRoutePathWithWaypoints(graph, prevNodeId, targetNode.id, []);
    if (!p || p.length === 0) return { ok: false, reason: `直前駅から ${platform}番線 への開通経路がありません。` };
  }
  return { ok: true };
}

/**
 * 任意時刻までシミュレーションをチャンク進行させる（時刻ジャンプ用）。
 */
export function fastForwardSimulationTo(
  state: SimulationState,
  graph: TrackGraph,
  targetTimeSec: number,
): SimulationState {
  let cur = state;
  while (cur.timeSec < targetTimeSec - 0.5) {
    const step = Math.min(300, targetTimeSec - cur.timeSec);
    cur = stepSimulation(cur, graph, step);
  }
  return cur;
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
