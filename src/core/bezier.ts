import type { Point2D, TrackEdge, TrackGraph } from "./types";

export const DEFAULT_MIN_ALLOWED_RADIUS_M = 160;
export const DEFAULT_MAX_SPEED_KMH = 130;

export interface CurvatureSample {
  t: number;
  s: number;
  point: Point2D;
  tangent: Point2D;
  normal: Point2D;
  kappa: number;
  radiusM: number;
  osculatingCenter: Point2D | null;
}

export interface ArcLengthTable {
  totalLengthM: number;
  samples: CurvatureSample[];
  minRadiusM: number;
  minRadiusT: number;
  minRadiusPoint: Point2D;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface ConnectionWarning {
  code: "CURVATURE_TOO_TIGHT";
  message: string;
  actualMinRadiusM: number;
  minAllowedRadiusM: number;
}

export interface CubicConnectionResult {
  p0: Point2D;
  p1: Point2D;
  p2: Point2D;
  p3: Point2D;
  lengthM: number;
  minRadiusM: number;
  warning: ConnectionWarning | null;
  suggestedCorrection: {
    p1: Point2D;
    p2: Point2D;
    minRadiusM: number;
    recommendedRadiusM: number;
    description: string;
  } | null;
}

export function vecAdd(a: Point2D, b: Point2D): Point2D {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function vecSub(a: Point2D, b: Point2D): Point2D {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function vecScale(a: Point2D, s: number): Point2D {
  return { x: a.x * s, y: a.y * s };
}

export function vecLength(a: Point2D): number {
  return Math.hypot(a.x, a.y);
}

export function vecNormalize(a: Point2D): Point2D {
  const len = Math.hypot(a.x, a.y);
  if (len < 1e-9) {
    return { x: 1, y: 0 };
  }
  return { x: a.x / len, y: a.y / len };
}

export function vecDot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

export function vecDist(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function evaluateCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const u = 1 - t;
  const u2 = u * u;
  const u3 = u2 * u;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: u3 * p0.x + 3 * u2 * t * p1.x + 3 * u * t2 * p2.x + t3 * p3.x,
    y: u3 * p0.y + 3 * u2 * t * p1.y + 3 * u * t2 * p2.y + t3 * p3.y,
  };
}

export function derivativeCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const u = 1 - t;
  return {
    x:
      3 * u * u * (p1.x - p0.x) +
      6 * u * t * (p2.x - p1.x) +
      3 * t * t * (p3.x - p2.x),
    y:
      3 * u * u * (p1.y - p0.y) +
      6 * u * t * (p2.y - p1.y) +
      3 * t * t * (p3.y - p2.y),
  };
}

export function secondDerivativeCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D {
  const u = 1 - t;
  return {
    x: 6 * u * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x),
    y: 6 * u * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y),
  };
}

/**
 * 3次ベジェ曲線のパラメータ t における曲率・曲率半径 R・接円中心を算出する。
 * 直線区間の場合は radiusM = Number.POSITIVE_INFINITY, osculatingCenter = null を返す。
 */
