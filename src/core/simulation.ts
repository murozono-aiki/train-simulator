import { buildArcLengthTable, sampleByDistance } from "./bezier";
import {
  buildBlockOccupancies,
  computeEffectiveSpeedLimitKmh,
  computeSafeTargetSpeedKmh,
  EMERGENCY_DECEL_MPS2,
  evaluateControlAuthority,
  kmhToMps,
  mpsToKmh,
  SERVICE_ACCEL_MPS2,
  SERVICE_DECEL_MPS2,
} from "./control";
import { evaluateTimetableKpis } from "./timetable";
import { getEdgeBetween, getNodeById } from "./topology";
import type {
  DemandMap,
  DepotRuntimeState,
  DispatchAction,
  Incident,
  IncidentType,
  SimulationState,
  Timetable,
  TrackGraph,
  TrainRuntimeState,
} from "./types";

const ON_TIME_THRESHOLD_SEC = 120;
const RECOVERY_ON_TIME_TARGET = 0.85;
const RECOVERY_AVG_DELAY_MAX_SEC = 90;
const RECOVERY_HOLD_REQUIRED_SEC = 120;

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
  const depots = graph.nodes.filter((n) => n.kind === "depot");
  return depots.map((d) => {
    const cap = d.stablingCapacity ?? 4;
    const parked = new Set<string>();
    for (const tr of trains) {
      const setId = tr.trainsetId ?? tr.trainId;
      if (tr.status === "scheduled" && tr.originDepotNodeId === d.id) {
        parked.add(setId);
      } else if (tr.status === "returned" && tr.returnDepotNodeId === d.id) {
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

function computeKpis(
  state: SimulationState,
  graph: TrackGraph,
): SimulationState["kpi"] {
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
      };
    });

  const base: SimulationState = {
    timeSec: timetable.startSec,
    demandMap,
    timetable,
    trains,
    depots: computeDepotsState(graph, trains),
    blocks: buildBlockOccupancies(graph.edges, trains),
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
 * 1サブステップ（<= 1.0s）ずつ列車動態・定時速度調整・早発防止・閉塞・車庫留置・KPIを進める純粋関数。
 */
export function stepSimulation(
  prev: SimulationState,
  graph: TrackGraph,
  dtSec: number,
): SimulationState {
  if (dtSec <= 0) return prev;

  const state: SimulationState = {
    ...prev,
    trains: prev.trains.map((t) => ({ ...t, actualTrail: t.actualTrail })),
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
        cached = buildArcLengthTable(e.p0, e.p1, e.p2, e.p3, 48);
        lutCache.set(edgeId, cached);
      }
      return cached;
    };

    // 2) 各列車の状態更新
    for (const train of state.trains) {
      if (train.cancelled || train.status === "returned") continue;

      const stops = train.effectiveStops;
      if (stops.length < 2) {
        train.status = "returned";
        continue;
      }

      // 始発待機（早発防止：発車時刻前は絶対に出発しない）
      if (train.status === "scheduled") {
        const firstStop = stops[0];
        if (state.timeSec >= firstStop.departureSec) {
          const nextStop = stops[1];
          const link = getEdgeBetween(graph, firstStop.nodeId, nextStop.nodeId);
          if (link) {
            train.edgeId = link.edge.id;
            train.edgeReversed = link.reversed;
            train.distanceOnEdgeM = link.reversed ? link.edge.lengthM : 0;
            train.edgeT = link.reversed ? 1 : 0;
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

      // 駅停車中（早着しても必ず発車時刻 stop.departureSec まで待機する）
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

        const emgActive = state.incidents.some(
          (inc) => !inc.resolved && inc.type === "EMERGENCY_STOP",
        );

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

          const nextStop = stops[train.currentStopIndex + 1];
          const link = getEdgeBetween(graph, stop.nodeId, nextStop.nodeId);
          if (link) {
            train.edgeId = link.edge.id;
            train.edgeReversed = link.reversed;
            train.distanceOnEdgeM = link.reversed ? link.edge.lengthM : 0;
            train.edgeT = link.reversed ? 1 : 0;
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

      // 走行中
      if (!train.edgeId) continue;
      const edge = graph.edges.find((e) => e.id === train.edgeId);
      if (!edge) continue;

      const curStop = stops[train.currentStopIndex];
      const nextStop = stops[Math.min(train.currentStopIndex + 1, stops.length - 1)];
      const reversed = edge.toNodeId === curStop.nodeId && edge.fromNodeId === nextStop.nodeId;
      train.edgeReversed = reversed;

      const lut = getLut(edge.id);
      if (!lut) continue;

      const sample = sampleByDistance(lut, train.distanceOnEdgeM);
      const authority = evaluateControlAuthority(train, state.trains, edge, state.incidents);

      const eff = computeEffectiveSpeedLimitKmh({
        edge,
        radiusM: sample.radiusM,
        signalAspectKmh: authority.signalLimitKmh,
        incidentSlowKmh: authority.incidentSlowKmh,
        passingStation: nextStop.pass,
      });

      const remDistM = reversed ? train.distanceOnEdgeM : Math.max(0, edge.lengthM - train.distanceOnEdgeM);
      const remSchedSec = nextStop.arrivalSec - state.timeSec;

      let targetSpeedKmh = eff.limitKmh;
      let limitReason = eff.reason;
      let pacingActive = false;

      // 停車駅への滑らかな減速アプローチ
      if (!nextStop.pass && remDistM < 900) {
        const approachCap = Math.max(12, computeSafeTargetSpeedKmh(remDistM, SERVICE_DECEL_MPS2 * 0.85));
        if (approachCap < targetSpeedKmh) {
          targetSpeedKmh = approachCap;
          limitReason = "停車減速";
        }
      }

      // 定時運転ペース調整（余裕時分を使って速度を抑制し早着を避ける。遅延時は全開回復運転！）
      if (!authority.blockedByIncident && remSchedSec > 8 && train.delaySec <= 15 && remDistM > 60) {
        const reqMps = remDistM / Math.max(6, remSchedSec - 4);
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

      // 加減速
      const decel = authority.blockedByIncident ? EMERGENCY_DECEL_MPS2 : SERVICE_DECEL_MPS2;
      if (train.speedKmh < train.targetSpeedKmh) {
        train.speedKmh = Math.min(
          train.targetSpeedKmh,
          train.speedKmh + mpsToKmh(SERVICE_ACCEL_MPS2 * step),
        );
      } else if (train.speedKmh > train.targetSpeedKmh) {
        train.speedKmh = Math.max(train.targetSpeedKmh, train.speedKmh - mpsToKmh(decel * step));
      }

      // 移動
      const moveM = kmhToMps(train.speedKmh) * step;
      if (reversed) {
        train.distanceOnEdgeM = Math.max(0, train.distanceOnEdgeM - moveM);
      } else {
        train.distanceOnEdgeM = Math.min(edge.lengthM, train.distanceOnEdgeM + moveM);
      }

      const updatedSample = sampleByDistance(lut, train.distanceOnEdgeM);
      train.edgeT = updatedSample.t;
      train.position = updatedSample.point;
      train.headingRad = Math.atan2(
        reversed ? -updatedSample.tangent.y : updatedSample.tangent.y,
        reversed ? -updatedSample.tangent.x : updatedSample.tangent.x,
      );

      const fromNode = getNodeById(graph, edge.fromNodeId);
      const toNode = getNodeById(graph, edge.toNodeId);
      if (fromNode && toNode) {
        const frac = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;
        train.km = Number((fromNode.km + (toNode.km - fromNode.km) * frac).toFixed(2));
      }

      // 駅/終端到達判定
      const arrived = reversed
        ? train.distanceOnEdgeM <= 1
        : train.distanceOnEdgeM >= edge.lengthM - 1;

      if (arrived) {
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
          const following = stops[train.currentStopIndex + 1];
          const nextLink = getEdgeBetween(graph, arrivedStop.nodeId, following.nodeId);
          if (nextLink) {
            train.edgeId = nextLink.edge.id;
            train.edgeReversed = nextLink.reversed;
            train.distanceOnEdgeM = nextLink.reversed ? nextLink.edge.lengthM : 0;
            train.edgeT = nextLink.reversed ? 1 : 0;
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
  const runningEdges = graph.edges.filter((e) => !e.id.includes("depot"));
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
        tr.effectiveStops = tr.effectiveStops.map((s) => {
          if (s.nodeId === st.id) {
            return {
              ...s,
              pass: false,
              overtakeWait: true,
              departureSec: Math.max(s.departureSec, s.arrivalSec + 120),
            };
          }
          return { ...s, overtakeWait: false };
        });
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
        const idx = tr.effectiveStops.findIndex((s) => s.nodeId === st.id);
        if (idx >= 1) {
          tr.effectiveStops = tr.effectiveStops.slice(0, idx + 1).map((s, i, arr) => ({
            ...s,
            pass: i === arr.length - 1 ? false : s.pass,
            turnback: i === arr.length - 1,
          }));
          tr.shortTurnNodeId = st.id;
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
        tr.delaySec = Math.max(0, Math.round(tr.delaySec * 0.6));
        for (const inc of state.incidents) {
          if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId === tr.trainId) {
            inc.resolved = true;
          }
        }
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `列車 ${tr.number} を予備回送編成へ車両差替完了。`,
        );
      }
      break;
    }

    case "CONFIRM_SAFETY_CLEAR": {
      let cleared = 0;
      for (const inc of state.incidents) {
        if (inc.resolved) continue;
        if (action.incidentId && inc.id !== action.incidentId) continue;
        if (inc.type === "EMERGENCY_STOP") {
          inc.resolved = true;
          cleared++;
        }
      }
      if (cleared > 0) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          "非常停止ボタンの安全確認を完了し、抑止を解除しました。",
        );
      }
      break;
    }
  }

  state.blocks = buildBlockOccupancies(graph.edges, state.trains);
  state.depots = computeDepotsState(graph, state.trains);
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
