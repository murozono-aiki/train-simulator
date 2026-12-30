import { curveSpeedLimitKmh } from "./bezier";
import { turnoutSpeedLimitKmh } from "./topology";
import type {
  BlockOccupancy,
  ControlSystem,
  Incident,
  SignalAspectCode,
  SignalAspectConfig,
  SignalAspectPreset,
  TrackEdge,
  TrackGraph,
  TrackSignal,
  TrainClass,
  TrainRuntimeState,
  TurnoutNumber,
} from "./types";

export const SERVICE_ACCEL_MPS2 = 0.85;
export const SERVICE_DECEL_MPS2 = 0.95;
export const EMERGENCY_DECEL_MPS2 = 1.35;
export const CBTC_SAFETY_BUFFER_M = 120;

export const SIGNAL_ASPECT_ORDER: SignalAspectCode[] = ["R", "YY", "Y", "YG", "G"];

export function kmhToMps(kmh: number): number {
  return kmh / 3.6;
}

export function mpsToKmh(mps: number): number {
  return mps * 3.6;
}

/**
 * 減速度 decelMps2 で現在速度 speedKmh から停止するのに必要な制動距離 [m]。
 */
export function computeBrakingDistanceM(
  speedKmh: number,
  decelMps2 = SERVICE_DECEL_MPS2,
): number {
  if (speedKmh <= 0) return 0;
  const v = kmhToMps(speedKmh);
  return (v * v) / (2 * Math.max(0.2, decelMps2));
}

/**
 * 障害物または停止目標までの距離から減速曲線上の許容上限速度 [km/h] を算出する。
 */
export function computeSafeTargetSpeedKmh(
  distanceToObstacleM: number,
  decelMps2 = SERVICE_DECEL_MPS2,
): number {
  if (distanceToObstacleM <= 8) return 0;
  const v = Math.sqrt(2 * Math.max(0.2, decelMps2) * (distanceToObstacleM - 6));
  return Math.max(0, Math.floor(mpsToKmh(v)));
}

/**
 * 複々線区間での走行線種別（急行線 vs 緩行線）を返す。
 */
export function laneKindForTrainClass(tc: TrainClass): "express" | "local" {
  return tc === "express" || tc === "rapid" ? "express" : "local";
}

/**
 * 信号機の現示構成プリセットおよびカスタム速度上限を生成する。
 * R（停止）と G（進行）は常に有効とする。
 */
export function createSignalAspectConfig(
  preset: SignalAspectPreset,
  overrides?: {
    enabledAspects?: SignalAspectCode[];
    speedLimitsKmh?: Partial<Record<SignalAspectCode, number | null>>;
  },
): SignalAspectConfig {
  const baseLimits: Record<SignalAspectCode, number | null> = {
    R: 0,
    YY: 25,
    Y: 45,
    YG: 70,
    G: null,
  };
  let enabled: SignalAspectCode[];
  if (preset === "3-aspect") {
    enabled = ["R", "Y", "G"];
  } else if (preset === "4-aspect") {
    enabled = ["R", "Y", "YG", "G"];
  } else if (preset === "5-aspect") {
    enabled = ["R", "YY", "Y", "YG", "G"];
  } else {
    const raw = overrides?.enabledAspects ?? ["R", "Y", "G"];
    const set = new Set<SignalAspectCode>(raw);
    set.add("R");
    set.add("G");
    enabled = SIGNAL_ASPECT_ORDER.filter((c) => set.has(c));
  }

  const speedLimitsKmh: Record<SignalAspectCode, number | null> = {
    ...baseLimits,
    ...(overrides?.speedLimitsKmh ?? {}),
    R: 0,
  };

  // カスタムの場合は R, G 以外の有効現示を正規化
  if (overrides?.enabledAspects) {
    const set = new Set<SignalAspectCode>(overrides.enabledAspects);
    set.add("R");
    set.add("G");
    enabled = SIGNAL_ASPECT_ORDER.filter((c) => set.has(c));
  }

  return {
    preset,
    enabledAspects: enabled,
    speedLimitsKmh,
  };
}

/**
 * 信号機の設置状況からエッジの許可進行方向を決定する。
 * - 信号なし: 双方向許可
 * - forward のみ: forward（from→to）のみ許可
 * - backward のみ: backward（to→from）のみ許可
 * - 両方向あり: 双方向許可
 */
