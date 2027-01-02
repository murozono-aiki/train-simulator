import { getCachedArcLengthTable, sampleByDistance } from "./bezier";
import {
  computeDynamicBoardingDwellSec,
  getTimeOfDayDemandFactor,
  TIMETABLE_MIN_SEC,
} from "./scheduleModel";
import {
  buildBlockOccupancies,
  buildControlEvalContext,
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
  getNodeById,
  getNodeGroupId,
} from "./topology";
import type {
  DemandMap,
  SimulationState,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrainRuntimeState,
  TrainStop,
} from "./types";
import {
  appendLog,
  computeDepotsState,
  computeFastKpis,
  computeParkedTrainsets,
  DEPOT_BUMPER_MARGIN_M,
  getSimGraphIndex,
  MANUAL_REVERSE_SPEED_LIMIT_KMH,
  MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH,
  MANUAL_SUSPENDED_EVAC_SPEED_LIMIT_KMH,
  RECOVERY_AVG_DELAY_MAX_SEC,
  RECOVERY_HOLD_REQUIRED_SEC,
  RECOVERY_ON_TIME_TARGET,
} from "./simHelpers";
import {
  getTrainEffectiveManualMode,
  revertTrainManualModeToAuto,
} from "./simManual";
import {
  chooseManualNextEdge,
  computePlatformStopProgressM,
  getEdgeEntryNodeId,
  getEdgeExitNodeId,
  isPhysicallyConnectedTransition,
  resolveTrainLegPaths,
  type LegStep,
} from "./simRouting";
import { resolveManualTrainStationOrDepotNode } from "./simParkedOps";

