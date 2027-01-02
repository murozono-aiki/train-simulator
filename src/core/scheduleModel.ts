import { curveSpeedLimitKmh } from "./bezier";
import { SERVICE_ACCEL_MPS2, SERVICE_DECEL_MPS2 } from "./control";
import { turnoutSpeedLimitKmh } from "./topology";
import type { TrackEdge, TrainClass } from "./types";

/** 終日ダイヤ作成の下限時刻（03:00） */
export const TIMETABLE_MIN_SEC = 3 * 3600;
/** 終日ダイヤ作成の上限時刻（26:00 / 深夜2:00） */
export const TIMETABLE_MAX_SEC = 26 * 3600;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

/**
 * 1日（03:00〜26:00）の乗降客数倍率を区分線形補間で返す。
 * 朝ラッシュ（06:30〜09:30・ピーク 07:30〜08:40）と夕ラッシュ（16:30〜20:30・ピーク 17:45〜19:30）を再現。
 */
export function getTimeOfDayDemandFactor(
  timeSec: number,
  direction: "outbound" | "inbound",
  isMajorStation: boolean,
): number {
  const h = Math.max(3, Math.min(26, timeSec / 3600));
  let base: number;
  if (h < 5.0) {
    base = 0.25;
  } else if (h < 6.5) {
    base = lerp(0.45, 0.85, (h - 5.0) / 1.5);
  } else if (h < 7.5) {
    base = lerp(0.85, 1.75, (h - 6.5) / 1.0);
  } else if (h <= 8.67) {
    base = 1.75;
  } else if (h < 9.5) {
    base = lerp(1.75, 0.90, (h - 8.67) / 0.83);
  } else if (h < 16.5) {
    base = 0.82;
  } else if (h < 17.75) {
    base = lerp(0.82, 1.60, (h - 16.5) / 1.25);
  } else if (h <= 19.5) {
    base = 1.60;
  } else if (h < 20.5) {
    base = lerp(1.60, 0.90, (h - 19.5) / 1.0);
  } else if (h < 23.5) {
    base = lerp(0.90, 0.50, (h - 20.5) / 3.0);
  } else {
    base = lerp(0.45, 0.25, (h - 23.5) / 2.5);
  }

  let bonus = 0;
  // 朝ラッシュ: 主要駅および都心方面（上り inbound）をやや高く
  if (h >= 7.0 && h <= 9.2) {
    if (isMajorStation) bonus += 0.15;
    if (direction === "inbound") bonus += 0.15;
  }
  // 夕ラッシュ: 主要駅および郊外方面（下り outbound）をやや高く
  if (h >= 17.0 && h <= 20.2) {
    if (isMajorStation) bonus += 0.12;
    if (direction === "outbound") bonus += 0.13;
  }
  return Math.round((base + bonus) * 100) / 100;
}

/**
 * 時間帯ごとの標準運転間隔（秒）を返す。
 * ラッシュ時 6分（360s）、日中 15分（900s、overrideDaytimeSec 指定時はその値）、早朝・深夜 20分（1200s）。
 */
export function getExpectedHeadwaySecForTime(timeSec: number, overrideDaytimeSec?: number): number {
  const h = Math.max(3, Math.min(26, timeSec / 3600));
  if ((h >= 6.5 && h <= 9.5) || (h >= 16.5 && h <= 20.5)) {
    return overrideDaytimeSec ? Math.max(180, Math.round(overrideDaytimeSec * 0.6)) : 360;
  }
  if (h >= 9.5 && h < 16.5) {
    return overrideDaytimeSec ?? 900;
  }
  return 1200;
}

/**
 * 実務のラッシュ対策（停車時分延長）に沿った計画停車時分（秒）を返す。
 */
export function computeRecommendedDwellSec(params: {
  timeSec: number;
  direction: "outbound" | "inbound";
  trainClass: TrainClass;
  isMajorStation: boolean;
  isEndpoint: boolean;
  isDepot: boolean;
  isOvertake: boolean;
}): number {
  if (params.isDepot) return 20;
  if (params.isOvertake) return 165;
  if (params.isEndpoint) return 45;

  const demand = getTimeOfDayDemandFactor(
    params.timeSec,
    params.direction,
    params.isMajorStation,
  );
  let dwell: number;
  if (demand >= 1.45) {
    dwell = params.isMajorStation ? 58 : 42;
  } else if (demand >= 1.1) {
    dwell = params.isMajorStation ? 42 : 30;
  } else {
    dwell = params.isMajorStation ? 35 : 25;
  }
  if (params.trainClass === "express") {
    dwell = Math.max(20, dwell - 5);
  }
  return dwell;
}