export function getEdgeAllowedDirections(
  edge: Pick<TrackEdge, "id">,
  signals?: TrackSignal[],
): { forward: boolean; backward: boolean } {
  if (!signals || signals.length === 0) {
    return { forward: true, backward: true };
  }
  const onEdge = signals.filter((s) => s.edgeId === edge.id);
  if (onEdge.length === 0) {
    return { forward: true, backward: true };
  }
  const hasFwd = onEdge.some((s) => s.direction === "forward");
  const hasBwd = onEdge.some((s) => s.direction === "backward");
  if (hasFwd && !hasBwd) return { forward: true, backward: false };
  if (hasBwd && !hasFwd) return { forward: false, backward: true };
  return { forward: true, backward: true };
}

/**
 * 空き閉塞数と信号機設定から、現在現示すべき信号コードと制限速度 [km/h] を返す。
 */
export function evaluateSignalAspectForClearBlocks(
  config: SignalAspectConfig,
  clearBlocks: number,
  edgeMaxSpeedKmh: number,
): { aspect: SignalAspectCode; speedLimitKmh: number } {
  const ordered = SIGNAL_ASPECT_ORDER.filter((c) => config.enabledAspects.includes(c));
  if (ordered.length === 0) {
    return { aspect: clearBlocks <= 0 ? "R" : "G", speedLimitKmh: clearBlocks <= 0 ? 0 : edgeMaxSpeedKmh };
  }
  const idx = Math.min(Math.max(0, clearBlocks), ordered.length - 1);
  const aspect = ordered[idx];
  const configured = config.speedLimitsKmh[aspect];
  const speedLimitKmh =
    aspect === "R"
      ? 0
      : configured === null || configured === undefined
        ? edgeMaxSpeedKmh
        : Math.max(5, Math.min(edgeMaxSpeedKmh, configured));
  return { aspect, speedLimitKmh };
}

export interface ComputedSignalAspect {
  aspect: SignalAspectCode;
  speedLimitKmh: number;
  clearBlocks: number;
}

/**
 * グラフ上の全配置信号機について、前方閉塞の在線列車・支障事象を走査し現示を算出する。
 * 事前インデックス化した Map を用いて O(E + S + T) 相当で高速実行する。
 */
