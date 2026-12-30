import { buildArcLengthTable, sampleByDistance } from "./bezier";
import {
  buildBlockOccupancies,
  computeEffectiveSpeedLimitKmh,
  computeSafeTargetSpeedKmh,
  computeSignalAspects,
  EMERGENCY_DECEL_MPS2,
  evaluateControlAuthority,
  kmhToMps,
  mpsToKmh,
  SERVICE_ACCEL_MPS2,
  SERVICE_DECEL_MPS2,
} from "./control";
import { evaluateTimetableKpis } from "./timetable";
import {
  computeRoutePathWithWaypoints,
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
  RouteWaypoint,
  SimulationState,
  Timetable,
  TrackGraph,
  TrainRuntimeState,
  TrainStop,
} from "./types";

const ON_TIME_THRESHOLD_SEC = 120;
const RECOVERY_ON_TIME_TARGET = 0.85;
const RECOVERY_AVG_DELAY_MAX_SEC = 90;
const RECOVERY_HOLD_REQUIRED_SEC = 120;

type LegStep = { edgeId: string; reversed: boolean; fromNodeId: string; toNodeId: string };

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
    if (path && path.length > 0) {
      legs.push(
        path.map((s) => ({
          edgeId: s.edge.id,
          reversed: s.reversed,
          fromNodeId: s.fromNodeId,
          toNodeId: s.toNodeId,
        })),
      );
    } else {
      // 旧テスト互換フォールバック（信号方向無視の単一エッジ）
      const fallback = getEdgeBetween(graph, a.nodeId, b.nodeId);
      if (fallback) {
        legs.push([
          {
            edgeId: fallback.edge.id,
            reversed: fallback.reversed,
            fromNodeId: a.nodeId,
            toNodeId: b.nodeId,
          },
        ]);
      } else {
        legs.push([]);
      }
    }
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

function computeDepotsState(graph: TrackGraph, trains: TrainRuntimeState[]): DepotRuntimeState[] {
  const depots = getStationDisplayGroups(graph).filter((g) => g.kind === "depot");
  return depots.map((d) => {
    const cap = d.stablingCapacity ?? d.trackCount ?? 4;
    const parked = new Set<string>();
    for (const tr of trains) {
      const setId = tr.trainsetId ?? tr.trainId;
      if (tr.status === "scheduled" && tr.originDepotNodeId && getNodeGroupId(graph, tr.originDepotNodeId) === d.id) {
        parked.add(setId);
      } else if (tr.status === "returned" && tr.returnDepotNodeId && getNodeGroupId(graph, tr.returnDepotNodeId) === d.id) {
        parked.add(setId);
      }
    }
    const list = [...parked];
    return {
      depotNodeId: d.id,
      capacity: cap,
      stabledTrainsetIds: list,
      overflow: list.length > cap,
    };
  });
}

function computeKpis(state: SimulationState, graph: TrackGraph): SimulationState["kpi"] {
  const active = state.trains.filter((t) => !t.cancelled && t.status !== "scheduled" && t.status !== "returned");
  const returned = state.trains.filter((t) => t.status === "returned");
  const cancelled = state.trains.filter((t) => t.cancelled);
  const measured = state.trains.filter((t) => !t.cancelled && t.status !== "scheduled");

  let onTimeCount = 0;
  let totalDelay = 0;
  let maxDelay = 0;

  for (const t of measured) {
    const d = Math.max(0, t.delaySec);
    if (d <= ON_TIME_THRESHOLD_SEC) onTimeCount++;
    totalDelay += d;
    if (d > maxDelay) maxDelay = d;
  }

  const onTimeRate = measured.length > 0 ? onTimeCount / measured.length : 1;
  const avgDelaySec = measured.length > 0 ? totalDelay / measured.length : 0;
  const ttEval = evaluateTimetableKpis(state.demandMap, graph, state.timetable);

  return {
    onTimeRate,
    avgDelaySec,
    maxDelaySec: maxDelay,
    activeTrainCount: active.length,
    completedTrainCount: returned.length,
    cancelledTrainCount: cancelled.length,
    transportAchievementRate: ttEval.transportAchievementRate,
    travelTimeAchievementRate: ttEval.travelTimeAchievementRate,
    activeIncidentCount: state.incidents.filter((i) => !i.resolved).length,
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
        cars: t.cars,
        trainsetId: t.trainsetId,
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
      };
    });

  const base: SimulationState = {
    timeSec: timetable.startSec,
    demandMap,
    timetable,
    trains,
    depots: computeDepotsState(graph, trains),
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
      transportAchievementRate: 0,
      travelTimeAchievementRate: 0,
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

  base.kpi = computeKpis(base, graph);
  return base;
}

