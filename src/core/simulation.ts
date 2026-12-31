import { curvatureAt, getCachedArcLengthTable, sampleByDistance } from "./bezier";
import {
  computeDynamicBoardingDwellSec,
  computePhysicsLegTravelSec,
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
  getEdgeAllowedDirections,
  getIncidentAffectedEdgeIds,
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
  ManualDriveMode,
  ManualOperationScope,
  ParkedTrainset,
  Point2D,
  RouteWaypoint,
  SimulationState,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainClass,
  TrainRuntimeState,
  TrainSchedule,
  TrainStop,
  TurnbackAssignmentOption,
} from "./types";

const ON_TIME_THRESHOLD_SEC = 120;
const RECOVERY_ON_TIME_TARGET = 0.85;
const RECOVERY_AVG_DELAY_MAX_SEC = 90;
const RECOVERY_HOLD_REQUIRED_SEC = 120;

const PLATFORM_STOP_MARGIN_M = 28;
const DEPOT_BUMPER_MARGIN_M = 30;
const MANUAL_REVERSE_SPEED_LIMIT_KMH = 25;
const MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH = 25;
const MANUAL_SUSPENDED_EVAC_SPEED_LIMIT_KMH = 15;

export function getTrainEffectiveManualMode(
  tr: Pick<TrainRuntimeState, "manualDriveMode" | "manualMode" | "manualSignalOverride">,
): ManualDriveMode {
  if (tr.manualDriveMode === "non_block" || tr.manualSignalOverride) return "non_block";
  if (tr.manualDriveMode === "manual_route" || tr.manualMode) return "manual_route";
  return "auto";
}

export function formatManualScopeLabel(
  scope?: ManualOperationScope,
  untilSec?: number,
  nowSec?: number,
): string {
  if (scope === "next_station") return "次駅着まで";
  if (scope === "until_turnback") return "次折返まで";
  if (scope === "timed") {
    if (untilSec !== undefined && nowSec !== undefined) {
      return `残${Math.max(0, Math.ceil(untilSec - nowSec))}秒`;
    }
    return "時限指定";
  }
  return "列車全体";
}

export interface TrainManualHazardOverlay {
  mode: ManualDriveMode;
  plannedEdgeIds: string[];
  cautionEdgeIds: string[];
  occupiedHazardEdges: Array<{ edgeId: string; occupantNumbers: string[]; suspended?: boolean }>;
  aheadOccupied: boolean;
}

/**
 * 手動進路・無閉塞運転中の列車について、予定進路・徐行注意区間・前方在線／不通危険区間を算出する。
 */
export function computeTrainManualHazardOverlay(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
): TrainManualHazardOverlay | null {
  const train = sim.trains.find((t) => t.trainId === trainId);
  if (!train || train.cancelled || train.status === "returned" || !train.edgeId) return null;
  const mode = getTrainEffectiveManualMode(train);
  if (mode === "auto") return null;

  const { edgeById } = getSimGraphIndex(graph);
  const plannedEdgeIds: string[] = [];
  const seen = new Set<string>();
  const pushEdge = (eid: string) => {
    if (!seen.has(eid)) {
      seen.add(eid);
      plannedEdgeIds.push(eid);
    }
  };

  pushEdge(train.edgeId);
  if (train.manualMode) {
    let curE = edgeById.get(train.edgeId);
    let curRev = train.edgeReversed;
    for (let step = 0; step < 5 && curE; step++) {
      const next = chooseManualNextEdge(
        graph,
        curE,
        curRev,
        sim.manualSwitchOverrides,
        step === 0 ? train.traveledEdges : undefined,
        Boolean(train.manualReverse),
      );
      if (!next || seen.has(next.edge.id)) break;
      pushEdge(next.edge.id);
      curE = next.edge;
      curRev = next.reversed;
    }
  } else {
    const leg = train.legPaths?.[train.currentStopIndex] ?? [];
    const legIdx = train.currentLegStepIndex ?? 0;
    let accumM = 0;
    for (let i = legIdx + 1; i < leg.length && plannedEdgeIds.length < 8; i++) {
      const eid = leg[i].edgeId;
      pushEdge(eid);
      accumM += edgeById.get(eid)?.lengthM ?? 0;
      if (accumM >= 2200) break;
    }
    if (accumM < 1400 && train.legPaths) {
      for (
        let sIdx = train.currentStopIndex + 1;
        sIdx < train.effectiveStops.length - 1 && plannedEdgeIds.length < 8 && accumM < 2200;
        sIdx++
      ) {
        const nextLeg = train.legPaths[sIdx];
        if (!nextLeg) break;
        for (const st of nextLeg) {
          pushEdge(st.edgeId);
          accumM += edgeById.get(st.edgeId)?.lengthM ?? 0;
          if (plannedEdgeIds.length >= 8 || accumM >= 2200) break;
        }
      }
    }
  }

  const cautionEdgeIds: string[] = [];
  if (mode === "non_block") {
    let cautionM = 0;
    for (const eid of plannedEdgeIds) {
      cautionEdgeIds.push(eid);
      cautionM += edgeById.get(eid)?.lengthM ?? 0;
      if (cautionEdgeIds.length >= 3 || cautionM >= 1200) break;
    }
  }

  const suspendedEdgeSet = new Set<string>();
  for (const inc of sim.incidents) {
    if (!inc.resolved && inc.type === "LINE_SUSPENSION" && (inc.slowLimitKmh ?? 0) === 0) {
      for (const eid of getIncidentAffectedEdgeIds(inc)) suspendedEdgeSet.add(eid);
    }
  }

  const occupantsByEdge = new Map<string, string[]>();
  for (const other of sim.trains) {
    if (
      other.trainId === train.trainId ||
      other.cancelled ||
      other.status === "scheduled" ||
      other.status === "returned" ||
      !other.edgeId
    ) {
      continue;
    }
    // 同一エッジ上の場合は進行方向前方にいる他列車のみ危険対象とする
    if (other.edgeId === train.edgeId) {
      const delta = !train.edgeReversed
        ? other.distanceOnEdgeM - train.distanceOnEdgeM
        : train.distanceOnEdgeM - other.distanceOnEdgeM;
      if (delta <= 0) continue;
    }
    const list = occupantsByEdge.get(other.edgeId) ?? [];
    list.push(other.number);
    occupantsByEdge.set(other.edgeId, list);
  }

  const occupiedHazardEdges: TrainManualHazardOverlay["occupiedHazardEdges"] = [];
  for (const eid of plannedEdgeIds) {
    const occ = occupantsByEdge.get(eid) ?? [];
    const susp = suspendedEdgeSet.has(eid);
    if (occ.length > 0 || susp) {
      occupiedHazardEdges.push({ edgeId: eid, occupantNumbers: occ, suspended: susp });
    }
  }

  return {
    mode,
    plannedEdgeIds,
    cautionEdgeIds,
    occupiedHazardEdges,
    aheadOccupied: occupiedHazardEdges.length > 0,
  };
}

function revertTrainManualModeToAuto(
  train: TrainRuntimeState,
  graph: TrackGraph,
  state: SimulationState,
  reason: string,
  isAutoRevert: boolean,
): boolean {
  const prevMode = getTrainEffectiveManualMode(train);
  if (prevMode === "auto") return false;

  if (train.manualMode) {
    if (train.manualReverse) {
      // 退行中はワープ防止のため自由操縦を維持しつつ、無閉塞のみ安全停止で解除
      train.manualSignalOverride = false;
      train.manualDriveMode = "manual_route";
      train.manualOverrideUntilSec = undefined;
      train.manualCommand = "stop";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} は退行中のため無閉塞のみ解除し安全停止しました（理由: ${reason}）。`,
      );
      return false;
    }
    const rec = reconcileTrainLegPathsAfterEdit(train, graph);
    if (!rec.ok) {
      train.manualSignalOverride = false;
      train.manualDriveMode = "manual_route";
      train.manualOverrideUntilSec = undefined;
      train.manualCommand = "stop";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} は自動経路へ復帰できないため無閉塞のみ解除し停止しました（${rec.reason}）。`,
      );
      return false;
    }
    train.legPaths = rec.legPaths;
    train.currentLegStepIndex = rec.currentLegStepIndex;
    train.manualMode = false;
    train.manualCommand = undefined;
    if (train.status === "stopped" && train.edgeId) {
      train.status = "running";
    }
  }

  train.manualDriveMode = "auto";
  train.manualSignalOverride = false;
  train.manualScope = undefined;
  train.manualOverrideUntilSec = undefined;
  train.manualOverrideReason = undefined;
  train.autoOvertakeBypassUntilSec = undefined;
  train.limitReason = isAutoRevert ? `自動復帰（${reason}）` : "自動運転復帰";

  state.logs = appendLog(
    state.logs,
    state.timeSec,
    "ok",
    `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} を AUTO（既定）へ復帰しました（${reason}）。`,
  );
  return true;
}