export function computeSignalAspects(
  graph: TrackGraph,
  trains: TrainRuntimeState[],
  incidents: Incident[],
): Record<string, ComputedSignalAspect> {
  const signals = graph.signals ?? [];
  const result: Record<string, ComputedSignalAspect> = {};
  if (signals.length === 0) return result;

  const emergencyStop = incidents.some((i) => !i.resolved && i.type === "EMERGENCY_STOP");
  if (emergencyStop) {
    for (const sig of signals) {
      result[sig.id] = { aspect: "R", speedLimitKmh: 0, clearBlocks: 0 };
    }
    return result;
  }

  // 事前インデックス構築
  const edgeById = new Map<string, TrackEdge>();
  const edgesByNode = new Map<string, TrackEdge[]>();
  for (const e of graph.edges) {
    edgeById.set(e.id, e);
    const fl = edgesByNode.get(e.fromNodeId);
    if (fl) fl.push(e);
    else edgesByNode.set(e.fromNodeId, [e]);
    const tl = edgesByNode.get(e.toNodeId);
    if (tl) tl.push(e);
    else edgesByNode.set(e.toNodeId, [e]);
  }

  const signalsByEdge = new Map<string, TrackSignal[]>();
  const allowedDirCache = new Map<string, { forward: boolean; backward: boolean }>();
  for (const sig of signals) {
    const list = signalsByEdge.get(sig.edgeId);
    if (list) list.push(sig);
    else signalsByEdge.set(sig.edgeId, [sig]);
  }
  const getAllowedCached = (eId: string) => {
    let cached = allowedDirCache.get(eId);
    if (!cached) {
      const onEdge = signalsByEdge.get(eId);
      if (!onEdge || onEdge.length === 0) {
        cached = { forward: true, backward: true };
      } else {
        const hasFwd = onEdge.some((s) => s.direction === "forward");
        const hasBwd = onEdge.some((s) => s.direction === "backward");
        cached =
          hasFwd && !hasBwd
            ? { forward: true, backward: false }
            : hasBwd && !hasFwd
              ? { forward: false, backward: true }
              : { forward: true, backward: true };
      }
      allowedDirCache.set(eId, cached);
    }
    return cached;
  };

  const activeTrainsByEdge = new Map<string, TrainRuntimeState[]>();
  for (const tr of trains) {
    if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) continue;
    const list = activeTrainsByEdge.get(tr.edgeId);
    if (list) list.push(tr);
    else activeTrainsByEdge.set(tr.edgeId, [tr]);
  }

  const suspendedEdgeIds = new Set<string>();
  const faultEdgeIds = new Set<string>();
  for (const inc of incidents) {
    if (inc.resolved || !inc.targetEdgeId) continue;
    if (inc.type === "LINE_SUSPENSION" && (inc.slowLimitKmh ?? 0) === 0) {
      suspendedEdgeIds.add(inc.targetEdgeId);
    } else if (inc.type === "SIGNAL_POINT_FAULT") {
      faultEdgeIds.add(inc.targetEdgeId);
    }
  }

  for (const sig of signals) {
    const edge = edgeById.get(sig.edgeId);
    if (!edge) continue;

    if (suspendedEdgeIds.has(edge.id)) {
      result[sig.id] = { aspect: "R", speedLimitKmh: 0, clearBlocks: 0 };
      continue;
    }
    if (faultEdgeIds.has(edge.id)) {
      result[sig.id] = { aspect: "YY", speedLimitKmh: 25, clearBlocks: 1 };
      continue;
    }

    const isFwd = sig.direction === "forward";
    const sigDist = sig.t * edge.lengthM;
    const edgeSigs = signalsByEdge.get(edge.id) ?? [];
    const sameEdgeAheadSigs = edgeSigs
      .filter(
        (s) =>
          s.id !== sig.id &&
          s.direction === sig.direction &&
          (isFwd ? s.t > sig.t + 0.01 : s.t < sig.t - 0.01),
      )
      .sort((a, b) => (isFwd ? a.t - b.t : b.t - a.t));

    const segEndDist = sameEdgeAheadSigs.length > 0 ? sameEdgeAheadSigs[0].t * edge.lengthM : isFwd ? edge.lengthM : 0;
    const edgeTrains = activeTrainsByEdge.get(edge.id) ?? [];

    let occupiedImmediate = false;
    for (const tr of edgeTrains) {
      const inRange = isFwd
        ? tr.distanceOnEdgeM >= sigDist - 15 && tr.distanceOnEdgeM <= segEndDist + 15
        : tr.distanceOnEdgeM <= sigDist + 15 && tr.distanceOnEdgeM >= segEndDist - 15;
      if (inRange) {
        occupiedImmediate = true;
        break;
      }
    }

    if (occupiedImmediate) {
      const ev = evaluateSignalAspectForClearBlocks(sig.aspectConfig, 0, edge.maxSpeedKmh);
      result[sig.id] = { ...ev, clearBlocks: 0 };
      continue;
    }

    let clearBlocks = 1;

    if (sameEdgeAheadSigs.length > 0) {
      for (let i = 0; i < sameEdgeAheadSigs.length && clearBlocks < 5; i++) {
        const sA = sameEdgeAheadSigs[i];
        const sB = sameEdgeAheadSigs[i + 1];
        const aD = sA.t * edge.lengthM;
        const bD = sB ? sB.t * edge.lengthM : isFwd ? edge.lengthM : 0;
        let occ = false;
        for (const tr of edgeTrains) {
          if (
            isFwd
              ? tr.distanceOnEdgeM >= aD - 10 && tr.distanceOnEdgeM <= bD + 10
              : tr.distanceOnEdgeM <= aD + 10 && tr.distanceOnEdgeM >= bD - 10
          ) {
            occ = true;
            break;
          }
        }
        if (occ) break;
        clearBlocks++;
      }
    } else {
      let walkedM = Math.abs(segEndDist - sigDist);
      let cursorNodeId = isFwd ? edge.toNodeId : edge.fromNodeId;
      let prevEdgeId = edge.id;
      const visitedEdges = new Set<string>([edge.id]);

      while (walkedM < 3000 && clearBlocks < 5) {
        const candidates = edgesByNode.get(cursorNodeId) ?? [];
        let nextEdge: TrackEdge | undefined;
        for (const e of candidates) {
          if (visitedEdges.has(e.id) || e.id === prevEdgeId) continue;
          const allowed = getAllowedCached(e.id);
          if ((e.fromNodeId === cursorNodeId && allowed.forward) || (e.toNodeId === cursorNodeId && allowed.backward)) {
            nextEdge = e;
            break;
          }
        }
        if (!nextEdge) {
          clearBlocks = Math.min(clearBlocks, 3);
          break;
        }
        visitedEdges.add(nextEdge.id);
        if (suspendedEdgeIds.has(nextEdge.id)) break;
        if ((activeTrainsByEdge.get(nextEdge.id)?.length ?? 0) > 0) break;
        clearBlocks++;
        walkedM += nextEdge.lengthM;
        const goFwd = nextEdge.fromNodeId === cursorNodeId;
        cursorNodeId = goFwd ? nextEdge.toNodeId : nextEdge.fromNodeId;
        prevEdgeId = nextEdge.id;
      }
    }

    const ev = evaluateSignalAspectForClearBlocks(sig.aspectConfig, clearBlocks, edge.maxSpeedKmh);
    result[sig.id] = { ...ev, clearBlocks };
  }

  return result;
}