export function curvatureAt(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Omit<CurvatureSample, "s"> {
  const point = evaluateCubic(p0, p1, p2, p3, t);
  const d1 = derivativeCubic(p0, p1, p2, p3, t);
  const d2 = secondDerivativeCubic(p0, p1, p2, p3, t);
  const speed = Math.hypot(d1.x, d1.y);
  const tangent = speed > 1e-9 ? { x: d1.x / speed, y: d1.y / speed } : { x: 1, y: 0 };

  const cross = d1.x * d2.y - d1.y * d2.x;
  const denom = speed * speed * speed;

  if (denom < 1e-9 || Math.abs(cross) < 1e-9) {
    return {
      t,
      point,
      tangent,
      normal: { x: -tangent.y, y: tangent.x },
      kappa: 0,
      radiusM: Number.POSITIVE_INFINITY,
      osculatingCenter: null,
    };
  }

  const signedKappa = cross / denom;
  const kappa = Math.abs(signedKappa);
  const radiusM = 1 / kappa;
  const sign = signedKappa >= 0 ? 1 : -1;
  const normal = { x: -tangent.y * sign, y: tangent.x * sign };

  // 極端に大きな直線近傍では接円中心を描画用に抑止（数値精度保護）
  const osculatingCenter =
    radiusM <= 50000
      ? {
          x: point.x + normal.x * radiusM,
          y: point.y + normal.y * radiusM,
        }
      : null;

  return { t, point, tangent, normal, kappa, radiusM, osculatingCenter };
}

/**
 * 弧長テーブルを構築し、全長・最小曲率半径 R および該当点を求める。
 */
export function buildArcLengthTable(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  sampleCount = 64,
): ArcLengthTable {
  const n = Math.max(8, Math.floor(sampleCount));
  const samples: CurvatureSample[] = [];
  let totalLengthM = 0;
  let minRadiusM = Number.POSITIVE_INFINITY;
  let minRadiusT = 0.5;
  let minRadiusPoint: Point2D = evaluateCubic(p0, p1, p2, p3, 0.5);

  let prev = evaluateCubic(p0, p1, p2, p3, 0);
  let minX = prev.x;
  let minY = prev.y;
  let maxX = prev.x;
  let maxY = prev.y;

  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const c = curvatureAt(p0, p1, p2, p3, t);
    if (i > 0) {
      totalLengthM += vecDist(prev, c.point);
    }
    prev = c.point;
    if (c.point.x < minX) minX = c.point.x;
    if (c.point.y < minY) minY = c.point.y;
    if (c.point.x > maxX) maxX = c.point.x;
    if (c.point.y > maxY) maxY = c.point.y;
    samples.push({ ...c, s: totalLengthM });

    if (c.radiusM < minRadiusM) {
      minRadiusM = c.radiusM;
      minRadiusT = t;
      minRadiusPoint = c.point;
    }
  }

  return {
    totalLengthM,
    samples,
    minRadiusM,
    minRadiusT,
    minRadiusPoint,
    bounds: { minX, minY, maxX, maxY },
  };
}

const edgeLutCache = new WeakMap<TrackEdge, ArcLengthTable>();

/**
 * イミュータブルな TrackEdge 参照単位で弧長テーブルをキャッシュして返す（再生・描画高速化用）。
 */
export function getCachedArcLengthTable(edge: TrackEdge): ArcLengthTable {
  const cached = edgeLutCache.get(edge);
  if (cached) return cached;
  const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 40);
  edgeLutCache.set(edge, lut);
  return lut;
}

/**
 * 接線ベクトル tangent を弦ベクトル chord の向きに揃える。
 * 引き始めに対して引き終わりが逆側にある場合、接線を自動反転させて急カーブを防ぐ。
 */
export function orientTangentTowardChord(tangent: Point2D, chord: Point2D): Point2D {
  const tLen = vecLength(tangent);
  if (tLen < 1e-6) {
    return vecNormalize(chord);
  }
  const nt = { x: tangent.x / tLen, y: tangent.y / tLen };
  const nc = vecNormalize(chord);
  if (vecDot(nt, nc) < 0) {
    return { x: -nt.x, y: -nt.y };
  }
  return nt;
}

/**
 * 始点からの距離 distanceM における補間サンプルを返す。
 */
export function sampleByDistance(lut: ArcLengthTable, distanceM: number): CurvatureSample {
  const { samples, totalLengthM } = lut;
  if (samples.length === 0) {
    throw new Error("ArcLengthTable is empty");
  }
  if (distanceM <= 0 || totalLengthM <= 1e-6) {
    return samples[0];
  }
  if (distanceM >= totalLengthM) {
    return samples[samples.length - 1];
  }

  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= distanceM) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-9, b.s - a.s);
  const f = (distanceM - a.s) / span;
  const point = {
    x: a.point.x + (b.point.x - a.point.x) * f,
    y: a.point.y + (b.point.y - a.point.y) * f,
  };
  const tangent = vecNormalize({
    x: a.tangent.x + (b.tangent.x - a.tangent.x) * f,
    y: a.tangent.y + (b.tangent.y - a.tangent.y) * f,
  });
  const kappa = a.kappa + (b.kappa - a.kappa) * f;
  const radiusM = kappa > 1e-9 ? 1 / kappa : Number.POSITIVE_INFINITY;
  const normal = vecNormalize({
    x: a.normal.x + (b.normal.x - a.normal.x) * f,
    y: a.normal.y + (b.normal.y - a.normal.y) * f,
  });
  const osculatingCenter =
    radiusM <= 50000
      ? { x: point.x + normal.x * radiusM, y: point.y + normal.y * radiusM }
      : null;

  return {
    t: a.t + (b.t - a.t) * f,
    s: distanceM,
    point,
    tangent,
    normal,
    kappa,
    radiusM,
    osculatingCenter,
  };
}