function getEdgeExitNodeId(edge: TrackEdge, reversed: boolean): string {
  return reversed ? edge.fromNodeId : edge.toNodeId;
}

function getEdgeEntryNodeId(edge: TrackEdge, reversed: boolean): string {
  return reversed ? edge.toNodeId : edge.fromNodeId;
}

/**
 * 列車が prevEdge から nextEdge へワープせずに物理連続遷移できるか検証する。
 */
export function isPhysicallyConnectedTransition(
  prevEdge: TrackEdge,
  prevReversed: boolean,
  nextEdge: TrackEdge,
  nextReversed: boolean,
): boolean {
  if (prevEdge.id === nextEdge.id) return false;
  return getEdgeExitNodeId(prevEdge, prevReversed) === getEdgeEntryNodeId(nextEdge, nextReversed);
}

function edgeUnitTangentAtNode(edge: TrackEdge, nodeId: string, incoming: boolean): Point2D {
  if (incoming) {
    if (edge.toNodeId === nodeId) {
      return curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 1).tangent;
    }
    const t0 = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 0).tangent;
    return { x: -t0.x, y: -t0.y };
  }
  if (edge.fromNodeId === nodeId) {
    return curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 0).tangent;
  }
  const t1 = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 1).tangent;
  return { x: -t1.x, y: -t1.y };
}

/**
 * 現在走行中のエッジ (curEdge, curReversed) の進行方向そのままから、
 * 逆走・急折返し・ワープを一切起こさずに targetNodeId へ到達する前方連続経路を探索する。
 */
function findForwardContinuationPath(
  graph: TrackGraph,
  curEdge: TrackEdge,
  curReversed: boolean,
  targetNodeId: string,
  stopAtTarget: boolean,
): LegStep[] | null {
  const curEntry = getEdgeEntryNodeId(curEdge, curReversed);
  const curExit = getEdgeExitNodeId(curEdge, curReversed);
  const firstStep: LegStep = {
    edgeId: curEdge.id,
    reversed: curReversed,
    fromNodeId: curEntry,
    toNodeId: curExit,
  };

  // すでに目標ホームの進行側半エッジ上に在線中
  if (curEntry === targetNodeId && curEdge.edgeRole === "platform") {
    if (stopAtTarget) {
      return [
        {
          ...firstStep,
          stopAtProgressM: computePlatformStopProgressM(graph, curEdge, curReversed),
        },
      ];
    }
    return [firstStep];
  }

  // 現在エッジの終端がそのまま目標ノード
  if (curExit === targetNodeId) {
    const steps: LegStep[] = [firstStep];
    if (stopAtTarget) {
      const cont = findPlatformContinuation(graph, targetNodeId, curEdge.id);
      if (cont) {
        steps.push({
          edgeId: cont.edge.id,
          reversed: cont.reversed,
          fromNodeId: targetNodeId,
          toNodeId: cont.toNodeId,
          stopAtProgressM: cont.stopAtProgressM,
        });
      }
    }
    return steps;
  }

  const edgesByNode = new Map<string, TrackEdge[]>();
  const allowedDirByEdge = new Map<string, { forward: boolean; backward: boolean }>();
  const signalsByEdge = new Map<string, TrackSignal[]>();
  for (const s of graph.signals ?? []) {
    const l = signalsByEdge.get(s.edgeId);
    if (l) l.push(s);
    else signalsByEdge.set(s.edgeId, [s]);
  }
  for (const e of graph.edges) {
    const fl = edgesByNode.get(e.fromNodeId);
    if (fl) fl.push(e);
    else edgesByNode.set(e.fromNodeId, [e]);
    const tl = edgesByNode.get(e.toNodeId);
    if (tl) tl.push(e);
    else edgesByNode.set(e.toNodeId, [e]);
    allowedDirByEdge.set(e.id, getEdgeAllowedDirections(e, signalsByEdge.get(e.id)));
  }

  type StateKey = string; // `${nodeId}|${prevEdgeId}`
  const startKey: StateKey = `${curExit}|${curEdge.id}`;
  const dist = new Map<StateKey, number>([[startKey, 0]]);
  const prevMap = new Map<StateKey, { prevKey: StateKey; step: LegStep }>();
  const queue: Array<{ key: StateKey; nodeId: string; prevEdge: TrackEdge; cost: number }> = [
    { key: startKey, nodeId: curExit, prevEdge: curEdge, cost: 0 },
  ];
  const visited = new Set<StateKey>();
  let foundKey: StateKey | null = null;

  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost);
    const cur = queue.shift()!;
    if (visited.has(cur.key)) continue;
    visited.add(cur.key);

    if (cur.nodeId === targetNodeId) {
      foundKey = cur.key;
      break;
    }

    const inTan = edgeUnitTangentAtNode(cur.prevEdge, cur.nodeId, true);
    const inc = edgesByNode.get(cur.nodeId) ?? [];
    for (const ne of inc) {
      if (ne.id === cur.prevEdge.id) continue;
      const canFwd = ne.fromNodeId === cur.nodeId;
      const canBwd = ne.toNodeId === cur.nodeId;
      if (!canFwd && !canBwd) continue;
      const reversed = !canFwd;
      const al = allowedDirByEdge.get(ne.id) ?? { forward: true, backward: true };
      if (reversed ? !al.backward : !al.forward) continue;
      const outTan = edgeUnitTangentAtNode(ne, cur.nodeId, false);
      if (inTan.x * outTan.x + inTan.y * outTan.y < -0.15) continue;

      const nextNodeId = reversed ? ne.fromNodeId : ne.toNodeId;
      const nextKey: StateKey = `${nextNodeId}|${ne.id}`;
      const nextCost = cur.cost + Math.max(1, ne.lengthM);
      if (nextCost < (dist.get(nextKey) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextKey, nextCost);
        prevMap.set(nextKey, {
          prevKey: cur.key,
          step: {
            edgeId: ne.id,
            reversed,
            fromNodeId: cur.nodeId,
            toNodeId: nextNodeId,
          },
        });
        queue.push({ key: nextKey, nodeId: nextNodeId, prevEdge: ne, cost: nextCost });
      }
    }
  }

  if (!foundKey) return null;
  const tailSteps: LegStep[] = [];
  let cursor: StateKey | undefined = foundKey;
  while (cursor && cursor !== startKey) {
    const rec = prevMap.get(cursor);
    if (!rec) break;
    tailSteps.push(rec.step);
    cursor = rec.prevKey;
  }
  tailSteps.reverse();

  const steps: LegStep[] = [firstStep, ...tailSteps];
  if (stopAtTarget && steps.length > 0) {
    const last = steps[steps.length - 1];
    const cont = findPlatformContinuation(graph, targetNodeId, last.edgeId);
    if (cont) {
      steps.push({
        edgeId: cont.edge.id,
        reversed: cont.reversed,
        fromNodeId: targetNodeId,
        toNodeId: cont.toNodeId,
        stopAtProgressM: cont.stopAtProgressM,
      });
    }
  }
  return steps;
}

/**
 * 運行中に effectiveStops を編集した際、現在走行中のエッジ・進行方向を維持したまま
 * ワープ・急逆走なしで新経路へ安全に接続できるか検証・再構築する。
 */