/**
 * 保安装置（ATS / ATC / CBTC）の現示段数による信号上限速度を算出する。
 */
export function signalAspectSpeedKmh(
  controlSystem: ControlSystem,
  clearBlocksAhead: number,
  distanceToObstacleM: number,
  edgeMaxSpeedKmh: number,
): number {
  if (controlSystem === "CBTC") {
    const effectiveDist = Math.max(0, distanceToObstacleM - CBTC_SAFETY_BUFFER_M);
    return Math.min(edgeMaxSpeedKmh, computeSafeTargetSpeedKmh(effectiveDist, SERVICE_DECEL_MPS2));
  }

  if (controlSystem === "ATC") {
    if (clearBlocksAhead <= 0) return 0;
    const curve = computeSafeTargetSpeedKmh(distanceToObstacleM, SERVICE_DECEL_MPS2 * 0.92);
    const steps = [0, 30, 55, 75, 95, edgeMaxSpeedKmh];
    let allowed = 0;
    for (const s of steps) {
      if (s <= curve && s <= edgeMaxSpeedKmh) {
        allowed = s;
      }
    }
    return allowed;
  }

  // ATS: 固定閉塞 4 現示
  if (clearBlocksAhead <= 0) return 0;
  if (clearBlocksAhead === 1) return Math.min(edgeMaxSpeedKmh, 45);
  if (clearBlocksAhead === 2) return Math.min(edgeMaxSpeedKmh, 75);
  return edgeMaxSpeedKmh;
}

export interface EffectiveSpeedLimitInput {
  edge: TrackEdge;
  radiusM: number;
  usingDivergingTurnout?: boolean;
  turnoutNumber?: TurnoutNumber;
  signalAspectKmh: number;
  incidentSlowKmh?: number;
  passingStation?: boolean;
}

export interface EffectiveSpeedLimitResult {
  limitKmh: number;
  reason: string;
  breakdown: {
    edgeMaxKmh: number;
    curveLimitKmh: number;
    turnoutLimitKmh: number;
    gradeOrStationLimitKmh: number;
    tempSlowLimitKmh: number;
    signalLimitKmh: number;
  };
}

/**
 * 曲線半径・分岐器・勾配/駅通過・臨時徐行・信号現示の最小値を適用する。
 */