// 公開 API の再エクスポート（呼び出し元の互換性を維持）
export { computeOperationReport, computeParkedTrainsets, type OperationReport } from "./simHelpers";
export {
  getParkedConsistDetails,
  resolveManualTrainStationOrDepotNode,
  type ParkedConsistDetail,
} from "./simParkedOps";
export {
  computeTrainManualHazardOverlay,
  formatManualScopeLabel,
  getTrainEffectiveManualMode,
} from "./simManual";
export {
  getSwitchBranchOptions,
  getTurnbackDestinationCandidates,
  getTurnbackTakeoverCandidates,
  isPhysicallyConnectedTransition,
} from "./simRouting";
export {
  formatManualSwitchTargetLabel,
  getTrainTurnbackStopCandidates,
  getUpcomingSignalsForTrain,
  getUpcomingSwitchesForTrain,
  type TrainTurnbackStopCandidate,
  type UpcomingSwitchBranchOption,
  type UpcomingSwitchInfo,
} from "./simSwitchAdvisor";
export {
  applyDispatchAction,
  canChangePlatformLive,
  triggerRandomIncident,
} from "./simDispatch";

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

  let signalAspects =
    state.signalAspects ??
    computeSignalAspects(graph, state.trains, state.incidents, state.parkedTrainsets, undefined, state.manualSignalOverrides);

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

    // 3) 通常遷移 / 折返し発車（物理連続性チェックによりワープを完全禁止）
    if (!isFreshDeparture && train.edgeId) {
      const curEdge = edgeById.get(train.edgeId);
      if (curEdge) {
        const sameEdgeSameDir = curEdge.id === edge.id && train.edgeReversed === firstStep.reversed;
        const connected = isPhysicallyConnectedTransition(
          curEdge,
          train.edgeReversed,
          edge,
          firstStep.reversed,
        );
        if (!sameEdgeSameDir && !connected) {
          const curProg = train.edgeReversed
            ? curEdge.lengthM - train.distanceOnEdgeM
            : train.distanceOnEdgeM;
          if (applyInPlacePlatformTurnback(train, curEdge, train.edgeReversed, curProg, legIdx)) {
            return true;
          }
          train.limitReason = "経路不連続（ワープ防止抑止）";
          return false;
        }
      }
    }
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

  // 駅グループごとの発車予定列車インデックス（遅延・支障時の追抜き待ち照合を O(T×S) → O(駅候補数) へ削減）
  let overtakeIndexByGroup: Map<
    string,
    Array<{ trainId: string; stopIdx: number; departureSec: number }>
  > | null = null;
  const getOvertakeCandidatesAtGroup = (gId: string) => {
    if (!overtakeIndexByGroup) {
      overtakeIndexByGroup = new Map();
      for (let i = 0; i < state.trains.length; i++) {
        const x = trainById.get(state.trains[i].trainId) ?? state.trains[i];
        if (x.cancelled || x.status === "returned") continue;
        const xs = x.effectiveStops;
        for (let sxIdx = 0; sxIdx < xs.length - 1; sxIdx++) {
          const sx = xs[sxIdx];
          const sg = groupIdOfNode(sx.nodeId);
          const list = overtakeIndexByGroup.get(sg);
          const entry = { trainId: x.trainId, stopIdx: sxIdx, departureSec: sx.departureSec };
          if (list) list.push(entry);
          else overtakeIndexByGroup.set(sg, [entry]);
        }
      }
    }
    return overtakeIndexByGroup.get(gId);
  };

  /**
   * この列車より先に同じ駅を発車・通過する予定で、同一の合流線路へ向かう未通過列車を返す。
   */
  const findPendingScheduledOvertaker = (train: TrainRuntimeState, stop: TrainStop): TrainRuntimeState | null => {
    const myKeys = nonPlatformEdgeKeysOfLeg(train, train.currentStopIndex);
    if (!myKeys) return null;
    const gId = groupIdOfNode(stop.nodeId);
    const cands = getOvertakeCandidatesAtGroup(gId);
    if (!cands || cands.length === 0) return null;
    for (let ci = 0; ci < cands.length; ci++) {
      const c = cands[ci];
      if (c.trainId === train.trainId) continue;
      if (!(c.departureSec >= stop.arrivalSec && c.departureSec < stop.departureSec)) continue;
      const x = trainById.get(c.trainId);
      if (!x || x.cancelled || x.status === "returned") continue;
      if (x.heldByUser || x.faulted || x.status === "held" || x.status === "faulted") continue;
      if (x.trainsetId && x.trainsetId === train.trainsetId) continue;
      const passed =
        x.currentStopIndex > c.stopIdx || (x.currentStopIndex === c.stopIdx && x.status === "running");
      if (passed) continue;
      const xLeg = x.legPaths?.[c.stopIdx];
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
    return null;
  };

  let signalDirty = true;
  let remaining = Math.min(dtSec, 600);
  while (remaining > 1e-6) {
    const step = Math.min(remaining, 1.0);
    remaining -= step;
    const prevTimeSec = state.timeSec;
    state.timeSec += step;
    let incidentChangedInSubstep = false;
    let hasActiveIncident = false;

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
      if (!inc.requiresManualConfirm && state.timeSec >= inc.estimatedClearAtSec) {
        inc.resolved = true;
        incidentChangedInSubstep = true;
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
        continue;
      }
      hasActiveIncident = true;
    }

    // 毎サブステップ（1秒）で最新の信号現示と空間索引を更新（完全停止中で変化ゼロ時は前回信号を再利用）
    activeForSignal.length = 0;
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const wt = workingTrains[wi];
      if (!wt.cancelled && wt.status !== "scheduled" && wt.status !== "returned" && wt.edgeId) {
        activeForSignal.push(wt);
      }
    }
    if (signalDirty || incidentChangedInSubstep) {
      signalAspects = computeSignalAspects(
        graph,
        state.trains,
        state.incidents,
        state.parkedTrainsets,
        activeForSignal,
        state.manualSignalOverrides,
      );
      signalDirty = false;
    }
    const controlEvalCtx = buildControlEvalContext(
      graph,
      activeForSignal,
      state.incidents,
      state.parkedTrainsets,
    );
    let anyTrainChangedPosition = false;

    const emgActive =
      controlEvalCtx.emergencyGlobal ||
      state.incidents.some((inc) => !inc.resolved && inc.type === "EMERGENCY_STOP");

    // 2) 各列車の状態更新（稼働中＋対象時間内に発車する可能性のある列車のみ走査）
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const train = workingTrains[wi];
      if (train.cancelled || train.status === "returned") continue;

      // 時限手動オーバーライドの自動復帰チェック
      if (
        train.manualOverrideUntilSec !== undefined &&
        state.timeSec >= train.manualOverrideUntilSec &&
        getTrainEffectiveManualMode(train) !== "auto"
      ) {
        revertTrainManualModeToAuto(train, graph, state, "時限満了", true);
      }

      const stops = train.effectiveStops;
      if (!train.manualMode && stops.length < 2) {
        train.status = "returned";
        continue;
      }

      // 始発待機（早発防止 + 指令抑止厳守 + 前列車到着待ち + 同一編成二重出庫/ワープ絶対禁止）
      if (train.status === "scheduled") {
        const firstStop = stops[0];
        if (train.heldByUser || train.faulted || train.awaitingTrainset) {
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          if (train.awaitingTrainset) {
            train.limitReason = "充当編成振替済（手配待ち）";
          } else if (!train.limitReason || train.limitReason === "発車待機") {
            train.limitReason = train.faulted ? "車両故障抑止" : "指令抑止中";
          }
          if (state.timeSec > firstStop.departureSec) {
            train.delaySec = Math.max(train.delaySec, state.timeSec - firstStop.departureSec);
          }
          continue;
        }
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
          // 物理編成保存則: 同じ trainsetId を別列車が現在稼働中なら絶対に出庫（複製/ワープ）させない
          if (train.trainsetId) {
            const setInUse = state.trains.some(
              (o) =>
                o.trainId !== train.trainId &&
                o.trainsetId === train.trainsetId &&
                !o.cancelled &&
                o.status !== "scheduled" &&
                o.status !== "returned",
            );
            if (setInUse) {
              train.limitReason = "編成運用中（ワープ防止待機）";
              train.delaySec = Math.max(train.delaySec, state.timeSec - firstStop.departureSec);
              continue;
            }
          }
          if (enterLegStart(train, 0, true)) {
            train.status = "running";
            train.currentStopIndex = 0;
            train.lastPassedSignalSpeedKmh = undefined;
            train.lastPassedSignalAspect = undefined;
            train.delaySec = Math.max(0, state.timeSec - firstStop.departureSec);
            const node = nodeById.get(firstStop.nodeId);
            train.actualTrail = [
              ...train.actualTrail,
              { timeSec: state.timeSec, km: node?.km ?? train.km, nodeId: firstStop.nodeId },
            ];
            signalDirty = true;
            // 同サブステップ内の後続列車から即座に在線・番線占有を可視化（1秒ギャップ防止）
            if (train.edgeId) {
              const list = controlEvalCtx.activeTrainsByEdge.get(train.edgeId);
              if (list) list.push(train);
              else controlEvalCtx.activeTrainsByEdge.set(train.edgeId, [train]);
              const eNow = edgeById.get(train.edgeId);
              if (eNow?.edgeRole === "platform" && eNow.stationGroupId && eNow.platformNumber !== undefined) {
                const pk = `${eNow.stationGroupId}:${eNow.platformNumber}`;
                const owners = controlEvalCtx.occupiedPlatformOwners.get(pk);
                if (owners) owners.push(`T:${train.trainId}`);
                else controlEvalCtx.occupiedPlatformOwners.set(pk, [`T:${train.trainId}`]);
              }
            }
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

      // 手動特殊運転モード（退行運転・無閉塞運転・手動進路制御・駅客扱い・自動ホーム停車）
      if (train.manualMode && train.edgeId) {
        let mEdge = edgeById.get(train.edgeId);
        if (!mEdge) continue;
        train.pacingActive = false;

        // 客扱い中（ドア開）の安全インターロックと自動閉扉
        if (train.manualDoorState === "open") {
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.manualCommand = "stop";
          train.status = "stopped";
          const closeAt = train.manualDoorCloseAtSec ?? state.timeSec;
          train.dwellRemainingSec = Math.max(0, closeAt - state.timeSec);
          if (state.timeSec >= closeAt) {
            train.manualDoorState = "closed";
            train.manualDoorCloseAtSec = undefined;
            train.dwellRemainingSec = 0;
            const locNm = train.manualArrivedNodeId
              ? formatNodeDisplayName(graph, train.manualArrivedNodeId)
              : "駅ホーム";
            train.limitReason = `客扱い完了（${locNm}・手動発車可）`;
            state.logs = appendLog(
              state.logs,
              state.timeSec,
              "ok",
              `[自動] 手動列車 ${train.number} の客扱い（${locNm}）が完了しました（ドア閉・発車可）。`,
            );
          } else {
            const locNm = train.manualArrivedNodeId
              ? formatNodeDisplayName(graph, train.manualArrivedNodeId)
              : "駅ホーム";
            train.limitReason = `客扱い中（${locNm}・残${Math.ceil(train.dwellRemainingSec)}秒）`;
          }
          continue;
        }

        const wantProceed = train.manualCommand === "proceed" && !emgActive;
        if (!wantProceed) {
          train.speedKmh = Math.max(0, train.speedKmh - mpsToKmh(SERVICE_DECEL_MPS2 * step));
          train.targetSpeedKmh = 0;
          train.status = train.speedKmh <= 0.1 ? "stopped" : "running";
          if (train.speedKmh <= 0.5) {
            const loc = resolveManualTrainStationOrDepotNode(graph, train);
            if (loc) {
              train.manualArrivedNodeId = loc.node.id;
              if (loc.isStationPlatform) {
                train.arrivedPlatformEdgeId = loc.edge.id;
                train.arrivedPlatformReversed = train.edgeReversed;
                train.arrivedPlatformProgM = train.edgeReversed
                  ? loc.edge.lengthM - train.distanceOnEdgeM
                  : train.distanceOnEdgeM;
              }
            }
          }
          train.limitReason = emgActive
            ? "防護無線抑止（手動）"
            : train.manualReverse
              ? "退行停止中（手動発車待ち）"
              : train.manualArrivedNodeId
                ? `手動停車中（${formatNodeDisplayName(graph, train.manualArrivedNodeId)}・客扱い/運用割当可）`
                : "手動停止中";
          continue;
        }

        const mLut = getCachedArcLengthTable(mEdge);
        const mSample = sampleByDistance(mLut, train.distanceOnEdgeM);
        const curProg = train.edgeReversed
          ? mEdge.lengthM - train.distanceOnEdgeM
          : train.distanceOnEdgeM;

        // 不通区間内からの退行退避は 15km/h 許可、通常の退行/信号無視は自動 25km/h 制限
        const onSuspendedEdge = controlEvalCtx.suspendedEdgeIds.has(mEdge.id);
        let manualCapKmh = mEdge.maxSpeedKmh;
        let manualReason = "手動運転";
        if (onSuspendedEdge && !train.manualReverse) {
          manualCapKmh = 0;
          manualReason = "不通区間進入不可";
        } else if (onSuspendedEdge && train.manualReverse) {
          manualCapKmh = Math.min(manualCapKmh, MANUAL_SUSPENDED_EVAC_SPEED_LIMIT_KMH);
          manualReason = `不通区間退避（退行 ${MANUAL_SUSPENDED_EVAC_SPEED_LIMIT_KMH}k）`;
        } else if (train.manualReverse) {
          manualCapKmh = Math.min(manualCapKmh, MANUAL_REVERSE_SPEED_LIMIT_KMH);
          manualReason = `退行運転 自動制限(${MANUAL_REVERSE_SPEED_LIMIT_KMH}k)`;
        } else if (train.manualSignalOverride) {
          manualCapKmh = Math.min(manualCapKmh, MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH);
          manualReason = `無閉塞・信号無視 自動制限(${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}k)`;
        } else {
          manualCapKmh = Math.min(manualCapKmh, 45);
          manualReason = "手動運転(45k)";
        }

        const curveEff = computeEffectiveSpeedLimitKmh({
          edge: mEdge,
          radiusM: mSample.radiusM,
          signalAspectKmh: manualCapKmh,
        });
        let targetKmh = Math.min(manualCapKmh, curveEff.limitKmh);
        let mLimitReason = manualCapKmh <= curveEff.limitKmh ? manualReason : curveEff.reason;

        // 物理衝突防止（同一エッジ前方の他列車手前で必ず停止・高速空間索引を使用）
        let nearestSameEdgeM = Number.POSITIVE_INFINITY;
        const sameEdgeManualList = controlEvalCtx.activeTrainsByEdge.get(mEdge.id) ?? [];
        for (let oi = 0; oi < sameEdgeManualList.length; oi++) {
          const other = sameEdgeManualList[oi];
          if (other.trainId === train.trainId) continue;
          const delta = !train.edgeReversed
            ? other.distanceOnEdgeM - train.distanceOnEdgeM
            : train.distanceOnEdgeM - other.distanceOnEdgeM;
          if (delta > 0) {
            const otherLen = other.edgeReversed === train.edgeReversed ? computeTrainLengthM(other.cars) : 0;
            nearestSameEdgeM = Math.min(nearestSameEdgeM, Math.max(0, delta - otherLen));
          }
        }
        let hardStopDistM: number | undefined;
        if (nearestSameEdgeM < 300) {
          hardStopDistM = Math.max(0, nearestSameEdgeM - 15);
          const obsCap = hardStopDistM <= 6 ? 0 : computeSafeTargetSpeedKmh(hardStopDistM, SERVICE_DECEL_MPS2);
          if (obsCap < targetKmh) {
            targetKmh = obsCap;
            mLimitReason = "前方在線停止（手動保護）";
          }
        }

        // 信号無視 OFF 時は現在エッジ前方の赤信号(R)を遵守
        if (!train.manualSignalOverride) {
          const matchDir: "forward" | "backward" = train.edgeReversed ? "backward" : "forward";
          const eSigs = signalsByEdge.get(mEdge.id) ?? [];
          for (const sig of eSigs) {
            if (sig.direction !== matchDir) continue;
            const sProg = train.edgeReversed ? mEdge.lengthM - sig.t * mEdge.lengthM : sig.t * mEdge.lengthM;
            if (sProg <= curProg + 1.5) continue;
            const asp = signalAspects[sig.id];
            if (asp && asp.aspect === "R") {
              const d = Math.max(0, sProg - curProg - 6);
              if (hardStopDistM === undefined || d < hardStopDistM) hardStopDistM = d;
              const sCap = d <= 6 ? 0 : computeSafeTargetSpeedKmh(d, SERVICE_DECEL_MPS2);
              if (sCap < targetKmh) {
                targetKmh = sCap;
                mLimitReason = "停止現示(R) 手動停止（信号無視OFF）";
                train.activeSignalAspect = "R";
              }
              break;
            }
          }
        }

        // 退行運転または「次駅ホーム自動停車」ON時に駅ホーム（進行側半エッジ）へ進入したら停止目標へ自動減速・停車
        let dockingPlatformNodeId: string | null = null;
        let dockingStopProgM: number | undefined;
        const allowManualPlatformDock = Boolean(train.manualReverse || train.manualAutoDockNextStation);
        if (allowManualPlatformDock && mEdge.edgeRole === "platform") {
          const entryNode = nodeById.get(getEdgeEntryNodeId(mEdge, train.edgeReversed));
          if (entryNode?.kind === "station" && entryNode.id !== train.manualArrivedNodeId) {
            const stopP = computePlatformStopProgressM(graph, mEdge, train.edgeReversed);
            if (curProg <= stopP + 6) {
              dockingPlatformNodeId = entryNode.id;
              dockingStopProgM = stopP;
              const remDock = Math.max(0, stopP - curProg);
              const dockCap = remDock <= 3 ? 0 : computeSafeTargetSpeedKmh(remDock, SERVICE_DECEL_MPS2 * 0.9);
              if (dockCap < targetKmh) {
                targetKmh = dockCap;
                mLimitReason = train.manualReverse
                  ? `退行帰着減速（${entryNode.name}）`
                  : `ホーム停車減速（${entryNode.name}）`;
              }
            }
          }
        }

        train.signalLimitKmh = manualCapKmh;
        train.targetSpeedKmh = targetKmh;
        train.limitReason = mLimitReason;
        if (train.speedKmh < targetKmh) {
          train.speedKmh = Math.min(targetKmh, train.speedKmh + mpsToKmh(SERVICE_ACCEL_MPS2 * step));
        } else if (train.speedKmh > targetKmh) {
          train.speedKmh = Math.max(targetKmh, train.speedKmh - mpsToKmh(SERVICE_DECEL_MPS2 * step));
        }

        let moveLeftM = kmhToMps(train.speedKmh) * step;
        if (hardStopDistM !== undefined && moveLeftM >= hardStopDistM) {
          moveLeftM = Math.max(0, hardStopDistM);
          train.speedKmh = 0;
        }
        if (moveLeftM > 0.01) anyTrainChangedPosition = true;

        let dockedAtStation = false;
        while (moveLeftM > 0.01) {
          const stepProg = train.edgeReversed
            ? mEdge.lengthM - train.distanceOnEdgeM
            : train.distanceOnEdgeM;
          const stepLimitProg =
            dockingStopProgM !== undefined ? Math.min(mEdge.lengthM, dockingStopProgM) : mEdge.lengthM;
          const curRem = Math.max(0, stepLimitProg - stepProg);

          if (moveLeftM < curRem - 0.5) {
            train.distanceOnEdgeM = train.edgeReversed
              ? Math.max(0, train.distanceOnEdgeM - moveLeftM)
              : Math.min(mEdge.lengthM, train.distanceOnEdgeM + moveLeftM);
            moveLeftM = 0;
            break;
          }

          if (dockingPlatformNodeId && dockingStopProgM !== undefined) {
            train.distanceOnEdgeM = train.edgeReversed
              ? Math.max(0, mEdge.lengthM - dockingStopProgM)
              : Math.min(mEdge.lengthM, dockingStopProgM);
            dockedAtStation = true;
            moveLeftM = 0;
            break;
          }

          moveLeftM = Math.max(0, moveLeftM - curRem);
          const nextChoice = chooseManualNextEdge(
            graph,
            mEdge,
            train.edgeReversed,
            state.manualSwitchOverrides,
            train.traveledEdges,
            Boolean(train.manualReverse),
          );
          if (!nextChoice || !isPhysicallyConnectedTransition(mEdge, train.edgeReversed, nextChoice.edge, nextChoice.reversed)) {
            train.distanceOnEdgeM = train.edgeReversed ? Math.min(mEdge.lengthM, 15) : Math.max(0, mEdge.lengthM - 15);
            train.speedKmh = 0;
            train.manualCommand = "stop";
            train.status = "stopped";
            train.limitReason = "線路終端停止（手動・方向転換可）";
            moveLeftM = 0;
            break;
          }
          // 進路先の不通エッジへ前進（非退行）進入は防止
          const nextSuspended =
            !train.manualReverse && controlEvalCtx.suspendedEdgeIds.has(nextChoice.edge.id);
          if (nextSuspended) {
            train.distanceOnEdgeM = train.edgeReversed ? Math.min(mEdge.lengthM, 10) : Math.max(0, mEdge.lengthM - 10);
            train.speedKmh = 0;
            train.manualCommand = "stop";
            train.status = "stopped";
            train.limitReason = "前方不通区間手前停止（手動）";
            moveLeftM = 0;
            break;
          }

          train.traveledEdges = [
            { edgeId: mEdge.id, reversed: train.edgeReversed, lengthM: mEdge.lengthM },
            ...(train.traveledEdges ?? []),
          ].slice(0, 6);
          mEdge = nextChoice.edge;
          train.edgeId = mEdge.id;
          train.edgeReversed = nextChoice.reversed;
          train.distanceOnEdgeM = nextChoice.reversed ? mEdge.lengthM : 0;

          // 出発済みホームから離れたら、次駅ホームでの自動停車を再有効化する
          if (
            train.manualArrivedNodeId &&
            mEdge.edgeRole !== "platform"
          ) {
            train.manualArrivedNodeId = undefined;
          }

          // 新エッジが駅ホーム（進行側半エッジ）なら次イテレーションで停止目標を計算
          if (allowManualPlatformDock && mEdge.edgeRole === "platform") {
            const enNode = nodeById.get(getEdgeEntryNodeId(mEdge, train.edgeReversed));
            if (enNode?.kind === "station" && enNode.id !== train.manualArrivedNodeId) {
              dockingPlatformNodeId = enNode.id;
              dockingStopProgM = computePlatformStopProgressM(graph, mEdge, train.edgeReversed);
            }
          }
        }

        const fLut = getCachedArcLengthTable(mEdge);
        const fSamp = sampleByDistance(fLut, train.distanceOnEdgeM);
        train.edgeT = fSamp.t;
        train.position = fSamp.point;
        train.headingRad = Math.atan2(
          train.edgeReversed ? -fSamp.tangent.y : fSamp.tangent.y,
          train.edgeReversed ? -fSamp.tangent.x : fSamp.tangent.x,
        );
        const fFrom = nodeById.get(mEdge.fromNodeId);
        const fTo = nodeById.get(mEdge.toNodeId);
        if (fFrom && fTo) {
          const frac = mEdge.lengthM > 0 ? train.distanceOnEdgeM / mEdge.lengthM : 0;
          train.km = Number((fFrom.km + (fTo.km - fFrom.km) * frac).toFixed(2));
        }
        train.status = train.speedKmh > 0.1 ? "running" : "stopped";

        if (dockedAtStation && dockingPlatformNodeId) {
          const arrProg = train.edgeReversed
            ? mEdge.lengthM - train.distanceOnEdgeM
            : train.distanceOnEdgeM;
          train.speedKmh = 0;
          train.manualCommand = "stop";
          train.status = "stopped";
          train.arrivedAtSec = state.timeSec;
          train.arrivedPlatformEdgeId = mEdge.id;
          train.arrivedPlatformReversed = train.edgeReversed;
          train.arrivedPlatformProgM = arrProg;
          train.manualArrivedNodeId = dockingPlatformNodeId;
          const dockPrefix = train.manualReverse ? "退行帰着停車" : "手動ホーム停車";
          train.limitReason = `${dockPrefix}（${formatNodeDisplayName(graph, dockingPlatformNodeId)}・客扱い/運用割当可）`;
          train.actualTrail = [
            ...train.actualTrail,
            { timeSec: state.timeSec, km: train.km, nodeId: dockingPlatformNodeId },
          ];
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "ok",
            `列車 ${train.number} が${train.manualReverse ? "退行運転" : "手動運転"}により「${formatNodeDisplayName(graph, dockingPlatformNodeId)}」へ停車しました（客扱い・折返し運用割当が可能）。`,
          );
        }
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

        // 時刻表と合流線路に基づく自動追抜き待ち（複数本の通過待ちにも対応。手動進路/無閉塞/先発指示でバイパス可）
        if (
          state.timeSec >= earliestDepartSec &&
          !emgActive &&
          !train.heldByUser &&
          getTrainEffectiveManualMode(train) === "auto" &&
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
      // ワープ・途中逆走防止: 現在エッジと一致しない legStep による強制方向反転を厳禁
      if (!curLegStep || curLegStep.edgeId !== train.edgeId) {
        train.speedKmh = Math.max(0, train.speedKmh - mpsToKmh(EMERGENCY_DECEL_MPS2 * step));
        train.targetSpeedKmh = 0;
        train.limitReason = "経路不連続（ワープ防止停止）";
        continue;
      }
      if (curLegStep.reversed !== train.edgeReversed) {
        if (train.speedKmh <= 0.1) {
          train.edgeReversed = curLegStep.reversed;
        } else {
          train.speedKmh = Math.max(0, train.speedKmh - mpsToKmh(EMERGENCY_DECEL_MPS2 * step));
          train.targetSpeedKmh = 0;
          train.limitReason = "進行方向不一致（ワープ防止停止）";
          continue;
        }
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
        controlEvalCtx,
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

      const effectiveManualMode = getTrainEffectiveManualMode(train);
      const isNonBlock = effectiveManualMode === "non_block";

      const eff = computeEffectiveSpeedLimitKmh({
        edge,
        radiusM: sample.radiusM,
        signalAspectKmh: isNonBlock
          ? MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH
          : authority.signalLimitKmh,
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
      if (isNonBlock) {
        targetSpeedKmh = Math.min(targetSpeedKmh, MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH);
        const remTag =
          train.manualScope === "timed" && train.manualOverrideUntilSec !== undefined
            ? `・残${Math.max(0, Math.ceil(train.manualOverrideUntilSec - state.timeSec))}秒`
            : "";
        limitReason = authority.blockedByIncident
          ? "支障停止（無閉塞）"
          : `無閉塞運転（${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}k上限${remTag}）`;
      } else if (authority.activeSignalAspect && authority.signalLimitKmh <= eff.limitKmh + 1) {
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
          limitReason = isNonBlock ? `${limitReason} / 停車減速` : "停車減速";
        }
      }

      if (!isNonBlock && !authority.blockedByIncident && remSchedSec > 8 && train.delaySec <= 15 && paceDistM > 60) {
        const reqMps = paceDistM / Math.max(6, remSchedSec - 4);
        const pacingKmh = Math.max(28, Math.round(mpsToKmh(reqMps) * 1.12));
        if (pacingKmh < targetSpeedKmh) {
          targetSpeedKmh = pacingKmh;
          limitReason = "定時調整（余裕時分）";
          pacingActive = true;
        }
      }

      train.signalLimitKmh = isNonBlock ? MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH : authority.signalLimitKmh;
      train.targetSpeedKmh = targetSpeedKmh;
      train.limitReason = limitReason;
      train.pacingActive = pacingActive;

      const decel =
        authority.blockedByIncident || (!isNonBlock && authority.activeSignalAspect === "R")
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
      if (moveLeftM > 0.01) anyTrainChangedPosition = true;

      // 絶対 SPAD・交差衝突防止ハードクランプ: 無閉塞運転時は閉塞信号・交差・無信号分岐を徐行通過可（物理衝突のみ12m手前防護）
      if (!isNonBlock && authority.redSignalDistM !== undefined) {
        const maxSafeMove = Math.max(0, authority.redSignalDistM - 6);
        if (moveLeftM >= maxSafeMove) {
          moveLeftM = maxSafeMove;
          train.speedKmh = 0;
          train.targetSpeedKmh = 0;
          train.limitReason = "停止現示(R) 機外停止";
          train.activeSignalAspect = "R";
        }
      }
      if (!isNonBlock && authority.crossingStopDistM !== undefined) {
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
        const safeObsMargin = isNonBlock ? 12 : 4;
        const maxObsMove = Math.max(0, authority.obstacleStopDistM - safeObsMargin);
        if (!isNonBlock || authority.obstacleStopDistM <= 20) {
          if (moveLeftM >= maxObsMove) {
            moveLeftM = maxObsMove;
            train.speedKmh = 0;
            train.targetSpeedKmh = 0;
            train.limitReason = isNonBlock
              ? "無閉塞 前方在線近接停止（物理防護）"
              : "前方在線・同番線占有（閉塞停止）";
            train.activeSignalAspect = "R";
          }
        }
      }
      if (!isNonBlock && authority.unprotectedTurnoutStopDistM !== undefined) {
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
          const nextStep = leg[legStepIdx + 1];
          const nextEdge = edgeById.get(nextStep.edgeId);
          if (!nextEdge) {
            reachedStation = true;
            break;
          }
          // ワープ防止不変条件: 出口ノードと次エッジ入口ノードが厳密一致すること
          if (!isPhysicallyConnectedTransition(edge, train.edgeReversed, nextEdge, nextStep.reversed)) {
            train.distanceOnEdgeM = train.edgeReversed ? 0 : edge.lengthM;
            train.speedKmh = 0;
            train.targetSpeedKmh = 0;
            train.limitReason = "経路不連続（ワープ防止停止）";
            moveLeftM = 0;
            break;
          }
          // 手動分岐器鎖錠チェック: 開通方向が手動で別線にロックされていれば分岐手前で安全停止
          const exitJctId = getEdgeExitNodeId(edge, train.edgeReversed);
          const forcedBranch = state.manualSwitchOverrides?.[exitJctId];
          if (forcedBranch && forcedBranch !== nextEdge.id) {
            train.distanceOnEdgeM = train.edgeReversed
              ? Math.min(edge.lengthM, 12)
              : Math.max(0, edge.lengthM - 12);
            train.speedKmh = 0;
            train.targetSpeedKmh = 0;
            train.limitReason = "分岐器手動鎖錠（進路不一致）";
            moveLeftM = 0;
            break;
          }
          train.traveledEdges = [
            { edgeId: edge.id, reversed: train.edgeReversed, lengthM: edge.lengthM },
            ...(train.traveledEdges ?? []),
          ].slice(0, 6);
          legStepIdx++;
          train.currentLegStepIndex = legStepIdx;
          edge = nextEdge;
          train.edgeId = nextEdge.id;
          train.edgeReversed = nextStep.reversed;
          train.distanceOnEdgeM = nextStep.reversed ? nextEdge.lengthM : 0;
        } else {
          const targetStopIdx = train.currentStopIndex + 1;
          const targetStop = stops[targetStopIdx];
          const isIntermediatePass =
            targetStopIdx < stops.length - 1 &&
            Boolean(targetStop?.pass) &&
            !targetStop?.switchback &&
            !targetStop?.holdOnArrival;
          if (isIntermediatePass && targetStop) {
            // 通過駅は停止・座標スナップ・残り距離破棄を行わず、物理連続性を検証した上で次区間へ接続
            const nextLeg = train.legPaths?.[targetStopIdx] ?? [];
            const nextFirstStep = nextLeg[0];
            const nextEdge = nextFirstStep ? edgeById.get(nextFirstStep.edgeId) : undefined;
            if (
              !nextFirstStep ||
              !nextEdge ||
              !isPhysicallyConnectedTransition(edge, train.edgeReversed, nextEdge, nextFirstStep.reversed)
            ) {
              passLegMissing = !nextFirstStep || !nextEdge;
              train.speedKmh = 0;
              train.limitReason = "経路不連続（ワープ防止停止）";
              moveLeftM = 0;
              break;
            }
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
        // 物理ホーム先端停車（stopAtProgressM 付き）や離れた座標への無理なスナップを禁止（ワープ防止）
        const stoppedAtPlatformEnd = leg[legStepIdx]?.stopAtProgressM !== undefined;
        if (arrivedNode) {
          if (
            !stoppedAtPlatformEnd &&
            Math.hypot(
              train.position.x - arrivedNode.position.x,
              train.position.y - arrivedNode.position.y,
            ) <= 15
          ) {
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

        const triggeredStationHold = Boolean(arrivedStop.holdOnArrival);
        if (triggeredStationHold) {
          arrivedStop.holdOnArrival = false;
        }

        // スコープ条件（次駅着まで／次折返しまで／終着完了）到達時の手動オーバーライド自動復帰
        if (getTrainEffectiveManualMode(train) !== "auto") {
          const reachedTerminal = train.currentStopIndex >= stops.length - 1;
          if (train.manualScope === "next_station" && !arrivedStop.pass) {
            revertTrainManualModeToAuto(
              train,
              graph,
              state,
              `次駅「${formatNodeDisplayName(graph, arrivedStop.nodeId)}」到着`,
              true,
            );
          } else if (
            train.manualScope === "until_turnback" &&
            (reachedTerminal || arrivedStop.switchback)
          ) {
            revertTrainManualModeToAuto(
              train,
              graph,
              state,
              `折返し「${formatNodeDisplayName(graph, arrivedStop.nodeId)}」到着`,
              true,
            );
          } else if (reachedTerminal) {
            revertTrainManualModeToAuto(
              train,
              graph,
              state,
              `終着「${formatNodeDisplayName(graph, arrivedStop.nodeId)}」到着`,
              true,
            );
          }
        }

        if (train.currentStopIndex >= stops.length - 1) {
          // 物理ホームまたは折返し停止目標の終着位置を記録（次列車への無ワープ折返し引継ぎ用）
          if (
            edge.edgeRole === "platform" ||
            arrivedNode?.kind === "stop_marker" ||
            arrivedStop.switchback
          ) {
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
            train.shortTurnNodeId
              ? `列車 ${train.number} が山切り終着「${formatNodeDisplayName(graph, arrivedStop.nodeId)}」に到着しました。`
              : `列車 ${train.number} が終点到着・入庫完了。`,
          );
        } else if (arrivedStop.pass && !triggeredStationHold) {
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
          if (triggeredStationHold) {
            train.heldByUser = true;
            train.status = "held";
            train.speedKmh = 0;
            train.limitReason = "指定駅抑止中";
            state.logs = appendLog(
              state.logs,
              state.timeSec,
              "warn",
              `列車 ${train.number} が指定駅「${formatNodeDisplayName(graph, arrivedStop.nodeId)}」に到着・抑止しました。`,
            );
          } else {
            train.status = "stopped";
            train.speedKmh = 0;
          }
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
    let anyStatusChanged = false;
    for (let wi = 0; wi < workingTrains.length; wi++) {
      const wt = workingTrains[wi];
      const prevSt = substepPrevStatuses[wi];
      if (wt.status !== prevSt) {
        anyStatusChanged = true;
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
    if (anyTrainChangedPosition || anyStatusChanged || substepFleetChanged || incidentChangedInSubstep) {
      signalDirty = true;
    }

    // フェーズ2完了の軽量判定（支障継続中は回復カウントが必ず0のため、全列車KPI走査を省略）
    if (state.incidents.length > 0 && !state.phase2Complete) {
      if (hasActiveIncident) {
        state.recoveryHoldSec = 0;
        if (substepFleetChanged) {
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
      } else {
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