function reconcileTrainLegPathsAfterEdit(
  train: TrainRuntimeState,
  graph: TrackGraph,
): { ok: true; legPaths: LegStep[][]; currentLegStepIndex: number } | { ok: false; reason: string } {
  const newLegPaths = resolveTrainLegPaths(graph, train.effectiveStops);
  for (let i = 0; i < newLegPaths.length; i++) {
    if (newLegPaths[i].length === 0) {
      return { ok: false, reason: "変更後の停車駅間に開通経路が存在しません。" };
    }
  }

  if (
    train.cancelled ||
    train.status === "scheduled" ||
    train.status === "returned" ||
    !train.edgeId
  ) {
    return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
  }

  const curEdge = graph.edges.find((e) => e.id === train.edgeId);
  if (!curEdge) {
    return { ok: false, reason: "現在在線エッジが見つかりません。" };
  }

  if (train.status === "stopped") {
    return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
  }

  // 走行中・抑止中・故障中: 現在の (edgeId, edgeReversed) から次停車駅への物理連続経路を必須検証
  const nextStopIdx = train.currentStopIndex + 1;
  const nextStop = train.effectiveStops[nextStopIdx];
  if (!nextStop) {
    return { ok: false, reason: "現在走行区間の前方駅が失われるため変更できません（ワープ防止）。" };
  }

  const activeLeg = findForwardContinuationPath(
    graph,
    curEdge,
    train.edgeReversed,
    nextStop.nodeId,
    !nextStop.pass,
  );
  if (!activeLeg || activeLeg.length === 0) {
    return {
      ok: false,
      reason: "現在の走行位置・進行方向から指定駅/番線への分岐を通過済みのため変更できません（ワープ防止）。",
    };
  }

  // すでに目標ホームの停止目標を通過していないかチェック
  if (activeLeg.length === 1 && activeLeg[0].stopAtProgressM !== undefined) {
    const curProg = train.edgeReversed
      ? curEdge.lengthM - train.distanceOnEdgeM
      : train.distanceOnEdgeM;
    if (curProg > activeLeg[0].stopAtProgressM + 10) {
      return { ok: false, reason: "すでに停止目標位置を通過しているため停車・山切りできません。" };
    }
  }

  newLegPaths[train.currentStopIndex] = activeLeg;
  return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
}

/**
 * 停止中の列車を 1mm もワープさせず、編成後尾の物理位置へ運転台（先頭）を切り替える（エンド交換）。
 */
function reverseTrainInPlace(
  train: TrainRuntimeState,
  graph: TrackGraph,
): { ok: true } | { ok: false; reason: string } {
  if (!train.edgeId) return { ok: false, reason: "線路上へ出庫していない列車は方向転換できません。" };
  if (train.speedKmh > 0.5) return { ok: false, reason: "走行中は進行方向を変更できません。先に停止させてください。" };

  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  const curEdge = edgeById.get(train.edgeId);
  if (!curEdge) return { ok: false, reason: "在線エッジが見つかりません。" };

  const trainLenM = computeTrainLengthM(train.cars);
  const headProg = train.edgeReversed
    ? curEdge.lengthM - train.distanceOnEdgeM
    : train.distanceOnEdgeM;

  // 編成全長が現在エッジ内に収まっている場合
  if (headProg >= trainLenM) {
    const tailProg = Math.max(0, headProg - trainLenM);
    const newReversed = !train.edgeReversed;
    // tailProg は旧進行方向での原点側からの距離なので、距離座標 (0..lengthM) 自体は共通
    const tailDistM = train.edgeReversed ? curEdge.lengthM - tailProg : tailProg;
    train.edgeId = curEdge.id;
    train.edgeReversed = newReversed;
    train.distanceOnEdgeM = Math.max(0, Math.min(curEdge.lengthM, tailDistM));
    train.traveledEdges = [];
  } else {
    // 編成後尾が traveledEdges に跨がっている場合、そのまま正確に後尾エッジへ先頭を移す
    let rem = trainLenM - headProg;
    const prevList = train.traveledEdges ?? [];
    let tailEdge: TrackEdge = curEdge;
    let tailOrigReversed = train.edgeReversed;
    let tailDistFromOrigExitM = headProg;
    const betweenFromOldHead: Array<{ edgeId: string; reversed: boolean; lengthM: number }> = [
      { edgeId: curEdge.id, reversed: !train.edgeReversed, lengthM: curEdge.lengthM },
    ];
    let foundOnPrev = false;

    for (let i = 0; i < prevList.length; i++) {
      const pe = edgeById.get(prevList[i].edgeId);
      if (!pe) break;
      if (rem <= pe.lengthM) {
        tailEdge = pe;
        tailOrigReversed = prevList[i].reversed;
        tailDistFromOrigExitM = rem;
        foundOnPrev = true;
        break;
      }
      betweenFromOldHead.push({
        edgeId: pe.id,
        reversed: !prevList[i].reversed,
        lengthM: pe.lengthM,
      });
      rem -= pe.lengthM;
    }

    if (foundOnPrev) {
      const newReversed = !tailOrigReversed;
      const tailDistM = tailOrigReversed
        ? Math.min(tailEdge.lengthM, tailDistFromOrigExitM)
        : Math.max(0, tailEdge.lengthM - tailDistFromOrigExitM);
      train.edgeId = tailEdge.id;
      train.edgeReversed = newReversed;
      train.distanceOnEdgeM = Math.max(0, Math.min(tailEdge.lengthM, tailDistM));
      // 新先頭のすぐ後ろから旧先頭方向へ並ぶように反転
      train.traveledEdges = betweenFromOldHead.reverse().slice(0, 6);
    } else {
      // 履歴が足りない場合（出庫直後等）はエッジ端へクランプして反転（同一エッジ内・ワープなし）
      const newReversed = !train.edgeReversed;
      train.edgeId = curEdge.id;
      train.edgeReversed = newReversed;
      train.distanceOnEdgeM = train.edgeReversed ? curEdge.lengthM : 0;
      train.traveledEdges = [];
    }
  }

  const nextEdge = edgeById.get(train.edgeId);
  if (nextEdge) {
    const lut = getCachedArcLengthTable(nextEdge);
    const samp = sampleByDistance(lut, train.distanceOnEdgeM);
    train.edgeT = samp.t;
    train.position = samp.point;
    train.headingRad = Math.atan2(
      train.edgeReversed ? -samp.tangent.y : samp.tangent.y,
      train.edgeReversed ? -samp.tangent.x : samp.tangent.x,
    );
  }
  return { ok: true };
}

/**
 * 分岐ノード（次数3以上）に接続する全エッジ選択肢を返す（手動分岐器操作UI用）。
 */
export function getSwitchBranchOptions(
  graph: TrackGraph,
  nodeId: string,
): Array<{ edgeId: string; label: string; targetNodeId: string }> {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = graph.edges.filter((e) => e.fromNodeId === nodeId || e.toNodeId === nodeId);
  if (edges.length < 3) return [];
  return edges.map((e) => {
    const otherId = e.fromNodeId === nodeId ? e.toNodeId : e.fromNodeId;
    const other = nodeById.get(otherId);
    const roleLabel =
      e.edgeRole === "crossover"
        ? "渡り線"
        : e.edgeRole === "turnout"
          ? "分岐"
          : e.edgeRole === "platform"
            ? `${e.platformNumber ?? 1}番線`
            : e.edgeRole === "depot_lead"
              ? "入出庫線"
              : "本線";
    const destLabel = other ? formatNodeDisplayName(graph, other.id) : otherId;
    return {
      edgeId: e.id,
      targetNodeId: otherId,
      label: `${roleLabel} → ${destLabel} (${e.id})`,
    };
  });
}

/**
 * 分岐ノード上に列車が在線・占有しているか判定（転換鎖錠インターロック）。
 */
function findTrainOccupyingSwitchNode(
  graph: TrackGraph,
  trains: TrainRuntimeState[],
  nodeId: string,
): TrainRuntimeState | null {
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  for (const tr of trains) {
    if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) continue;
    const edge = edgeById.get(tr.edgeId);
    if (!edge) continue;
    const trainLenM = computeTrainLengthM(tr.cars);
    const headProg = tr.edgeReversed ? edge.lengthM - tr.distanceOnEdgeM : tr.distanceOnEdgeM;
    const tailProg = Math.max(0, headProg - trainLenM);
    const minD = tr.edgeReversed ? edge.lengthM - headProg : tailProg;
    const maxD = tr.edgeReversed ? edge.lengthM - tailProg : headProg;

    if (edge.fromNodeId === nodeId && minD <= 35) return tr;
    if (edge.toNodeId === nodeId && maxD >= edge.lengthM - 35) return tr;

    let rem = trainLenM - headProg;
    if (rem > 0 && tr.traveledEdges) {
      for (const prev of tr.traveledEdges) {
        if (rem <= 0) break;
        const pe = edgeById.get(prev.edgeId);
        if (!pe) break;
        const occLen = Math.min(pe.lengthM, rem);
        const pMin = prev.reversed ? 0 : pe.lengthM - occLen;
        const pMax = prev.reversed ? occLen : pe.lengthM;
        if (pe.fromNodeId === nodeId && pMin <= 35) return tr;
        if (pe.toNodeId === nodeId && pMax >= pe.lengthM - 35) return tr;
        rem -= occLen;
      }
    }
  }
  return null;
}