export function computeEffectiveSpeedLimitKmh(
  input: EffectiveSpeedLimitInput,
): EffectiveSpeedLimitResult {
  const { edge, radiusM } = input;
  const edgeMaxKmh = edge.maxSpeedKmh;
  const curveLimit = curveSpeedLimitKmh(radiusM, edgeMaxKmh);
  const turnoutNum =
    input.turnoutNumber ??
    (edge.edgeRole === "turnout" || edge.edgeRole === "crossover" ? edge.turnoutNumber : undefined);
  const isTurnout =
    Boolean(input.usingDivergingTurnout && input.turnoutNumber) ||
    edge.edgeRole === "turnout" ||
    edge.edgeRole === "crossover";
  const turnoutLimit = isTurnout && turnoutNum ? turnoutSpeedLimitKmh(turnoutNum) : edgeMaxKmh;

  let gradeOrStationLimit = edgeMaxKmh;
  if (Math.abs(edge.gradePermille) >= 25) {
    gradeOrStationLimit = Math.min(gradeOrStationLimit, 75);
  } else if (Math.abs(edge.gradePermille) >= 15) {
    gradeOrStationLimit = Math.min(gradeOrStationLimit, 95);
  }
  if (input.passingStation) {
    gradeOrStationLimit = Math.min(gradeOrStationLimit, 110);
  }

  const tempSlowCandidates: number[] = [];
  if (edge.tempSlowLimitKmh !== undefined && edge.tempSlowLimitKmh > 0) {
    tempSlowCandidates.push(edge.tempSlowLimitKmh);
  }
  if (input.incidentSlowKmh !== undefined && input.incidentSlowKmh >= 0) {
    tempSlowCandidates.push(input.incidentSlowKmh);
  }
  const tempSlowLimit =
    tempSlowCandidates.length > 0 ? Math.min(...tempSlowCandidates) : edgeMaxKmh;

  const signalLimit = Math.max(0, input.signalAspectKmh);

  const candidates: Array<{ value: number; reason: string }> = [
    { value: edgeMaxKmh, reason: "線区最高速度" },
    { value: curveLimit, reason: `曲線制限 R=${Math.round(radiusM)}m` },
    { value: turnoutLimit, reason: `分岐器制限 #${turnoutNum ?? 10}` },
    { value: gradeOrStationLimit, reason: Math.abs(edge.gradePermille) >= 15 ? "勾配抑速" : "駅通過制限" },
    { value: tempSlowLimit, reason: tempSlowLimit === 0 ? "抑止・区間不通" : "臨時徐行" },
    { value: signalLimit, reason: `${edge.controlSystem} 信号現示` },
  ];

  let best = candidates[0];
  for (const c of candidates) {
    if (c.value < best.value) {
      best = c;
    }
  }

  return {
    limitKmh: best.value,
    reason: best.reason,
    breakdown: {
      edgeMaxKmh,
      curveLimitKmh: curveLimit,
      turnoutLimitKmh: turnoutLimit,
      gradeOrStationLimitKmh: gradeOrStationLimit,
      tempSlowLimitKmh: tempSlowLimit,
      signalLimitKmh: signalLimit,
    },
  };
}

function blockDirsForEdge(edge: TrackEdge): Array<BlockOccupancy["direction"]> {
  if (edge.tracks >= 4) {
    return ["express-outbound", "express-inbound", "local-outbound", "local-inbound"];
  }
  if (edge.tracks >= 2) {
    return ["outbound", "inbound"];
  }
  return ["both"];
}

function trainLaneDirection(edge: TrackEdge, train: TrainRuntimeState): BlockOccupancy["direction"] {
  if (edge.tracks >= 4) {
    const lane = laneKindForTrainClass(train.trainClass);
    return `${lane}-${train.direction}` as BlockOccupancy["direction"];
  }
  if (edge.tracks >= 2) {
    return train.direction;
  }
  return "both";
}

/**
 * 閉塞区間の占有状態を全列車位置から再計算する（任意の tracks >= 1 対応・高速インデックス版）。
 */
