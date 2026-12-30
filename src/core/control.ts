import { curveSpeedLimitKmh } from "./bezier";
import { turnoutSpeedLimitKmh } from "./topology";
import type {
  BlockOccupancy,
  ControlSystem,
  Incident,
  TrackEdge,
  TrainClass,
  TrainRuntimeState,
  TurnoutNumber,
} from "./types";

export const SERVICE_ACCEL_MPS2 = 0.85;
export const SERVICE_DECEL_MPS2 = 0.95;
export const EMERGENCY_DECEL_MPS2 = 1.35;
export const CBTC_SAFETY_BUFFER_M = 120;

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
  const turnoutLimit =
    input.usingDivergingTurnout && input.turnoutNumber
      ? turnoutSpeedLimitKmh(input.turnoutNumber)
      : edgeMaxKmh;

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
    { value: turnoutLimit, reason: `分岐器制限 #${input.turnoutNumber ?? 10}` },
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
  if (edge.tracks === 4) {
    return ["express-outbound", "express-inbound", "local-outbound", "local-inbound"];
  }
  if (edge.tracks === 2) {
    return ["outbound", "inbound"];
  }
  return ["both"];
}

function trainLaneDirection(edge: TrackEdge, train: TrainRuntimeState): BlockOccupancy["direction"] {
  if (edge.tracks === 4) {
    const lane = laneKindForTrainClass(train.trainClass);
    return `${lane}-${train.direction}` as BlockOccupancy["direction"];
  }
  if (edge.tracks === 2) {
    return train.direction;
  }
  return "both";
}

/**
 * 閉塞区間の占有状態を全列車位置から再計算する（単線・複線・複々線対応）。
 */
export function buildBlockOccupancies(
  edges: TrackEdge[],
  trains: TrainRuntimeState[],
): BlockOccupancy[] {
  const blocks: BlockOccupancy[] = [];

  for (const edge of edges) {
    const count = Math.max(1, edge.blockCount);
    const dirs = blockDirsForEdge(edge);

    for (const dir of dirs) {
      for (let i = 0; i < count; i++) {
        const blockId = `${edge.id}:${dir}:${i}`;
        const minD = (i / count) * edge.lengthM;
        const maxD = ((i + 1) / count) * edge.lengthM;

        let occupant: string | null = null;
        for (const t of trains) {
          if (t.cancelled || t.status === "scheduled" || t.status === "returned") continue;
          if (t.edgeId !== edge.id) continue;
          if (dir !== "both" && trainLaneDirection(edge, t) !== dir) continue;
          if (t.distanceOnEdgeM >= minD && t.distanceOnEdgeM <= maxD + 5) {
            occupant = t.trainId;
            break;
          }
        }

        blocks.push({
          blockId,
          edgeId: edge.id,
          blockIndex: i,
          direction: dir,
          occupiedByTrainId: occupant,
          aspectKmh: occupant ? 0 : edge.maxSpeedKmh,
        });
      }
    }
  }

  for (const edge of edges) {
    const count = Math.max(1, edge.blockCount);
    const dirs = blockDirsForEdge(edge);

    for (const dir of dirs) {
      const slice = blocks.filter((b) => b.edgeId === edge.id && b.direction === dir);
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
          dir === "both" ? (slice.some((b) => b.occupiedByTrainId) ? 0 : 3) : clear + 1,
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
}

/**
 * 対象列車の前方閉塞・先行列車・有効インシデントを総合し、安全運転許容速度を返す。
 */
export function evaluateControlAuthority(
  train: TrainRuntimeState,
  allTrains: TrainRuntimeState[],
  edge: TrackEdge,
  incidents: Incident[],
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
  let nearestAheadM = Number.POSITIVE_INFINITY;

  for (const other of allTrains) {
    if (other.trainId === train.trainId) continue;
    if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
    if (other.edgeId !== edge.id) continue;

    // 複線・複々線では同一線路（方向＋急行/緩行レーン）のみ障害物とする
    if (edge.tracks >= 2 && trainLaneDirection(edge, other) !== myLane) continue;

    const delta =
      train.direction === "outbound"
        ? other.distanceOnEdgeM - train.distanceOnEdgeM
        : train.distanceOnEdgeM - other.distanceOnEdgeM;

    if (delta > 0 && delta < nearestAheadM) {
      nearestAheadM = delta;
    } else if (edge.tracks === 1 && other.direction !== train.direction && Math.abs(delta) < 150) {
      nearestAheadM = 0;
    }
  }

  const clearBlocksAhead = Number.isFinite(nearestAheadM)
    ? Math.max(0, Math.floor(nearestAheadM / blockLenM))
    : edge.blockCount + 2;

  const signalLimitKmh = signalAspectSpeedKmh(
    edge.controlSystem,
    clearBlocksAhead,
    Number.isFinite(nearestAheadM) ? nearestAheadM : edge.lengthM,
    edge.maxSpeedKmh,
  );

  return {
    signalLimitKmh,
    incidentSlowKmh,
    distanceToObstacleM: nearestAheadM,
    clearBlocksAhead,
    blockedByIncident,
  };
}