/**
 * 運行中の動的必要停車時分（秒）を算出する。
 * 時間帯別需要・先行列車との実間隔拡大（バンチング／滞留旅客増）・旅客集中支障を再現する。
 */
export function computeDynamicBoardingDwellSec(params: {
  timeSec: number;
  direction: "outbound" | "inbound";
  isMajorStation: boolean;
  prevDepartureSec?: number;
  hasSurgeIncident: boolean;
  jitterSeed: number;
}): {
  minDwellSec: number;
  headwayRatio: number;
  reason: "normal" | "rush" | "bunching" | "surge";
} {
  const demand = getTimeOfDayDemandFactor(
    params.timeSec,
    params.direction,
    params.isMajorStation,
  );
  const expectedHw = getExpectedHeadwaySecForTime(params.timeSec);
  const baseBoardSec = (params.isMajorStation ? 22 : 16) * demand;

  let headwayRatio = 1.0;
  let bunchingSec = 0;
  let effectiveBase = baseBoardSec;
  if (params.prevDepartureSec !== undefined) {
    const rawGap = params.timeSec - params.prevDepartureSec;
    // 30分超の長時間空き（支線・始発等）は計画間隔であり遅延バンチングとはみなさない
    if (rawGap > 0 && rawGap <= 1800) {
      const actualHw = Math.max(60, rawGap);
      headwayRatio = actualHw / expectedHw;
      if (headwayRatio > 1.15) {
        bunchingSec = Math.round(baseBoardSec * Math.min(2.6, headwayRatio - 1.0) * 0.72);
      } else if (headwayRatio < 0.75) {
        effectiveBase = Math.max(12, baseBoardSec * (0.65 + headwayRatio * 0.35));
      }
    }
  }

  // ラッシュ時は決定論的な微小乗降揺らぎ（0〜8s）を加える
  const rushJitter =
    demand >= 1.45 ? Math.abs(Math.floor(Math.imul(params.jitterSeed ^ 0x9e3779b1, 2654435761) >>> 0)) % 9 : 0;
  const surgeBonus = params.hasSurgeIncident ? 35 : 0;
  const minDwellSec = Math.max(18, Math.round(effectiveBase + bunchingSec + rushJitter + surgeBonus));

  let reason: "normal" | "rush" | "bunching" | "surge" = "normal";
  if (params.hasSurgeIncident) {
    reason = "surge";
  } else if (headwayRatio > 1.15 && bunchingSec >= 6) {
    reason = "bunching";
  } else if (demand >= 1.45) {
    reason = "rush";
  }

  return { minDwellSec, headwayRatio, reason };
}

/**
 * 経路上の各エッジ実効速度（最高速度・曲線制限・分岐器制限の最小値）と加減速ロス、
 * および時間帯別の余裕時分（平常 +10%、ラッシュ +14%）を考慮した基準運転時分（秒）を返す。
 */
export function computePhysicsLegTravelSec(
  path: Array<{ edge: TrackEdge }>,
  trainClass: TrainClass,
  fromStops: boolean,
  toStops: boolean,
  timeSec: number,
): number {
  const classFactor =
    trainClass === "express"
      ? 0.90
      : trainClass === "rapid"
        ? 0.85
        : trainClass === "deadhead"
          ? 0.80
          : 0.78;
  const demand = getTimeOfDayDemandFactor(timeSec, "outbound", true);
  const recoveryMargin = demand >= 1.45 ? 1.14 : 1.10;

  let runSec = 0;
  let maxCruiseMps = 0;

  for (const step of path) {
    const e = step.edge;
    const curveCap = curveSpeedLimitKmh(e.minCurveRadiusM, e.maxSpeedKmh);
    const turnoutCap =
      (e.edgeRole === "turnout" || e.edgeRole === "crossover") && e.turnoutNumber
        ? turnoutSpeedLimitKmh(e.turnoutNumber)
        : e.maxSpeedKmh;
    const effKmh = Math.max(22, Math.min(e.maxSpeedKmh, curveCap, turnoutCap) * classFactor);
    const effMps = effKmh / 3.6;
    if (effMps > maxCruiseMps) maxCruiseMps = effMps;
    runSec += e.lengthM / effMps;
  }

  // 停車駅発着に伴う加減速ロス
  const accelLoss = fromStops ? (maxCruiseMps / Math.max(0.3, SERVICE_ACCEL_MPS2)) * 0.5 : 0;
  const decelLoss = toStops ? (maxCruiseMps / Math.max(0.3, SERVICE_DECEL_MPS2)) * 0.5 : 0;

  return Math.max(40, Math.round((runSec + accelLoss + decelLoss) * recoveryMargin));
}