/**
 * 手動運転時に現在エッジの出口ノードから次に進む物理連続エッジを選ぶ。
 */
function chooseManualNextEdge(
  graph: TrackGraph,
  curEdge: TrackEdge,
  curReversed: boolean,
  manualSwitchOverrides?: Record<string, string>,
  traveledEdges?: Array<{ edgeId: string; reversed: boolean; lengthM: number }>,
  isReversing = false,
): { edge: TrackEdge; reversed: boolean } | null {
  const exitNodeId = getEdgeExitNodeId(curEdge, curReversed);
  const inTan = edgeUnitTangentAtNode(curEdge, exitNodeId, true);
  const smoothCands: Array<{ edge: TrackEdge; reversed: boolean; dot: number }> = [];

  for (const ne of graph.edges) {
    if (ne.id === curEdge.id) continue;
    if (ne.fromNodeId !== exitNodeId && ne.toNodeId !== exitNodeId) continue;
    const reversed = ne.toNodeId === exitNodeId;
    const outTan = edgeUnitTangentAtNode(ne, exitNodeId, false);
    const dot = inTan.x * outTan.x + inTan.y * outTan.y;
    if (dot < -0.15) continue;
    smoothCands.push({ edge: ne, reversed, dot });
  }
  if (smoothCands.length === 0) return null;

  // 1) 指令の手動分岐器指定があれば最優先
  const manualTargetEdgeId = manualSwitchOverrides?.[exitNodeId];
  if (manualTargetEdgeId) {
    const picked = smoothCands.find((c) => c.edge.id === manualTargetEdgeId);
    if (picked) return { edge: picked.edge, reversed: picked.reversed };
  }

  // 2) 退行時はホームまたは直近通過エッジを優先して前駅へ自然に戻す
  if (isReversing) {
    const platCand = smoothCands.find((c) => c.edge.edgeRole === "platform");
    if (platCand) return { edge: platCand.edge, reversed: platCand.reversed };
    if (traveledEdges && traveledEdges.length > 0) {
      const prevIds = new Set(traveledEdges.map((te) => te.edgeId));
      const histCand = smoothCands.find((c) => prevIds.has(c.edge.id));
      if (histCand) return { edge: histCand.edge, reversed: histCand.reversed };
    }
  }

  // 3) それ以外は最も直線的な開通方向
  smoothCands.sort((a, b) => b.dot - a.dot);
  return { edge: smoothCands[0].edge, reversed: smoothCands[0].reversed };
}

export interface TurnbackTakeoverCandidate {
  trainId: string;
  number: string;
  trainClass: TrainClass;
  direction: "outbound" | "inbound";
  departureSec: number;
  originalPlatform: number;
  willChangePlatform: boolean;
  fromStopIndex: number;
  destinationName: string;
  originalTrainsetId?: string;
  originalDutyNumber?: string;
}

/**
 * 指定駅（到着番線 arrivalPlatformNodeId）で折返す際に引き継ぎ可能な既存未発車列車候補を返す。
 */
export function getTurnbackTakeoverCandidates(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
  arrivalPlatformNodeId: string,
): TurnbackTakeoverCandidate[] {
  const srcTr = sim.trains.find((t) => t.trainId === trainId);
  const arrNode = getNodeById(graph, arrivalPlatformNodeId);
  if (!srcTr || !arrNode) return [];
  const arrGroupId = getNodeGroupId(graph, arrivalPlatformNodeId);
  const arrPlat = arrNode.platformNumber ?? 1;
  const out: TurnbackTakeoverCandidate[] = [];

  for (const cand of sim.trains) {
    if (cand.trainId === trainId || cand.cancelled || cand.status !== "scheduled") continue;
    if (cand.isDeadhead) continue;
    const stopIdx = cand.effectiveStops.findIndex(
      (s, idx) => idx < cand.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === arrGroupId,
    );
    if (stopIdx < 0) continue;
    const nextStop = cand.effectiveStops[stopIdx + 1];
    if (!nextStop) continue;
    // 到着番線から次駅へ物理到達できる列車のみ候補に含める（ワープ防止）
    const routeCheck = computeRoutePathWithWaypoints(graph, arrivalPlatformNodeId, nextStop.nodeId, [], {
      allowSwitchback: false,
    });
    if (!routeCheck || routeCheck.length === 0) continue;
    const st = cand.effectiveStops[stopIdx];
    const destStop = cand.effectiveStops[cand.effectiveStops.length - 1];
    const destNode = getNodeById(graph, destStop.nodeId);
    out.push({
      trainId: cand.trainId,
      number: cand.number,
      trainClass: cand.trainClass,
      direction: cand.direction,
      departureSec: st.departureSec,
      originalPlatform: st.platform,
      willChangePlatform: st.nodeId !== arrivalPlatformNodeId || st.platform !== arrPlat,
      fromStopIndex: stopIdx,
      destinationName: destNode?.name ?? destStop.nodeId,
      originalTrainsetId: cand.trainsetId,
      originalDutyNumber: cand.dutyNumber,
    });
  }

  out.sort((a, b) => {
    const aOpp = a.direction !== srcTr.direction ? 0 : 1;
    const bOpp = b.direction !== srcTr.direction ? 0 : 1;
    if (aOpp !== bOpp) return aOpp - bOpp;
    return a.departureSec - b.departureSec;
  });
  return out;
}

/**
 * 指定の物理ホームノードから新規折返し列車で到達可能な終着駅候補を返す。
 */