/**
 * 曲率半径 R [m] から許容最高速度 [km/h] を算出する（日本在来線標準を簡略化した係数 4.2）。
 */
export function curveSpeedLimitKmh(
  radiusM: number,
  maxSpeedKmh = DEFAULT_MAX_SPEED_KMH,
): number {
  if (!Number.isFinite(radiusM) || radiusM <= 0) {
    return radiusM === Number.POSITIVE_INFINITY ? maxSpeedKmh : 15;
  }
  const v = Math.floor(4.2 * Math.sqrt(radiusM));
  return Math.max(15, Math.min(maxSpeedKmh, v));
}

export interface SolveCubicConnectionInput {
  start: Point2D;
  startTangent: Point2D;
  end: Point2D;
  endTangent?: Point2D;
  targetRadiusM?: number;
  minAllowedRadiusM?: number;
}

/**
 * 始点・接線・終点（任意で終点接線・目標曲率半径 R）から3次ベジェ制御点を算出する。
 * 最小許容半径を下回る場合も拒否せず、警告および補正案を同梱して返す。
 */
export function solveCubicConnection(
  input: SolveCubicConnectionInput,
): CubicConnectionResult {
  const { start, end } = input;
  const minAllowedRadiusM = input.minAllowedRadiusM ?? DEFAULT_MIN_ALLOWED_RADIUS_M;
  const chordVec = vecSub(end, start);
  const chordLen = Math.max(1, vecLength(chordVec));
  const chordDir = vecNormalize(chordVec);

  const t0 = vecNormalize(input.startTangent);
  const t1 = input.endTangent
    ? vecNormalize(input.endTangent)
    : (() => {
        // 終点接線が未指定の場合は弦に対する反射で滑らかな S/C 曲線を構成
        const proj = vecDot(t0, chordDir);
        const reflected = vecSub(vecScale(chordDir, 2 * proj), t0);
        return vecLength(reflected) > 1e-4 ? vecNormalize(reflected) : chordDir;
      })();

  const baseHandle = chordLen * 0.34;
  // 目標半径 R が指定された場合はハンドル長を調整して最大最小半径を探索
  let bestP1 = vecAdd(start, vecScale(t0, baseHandle));
  let bestP2 = vecSub(end, vecScale(t1, baseHandle));
  let bestLut = buildArcLengthTable(start, bestP1, bestP2, end, 48);

  if (input.targetRadiusM && Number.isFinite(input.targetRadiusM) && input.targetRadiusM > 0) {
    let bestDiff = Math.abs(bestLut.minRadiusM - input.targetRadiusM);
    for (const ratio of [0.18, 0.24, 0.3, 0.36, 0.42, 0.48, 0.56]) {
      const p1 = vecAdd(start, vecScale(t0, chordLen * ratio));
      const p2 = vecSub(end, vecScale(t1, chordLen * ratio));
      const lut = buildArcLengthTable(start, p1, p2, end, 48);
      const effectiveR = Number.isFinite(lut.minRadiusM) ? lut.minRadiusM : input.targetRadiusM * 2;
      const diff = Math.abs(effectiveR - input.targetRadiusM);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestP1 = p1;
        bestP2 = p2;
        bestLut = lut;
      }
    }
  }

  let warning: ConnectionWarning | null = null;
  let suggestedCorrection: CubicConnectionResult["suggestedCorrection"] = null;

  if (bestLut.minRadiusM < minAllowedRadiusM) {
    const actualR = Math.round(bestLut.minRadiusM);
    warning = {
      code: "CURVATURE_TOO_TIGHT",
      message: `最小曲率半径 R=${actualR}m が基準値 R=${minAllowedRadiusM}m を下回っています（接続は維持）。`,
      actualMinRadiusM: bestLut.minRadiusM,
      minAllowedRadiusM,
    };

    // 補正案: 接線ベクトルを弦方向へ緩和しつつ、ハンドル長を最適化した候補を探索
    let corrP1 = bestP1;
    let corrP2 = bestP2;
    let corrLut = bestLut;
    let bestScore = bestLut.minRadiusM;

    for (const blend of [0, 0.25, 0.5, 0.75, 1.0]) {
      const nt0 = vecNormalize({
        x: t0.x * (1 - blend) + chordDir.x * blend,
        y: t0.y * (1 - blend) + chordDir.y * blend,
      });
      const nt1 = vecNormalize({
        x: t1.x * (1 - blend) + chordDir.x * blend,
        y: t1.y * (1 - blend) + chordDir.y * blend,
      });
      for (const ratio of [0.28, 0.34, 0.4, 0.48]) {
        const cp1 = vecAdd(start, vecScale(nt0, chordLen * ratio));
        const cp2 = vecSub(end, vecScale(nt1, chordLen * ratio));
        const clut = buildArcLengthTable(start, cp1, cp2, end, 48);
        if (clut.minRadiusM > bestScore) {
          bestScore = clut.minRadiusM;
          corrP1 = cp1;
          corrP2 = cp2;
          corrLut = clut;
        }
        if (clut.minRadiusM >= minAllowedRadiusM && blend <= 0.5) {
          break;
        }
      }
      if (bestScore >= minAllowedRadiusM) {
        break;
      }
    }

    const corrRText = Number.isFinite(corrLut.minRadiusM)
      ? `R=${Math.round(corrLut.minRadiusM)}m`
      : "直線近似（R=∞）";

    suggestedCorrection = {
      p1: corrP1,
      p2: corrP2,
      minRadiusM: corrLut.minRadiusM,
      recommendedRadiusM: minAllowedRadiusM,
      description: `制御点を緩和し ${corrRText} へ引き上げる補正案を適用できます。`,
    };
  }

  return {
    p0: start,
    p1: bestP1,
    p2: bestP2,
    p3: end,
    lengthM: bestLut.totalLengthM,
    minRadiusM: bestLut.minRadiusM,
    warning,
    suggestedCorrection,
  };
}