/**
 * 1サブステップ（<= 1.0s）ずつ列車動態・複数エッジ連続走行・配置信号遵守・定時調整・車庫留置を進める純粋関数。
 */
export function stepSimulation(
  prev: SimulationState,
  graph: TrackGraph,
  dtSec: number,
): SimulationState {
  if (dtSec <= 0) return prev;

  const state: SimulationState = {
    ...prev,
    trains: prev.trains.map((t) => ({
      ...t,
      actualTrail: t.actualTrail,
      traveledEdges: t.traveledEdges ? [...t.traveledEdges] : [],
    })),
    incidents: prev.incidents.map((i) => ({ ...i })),
    logs: prev.logs,
  };

  let remaining = Math.min(dtSec, 600);
  while (remaining > 1e-6) {
    const step = Math.min(remaining, 1.0);
    remaining -= step;
    state.timeSec += step;

    // 1) 時限インシデント自動復旧
    for (const inc of state.incidents) {
      if (inc.resolved || inc.requiresManualConfirm) continue;
      if (state.timeSec >= inc.estimatedClearAtSec) {
        inc.resolved = true;
        if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId) {
          const ft = state.trains.find((t) => t.trainId === inc.targetTrainId);
          if (ft) {
            ft.faulted = false;
            if (ft.status === "faulted") ft.status = ft.heldByUser ? "held" : "running";
          }
        }
        state.logs = appendLog(state.logs, state.timeSec, "ok", `支障「${inc.title}」は復旧しました。`);
      }
    }

    const lutCache = new Map<string, ReturnType<typeof buildArcLengthTable>>();
    const getLut = (edgeId: string) => {
      let cached = lutCache.get(edgeId);
      if (!cached) {
        const e = graph.edges.find((ed) => ed.id === edgeId);
        if (!e) return null;
        cached = buildArcLengthTable(e.p0, e.p1, e.p2, e.p3, 40);
        lutCache.set(edgeId, cached);
      }
      return cached;
    };

    const signalAspects = computeSignalAspects(graph, state.trains, state.incidents);
    state.signalAspects = signalAspects;

    const enterLegStart = (train: TrainRuntimeState, legIdx: number): boolean => {
      const leg = train.legPaths?.[legIdx];
      if (!leg || leg.length === 0) return false;
      const firstStep = leg[0];
      const edge = graph.edges.find((e) => e.id === firstStep.edgeId);
      if (!edge) return false;
      train.edgeId = edge.id;
      train.edgeReversed = firstStep.reversed;
      train.distanceOnEdgeM = firstStep.reversed ? edge.lengthM : 0;
      train.edgeT = firstStep.reversed ? 1 : 0;
      train.currentLegStepIndex = 0;
      return true;
    };

    // 2) 各列車の状態更新
    for (const train of state.trains) {
      if (train.cancelled || train.status === "returned") continue;

      const stops = train.effectiveStops;
      if (stops.length < 2) {
        train.status = "returned";
        continue;
      }

      // 始発待機（早発防止）
      if (train.status === "scheduled") {
        const firstStop = stops[0];
        if (state.timeSec >= firstStop.departureSec) {
          if (enterLegStart(train, 0)) {
            train.status = train.heldByUser ? "held" : "running";
            train.currentStopIndex = 0;
            train.delaySec = Math.max(0, state.timeSec - firstStop.departureSec);
            const node = getNodeById(graph, firstStop.nodeId);
            train.actualTrail = [
              ...train.actualTrail,
              { timeSec: state.timeSec, km: node?.km ?? train.km, nodeId: firstStop.nodeId },
            ];
          }
        }
        continue;
      }

      // ユーザー抑止 or 車両故障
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

      // 駅停車中（早着しても必ず発車時刻 stop.departureSec まで待機）
      if (train.status === "stopped") {
        train.speedKmh = 0;
        train.pacingActive = false;
        const stop = stops[train.currentStopIndex];
        const surgeInc = state.incidents.some(
          (inc) => !inc.resolved && inc.type === "PASSENGER_SURGE" && inc.targetNodeId === stop.nodeId,
        );
        const minDwellSec = surgeInc ? 45 : 20;
        const arrivedAt = train.arrivedAtSec ?? state.timeSec;
        const earliestDepartSec = Math.max(arrivedAt + minDwellSec, stop.departureSec);

        train.dwellRemainingSec = Math.max(0, earliestDepartSec - state.timeSec);
        train.delaySec = Math.max(0, state.timeSec - stop.departureSec);

        const emgActive = state.incidents.some((inc) => !inc.resolved && inc.type === "EMERGENCY_STOP");

        if (state.timeSec < stop.departureSec && !emgActive) {
          train.limitReason = "発車時刻待ち";
        } else if (emgActive) {
          train.limitReason = "防護無線抑止";
        } else {
          train.limitReason = surgeInc ? "乗降遅延" : "停車取扱中";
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
          if (enterLegStart(train, train.currentStopIndex)) {
            train.status = "running";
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

      // 走行中（複数エッジ区間を連続走行）
      if (!train.edgeId) continue;
      let edge = graph.edges.find((e) => e.id === train.edgeId);
      if (!edge) continue;

      const leg = train.legPaths?.[train.currentStopIndex] ?? [];
      let legStepIdx = train.currentLegStepIndex ?? 0;
      const curLegStep = leg[legStepIdx];
      if (curLegStep) {
        train.edgeReversed = curLegStep.reversed;
      }
      const nextStop = stops[Math.min(train.currentStopIndex + 1, stops.length - 1)];

      const lut = getLut(edge.id);
      if (!lut) continue;

      const sample = sampleByDistance(lut, train.distanceOnEdgeM);
      const upcomingStep = leg[legStepIdx + 1];
      const authority = evaluateControlAuthority(
        train,
        state.trains,
        edge,
        state.incidents,
        graph,
        signalAspects,
        upcomingStep?.edgeId,
      );

      const eff = computeEffectiveSpeedLimitKmh({
        edge,
        radiusM: sample.radiusM,
        signalAspectKmh: authority.signalLimitKmh,
        incidentSlowKmh: authority.incidentSlowKmh,
        passingStation: nextStop.pass,
      });

      // 区間全体の残り距離を算出
      let remLegDistM = train.edgeReversed
        ? train.distanceOnEdgeM
        : Math.max(0, edge.lengthM - train.distanceOnEdgeM);
      for (let k = legStepIdx + 1; k < leg.length; k++) {
        const le = graph.edges.find((e) => e.id === leg[k].edgeId);
        if (le) remLegDistM += le.lengthM;
      }

      const remSchedSec = nextStop.arrivalSec - state.timeSec;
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
        const approachCap = Math.max(12, computeSafeTargetSpeedKmh(remLegDistM, SERVICE_DECEL_MPS2 * 0.85));
        if (approachCap < targetSpeedKmh) {
          targetSpeedKmh = approachCap;
          limitReason = "停車減速";
        }
      }

      if (!authority.blockedByIncident && remSchedSec > 8 && train.delaySec <= 15 && remLegDistM > 60) {
        const reqMps = remLegDistM / Math.max(6, remSchedSec - 4);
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

      const decel = authority.blockedByIncident ? EMERGENCY_DECEL_MPS2 : SERVICE_DECEL_MPS2;
      if (train.speedKmh < train.targetSpeedKmh) {
        train.speedKmh = Math.min(
          train.targetSpeedKmh,
          train.speedKmh + mpsToKmh(SERVICE_ACCEL_MPS2 * step),
        );
      } else if (train.speedKmh > train.targetSpeedKmh) {
        train.speedKmh = Math.max(train.targetSpeedKmh, train.speedKmh - mpsToKmh(decel * step));
      }

      // 複数エッジに跨ぐ移動距離の引き継ぎ
      let moveLeftM = kmhToMps(train.speedKmh) * step;
      let reachedStation = false;

      while (moveLeftM > 0.01) {
        const curRem = train.edgeReversed
          ? train.distanceOnEdgeM
          : Math.max(0, edge.lengthM - train.distanceOnEdgeM);
        if (moveLeftM < curRem - 0.5) {
          train.distanceOnEdgeM = train.edgeReversed
            ? Math.max(0, train.distanceOnEdgeM - moveLeftM)
            : Math.min(edge.lengthM, train.distanceOnEdgeM + moveLeftM);
          moveLeftM = 0;
          break;
        }

        // エッジ終端に到達
        moveLeftM = Math.max(0, moveLeftM - curRem);
        if (legStepIdx < leg.length - 1) {
          // 通過エッジを履歴へ記録し、次エッジへシームレス遷移
          train.traveledEdges = [
            { edgeId: edge.id, reversed: train.edgeReversed, lengthM: edge.lengthM },
            ...(train.traveledEdges ?? []),
          ].slice(0, 4);
          legStepIdx++;
          train.currentLegStepIndex = legStepIdx;
          const nextStep = leg[legStepIdx];
          const nextEdge = graph.edges.find((e) => e.id === nextStep.edgeId);
          if (!nextEdge) {
            reachedStation = true;
            break;
          }
          edge = nextEdge;
          train.edgeId = nextEdge.id;
          train.edgeReversed = nextStep.reversed;
          train.distanceOnEdgeM = nextStep.reversed ? nextEdge.lengthM : 0;
        } else {
          train.distanceOnEdgeM = train.edgeReversed ? 0 : edge.lengthM;
          reachedStation = true;
          moveLeftM = 0;
          break;
        }
      }

      const finalLut = getLut(edge.id);
      if (finalLut) {
        const updatedSample = sampleByDistance(finalLut, train.distanceOnEdgeM);
        train.edgeT = updatedSample.t;
        train.position = updatedSample.point;
        train.headingRad = Math.atan2(
          train.edgeReversed ? -updatedSample.tangent.y : updatedSample.tangent.y,
          train.edgeReversed ? -updatedSample.tangent.x : updatedSample.tangent.x,
        );
      }

      const fromNode = getNodeById(graph, edge.fromNodeId);
      const toNode = getNodeById(graph, edge.toNodeId);
      if (fromNode && toNode) {
        const frac = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;
        train.km = Number((fromNode.km + (toNode.km - fromNode.km) * frac).toFixed(2));
      }

      if (reachedStation) {
        train.currentStopIndex = Math.min(train.currentStopIndex + 1, stops.length - 1);
        const arrivedStop = stops[train.currentStopIndex];
        const arrivedNode = getNodeById(graph, arrivedStop.nodeId);
        if (arrivedNode) {
          train.position = { ...arrivedNode.position };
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
          train.status = "returned";
          train.speedKmh = 0;
          train.edgeId = null;
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "info",
            `列車 ${train.number} が終点到着・入庫完了。`,
          );
        } else if (arrivedStop.pass) {
          if (!enterLegStart(train, train.currentStopIndex)) {
            train.status = "returned";
          }
        } else {
          train.status = "stopped";
          train.speedKmh = 0;
          train.dwellRemainingSec = Math.max(20, arrivedStop.departureSec - state.timeSec);
        }
      }
    }

    state.blocks = buildBlockOccupancies(graph.edges, state.trains);
    state.depots = computeDepotsState(graph, state.trains);
    const kpi = computeKpis(state, graph);
    state.kpi = kpi;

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
      } else if (
        kpi.activeIncidentCount === 0 &&
        kpi.onTimeRate >= RECOVERY_ON_TIME_TARGET &&
        kpi.avgDelaySec <= RECOVERY_AVG_DELAY_MAX_SEC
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
): SimulationState {
  const state: SimulationState = {
    ...prev,
    incidents: [...prev.incidents],
    trains: prev.trains.map((t) => ({ ...t })),
    logs: prev.logs,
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
        description: `${targetStation?.name ?? "主要駅"}で乗降遅延が発生。最低停車時分を45秒へ延長中。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 420,
        resolved: false,
        targetNodeId: targetStation?.id,
      };
      break;
    case "VEHICLE_FAULT":
      incident = {
        id,
        type: pick,
        title: `車両故障（列車 ${candidateTrain?.number ?? "-"}）`,
        description: `列車 ${candidateTrain?.number ?? "-"} がドア/制御機器故障で抑止中。車両差替（回送）または復旧待ち。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 540,
        resolved: false,
        targetTrainId: candidateTrain?.trainId,
      };
      if (candidateTrain) {
        candidateTrain.faulted = true;
        candidateTrain.status = "faulted";
        candidateTrain.speedKmh = 0;
      }
      break;
    case "EMERGENCY_STOP":
      incident = {
        id,
        type: pick,
        title: "非常停止ボタン（防護無線）",
        description: "防護無線発報により区間一斉停止中。「安全確認・解除」で運行を再開してください。",
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 9999,
        resolved: false,
        requiresManualConfirm: true,
      };
      break;
    case "SIGNAL_POINT_FAULT":
      incident = {
        id,
        type: pick,
        title: `信号・ポイント不転換（${targetEdge?.id ?? "本線"}）`,
        description: `区間 ${targetEdge?.id ?? "本線"} で進路鎖錠故障。手信号代用・徐行 25km/h 規制。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 480,
        resolved: false,
        targetEdgeId: targetEdge?.id,
        targetCrossoverId: targetCrossover?.id,
        slowLimitKmh: 25,
      };
      break;
    case "LINE_SUSPENSION":
      incident = {
        id,
        type: pick,
        title: `線区不通・強風規制（${targetEdge?.id ?? "本線区間"}）`,
        description: `強風規制により区間 ${targetEdge?.id ?? "本線区間"} が不通。山切り（途中折返し）または運休で整理してください。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 600,
        resolved: false,
        targetEdgeId: targetEdge?.id,
        slowLimitKmh: 0,
      };
      break;
  }

  state.incidents.push(incident);
  state.phase2Complete = false;
  state.phase2Reason = null;
  state.recoveryHoldSec = 0;
  state.logs = appendLog(state.logs, state.timeSec, "warn", `支障発生: ${incident.title}`);
  state.kpi = computeKpis(state, graph);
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
        const targetGroupId = getNodeGroupId(graph, st.id);
        tr.effectiveStops = tr.effectiveStops.map((s) => {
          if (getNodeGroupId(graph, s.nodeId) === targetGroupId) {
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
        const targetGroupId = getNodeGroupId(graph, st.id);
        const idx = tr.effectiveStops.findIndex((s) => getNodeGroupId(graph, s.nodeId) === targetGroupId);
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
      for (const inc of state.incidents) {
        if (!inc.resolved && inc.type === "EMERGENCY_STOP") {
          if (!action.incidentId || inc.id === action.incidentId) {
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
      }
      break;
    }
  }

  state.blocks = buildBlockOccupancies(graph.edges, state.trains);
  state.depots = computeDepotsState(graph, state.trains);
  state.signalAspects = computeSignalAspects(graph, state.trains, state.incidents);
  state.kpi = computeKpis(state, graph);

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