export function getTurnbackDestinationCandidates(
  graph: TrackGraph,
  fromNodeId: string,
): Array<{ groupId: string; name: string; nodeId: string; km: number }> {
  const fromGroupId = getNodeGroupId(graph, fromNodeId);
  const groups = getStationDisplayGroups(graph).filter((g) => g.kind === "station" && g.id !== fromGroupId);
  const out: Array<{ groupId: string; name: string; nodeId: string; km: number }> = [];
  for (const g of groups) {
    let bestNodeId: string | null = null;
    for (const nid of g.nodeIds) {
      const p = computeRoutePathWithWaypoints(graph, fromNodeId, nid, [], { allowSwitchback: false });
      if (p && p.length > 0) {
        bestNodeId = nid;
        break;
      }
    }
    if (bestNodeId) {
      out.push({ groupId: g.id, name: g.name, nodeId: bestNodeId, km: g.km });
    }
  }
  return out;
}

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
      state.manualSignalOverrides,
    );

    const emgActive = state.incidents.some((inc) => !inc.resolved && inc.type === "EMERGENCY_STOP");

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

      // 手動特殊運転モード（退行運転・無閉塞運転・手動進路制御・自動速度制限）
      if (train.manualMode && train.edgeId) {
        let mEdge = edgeById.get(train.edgeId);
        if (!mEdge) continue;
        train.pacingActive = false;

        const wantProceed = train.manualCommand === "proceed" && !emgActive;
        if (!wantProceed) {
          train.speedKmh = Math.max(0, train.speedKmh - mpsToKmh(SERVICE_DECEL_MPS2 * step));
          train.targetSpeedKmh = 0;
          train.status = train.speedKmh <= 0.1 ? "stopped" : "running";
          train.limitReason = emgActive
            ? "防護無線抑止（手動）"
            : train.manualReverse
              ? "退行停止中（手動発車待ち）"
              : "手動停止中";
          continue;
        }

        const mLut = getCachedArcLengthTable(mEdge);
        const mSample = sampleByDistance(mLut, train.distanceOnEdgeM);
        const curProg = train.edgeReversed
          ? mEdge.lengthM - train.distanceOnEdgeM
          : train.distanceOnEdgeM;

        // 不通区間内からの退行退避は 15km/h 許可、通常の退行/信号無視は自動 25km/h 制限
        const onSuspendedEdge = state.incidents.some(
          (inc) =>
            !inc.resolved &&
            inc.type === "LINE_SUSPENSION" &&
            (inc.slowLimitKmh ?? 0) === 0 &&
            getIncidentAffectedEdgeIds(inc).includes(mEdge!.id),
        );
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

        // 物理衝突防止（同一エッジ前方の他列車手前で必ず停止）
        let nearestSameEdgeM = Number.POSITIVE_INFINITY;
        for (const other of state.trains) {
          if (other.trainId === train.trainId || other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
          if (other.edgeId !== mEdge.id) continue;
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

        // 退行運転で駅ホームエッジ（進行側半エッジ）へ進入したら、ホーム停止目標へ自動減速・帰着停車
        let dockingPlatformNodeId: string | null = null;
        let dockingStopProgM: number | undefined;
        if (train.manualReverse && mEdge.edgeRole === "platform") {
          const entryNode = nodeById.get(getEdgeEntryNodeId(mEdge, train.edgeReversed));
          if (entryNode?.kind === "station") {
            const stopP = computePlatformStopProgressM(graph, mEdge, train.edgeReversed);
            if (curProg <= stopP + 6) {
              dockingPlatformNodeId = entryNode.id;
              dockingStopProgM = stopP;
              const remDock = Math.max(0, stopP - curProg);
              const dockCap = remDock <= 3 ? 0 : computeSafeTargetSpeedKmh(remDock, SERVICE_DECEL_MPS2 * 0.9);
              if (dockCap < targetKmh) {
                targetKmh = dockCap;
                mLimitReason = `退行帰着減速（${entryNode.name}）`;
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
            !train.manualReverse &&
            state.incidents.some(
              (inc) =>
                !inc.resolved &&
                inc.type === "LINE_SUSPENSION" &&
                (inc.slowLimitKmh ?? 0) === 0 &&
                getIncidentAffectedEdgeIds(inc).includes(nextChoice.edge.id),
            );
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

          // 新エッジが駅ホーム（進行側半エッジ）なら次イテレーションで停止目標を計算
          if (train.manualReverse && mEdge.edgeRole === "platform") {
            const enNode = nodeById.get(getEdgeEntryNodeId(mEdge, train.edgeReversed));
            if (enNode?.kind === "station") {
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
          train.limitReason = `退行帰着停車（${formatNodeDisplayName(graph, dockingPlatformNodeId)}）`;
          train.actualTrail = [
            ...train.actualTrail,
            { timeSec: state.timeSec, km: train.km, nodeId: dockingPlatformNodeId },
          ];
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "ok",
            `列車 ${train.number} が退行運転により「${formatNodeDisplayName(graph, dockingPlatformNodeId)}」へ帰着停車しました（折返し運用割当が可能）。`,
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
 * 山切り・折返し・退行帰着した列車に対し、既存運用の引き継ぎ（出発番線変更対応）
 * または新規折返し列車の作成・割当をワープゼロの物理検証付きで適用する。
 */
function applyTurnbackAssignment(
  state: SimulationState,
  graph: TrackGraph,
  tr: TrainRuntimeState,
  assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }>,
): { ok: boolean; message: string } {
  const arrNodeId =
    tr.manualArrivedNodeId ??
    tr.shortTurnNodeId ??
    tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId;
  const arrNode = arrNodeId ? getNodeById(graph, arrNodeId) : undefined;
  if (!arrNodeId || !arrNode) {
    return { ok: false, message: "折返し先の物理ホームが特定できません。" };
  }
  const arrGroupId = getNodeGroupId(graph, arrNodeId);
  const arrPlat = arrNode.platformNumber ?? 1;

  // 退行帰着または停車中の列車へ直接割当する場合、現在ホーム位置をそのまま終着記録して無ワープ引継ぎ可能にする
  if (
    tr.status === "stopped" &&
    tr.edgeId &&
    (tr.manualArrivedNodeId === arrNodeId ||
      tr.effectiveStops[tr.currentStopIndex]?.nodeId === arrNodeId)
  ) {
    const curEdge = graph.edges.find((e) => e.id === tr.edgeId);
    if (curEdge && curEdge.edgeRole === "platform") {
      const arrProg = tr.edgeReversed
        ? curEdge.lengthM - tr.distanceOnEdgeM
        : tr.distanceOnEdgeM;
      tr.arrivedPlatformEdgeId = curEdge.id;
      tr.arrivedPlatformReversed = tr.edgeReversed;
      tr.arrivedPlatformProgM = arrProg;
    }
    tr.effectiveStops = tr.effectiveStops.slice(0, Math.max(1, tr.currentStopIndex + 1));
    if (tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId !== arrNodeId) {
      tr.effectiveStops.push({
        nodeId: arrNodeId,
        arrivalSec: Math.round(state.timeSec),
        departureSec: Math.round(state.timeSec),
        pass: false,
        platform: arrPlat,
        turnback: true,
      });
    }
    tr.shortTurnNodeId = arrNodeId;
    tr.status = "returned";
    tr.speedKmh = 0;
    tr.edgeId = null;
    tr.manualMode = false;
    tr.manualReverse = false;
    tr.manualCommand = undefined;
    tr.arrivedAtSec = tr.arrivedAtSec ?? state.timeSec;
  }

  // 元々紐付いていた旧次列車が他駅出発なら、無編成ワープを防ぐため抑止・手配待ちへ切り離す
  const detachOldNextTrain = (newNextTrainId: string) => {
    if (!tr.nextTrainId || tr.nextTrainId === newNextTrainId) return;
    const oldNext = state.trains.find((t) => t.trainId === tr.nextTrainId);
    if (oldNext && oldNext.status === "scheduled" && !oldNext.cancelled) {
      oldNext.previousTrainId = undefined;
      oldNext.heldByUser = true;
      oldNext.limitReason = "充当編成振替済（手配待ち）";
    }
  };

  if (assignment.mode === "takeover") {
    const target = state.trains.find((t) => t.trainId === assignment.targetTrainId);
    if (!target || target.cancelled || target.status !== "scheduled") {
      return { ok: false, message: "引き継ぎ対象の未発車列車が見つかりません。" };
    }
    const stopIdx = target.effectiveStops.findIndex(
      (s, idx) => idx < target.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === arrGroupId,
    );
    if (stopIdx < 0) {
      return {
        ok: false,
        message: `列車 ${target.number} は「${arrNode.name}」を通らないため引き継げません。`,
      };
    }

    const slicedStops = target.effectiveStops.slice(stopIdx).map((s) => ({ ...s }));
    const overridePlat = assignment.overrideDeparturePlatform !== false;
    const origPlat = slicedStops[0].platform;
    if (overridePlat) {
      slicedStops[0].nodeId = arrNodeId;
      slicedStops[0].platform = arrPlat;
      slicedStops[0].pass = false;
    }

    const startNodeId = slicedStops[0].nodeId;
    if (startNodeId !== arrNodeId) {
      return {
        ok: false,
        message: `出発番線（${formatNodeDisplayName(graph, startNodeId)}）が到着番線（${formatNodeDisplayName(graph, arrNodeId)}）と一致しません（ワープ防止）。`,
      };
    }

    const nextStop = slicedStops[1];
    if (!nextStop) {
      return { ok: false, message: "折返し先の次駅が存在しません。" };
    }
    const checkPath = computeRoutePathWithWaypoints(graph, arrNodeId, nextStop.nodeId, [], {
      allowSwitchback: false,
    });
    if (!checkPath || checkPath.length === 0) {
      return {
        ok: false,
        message: `${formatNodeDisplayName(graph, arrNodeId)} から ${formatNodeDisplayName(graph, nextStop.nodeId)} への開通経路がありません（ワープ防止）。`,
      };
    }

    const nextLegPaths = resolveTrainLegPaths(graph, slicedStops);
    if (nextLegPaths.some((lp) => lp.length === 0)) {
      return { ok: false, message: "引き継ぎ後の停車駅間に開通経路がありません。" };
    }

    // ターゲット列車の旧前列車リンクを解除
    if (target.previousTrainId && target.previousTrainId !== tr.trainId) {
      const oldPrev = state.trains.find((t) => t.trainId === target.previousTrainId);
      if (oldPrev && oldPrev.nextTrainId === target.trainId) {
        oldPrev.nextTrainId = undefined;
      }
    }

    detachOldNextTrain(target.trainId);

    target.effectiveStops = slicedStops;
    target.legPaths = nextLegPaths;
    target.currentStopIndex = 0;
    target.currentLegStepIndex = 0;
    target.previousTrainId = tr.trainId;
    target.trainsetId = tr.trainsetId;
    target.dutyNumber = tr.dutyNumber;
    target.cars = tr.cars;
    target.heldByUser = false;
    target.position = { ...arrNode.position };
    target.km = arrNode.km;
    tr.nextTrainId = target.trainId;

    const platNote = origPlat !== arrPlat ? `（出発番線 ${origPlat}→${arrPlat}番線へ変更）` : "";
    return {
      ok: true,
      message: `運用振替: ${tr.number} 折返し編成へ ${target.number}（${formatNodeDisplayName(graph, arrNodeId)}発）を割当しました${platNote}。`,
    };
  }

  // mode === "create_new": 新規折返し列車を物理経路から自動生成して割当
  const destNode = getNodeById(graph, assignment.destinationNodeId);
  if (!destNode) {
    return { ok: false, message: "折返し先の終着駅が見つかりません。" };
  }
  const fullPath = computeRoutePathWithWaypoints(graph, arrNodeId, destNode.id, [], {
    allowSwitchback: false,
  });
  if (!fullPath || fullPath.length === 0) {
    return {
      ok: false,
      message: `${formatNodeDisplayName(graph, arrNodeId)} から ${formatNodeDisplayName(graph, destNode.id)} への開通経路がありません（ワープ防止）。`,
    };
  }

  // 経路上の全駅ノード（始発・途中駅・終着）を抽出して停車駅列を構築
  const seqNodes: TrackNode[] = [arrNode];
  const seenGroups = new Set<string>([arrGroupId]);
  for (const step of fullPath) {
    const nd = getNodeById(graph, step.toNodeId);
    if (!nd || nd.kind !== "station") continue;
    const gId = getNodeGroupId(graph, nd.id);
    if (seenGroups.has(gId)) continue;
    seenGroups.add(gId);
    seqNodes.push(nd);
  }
  if (seqNodes[seqNodes.length - 1].id !== destNode.id) {
    const destGId = getNodeGroupId(graph, destNode.id);
    if (getNodeGroupId(graph, seqNodes[seqNodes.length - 1].id) === destGId) {
      seqNodes[seqNodes.length - 1] = destNode;
    } else {
      seqNodes.push(destNode);
    }
  }
  if (seqNodes.length < 2) {
    return { ok: false, message: "折返し列車の停車駅が不足しています。" };
  }

  const cls: TrainClass = assignment.trainClass ?? (tr.trainClass === "deadhead" ? "local" : tr.trainClass);
  const direction: "outbound" | "inbound" = destNode.km >= arrNode.km ? "outbound" : "inbound";
  const baseDep = Math.max(
    Math.round(assignment.departureSec),
    Math.round((tr.arrivedAtSec ?? tr.effectiveStops[tr.effectiveStops.length - 1]?.arrivalSec ?? state.timeSec) + 60),
  );

  const stops: TrainStop[] = [];
  let cursor = baseDep;
  for (let i = 0; i < seqNodes.length; i++) {
    const nd = seqNodes[i];
    const isEnd = i === 0 || i === seqNodes.length - 1;
    if (i > 0) {
      const segPath = computeRoutePathWithWaypoints(graph, seqNodes[i - 1].id, nd.id, [], {
        allowSwitchback: false,
      });
      if (!segPath || segPath.length === 0) {
        return { ok: false, message: "折返し経路の途中駅間が接続できません。" };
      }
      cursor += computePhysicsLegTravelSec(segPath, cls, true, true, cursor);
    }
    const arrSec = cursor;
    const dwell = isEnd ? 30 : 25;
    const depSec = i === 0 ? arrSec : arrSec + dwell;
    cursor = depSec;
    stops.push({
      nodeId: nd.id,
      arrivalSec: arrSec,
      departureSec: depSec,
      pass: false,
      platform: nd.platformNumber ?? 1,
      turnback: i === seqNodes.length - 1,
    });
  }

  const legPaths = resolveTrainLegPaths(graph, stops);
  if (legPaths.some((lp) => lp.length === 0)) {
    return { ok: false, message: "新規折返し列車の物理経路生成に失敗しました。" };
  }

  const extraSeq = state.trains.length + 1;
  const newTrainId = `tr-turnback-${extraSeq}-${Math.round(state.timeSec)}`;
  const newNumber = assignment.number?.trim() || `臨${900 + extraSeq}M`;

  detachOldNextTrain(newTrainId);

  const newRuntime: TrainRuntimeState = {
    trainId: newTrainId,
    number: newNumber,
    trainClass: cls,
    direction,
    cars: tr.cars,
    trainsetId: tr.trainsetId,
    dutyNumber: tr.dutyNumber,
    isDeadhead: cls === "deadhead",
    originDepotNodeId: tr.originDepotNodeId,
    returnDepotNodeId: tr.returnDepotNodeId,
    status: "scheduled",
    edgeId: null,
    edgeReversed: false,
    edgeT: 0,
    distanceOnEdgeM: 0,
    km: arrNode.km,
    speedKmh: 0,
    targetSpeedKmh: 0,
    delaySec: 0,
    currentStopIndex: 0,
    dwellRemainingSec: 0,
    pacingActive: false,
    heldByUser: false,
    faulted: false,
    cancelled: false,
    effectiveStops: stops,
    actualTrail: [],
    signalLimitKmh: 0,
    limitReason: "折返し発車待機",
    position: { ...arrNode.position },
    headingRad: arrNode.orientationRad ?? (direction === "outbound" ? 0 : Math.PI),
    passengers: cls === "deadhead" ? 0 : Math.round(tr.cars * 145 * 0.5),
    legPaths,
    currentLegStepIndex: 0,
    traveledEdges: [],
    passedSignalSinceStation: false,
    previousTrainId: tr.trainId,
  };

  const newSched: TrainSchedule = {
    id: newTrainId,
    number: newNumber,
    name: `臨時折返し（${arrNode.name}→${destNode.name}）`,
    trainClass: cls,
    direction,
    cars: tr.cars,
    capacity: cls === "deadhead" ? 0 : tr.cars * 145,
    trainsetId: tr.trainsetId,
    dutyNumber: tr.dutyNumber,
    isDeadhead: cls === "deadhead",
    stops: stops.map((s) => ({ ...s })),
  };

  tr.nextTrainId = newTrainId;
  state.trains.push(newRuntime);
  state.timetable = {
    ...state.timetable,
    trains: [...state.timetable.trains, newSched],
  };

  return {
    ok: true,
    message: `臨時折返し作成: ${newNumber}（${formatNodeDisplayName(graph, arrNodeId)} → ${formatNodeDisplayName(graph, destNode.id)}）を ${tr.number} の次運用へ割当しました。`,
  };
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
    manualSignalOverrides: prev.manualSignalOverrides ? { ...prev.manualSignalOverrides } : undefined,
    manualSwitchOverrides: prev.manualSwitchOverrides ? { ...prev.manualSwitchOverrides } : undefined,
    trains: prev.trains.map((t) => ({
      ...t,
      effectiveStops: t.effectiveStops.map((s) => ({ ...s })),
      traveledEdges: t.traveledEdges ? [...t.traveledEdges] : [],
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

    case "HOLD_AT_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "returned") break;
      const stop = tr.effectiveStops[action.stopIndex];
      if (!stop) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", "指定した抑止駅が見つかりません。");
        break;
      }
      if (action.stopIndex < tr.currentStopIndex) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number}: 指定駅はすでに通過・発車済みです。`,
        );
        break;
      }
      if (action.stopIndex === tr.currentStopIndex && tr.status === "stopped") {
        tr.heldByUser = true;
        tr.status = "held";
        tr.speedKmh = 0;
        tr.limitReason = "指定駅抑止中";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number} を現在停車中の「${formatNodeDisplayName(graph, stop.nodeId)}」で抑止しました。`,
        );
        break;
      }
      const prevPass = stop.pass;
      const prevDep = stop.departureSec;
      stop.holdOnArrival = true;
      if (stop.pass) {
        stop.pass = false;
        stop.departureSec = Math.max(stop.departureSec, stop.arrivalSec + 30);
      }
      const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
      if (!rec.ok) {
        stop.holdOnArrival = false;
        stop.pass = prevPass;
        stop.departureSec = prevDep;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `指定駅抑止不可: ${rec.reason}`);
        break;
      }
      tr.legPaths = rec.legPaths;
      tr.currentLegStepIndex = rec.currentLegStepIndex;
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `列車 ${tr.number} に「${formatNodeDisplayName(graph, stop.nodeId)}」での到着抑止を予約しました。`,
      );
      break;
    }

    case "CANCEL_HOLD_AT_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const stop = tr?.effectiveStops[action.stopIndex];
      if (tr && stop && stop.holdOnArrival) {
        stop.holdOnArrival = false;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `列車 ${tr.number} の「${formatNodeDisplayName(graph, stop.nodeId)}」抑止予約を解除しました。`,
        );
      }
      break;
    }

    case "CHANGE_PASSING_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = getNodeById(graph, action.stationNodeId);
      if (tr && st && st.hasPassingSiding) {
        const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
        const backupStops = tr.effectiveStops.map((s) => ({ ...s }));
        tr.effectiveStops = tr.effectiveStops.map((s, idx) => {
          if (idx <= tr.currentStopIndex) return s;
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
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          tr.effectiveStops = backupStops;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `待避変更不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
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
      if (!tr || !st || tr.cancelled || tr.status === "returned") break;

      const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
      const minAllowedIdx =
        tr.status === "scheduled"
          ? 1
          : tr.status === "stopped"
            ? Math.max(1, tr.currentStopIndex)
            : Math.max(1, tr.currentStopIndex + 1);

      let idx =
        action.stopIndex !== undefined &&
        action.stopIndex >= minAllowedIdx &&
        action.stopIndex < tr.effectiveStops.length
          ? action.stopIndex
          : -1;
      if (idx < 0) {
        idx = tr.effectiveStops.findIndex((s, i) => {
          if (i < minAllowedIdx) return false;
          const sn = getNodeById(graph, s.nodeId);
          return (sn?.stationGroupId ?? sn?.depotGroupId ?? s.nodeId) === targetGroupId;
        });
      }
      if (idx < minAllowedIdx) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `山切り不可: 列車 ${tr.number} は「${st.name}」をすでに通過・発車済み、または経路上にありません（逆走・ワープ防止）。`,
        );
        break;
      }

      const backupStops = tr.effectiveStops.map((s) => ({ ...s }));
      const nextStops = tr.effectiveStops.slice(0, idx + 1).map((s, i, arr) => ({
        ...s,
        pass: i === arr.length - 1 ? false : s.pass,
        turnback: i === arr.length - 1,
      }));
      // 具体的な物理番線ノードが指定され、かつ同駅グループ内ならその番線へ変更も検証する
      if (
        st.kind === "station" &&
        st.platformNumber !== undefined &&
        nextStops[idx].nodeId !== st.id &&
        getNodeGroupId(graph, nextStops[idx].nodeId) === targetGroupId &&
        !(tr.status === "stopped" && idx === tr.currentStopIndex)
      ) {
        nextStops[idx].nodeId = st.id;
        nextStops[idx].platform = st.platformNumber;
      }

      tr.effectiveStops = nextStops;
      const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
      if (!rec.ok) {
        tr.effectiveStops = backupStops;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `山切り不可: ${rec.reason}`);
        break;
      }
      tr.legPaths = rec.legPaths;
      tr.currentLegStepIndex = rec.currentLegStepIndex;
      tr.shortTurnNodeId = tr.effectiveStops[idx].nodeId;
      tr.delaySec = Math.max(0, tr.delaySec - 60);

      // 現在すでにその駅に停車中の場合は即座に終着扱いとして無ワープ引継ぎ可能にする
      if (tr.status === "stopped" && idx === tr.currentStopIndex) {
        const curEdge = tr.edgeId ? graph.edges.find((e) => e.id === tr.edgeId) : undefined;
        if (curEdge && curEdge.edgeRole === "platform") {
          const arrProg = tr.edgeReversed
            ? curEdge.lengthM - tr.distanceOnEdgeM
            : tr.distanceOnEdgeM;
          tr.arrivedPlatformEdgeId = curEdge.id;
          tr.arrivedPlatformReversed = tr.edgeReversed;
          tr.arrivedPlatformProgM = arrProg;
        }
        tr.status = "returned";
        tr.speedKmh = 0;
        tr.edgeId = null;
        tr.arrivedAtSec = tr.arrivedAtSec ?? state.timeSec;
      }

      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `列車 ${tr.number} を「${formatNodeDisplayName(graph, tr.shortTurnNodeId)}」で山切り（途中折返し）に設定。`,
      );

      if (action.assignment && action.assignment.mode !== "none") {
        const asgn = applyTurnbackAssignment(state, graph, tr, action.assignment);
        state.logs = appendLog(state.logs, state.timeSec, asgn.ok ? "ok" : "warn", asgn.message);
      }
      break;
    }

    case "ASSIGN_TURNBACK_DUTY": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled) break;
      const asgn = applyTurnbackAssignment(state, graph, tr, action.assignment);
      state.logs = appendLog(state.logs, state.timeSec, asgn.ok ? "ok" : "warn", asgn.message);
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
        tr.manualMode = false;
        tr.manualReverse = false;
        tr.manualCommand = undefined;
        tr.manualDriveMode = "auto";
        tr.manualSignalOverride = false;
        tr.manualScope = undefined;
        tr.manualOverrideUntilSec = undefined;
        tr.manualOverrideReason = undefined;
        tr.autoOvertakeBypassUntilSec = undefined;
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
      if (tr && !tr.cancelled && tr.status !== "returned" && st && st.pass && action.stopIndex > tr.currentStopIndex) {
        const prevDep = st.departureSec;
        st.pass = false;
        st.departureSec = Math.max(st.arrivalSec + (action.dwellSec ?? 35), st.departureSec);
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          st.pass = true;
          st.departureSec = prevDep;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `臨時停車不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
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
        !tr.cancelled &&
        tr.status !== "returned" &&
        st &&
        !st.pass &&
        !st.switchback &&
        action.stopIndex > tr.currentStopIndex &&
        action.stopIndex < tr.effectiveStops.length - 1
      ) {
        const prevDep = st.departureSec;
        st.pass = true;
        st.departureSec = st.arrivalSec;
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          st.pass = false;
          st.departureSec = prevDep;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `臨時通過不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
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
        const prevNodeId = curStop.nodeId;
        const prevPlat = curStop.platform;
        curStop.nodeId = targetNode.id;
        curStop.platform = action.platform;
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          curStop.nodeId = prevNodeId;
          curStop.platform = prevPlat;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `番線変更不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        state.logs = appendLog(state.logs, state.timeSec, "info", `番線変更: ${tr.number} を ${targetNode.name} ${action.platform}番線 へ変更。`);
      }
      break;
    }

    case "SET_TRAIN_MANUAL_DRIVE_MODE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "returned") {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          "[指令] 終了・運休済みの列車は運転モードを変更できません。",
        );
        break;
      }
      if (action.mode === "auto") {
        revertTrainManualModeToAuto(tr, graph, state, action.reason ?? "手動解除", false);
        break;
      }
      if (action.mode === "manual_route") {
        const scope: ManualOperationScope = action.scope ?? "until_turnback";
        tr.manualDriveMode = "manual_route";
        tr.manualSignalOverride = false;
        tr.manualScope = scope;
        if (scope === "timed") {
          const dur = Math.max(15, Math.min(1800, Math.round(action.durationSec ?? 180)));
          tr.manualOverrideUntilSec = state.timeSec + dur;
        } else {
          tr.manualOverrideUntilSec = undefined;
        }
        tr.manualOverrideReason = action.reason;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `[指令] 列車 ${tr.number} を 手動進路 へ切替（スコープ: ${formatManualScopeLabel(scope, tr.manualOverrideUntilSec, state.timeSec)}${action.reason ? ` / ${action.reason}` : ""}）。`,
        );
        break;
      }
      // action.mode === "non_block"
      if (!action.confirmed) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `[指令拒否] 列車 ${tr.number} の無閉塞運転には「閉塞信号無視・衝突リスクあり」の確認が必要です。`,
        );
        break;
      }
      if (tr.speedKmh > MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH + 0.5) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `[指令拒否] 列車 ${tr.number} は走行速度 ${Math.round(tr.speedKmh)}km/h のため無閉塞運転へ切替不可（25km/h以下または停車中のみ可）。`,
        );
        break;
      }
      const scope: ManualOperationScope = action.scope ?? "timed";
      tr.manualDriveMode = "non_block";
      tr.manualSignalOverride = true;
      tr.manualScope = scope;
      if (scope === "timed") {
        const dur = Math.max(15, Math.min(1800, Math.round(action.durationSec ?? 180)));
        tr.manualOverrideUntilSec = state.timeSec + dur;
      } else {
        tr.manualOverrideUntilSec = undefined;
      }
      tr.manualOverrideReason = action.reason ?? "閉塞支障・手動誘導";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `[指令] 列車 ${tr.number} を 無閉塞運転（${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h上限）へ切替（スコープ: ${formatManualScopeLabel(scope, tr.manualOverrideUntilSec, state.timeSec)} / 閉塞信号無視・衝突注意）。`,
      );
      break;
    }

    case "CLEAR_ALL_NON_BLOCK": {
      let cleared = 0;
      for (const tr of state.trains) {
        if (tr.cancelled || tr.status === "returned") continue;
        if (getTrainEffectiveManualMode(tr) !== "non_block") continue;
        if (tr.manualMode) {
          tr.manualSignalOverride = false;
          tr.manualDriveMode = "manual_route";
          tr.manualOverrideUntilSec = undefined;
        } else {
          tr.manualDriveMode = "auto";
          tr.manualSignalOverride = false;
          tr.manualScope = undefined;
          tr.manualOverrideUntilSec = undefined;
          tr.manualOverrideReason = undefined;
          tr.autoOvertakeBypassUntilSec = undefined;
          tr.limitReason = "無閉塞一括解除";
        }
        cleared++;
      }
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        cleared > 0 ? "ok" : "info",
        cleared > 0
          ? `[指令] 無閉塞運転を一括解除しました（${cleared}本）。`
          : "[指令] 無閉塞運転中の列車はありません。",
      );
      break;
    }

    case "REVERT_ALL_MANUAL_TO_AUTO": {
      let reverted = 0;
      let keptReversing = 0;
      for (const tr of state.trains) {
        if (tr.cancelled || tr.status === "returned") continue;
        if (getTrainEffectiveManualMode(tr) === "auto") continue;
        const ok = revertTrainManualModeToAuto(tr, graph, state, "全自動復帰", false);
        if (ok) reverted++;
        else keptReversing++;
      }
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        keptReversing > 0 ? "warn" : "ok",
        `[指令] 全自動復帰を実行しました（復帰 ${reverted}本${keptReversing > 0 ? ` / 退行・経路未接続で停止維持 ${keptReversing}本` : ""}）。`,
      );
      break;
    }

    case "TOGGLE_MANUAL_MODE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", "在線中（出庫済み）の列車のみ手動運転モードへ切替できます。");
        break;
      }
      if (action.enabled) {
        tr.manualMode = true;
        tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
        tr.manualScope = tr.manualScope ?? "train";
        tr.manualCommand = "stop";
        tr.heldByUser = false;
        tr.limitReason = "手動運転モード（停止・指示待ち）";
        state.logs = appendLog(state.logs, state.timeSec, "info", `[指令] 列車 ${tr.number} を手動特殊運転モードへ切替しました。`);
      } else {
        if (tr.manualReverse) {
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "warn",
            `列車 ${tr.number} は退行向きのまま自動復帰できません。進行方向を元に戻すか、駅帰着後に折返し運用を割当してください。`,
          );
          break;
        }
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "warn",
            `自動運転復帰不可: ${rec.reason}（駅へ戻して折返し割当してください）`,
          );
          break;
        }
        tr.manualMode = false;
        tr.manualCommand = undefined;
        tr.manualSignalOverride = false;
        tr.manualDriveMode = "auto";
        tr.manualScope = undefined;
        tr.manualOverrideUntilSec = undefined;
        tr.manualOverrideReason = undefined;
        tr.autoOvertakeBypassUntilSec = undefined;
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        tr.status = "running";
        tr.limitReason = "自動運転復帰";
        state.logs = appendLog(state.logs, state.timeSec, "ok", `[指令] 列車 ${tr.number} を自動運転モードへ復帰しました。`);
      }
      break;
    }

    case "MANUAL_REVERSE_DIRECTION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned") break;
      const rev = reverseTrainInPlace(tr, graph);
      if (!rev.ok) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", `進行方向反転不可: ${rev.reason}`);
        break;
      }
      tr.manualMode = true;
      tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
      tr.manualScope = tr.manualScope ?? "train";
      tr.manualReverse = !tr.manualReverse;
      tr.manualCommand = "stop";
      tr.heldByUser = false;
      tr.status = "stopped";
      tr.speedKmh = 0;
      tr.limitReason = tr.manualReverse
        ? `退行方向へ反転完了（手動発車待ち・自動${MANUAL_REVERSE_SPEED_LIMIT_KMH}k制限）`
        : "順方向へ反転完了（手動発車待ち）";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `[指令] 列車 ${tr.number} の進行方向を${tr.manualReverse ? `退行（逆走・自動${MANUAL_REVERSE_SPEED_LIMIT_KMH}km/h制限）` : "順方向"}へ反転しました（エンド交換・ワープなし）。`,
      );
      break;
    }

    case "MANUAL_DRIVE_COMMAND": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) break;
      tr.manualMode = true;
      tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
      tr.manualCommand = action.command;
      tr.heldByUser = false;
      if (action.command === "proceed" && !tr.faulted) {
        tr.status = "running";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `[指令] 列車 ${tr.number} に手動発車（${tr.manualReverse ? `退行 ${MANUAL_REVERSE_SPEED_LIMIT_KMH}km/h制限` : tr.manualSignalOverride ? `無閉塞 ${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h制限` : "手動運転"}）を指令しました。`,
        );
      } else {
        tr.limitReason = "手動停止指令";
        state.logs = appendLog(state.logs, state.timeSec, "info", `[指令] 列車 ${tr.number} に手動停止を指令しました。`);
      }
      break;
    }

    case "TOGGLE_SIGNAL_OVERRIDE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned") break;
      tr.manualMode = true;
      tr.manualSignalOverride = action.enabled;
      tr.manualDriveMode = action.enabled ? "non_block" : "manual_route";
      tr.manualScope = tr.manualScope ?? "train";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        action.enabled ? "warn" : "ok",
        action.enabled
          ? `[指令] 列車 ${tr.number} に信号無視（無閉塞運転・自動${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h制限）を許可しました。`
          : `[指令] 列車 ${tr.number} の信号無視許可を解除しました。`,
      );
      break;
    }

    case "SET_MANUAL_SIGNAL": {
      const sig = graph.signals?.find((s) => s.id === action.signalId);
      if (!sig) break;
      const nextMap = { ...(state.manualSignalOverrides ?? {}) };
      if (action.mode === "auto") {
        delete nextMap[sig.id];
        state.logs = appendLog(state.logs, state.timeSec, "ok", `信号機「${sig.name}」を自動連動へ戻しました。`);
      } else {
        nextMap[sig.id] = action.mode;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          action.mode === "R" ? "warn" : "info",
          `信号機「${sig.name}」を手動現示（${action.mode}）へ切替しました。`,
        );
      }
      state.manualSignalOverrides = Object.keys(nextMap).length > 0 ? nextMap : undefined;
      break;
    }

    case "SET_MANUAL_SWITCH": {
      const nd = getNodeById(graph, action.nodeId);
      if (!nd) break;
      const occupant = findTrainOccupyingSwitchNode(graph, state.trains, nd.id);
      if (occupant) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `分岐器転換不可: 列車 ${occupant.number} が分岐器「${nd.name}」上に在線中のため鎖錠されています。`,
        );
        break;
      }
      const nextMap = { ...(state.manualSwitchOverrides ?? {}) };
      if (!action.targetEdgeId) {
        delete nextMap[nd.id];
        state.logs = appendLog(state.logs, state.timeSec, "ok", `分岐器「${nd.name}」を自動進路制御へ戻しました。`);
      } else {
        const edgeExists = graph.edges.some(
          (e) => e.id === action.targetEdgeId && (e.fromNodeId === nd.id || e.toNodeId === nd.id),
        );
        if (!edgeExists) break;
        nextMap[nd.id] = action.targetEdgeId;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `分岐器「${nd.name}」を手動で進路 ${action.targetEdgeId} へ転換・鎖錠しました。`,
        );
      }
      state.manualSwitchOverrides = Object.keys(nextMap).length > 0 ? nextMap : undefined;
      break;
    }
  }

  state.blocks = buildBlockOccupancies(graph.edges, state.trains);
  state.parkedTrainsets = computeParkedTrainsets(graph, state.trains, state.timetable);
  state.depots = computeDepotsState(graph, state.parkedTrainsets);
  state.signalAspects = computeSignalAspects(
    graph,
    state.trains,
    state.incidents,
    state.parkedTrainsets,
    undefined,
    state.manualSignalOverrides,
  );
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
  // 走行中で次駅（stopIndex === currentStopIndex + 1）を変更する場合は、現在エッジから分岐通過済みでないか検証
  if (
    tr.edgeId &&
    (tr.status === "running" || tr.status === "held" || tr.status === "faulted") &&
    stopIndex === tr.currentStopIndex + 1
  ) {
    const curEdge = graph.edges.find((e) => e.id === tr.edgeId);
    if (curEdge) {
      const fwd = findForwardContinuationPath(graph, curEdge, tr.edgeReversed, targetNode.id, !stop.pass);
      if (!fwd || fwd.length === 0) {
        return { ok: false, reason: `すでに ${platform}番線 への分岐を通過済みです（ワープ防止）。` };
      }
    }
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