export interface EdgeCurvatureCheck {
  minRadiusM: number;
  warning: ConnectionWarning | null;
  suggestedCorrection: CubicConnectionResult["suggestedCorrection"];
}

/**
 * 既存エッジの実制御点 (p0, p1, p2, p3) から最小曲率半径 R を評価し、
 * 基準値未満の場合は警告と弦方向緩和による補正案を返す。
 */
export function evaluateEdgeCurvatureCorrection(
  edge: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3">,
  minAllowedRadiusM = DEFAULT_MIN_ALLOWED_RADIUS_M,
): EdgeCurvatureCheck {
  const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 64);
  if (lut.minRadiusM >= minAllowedRadiusM) {
    return {
      minRadiusM: lut.minRadiusM,
      warning: null,
      suggestedCorrection: null,
    };
  }

  const actualR = Math.round(lut.minRadiusM);
  const chordVec = vecSub(edge.p3, edge.p0);
  const targetP1 = vecAdd(edge.p0, vecScale(chordVec, 1 / 3));
  const targetP2 = vecSub(edge.p3, vecScale(chordVec, 1 / 3));

  let corrP1 = targetP1;
  let corrP2 = targetP2;
  let corrLut = buildArcLengthTable(edge.p0, corrP1, corrP2, edge.p3, 48);

  for (const blend of [0.2, 0.4, 0.6, 0.8, 1.0]) {
    const cp1 = {
      x: edge.p1.x * (1 - blend) + targetP1.x * blend,
      y: edge.p1.y * (1 - blend) + targetP1.y * blend,
    };
    const cp2 = {
      x: edge.p2.x * (1 - blend) + targetP2.x * blend,
      y: edge.p2.y * (1 - blend) + targetP2.y * blend,
    };
    const clut = buildArcLengthTable(edge.p0, cp1, cp2, edge.p3, 48);
    if (clut.minRadiusM >= minAllowedRadiusM) {
      corrP1 = cp1;
      corrP2 = cp2;
      corrLut = clut;
      break;
    }
    if (clut.minRadiusM > corrLut.minRadiusM) {
      corrP1 = cp1;
      corrP2 = cp2;
      corrLut = clut;
    }
  }

  const corrRText = Number.isFinite(corrLut.minRadiusM)
    ? `R=${Math.round(corrLut.minRadiusM)}m`
    : "直線近似（R=∞）";

  return {
    minRadiusM: lut.minRadiusM,
    warning: {
      code: "CURVATURE_TOO_TIGHT",
      message: `最小曲率半径 R=${actualR}m が基準値 R=${minAllowedRadiusM}m を下回っています（接続は維持）。`,
      actualMinRadiusM: lut.minRadiusM,
      minAllowedRadiusM,
    },
    suggestedCorrection: {
      p1: corrP1,
      p2: corrP2,
      minRadiusM: corrLut.minRadiusM,
      recommendedRadiusM: minAllowedRadiusM,
      description: `制御点を緩和し ${corrRText} へ引き上げる補正案を適用できます。`,
    },
  };
}