export function buildBlockOccupancies(
  edges: TrackEdge[],
  trains: TrainRuntimeState[],
): BlockOccupancy[] {
  const blocks: BlockOccupancy[] = [];
  const activeTrainsByEdge = new Map<string, TrainRuntimeState[]>();
  for (const t of trains) {
    if (t.cancelled || t.status === "scheduled" || t.status === "returned" || !t.edgeId) continue;
    const list = activeTrainsByEdge.get(t.edgeId);
    if (list) list.push(t);
    else activeTrainsByEdge.set(t.edgeId, [t]);
  }

  for (const edge of edges) {
    const count = Math.max(1, edge.blockCount);
    const dirs = blockDirsForEdge(edge);
    const edgeTrains = activeTrainsByEdge.get(edge.id);

    for (const dir of dirs) {
      const slice: BlockOccupancy[] = [];
      let anyOccupied = false;
      for (let i = 0; i < count; i++) {
        const blockId = `${edge.id}:${dir}:${i}`;
        const minD = (i / count) * edge.lengthM;
        const maxD = ((i + 1) / count) * edge.lengthM;

        let occupant: string | null = null;
        if (edgeTrains) {
          for (const t of edgeTrains) {
            if (dir !== "both" && trainLaneDirection(edge, t) !== dir) continue;
            if (t.distanceOnEdgeM >= minD && t.distanceOnEdgeM <= maxD + 5) {
              occupant = t.trainId;
              anyOccupied = true;
              break;
            }
          }
        }

        const blk: BlockOccupancy = {
          blockId,
          edgeId: edge.id,
          blockIndex: i,
          direction: dir,
          occupiedByTrainId: occupant,
          aspectKmh: occupant ? 0 : edge.maxSpeedKmh,
        };
        slice.push(blk);
        blocks.push(blk);
      }

      // 同一エッジ・同一方向スライス内で直接現示を算出
      const isInbound = dir === "inbound" || dir === "express-inbound" || dir === "local-inbound";
      for (let i = 0; i < slice.length; i++) {
        if (slice[i].occupiedByTrainId) {
          slice[i].aspectKmh = 0;
          continue;
        }
        let clear = 0;
        if (isInbound) {
          for (let j = i - 1; j >= 0; j--) {
            if (slice[j].occupiedByTrainId) break;
            clear++;
          }
        } else {
          for (let j = i + 1; j < slice.length; j++) {
            if (slice[j].occupiedByTrainId) break;
            clear++;
          }
        }
        const approxDist = clear * (edge.lengthM / count);
        slice[i].aspectKmh = signalAspectSpeedKmh(
          edge.controlSystem,
          dir === "both" ? (anyOccupied ? 0 : 3) : clear + 1,
          approxDist,
          edge.maxSpeedKmh,
        );
      }
    }
  }

  return blocks;
}

export interface AuthorityEvaluation {
  signalLimitKmh: number;
  incidentSlowKmh?: number;
  distanceToObstacleM: number;
  clearBlocksAhead: number;
  blockedByIncident: boolean;
  activeSignalAspect?: SignalAspectCode;
}

/**
 * 対象列車の前方閉塞・先行列車・配置済み信号機・有効インシデントを総合し、安全運転許容速度を返す。
 */