/**
 * 既存エッジの曲率半径・全長を最新制御点から再計算する。
 */
export function refreshEdgeGeometry(edge: TrackEdge): TrackEdge {
  const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 64);
  const blockCount = Math.max(
    1,
    Math.min(12, Math.ceil(lut.totalLengthM / (edge.controlSystem === "CBTC" ? 400 : 750))),
  );
  return {
    ...edge,
    lengthM: Math.round(lut.totalLengthM),
    minCurveRadiusM: Number.isFinite(lut.minRadiusM)
      ? Math.round(lut.minRadiusM)
      : Number.POSITIVE_INFINITY,
    blockCount,
  };
}

export interface SnapTarget {
  kind: "node" | "edge";
  nodeId?: string;
  edgeId?: string;
  t?: number;
  point: Point2D;
  tangent: Point2D;
  distanceM: number;
}

/**
 * クリック座標から最寄りの駅/分岐ノード、または既存線路エッジ上の接続候補点を算出する。
 */
export function snapConnectionToExistingEdge(
  graph: TrackGraph,
  clickPoint: Point2D,
  maxSnapDistM = 280,
): SnapTarget | null {
  let best: SnapTarget | null = null;

  for (const node of graph.nodes) {
    const d = vecDist(clickPoint, node.position);
    if (d <= maxSnapDistM && (!best || d < best.distanceM)) {
      const incidentEdge = graph.edges.find(
        (e) => e.fromNodeId === node.id || e.toNodeId === node.id,
      );
      let tangent: Point2D = { x: 1, y: 0 };
      if (incidentEdge) {
        const t = incidentEdge.fromNodeId === node.id ? 0 : 1;
        tangent = curvatureAt(
          incidentEdge.p0,
          incidentEdge.p1,
          incidentEdge.p2,
          incidentEdge.p3,
          t,
        ).tangent;
      }
      best = {
        kind: "node",
        nodeId: node.id,
        point: node.position,
        tangent,
        distanceM: d,
      };
    }
  }

  for (const edge of graph.edges) {
    const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 40);
    for (const s of lut.samples) {
      const d = vecDist(clickPoint, s.point);
      // 既存ノード付近はノード側スナップを優先
      const bias = d + 12;
      if (d <= maxSnapDistM && (!best || bias < best.distanceM)) {
        best = {
          kind: "edge",
          edgeId: edge.id,
          t: s.t,
          point: s.point,
          tangent: s.tangent,
          distanceM: bias,
        };
      }
    }
  }

  return best;
}

/**
 * 3次ベジェ曲線を法線方向 offsetM [m] だけ平行移動した近似3次ベジェ制御点を返す。
 * t = 0, 1/3, 2/3, 1 の4点を通る厳密3次補間公式を使用し、急曲線でも平行間隔を維持する。
 */
export function offsetCubicBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  offsetM: number,
): { p0: Point2D; p1: Point2D; p2: Point2D; p3: Point2D } {
  if (Math.abs(offsetM) < 1e-6) {
    return { p0: { ...p0 }, p1: { ...p1 }, p2: { ...p2 }, p3: { ...p3 } };
  }
  const sampleOffset = (t: number): Point2D => {
    const pt = evaluateCubic(p0, p1, p2, p3, t);
    const tan = vecNormalize(derivativeCubic(p0, p1, p2, p3, t));
    // 進行方向左法線 (-tan.y, tan.x)
    return { x: pt.x - tan.y * offsetM, y: pt.y + tan.x * offsetM };
  };
  const q0 = sampleOffset(0);
  const q1 = sampleOffset(1 / 3);
  const q2 = sampleOffset(2 / 3);
  const q3 = sampleOffset(1);
  return {
    p0: q0,
    p1: {
      x: (-5 * q0.x + 18 * q1.x - 9 * q2.x + 2 * q3.x) / 6,
      y: (-5 * q0.y + 18 * q1.y - 9 * q2.y + 2 * q3.y) / 6,
    },
    p2: {
      x: (2 * q0.x - 9 * q1.x + 18 * q2.x - 5 * q3.x) / 6,
      y: (2 * q0.y - 9 * q1.y + 18 * q2.y - 5 * q3.y) / 6,
    },
    p3: q3,
  };
}

/**
 * 2つの線分 a-b と c-d の交差点を返す（交差しなければ null）。
 */
export function segmentIntersection2D(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
): Point2D | null {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const denom = r.x * s.y - r.y * s.x;
  if (Math.abs(denom) < 1e-6) return null;
  const qp = { x: c.x - a.x, y: c.y - a.y };
  const t = (qp.x * s.y - qp.y * s.x) / denom;
  const u = (qp.x * r.y - qp.y * r.x) / denom;
  if (t > 0.05 && t < 0.95 && u > 0.05 && u < 0.95) {
    return { x: a.x + r.x * t, y: a.y + r.y * t };
  }
  return null;
}

export interface CrossingWithParams {
  point: Point2D;
  tA: number;
  tB: number;
}

function segmentIntersectionParams2D(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
): { point: Point2D; t: number; u: number } | null {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const denom = r.x * s.y - r.y * s.x;
  if (Math.abs(denom) < 1e-6) return null;
  const qp = { x: c.x - a.x, y: c.y - a.y };
  const t = (qp.x * s.y - qp.y * s.x) / denom;
  const u = (qp.x * r.y - qp.y * r.x) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { point: { x: a.x + r.x * t, y: a.y + r.y * t }, t, u };
  }
  return null;
}

function edgeSimpleBounds(e: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3">) {
  return {
    minX: Math.min(e.p0.x, e.p1.x, e.p2.x, e.p3.x),
    minY: Math.min(e.p0.y, e.p1.y, e.p2.y, e.p3.y),
    maxX: Math.max(e.p0.x, e.p1.x, e.p2.x, e.p3.x),
    maxY: Math.max(e.p0.y, e.p1.y, e.p2.y, e.p3.y),
  };
}

/**
 * 2つの非隣接3次ベジェエッジが平面交差する座標とそれぞれのパラメータ tA, tB を返す。
 * 端点を共有するエッジ（分岐・合流）および AABB 非交差ペアは即座に null を返す。
 */
export function findCrossingWithParams(
  edgeA: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3"> & { fromNodeId?: string; toNodeId?: string },
  edgeB: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3"> & { fromNodeId?: string; toNodeId?: string },
): CrossingWithParams | null {
  if (
    edgeA.fromNodeId &&
    edgeB.fromNodeId &&
    (edgeA.fromNodeId === edgeB.fromNodeId ||
      edgeA.fromNodeId === edgeB.toNodeId ||
      edgeA.toNodeId === edgeB.fromNodeId ||
      edgeA.toNodeId === edgeB.toNodeId)
  ) {
    return null;
  }

  const bA = edgeSimpleBounds(edgeA);
  const bB = edgeSimpleBounds(edgeB);
  if (bA.maxX < bB.minX || bB.maxX < bA.minX || bA.maxY < bB.minY || bB.maxY < bA.minY) {
    return null;
  }

  const steps = 12;
  const ptsA: Point2D[] = [];
  const ptsB: Point2D[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    ptsA.push(evaluateCubic(edgeA.p0, edgeA.p1, edgeA.p2, edgeA.p3, t));
    ptsB.push(evaluateCubic(edgeB.p0, edgeB.p1, edgeB.p2, edgeB.p3, t));
  }
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < steps; j++) {
      const hit = segmentIntersectionParams2D(ptsA[i], ptsA[i + 1], ptsB[j], ptsB[j + 1]);
      if (hit) {
        const tA = (i + hit.t) / steps;
        const tB = (j + hit.u) / steps;
        if (tA > 0.02 && tA < 0.98 && tB > 0.02 && tB < 0.98) {
          return { point: hit.point, tA, tB };
        }
      }
    }
  }
  return null;
}

/**
 * 2つの3次ベジェエッジが途中で交差する点（両渡りシーサスクロッシング等）を返す。
 */
export function findCrossingPoint(
  edgeA: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3">,
  edgeB: Pick<TrackEdge, "p0" | "p1" | "p2" | "p3">,
): Point2D | null {
  return findCrossingWithParams(edgeA, edgeB)?.point ?? null;
}

/**
 * 曲率半径 R に基づくヒートマップカラー（クラシック・視認性重視）を返す。
 */
export function curvatureColor(radiusM: number): string {
  if (!Number.isFinite(radiusM) || radiusM >= 800) {
    return "#2C4A5E"; // 緩曲線・直線（鉄紺）
  }
  if (radiusM >= 450) {
    return "#2A6B52"; // 高速曲線（常盤緑）
  }
  if (radiusM >= 250) {
    return "#9C6E21"; // 中曲線（黄銅）
  }
  if (radiusM >= 160) {
    return "#B35224"; // 急曲線（朱茶）
  }
  return "#8F2D27"; // 基準下回り（臙脂）
}