export function evaluateControlAuthority(
  train: TrainRuntimeState,
  allTrains: TrainRuntimeState[],
  edge: TrackEdge,
  incidents: Incident[],
  graph?: TrackGraph,
  signalAspects?: Record<string, ComputedSignalAspect>,
  upcomingEdgeId?: string,
): AuthorityEvaluation {
  let incidentSlowKmh: number | undefined;
  let blockedByIncident = false;

  for (const inc of incidents) {
    if (inc.resolved) continue;
    if (inc.type === "EMERGENCY_STOP" && (!inc.targetEdgeId || inc.targetEdgeId === edge.id)) {
      incidentSlowKmh = 0;
      blockedByIncident = true;
    } else if (inc.type === "LINE_SUSPENSION" && inc.targetEdgeId === edge.id) {
      incidentSlowKmh = Math.min(incidentSlowKmh ?? Number.POSITIVE_INFINITY, inc.slowLimitKmh ?? 0);
      if ((inc.slowLimitKmh ?? 0) === 0) blockedByIncident = true;
    } else if (inc.type === "SIGNAL_POINT_FAULT" && inc.targetEdgeId === edge.id) {
      incidentSlowKmh = Math.min(incidentSlowKmh ?? Number.POSITIVE_INFINITY, inc.slowLimitKmh ?? 25);
    } else if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId === train.trainId) {
      incidentSlowKmh = 0;
      blockedByIncident = true;
    }
  }

  const blockLenM = edge.lengthM / Math.max(1, edge.blockCount);
  const myLane = trainLaneDirection(edge, train);
  const movingForwardOnEdge = !train.edgeReversed;
  let nearestAheadM = Number.POSITIVE_INFINITY;

  for (const other of allTrains) {
    if (other.trainId === train.trainId) continue;
    if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
    if (other.edgeId !== edge.id) continue;

    if (edge.tracks >= 2 && trainLaneDirection(edge, other) !== myLane) continue;

    const delta = movingForwardOnEdge
      ? other.distanceOnEdgeM - train.distanceOnEdgeM
      : train.distanceOnEdgeM - other.distanceOnEdgeM;

    if (delta > 0 && delta < nearestAheadM) {
      nearestAheadM = delta;
    } else if (edge.tracks === 1 && other.edgeReversed !== train.edgeReversed && Math.abs(delta) < 150) {
      nearestAheadM = 0;
    }
  }

  // 複数エッジ走行時: 次エッジの先行列車も考慮
  if (upcomingEdgeId && graph && !Number.isFinite(nearestAheadM)) {
    const nextEdge = graph.edges.find((e) => e.id === upcomingEdgeId);
    if (nextEdge && nextEdge.tracks === 1) {
      const remHere = movingForwardOnEdge
        ? Math.max(0, edge.lengthM - train.distanceOnEdgeM)
        : train.distanceOnEdgeM;
      for (const other of allTrains) {
        if (other.trainId === train.trainId) continue;
        if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
        if (other.edgeId !== nextEdge.id) continue;
        // 同じエッジ終端を共有している方向なら前方列車として距離換算
        const distOnNext =
          other.edgeReversed ? nextEdge.lengthM - other.distanceOnEdgeM : other.distanceOnEdgeM;
        const totalDist = remHere + distOnNext;
        if (totalDist < nearestAheadM) {
          nearestAheadM = totalDist;
        }
      }
    }
  }

  const clearBlocksAhead = Number.isFinite(nearestAheadM)
    ? Math.max(0, Math.floor(nearestAheadM / blockLenM))
    : edge.blockCount + 2;

  let signalLimitKmh = signalAspectSpeedKmh(
    edge.controlSystem,
    clearBlocksAhead,
    Number.isFinite(nearestAheadM) ? nearestAheadM : edge.lengthM,
    edge.maxSpeedKmh,
  );
  let activeSignalAspect: SignalAspectCode | undefined;

  // 配置済み信号機がある場合は、直前通過信号の制限速度と直近前方信号の赤停止を反映
  if (graph?.signals && graph.signals.length > 0 && signalAspects) {
    const matchDir: "forward" | "backward" = movingForwardOnEdge ? "forward" : "backward";
    const edgeSignals = graph.signals.filter(
      (s) => s.edgeId === edge.id && s.direction === matchDir,
    );
    const curT = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;

    // 直前に通過した信号（その制限速度の下で走行中）
    const passed = edgeSignals
      .filter((s) => (movingForwardOnEdge ? s.t <= curT + 0.005 : s.t >= curT - 0.005))
      .sort((a, b) => (movingForwardOnEdge ? b.t - a.t : a.t - b.t))[0];
    if (passed && signalAspects[passed.id]) {
      const pa = signalAspects[passed.id];
      if (pa.aspect !== "R") {
        signalLimitKmh = Math.min(signalLimitKmh, pa.speedLimitKmh);
        activeSignalAspect = pa.aspect;
      }
    }

    // 直近前方の信号（停止現示 R なら信号位置手前で停止、制限現示なら減速アプローチ）
    const ahead = edgeSignals
      .filter((s) => (movingForwardOnEdge ? s.t > curT + 0.005 : s.t < curT - 0.005))
      .sort((a, b) => (movingForwardOnEdge ? a.t - b.t : b.t - a.t))[0];
    if (ahead && signalAspects[ahead.id]) {
      const aa = signalAspects[ahead.id];
      const distToSigM = Math.abs(ahead.t - curT) * edge.lengthM;
      if (aa.aspect === "R") {
        const stopCap = computeSafeTargetSpeedKmh(distToSigM, SERVICE_DECEL_MPS2);
        if (stopCap < signalLimitKmh) {
          signalLimitKmh = stopCap;
          activeSignalAspect = "R";
        }
      } else if (distToSigM < 800 && aa.speedLimitKmh < edge.maxSpeedKmh) {
        const decelCap = Math.max(
          aa.speedLimitKmh,
          computeSafeTargetSpeedKmh(distToSigM + computeBrakingDistanceM(aa.speedLimitKmh), SERVICE_DECEL_MPS2),
        );
        if (decelCap < signalLimitKmh) {
          signalLimitKmh = decelCap;
          activeSignalAspect = aa.aspect;
        }
      }
    }
  }

  return {
    signalLimitKmh,
    incidentSlowKmh,
    distanceToObstacleM: nearestAheadM,
    clearBlocksAhead,
    blockedByIncident,
    activeSignalAspect,
  };
}
