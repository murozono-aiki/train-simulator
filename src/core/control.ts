import { curvatureAt, curveSpeedLimitKmh, findCrossingWithParams } from "./bezier";
import { turnoutSpeedLimitKmh } from "./topology";
import type {
  BlockOccupancy,
  ControlSystem,
  Incident,
  ParkedTrainset,
  Point2D,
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

/**
 * インシデントの影響対象となる全エッジ ID を返す（広域不通エリア affectedEdgeIds 優先）。
 */
export function getIncidentAffectedEdgeIds(inc: Incident): string[] {
  if (inc.affectedEdgeIds && inc.affectedEdgeIds.length > 0) {
    return inc.affectedEdgeIds;
  }
  return inc.targetEdgeId ? [inc.targetEdgeId] : [];
}

export const TRAIN_CAR_LEN_M = 50;
export const TRAIN_CAR_GAP_M = 5;

export function computeTrainLengthM(cars: number): number {
  const c = Math.max(1, Math.round(cars));
  return c * TRAIN_CAR_LEN_M + (c - 1) * TRAIN_CAR_GAP_M;
}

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
 * 信号機が背面側からの進入（到着・入庫等）を許可しているか判定する。
 * `allowBackEntry` が明示されていればそれを優先し、旧 `.tnet` 互換では
 * ホーム上の出発/入換信号および留置線上の入換信号を背面進入可として扱う。
 */
export function isSignalBackEntryAllowed(
  sig: Pick<TrackSignal, "allowBackEntry" | "kind">,
  edge?: Pick<TrackEdge, "edgeRole">,
): boolean {
  if (sig.allowBackEntry !== undefined) return sig.allowBackEntry;
  return Boolean(
    (edge?.edgeRole === "platform" && (sig.kind === "starter" || sig.kind === "shunt")) ||
      (edge?.edgeRole === "stabling" && sig.kind === "shunt"),
  );
}

/**
 * 信号機の設置状況からエッジの許可進行方向を決定する。
 * 背面進入可（`allowBackEntry`）の信号は発車方向の制御のみを担い、背面側からの進入を妨げない。
 * - 方向拘束信号なし: 双方向許可
 * - forward のみ: forward（from→to）のみ許可
 * - backward のみ: backward（to→from）のみ許可
 * - 両方向あり: 双方向許可
 */
export function getEdgeAllowedDirections(
  edge: Pick<TrackEdge, "id" | "edgeRole">,
  signals?: TrackSignal[],
): { forward: boolean; backward: boolean } {
  if (!signals || signals.length === 0) {
    return { forward: true, backward: true };
  }
  const onEdge = signals.filter((s) => s.edgeId === edge.id);
  if (onEdge.length === 0) {
    return { forward: true, backward: true };
  }
  const directionalSigs = onEdge.filter((s) => !isSignalBackEntryAllowed(s, edge));
  if (directionalSigs.length === 0) {
    return { forward: true, backward: true };
  }
  const hasFwd = directionalSigs.some((s) => s.direction === "forward");
  const hasBwd = directionalSigs.some((s) => s.direction === "backward");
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

interface EdgeSpan {
  edgeId: string;
  minD: number;
  maxD: number;
  dir: "forward" | "backward";
  postGuardOverlap?: boolean;
}

interface EdgeCrossingRef {
  otherEdgeId: string;
  distOnSelfM: number;
  distOnOtherM: number;
  crossingKey: string;
  point: Point2D;
}

interface ChainedAspectEntry {
  readonly aspect: SignalAspectCode;
  readonly speedLimitKmh: number;
}

interface SignalChainTable {
  readonly onRNormal: ChainedAspectEntry;
  readonly onRShortOrHome: ChainedAspectEntry;
  readonly onYY: ChainedAspectEntry;
  readonly onY: ChainedAspectEntry;
  readonly onYG: ChainedAspectEntry;
  readonly onG: ChainedAspectEntry;
}

interface RouteLocks {
  /** 単線（tracks === 1）エッジに対する方向鎖錠（逆方向と相互排他） */
  readonly singleTrackDirs: ReadonlyArray<readonly [string, "forward" | "backward"]>;
  /** 進入・通過する駅番線キー（stationGroupId:platformNumber） */
  readonly platformKeys: readonly string[];
  /** 通過する平面交差キー（edgeA|edgeB） */
  readonly crossingKeys: readonly string[];
  /** 所属エッジ以外の下流1線エッジ進入先（合流分岐器の背向同時進入防止） */
  readonly convergingEntryEdges: readonly string[];
}

interface OpenChoice {
  readonly nextSignalId: string | null;
  nextSignalIndex: number;
  readonly reachesDeadEnd: boolean;
  readonly totalLenM: number;
  useShortOrHomeOnR: boolean;
  readonly locks: RouteLocks;
}

interface SignalBranchInfo extends OpenChoice {
  spans: EdgeSpan[];
  edgeIds: Set<string>;
}

interface SignalForwardInfo {
  sigIndex: number;
  signal: TrackSignal;
  edge: TrackEdge;
  sigDistM: number;
  sharedSpans: EdgeSpan[];
  sharedEdgeIds: Set<string>;
  sharedLenM: number;
  sharedLocks: RouteLocks;
  directNextSignalId: string | null;
  branches: SignalBranchInfo[];
  directChoice: readonly OpenChoice[] | null;
  deadEndChoice: readonly OpenChoice[];
  chainTable: SignalChainTable;
  faultAspect: ComputedSignalAspect;
}

interface SignalTopologyCache {
  nodeById: Map<string, TrackGraph["nodes"][number]>;
  edgeById: Map<string, TrackEdge>;
  edgesByNode: Map<string, TrackEdge[]>;
  signalsByEdge: Map<string, TrackSignal[]>;
  signalById: Map<string, TrackSignal>;
  signalIndexById: Map<string, number>;
  allowedDirByEdge: Map<string, { forward: boolean; backward: boolean }>;
  crossingsByEdge: Map<string, EdgeCrossingRef[]>;
  hasCrossings: boolean;
  platformKeyByEdge: Map<string, string>;
  forwardInfoBySignal: Map<string, SignalForwardInfo>;
  orderedForwardInfos: SignalForwardInfo[];
  signalCount: number;
  edgeCount: number;
}

const signalTopoCache = new WeakMap<TrackGraph, SignalTopologyCache>();

function buildRouteLocks(
  spans: EdgeSpan[],
  originEdgeId: string,
  edgeById: Map<string, TrackEdge>,
  crossingsByEdge: Map<string, EdgeCrossingRef[]>,
  platformKeyByEdge: Map<string, string>,
): RouteLocks {
  const singleTrackDirs = new Map<string, "forward" | "backward">();
  const platformKeys = new Set<string>();
  const crossingKeys = new Set<string>();
  const convergingEntryEdges = new Set<string>();
  const originPlatformKey = platformKeyByEdge.get(originEdgeId);

  for (const sp of spans) {
    const e = edgeById.get(sp.edgeId);
    if (!e) continue;
    if (e.tracks === 1) {
      singleTrackDirs.set(e.id, sp.dir);
      if (e.id !== originEdgeId) {
        convergingEntryEdges.add(e.id);
      }
    }
    const pKey = platformKeyByEdge.get(e.id);
    if (pKey && pKey !== originPlatformKey && !sp.postGuardOverlap) {
      platformKeys.add(pKey);
    }

    const xings = crossingsByEdge.get(e.id);
    if (xings) {
      for (const x of xings) {
        if (x.distOnSelfM >= sp.minD - 35 && x.distOnSelfM <= sp.maxD + 35) {
          crossingKeys.add(x.crossingKey);
        }
      }
    }
  }

  return {
    singleTrackDirs: Array.from(singleTrackDirs.entries()),
    platformKeys: Array.from(platformKeys),
    crossingKeys: Array.from(crossingKeys),
    convergingEntryEdges: Array.from(convergingEntryEdges),
  };
}

function mergeLocks(a: RouteLocks, b: RouteLocks): RouteLocks {
  const singleTrackDirs = new Map<string, "forward" | "backward">(a.singleTrackDirs);
  for (let i = 0; i < b.singleTrackDirs.length; i++) {
    const [k, v] = b.singleTrackDirs[i];
    singleTrackDirs.set(k, v);
  }
  const platformKeys = new Set<string>(a.platformKeys);
  for (let i = 0; i < b.platformKeys.length; i++) platformKeys.add(b.platformKeys[i]);
  const crossingKeys = new Set<string>(a.crossingKeys);
  for (let i = 0; i < b.crossingKeys.length; i++) crossingKeys.add(b.crossingKeys[i]);
  const convergingEntryEdges = new Set<string>(a.convergingEntryEdges);
  for (let i = 0; i < b.convergingEntryEdges.length; i++) convergingEntryEdges.add(b.convergingEntryEdges[i]);
  return {
    singleTrackDirs: Array.from(singleTrackDirs.entries()),
    platformKeys: Array.from(platformKeys),
    crossingKeys: Array.from(crossingKeys),
    convergingEntryEdges: Array.from(convergingEntryEdges),
  };
}

function getSignalTopologyCache(graph: TrackGraph): SignalTopologyCache {
  const signals = graph.signals ?? [];
  const existing = signalTopoCache.get(graph);
  if (
    existing &&
    existing.signalCount === signals.length &&
    existing.edgeCount === graph.edges.length
  ) {
    return existing;
  }

  const nodeById = new Map<string, TrackGraph["nodes"][number]>();
  for (const n of graph.nodes) nodeById.set(n.id, n);
  const edgeById = new Map<string, TrackEdge>();
  const edgesByNode = new Map<string, TrackEdge[]>();
  const platformKeyByEdge = new Map<string, string>();
  for (const e of graph.edges) {
    edgeById.set(e.id, e);
    const fl = edgesByNode.get(e.fromNodeId);
    if (fl) fl.push(e);
    else edgesByNode.set(e.fromNodeId, [e]);
    const tl = edgesByNode.get(e.toNodeId);
    if (tl) tl.push(e);
    else edgesByNode.set(e.toNodeId, [e]);

    if (e.edgeRole === "platform" && e.stationGroupId && e.platformNumber !== undefined) {
      platformKeyByEdge.set(e.id, `${e.stationGroupId}:${e.platformNumber}`);
    }
  }

  // 全エッジペアの幾何交差（両渡り・平面交差ダイヤモンド）を 1 回だけキャッシュ算出
  const crossingsByEdge = new Map<string, EdgeCrossingRef[]>();
  const pushXing = (edgeId: string, ref: EdgeCrossingRef) => {
    const list = crossingsByEdge.get(edgeId);
    if (list) list.push(ref);
    else crossingsByEdge.set(edgeId, [ref]);
  };
  for (let i = 0; i < graph.edges.length; i++) {
    const eA = graph.edges[i];
    for (let j = i + 1; j < graph.edges.length; j++) {
      const eB = graph.edges[j];
      const hit = findCrossingWithParams(eA, eB);
      if (!hit) continue;
      const crossingKey = eA.id < eB.id ? `${eA.id}|${eB.id}` : `${eB.id}|${eA.id}`;
      const dA = hit.tA * eA.lengthM;
      const dB = hit.tB * eB.lengthM;
      pushXing(eA.id, { otherEdgeId: eB.id, distOnSelfM: dA, distOnOtherM: dB, crossingKey, point: hit.point });
      pushXing(eB.id, { otherEdgeId: eA.id, distOnSelfM: dB, distOnOtherM: dA, crossingKey, point: hit.point });
    }
  }

  const signalsByEdge = new Map<string, TrackSignal[]>();
  const signalById = new Map<string, TrackSignal>();
  for (const sig of signals) {
    signalById.set(sig.id, sig);
    const list = signalsByEdge.get(sig.edgeId);
    if (list) list.push(sig);
    else signalsByEdge.set(sig.edgeId, [sig]);
  }
  for (const list of signalsByEdge.values()) {
    list.sort((a, b) => a.t - b.t);
  }

  const allowedDirByEdge = new Map<string, { forward: boolean; backward: boolean }>();
  for (const e of graph.edges) {
    allowedDirByEdge.set(e.id, getEdgeAllowedDirections(e, signalsByEdge.get(e.id)));
  }

  const forwardInfoBySignal = new Map<string, SignalForwardInfo>();

  const edgeUnitTangentAtNode = (edge: TrackEdge, nodeId: string, incoming: boolean): Point2D => {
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
  };

  // 合流点の手前に出発信号等がない場合、同じ合流点へ流入する他ホーム・他線区も同一閉塞として逆向き結合する
  const expandMergeCoupledBlock = (
    branchSpans: EdgeSpan[],
    originEdgeId: string,
    originNodeId: string,
  ): EdgeSpan[] => {
    if (branchSpans.length === 0) return branchSpans;
    const forwardEdgeIds = new Set<string>(branchSpans.map((sp) => sp.edgeId));
    const extra: EdgeSpan[] = [];
    const visitedRev = new Set<string>();
    const queue: Array<{ edge: TrackEdge; inDir: "forward" | "backward"; distM: number }> = [];

    for (const sp of branchSpans) {
      const e = edgeById.get(sp.edgeId);
      if (!e) continue;
      const reachesEnd =
        (sp.dir === "forward" && sp.maxD >= e.lengthM - 1) ||
        (sp.dir === "backward" && sp.minD <= 1);
      if (!reachesEnd) continue;
      const mergeNodeId = sp.dir === "forward" ? e.toNodeId : e.fromNodeId;
      if (mergeNodeId === originNodeId) continue;
      const refTan = edgeUnitTangentAtNode(e, mergeNodeId, true);
      const inc = edgesByNode.get(mergeNodeId) ?? [];
      for (let i = 0; i < inc.length; i++) {
        const other = inc[i];
        if (other.id === e.id || other.id === originEdgeId || forwardEdgeIds.has(other.id)) continue;
        const otherInDir: "forward" | "backward" = other.toNodeId === mergeNodeId ? "forward" : "backward";
        const al = allowedDirByEdge.get(other.id) ?? { forward: true, backward: true };
        if (!al[otherInDir]) continue;
        const otherTan = edgeUnitTangentAtNode(other, mergeNodeId, true);
        if (otherTan.x * refTan.x + otherTan.y * refTan.y <= 0.15) continue;
        const key = `${other.id}|${otherInDir}`;
        if (visitedRev.has(key)) continue;
        visitedRev.add(key);
        queue.push({ edge: other, inDir: otherInDir, distM: 0 });
      }
    }

    let processed = 0;
    while (queue.length > 0 && processed < 24) {
      const item = queue.shift()!;
      processed++;
      const { edge: curEdge, inDir: curInDir, distM } = item;
      if (distM > 3500) continue;

      const curSigs = signalsByEdge.get(curEdge.id) ?? [];
      let guardSig: TrackSignal | null = null;
      if (curInDir === "forward") {
        for (let i = curSigs.length - 1; i >= 0; i--) {
          if (curSigs[i].direction === "forward") {
            guardSig = curSigs[i];
            break;
          }
        }
      } else {
        for (let i = 0; i < curSigs.length; i++) {
          if (curSigs[i].direction === "backward") {
            guardSig = curSigs[i];
            break;
          }
        }
      }

      if (guardSig) {
        const sigD = guardSig.t * curEdge.lengthM;
        const span: EdgeSpan =
          curInDir === "forward"
            ? { edgeId: curEdge.id, minD: Math.min(curEdge.lengthM, sigD + 2), maxD: curEdge.lengthM, dir: "forward", postGuardOverlap: true }
            : { edgeId: curEdge.id, minD: 0, maxD: Math.max(0, sigD - 2), dir: "backward", postGuardOverlap: true };
        if (span.maxD > span.minD) extra.push(span);
        // 信号（出発信号・入換信号等）より手前へは結合しない
        continue;
      }

      extra.push({ edgeId: curEdge.id, minD: 0, maxD: curEdge.lengthM, dir: curInDir });
      const prevNodeId = curInDir === "forward" ? curEdge.fromNodeId : curEdge.toNodeId;
      if (prevNodeId === originNodeId || curEdge.id === originEdgeId) continue;

      const curOutTan = edgeUnitTangentAtNode(curEdge, prevNodeId, false);
      const preds = edgesByNode.get(prevNodeId) ?? [];
      for (let i = 0; i < preds.length; i++) {
        const pred = preds[i];
        if (pred.id === curEdge.id || pred.id === originEdgeId || forwardEdgeIds.has(pred.id)) continue;
        const predInDir: "forward" | "backward" = pred.toNodeId === prevNodeId ? "forward" : "backward";
        const al = allowedDirByEdge.get(pred.id) ?? { forward: true, backward: true };
        if (!al[predInDir]) continue;
        const predInTan = edgeUnitTangentAtNode(pred, prevNodeId, true);
        if (predInTan.x * curOutTan.x + predInTan.y * curOutTan.y <= 0.15) continue;
        const key = `${pred.id}|${predInDir}`;
        if (visitedRev.has(key)) continue;
        visitedRev.add(key);
        queue.push({ edge: pred, inDir: predInDir, distM: distM + curEdge.lengthM });
      }
    }

    return extra.length > 0 ? [...branchSpans, ...extra] : branchSpans;
  };

  for (const sig of signals) {
    const edge = edgeById.get(sig.edgeId);
    if (!edge) continue;

    const isFwd = sig.direction === "forward";
    const sigDistM = sig.t * edge.lengthM;
    const edgeSigs = signalsByEdge.get(edge.id) ?? [];

    // 同一エッジ上で厳密に前方の同一方向信号
    let directNextSig: TrackSignal | null = null;
    if (isFwd) {
      for (const s of edgeSigs) {
        if (s.id !== sig.id && s.direction === "forward" && s.t > sig.t + 0.005) {
          directNextSig = s;
          break;
        }
      }
    } else {
      for (let i = edgeSigs.length - 1; i >= 0; i--) {
        const s = edgeSigs[i];
        if (s.id !== sig.id && s.direction === "backward" && s.t < sig.t - 0.005) {
          directNextSig = s;
          break;
        }
      }
    }

    const startD = isFwd ? Math.min(edge.lengthM, sigDistM + 2) : Math.max(0, sigDistM - 2);
    const endD = directNextSig
      ? directNextSig.t * edge.lengthM
      : isFwd
        ? edge.lengthM
        : 0;
    const minD = Math.min(startD, endD);
    const maxD = Math.max(startD, endD);
    const sharedSpans: EdgeSpan[] =
      maxD > minD ? [{ edgeId: edge.id, minD, maxD, dir: sig.direction }] : [];
    const sharedEdgeIds = new Set<string>([edge.id]);
    const sharedLenM = Math.max(0, maxD - minD);
    const sharedLocks = buildRouteLocks(sharedSpans, edge.id, edgeById, crossingsByEdge, platformKeyByEdge);

    const branches: SignalBranchInfo[] = [];

    if (!directNextSig) {
      // エッジ終端の先の分岐を探索して、下流の同一方向信号または行き止まりに到達する
      const walkStartNodeId = isFwd ? edge.toNodeId : edge.fromNodeId;
      const walk = (
        cursorNodeId: string,
        prevEdgeId: string,
        accumSpans: EdgeSpan[],
        accumLen: number,
        depth: number,
        visited: Set<string>,
      ) => {
        if (branches.length >= 16) return;
        const prevEdge = edgeById.get(prevEdgeId);
        const inTan = prevEdge ? edgeUnitTangentAtNode(prevEdge, cursorNodeId, true) : null;
        const candidates = (edgesByNode.get(cursorNodeId) ?? []).filter((e) => {
          if (e.id === prevEdgeId || visited.has(e.id)) return false;
          const allowed = allowedDirByEdge.get(e.id) ?? { forward: true, backward: true };
          const canFwd = e.fromNodeId === cursorNodeId && allowed.forward;
          const canBwd = e.toNodeId === cursorNodeId && allowed.backward;
          if (!canFwd && !canBwd) return false;
          if (inTan) {
            const outTan = edgeUnitTangentAtNode(e, cursorNodeId, false);
            if (inTan.x * outTan.x + inTan.y * outTan.y < -0.15) return false;
          }
          return true;
        });

        if (candidates.length === 0 || depth >= 8 || accumLen >= 3500) {
          const combinedSpans = expandMergeCoupledBlock(accumSpans, edge.id, walkStartNodeId);
          const edgeIds = new Set<string>();
          for (const sp of combinedSpans) edgeIds.add(sp.edgeId);
          const locks = mergeLocks(
            sharedLocks,
            buildRouteLocks(combinedSpans, edge.id, edgeById, crossingsByEdge, platformKeyByEdge),
          );
          branches.push({
            spans: combinedSpans,
            edgeIds,
            totalLenM: sharedLenM + accumLen,
            nextSignalId: null,
            nextSignalIndex: -1,
            reachesDeadEnd: candidates.length === 0,
            useShortOrHomeOnR: sharedLenM + accumLen < 620 || (sig.kind === "home" && candidates.length === 0),
            locks,
          });
          return;
        }

        for (const nextEdge of candidates) {
          if (branches.length >= 16) break;
          const goFwd = nextEdge.fromNodeId === cursorNodeId;
          const dir: "forward" | "backward" = goFwd ? "forward" : "backward";
          const nextSigs = signalsByEdge.get(nextEdge.id) ?? [];
          let hitSig: TrackSignal | null = null;
          if (goFwd) {
            for (const s of nextSigs) {
              if (s.direction === dir) {
                hitSig = s;
                break;
              }
            }
          } else {
            for (let i = nextSigs.length - 1; i >= 0; i--) {
              if (nextSigs[i].direction === dir) {
                hitSig = nextSigs[i];
                break;
              }
            }
          }

          if (hitSig) {
            const hitD = hitSig.t * nextEdge.lengthM;
            const span: EdgeSpan = goFwd
              ? { edgeId: nextEdge.id, minD: 0, maxD: Math.max(0, hitD - 2), dir }
              : { edgeId: nextEdge.id, minD: Math.min(nextEdge.lengthM, hitD + 2), maxD: nextEdge.lengthM, dir };
            const allSpans = span.maxD > span.minD ? [...accumSpans, span] : accumSpans;
            const combinedSpans = expandMergeCoupledBlock(allSpans, edge.id, walkStartNodeId);
            const edgeIds = new Set<string>();
            for (const sp of combinedSpans) edgeIds.add(sp.edgeId);
            const locks = mergeLocks(
              sharedLocks,
              buildRouteLocks(combinedSpans, edge.id, edgeById, crossingsByEdge, platformKeyByEdge),
            );
            const branchTotalLenM = sharedLenM + accumLen + Math.max(0, span.maxD - span.minD);
            branches.push({
              spans: combinedSpans,
              edgeIds,
              totalLenM: branchTotalLenM,
              nextSignalId: hitSig.id,
              nextSignalIndex: -1,
              reachesDeadEnd: false,
              useShortOrHomeOnR: branchTotalLenM < 620 || (sig.kind === "home" && hitSig.kind === "home"),
              locks,
            });
          } else {
            const span: EdgeSpan = { edgeId: nextEdge.id, minD: 0, maxD: nextEdge.lengthM, dir };
            const nextVisited = new Set(visited);
            nextVisited.add(nextEdge.id);
            walk(
              goFwd ? nextEdge.toNodeId : nextEdge.fromNodeId,
              nextEdge.id,
              [...accumSpans, span],
              accumLen + nextEdge.lengthM,
              depth + 1,
              nextVisited,
            );
          }
        }
      };

      walk(walkStartNodeId, edge.id, [], 0, 0, new Set([edge.id]));
    }

    if (branches.length > 1) {
      const branchScore = (b: SignalBranchInfo) => {
        let score = b.reachesDeadEnd ? 10 : 0;
        for (const eid of b.edgeIds) {
          const role = edgeById.get(eid)?.edgeRole;
          if (role === "crossover") score += 4;
          else if (role === "turnout") score += 2;
        }
        return score;
      };
      branches.sort((a, b) => branchScore(a) - branchScore(b));
    }

    // 閉塞内に分岐（複数進路）または行き止まりを含む信号は、種別指定なしでも自動で場内信号機相当として警戒(YY)扱いにする
    if (branches.length > 1) {
      for (let bi = 0; bi < branches.length; bi++) {
        branches[bi].useShortOrHomeOnR = true;
      }
    } else if (branches.length === 1 && branches[0].reachesDeadEnd) {
      branches[0].useShortOrHomeOnR = true;
    }

    const enabled = sig.aspectConfig.enabledAspects;
    const fAspect: SignalAspectCode = enabled.includes("YY") ? "YY" : enabled.includes("Y") ? "Y" : "G";
    const faultAspect: ComputedSignalAspect = {
      aspect: fAspect,
      speedLimitKmh: Math.min(25, resolveSpeedForAspect(sig.aspectConfig, fAspect, edge.maxSpeedKmh)),
      clearBlocks: 1,
    };

    const chainTable: SignalChainTable = {
      onRNormal: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "R", 9999, false),
      onRShortOrHome: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "R", 0, true),
      onYY: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "YY", 9999, false),
      onY: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "Y", 9999, false),
      onYG: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "YG", 9999, false),
      onG: chainAspectFromDownstream(sig, edge.maxSpeedKmh, "G", 9999, false),
    };

    const directChoice: readonly OpenChoice[] | null = directNextSig
      ? [
          {
            nextSignalId: directNextSig.id,
            nextSignalIndex: -1,
            reachesDeadEnd: false,
            totalLenM: sharedLenM,
            useShortOrHomeOnR: sharedLenM < 620 || (sig.kind === "home" && directNextSig.kind === "home"),
            locks: sharedLocks,
          },
        ]
      : null;

    const deadEndChoice: readonly OpenChoice[] = [
      {
        nextSignalId: null,
        nextSignalIndex: -1,
        reachesDeadEnd: true,
        totalLenM: sharedLenM,
        useShortOrHomeOnR: sharedLenM < 620 || sig.kind === "home",
        locks: sharedLocks,
      },
    ];

    forwardInfoBySignal.set(sig.id, {
      sigIndex: -1,
      signal: sig,
      edge,
      sigDistM,
      sharedSpans,
      sharedEdgeIds,
      sharedLenM,
      sharedLocks,
      directNextSignalId: directNextSig?.id ?? null,
      branches,
      directChoice,
      deadEndChoice,
      chainTable,
      faultAspect,
    });
  }

  // 本線優先 → 信号ID昇順の固定順序を1度だけ算出
  const orderedForwardInfos = Array.from(forwardInfoBySignal.values()).sort((a, b) => {
    const mA = a.edge.edgeRole === "mainline" ? 1 : 0;
    const mB = b.edge.edgeRole === "mainline" ? 1 : 0;
    if (mA !== mB) return mB - mA;
    const aId = a.signal.id;
    const bId = b.signal.id;
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });

  const signalIndexById = new Map<string, number>();
  for (let i = 0; i < orderedForwardInfos.length; i++) {
    orderedForwardInfos[i].sigIndex = i;
    signalIndexById.set(orderedForwardInfos[i].signal.id, i);
  }

  // 全選択肢の nextSignalIndex を事前解決
  for (let i = 0; i < orderedForwardInfos.length; i++) {
    const info = orderedForwardInfos[i];
    if (info.directChoice) {
      const ch = info.directChoice[0];
      ch.nextSignalIndex = ch.nextSignalId ? (signalIndexById.get(ch.nextSignalId) ?? -1) : -1;
    }
    for (let bi = 0; bi < info.branches.length; bi++) {
      const b = info.branches[bi];
      b.nextSignalIndex = b.nextSignalId ? (signalIndexById.get(b.nextSignalId) ?? -1) : -1;
    }
  }

  const cache: SignalTopologyCache = {
    nodeById,
    edgeById,
    edgesByNode,
    signalsByEdge,
    signalById,
    signalIndexById,
    allowedDirByEdge,
    crossingsByEdge,
    hasCrossings: crossingsByEdge.size > 0,
    platformKeyByEdge,
    forwardInfoBySignal,
    orderedForwardInfos,
    signalCount: signals.length,
    edgeCount: graph.edges.length,
  };
  signalTopoCache.set(graph, cache);
  return cache;
}

const ASPECT_RANK: Record<SignalAspectCode, number> = {
  R: 0,
  YY: 1,
  Y: 2,
  YG: 3,
  G: 4,
};

function resolveSpeedForAspect(
  config: SignalAspectConfig,
  aspect: SignalAspectCode,
  edgeMaxSpeedKmh: number,
): number {
  if (aspect === "R") return 0;
  const configured = config.speedLimitsKmh[aspect];
  if (configured === null || configured === undefined) return edgeMaxSpeedKmh;
  return Math.max(5, Math.min(edgeMaxSpeedKmh, configured));
}

function chainAspectFromDownstream(
  sig: TrackSignal,
  edgeMaxSpeedKmh: number,
  downstreamAspect: SignalAspectCode,
  blockLenM: number,
  downstreamIsHomeOrDeadEnd: boolean,
): { aspect: SignalAspectCode; speedLimitKmh: number } {
  const enabled = new Set<SignalAspectCode>(sig.aspectConfig.enabledAspects);
  let desired: SignalAspectCode;

  if (downstreamAspect === "R") {
    const useYY =
      enabled.has("YY") && (blockLenM < 620 || (sig.kind === "home" && downstreamIsHomeOrDeadEnd));
    desired = useYY ? "YY" : "Y";
  } else if (downstreamAspect === "YY") {
    desired = enabled.has("Y") ? "Y" : "G";
  } else if (downstreamAspect === "Y") {
    desired = enabled.has("YG") ? "YG" : "G";
  } else {
    desired = "G";
  }

  if (!enabled.has(desired)) {
    // 無効な現示の場合はより厳しい直近有効現示ではなく、G 側へフォールバック（R は出さない）
    const fallbacks: SignalAspectCode[] = ["Y", "YG", "G", "YY"];
    desired = fallbacks.find((f) => enabled.has(f) && ASPECT_RANK[f] >= ASPECT_RANK[desired]) ?? "G";
  }

  return {
    aspect: desired,
    speedLimitKmh: resolveSpeedForAspect(sig.aspectConfig, desired, edgeMaxSpeedKmh),
  };
}

function spanOverlaps(aMin: number, aMax: number, bMin: number, bMax: number): boolean {
  return aMin < bMax && bMin < aMax;
}

/**
 * グラフ上の全配置信号機について、編成全長ベースの軌道回路占有・駅滞泊占有・
 * 連動相互排他鎖錠（単線対向・同一番線同時入線・合流・平面交差ダイヤモンド）・
 * 下流信号からの逆向き現示連鎖（不動点反復: R → YY/Y → YG → G）を算出する。
 */
export function computeSignalAspects(
  graph: TrackGraph,
  trains: TrainRuntimeState[],
  incidents: Incident[],
  parkedTrainsets?: ParkedTrainset[],
  preFilteredActiveTrains?: TrainRuntimeState[],
  manualSignalOverrides?: Record<string, "R" | "YY" | "G">,
): Record<string, ComputedSignalAspect> {
  const signals = graph.signals ?? [];
  const result: Record<string, ComputedSignalAspect> = {};
  if (signals.length === 0) return result;

  const applyManualOverrides = () => {
    if (!manualSignalOverrides) return;
    const edgeByIdLocal = new Map<string, TrackEdge>();
    for (let i = 0; i < graph.edges.length; i++) edgeByIdLocal.set(graph.edges[i].id, graph.edges[i]);
    for (let i = 0; i < signals.length; i++) {
      const sig = signals[i];
      const forced = manualSignalOverrides[sig.id];
      if (!forced) continue;
      const e = edgeByIdLocal.get(sig.edgeId);
      const maxKmh = e?.maxSpeedKmh ?? 100;
      if (forced === "R") {
        result[sig.id] = { aspect: "R", speedLimitKmh: 0, clearBlocks: 0 };
      } else if (forced === "YY") {
        result[sig.id] = { aspect: "YY", speedLimitKmh: Math.min(25, maxKmh), clearBlocks: 1 };
      } else {
        result[sig.id] = { aspect: "G", speedLimitKmh: maxKmh, clearBlocks: 4 };
      }
    }
  };

  const emergencyStop =
    incidents.length > 0 && incidents.some((i) => !i.resolved && i.type === "EMERGENCY_STOP");
  if (emergencyStop) {
    for (let i = 0; i < signals.length; i++) {
      result[signals[i].id] = { aspect: "R", speedLimitKmh: 0, clearBlocks: 0 };
    }
    applyManualOverrides();
    return result;
  }

  const cache = getSignalTopologyCache(graph);
  const ordered = cache.orderedForwardInfos;
  const N = ordered.length;

  // 稼働中列車を 1 回だけ抽出（呼び出し元から事前抽出済みの場合は再利用）
  let activeTrains: TrainRuntimeState[];
  if (preFilteredActiveTrains) {
    activeTrains = preFilteredActiveTrains;
  } else {
    activeTrains = [];
    for (let i = 0; i < trains.length; i++) {
      const tr = trains[i];
      if (!tr.cancelled && tr.status !== "scheduled" && tr.status !== "returned" && tr.edgeId) {
        activeTrains.push(tr);
      }
    }
  }

  // 全稼働中列車の全長（nose〜tail）を現在エッジ＋直近通過エッジの軌道回路占有区間へ展開
  const occupiedSpansByEdge = new Map<string, Array<{ minD: number; maxD: number; trainId: string }>>();
  const occupiedPlatformKeys = new Set<string>();
  const occupiedCrossingKeys = new Set<string>();

  const pushOcc = (edgeId: string, minD: number, maxD: number, trainId: string) => {
    if (maxD <= minD) return;
    const list = occupiedSpansByEdge.get(edgeId);
    if (list) list.push({ minD, maxD, trainId });
    else occupiedSpansByEdge.set(edgeId, [{ minD, maxD, trainId }]);

    const pKey = cache.platformKeyByEdge.get(edgeId);
    if (pKey) occupiedPlatformKeys.add(pKey);

    if (cache.hasCrossings) {
      const xings = cache.crossingsByEdge.get(edgeId);
      if (xings) {
        for (let xi = 0; xi < xings.length; xi++) {
          const x = xings[xi];
          if (spanOverlaps(minD - 35, maxD + 35, x.distOnSelfM - 35, x.distOnSelfM + 35)) {
            occupiedCrossingKeys.add(x.crossingKey);
          }
        }
      }
    }
  };

  for (let ti = 0; ti < activeTrains.length; ti++) {
    const tr = activeTrains[ti];
    const edge = cache.edgeById.get(tr.edgeId!);
    if (!edge) continue;
    const totalLenM = computeTrainLengthM(tr.cars);
    const headProg = tr.edgeReversed ? edge.lengthM - tr.distanceOnEdgeM : tr.distanceOnEdgeM;
    const tailProgOnCur = Math.max(0, headProg - totalLenM);

    const cMin = tr.edgeReversed ? edge.lengthM - headProg : tailProgOnCur;
    const cMax = tr.edgeReversed ? edge.lengthM - tailProgOnCur : headProg;
    pushOcc(edge.id, Math.max(0, cMin), Math.min(edge.lengthM, cMax), tr.trainId);

    let remTail = totalLenM - headProg;
    if (remTail > 0 && tr.traveledEdges) {
      for (let pi = 0; pi < tr.traveledEdges.length; pi++) {
        if (remTail <= 0) break;
        const prev = tr.traveledEdges[pi];
        const pe = cache.edgeById.get(prev.edgeId);
        if (!pe) break;
        const occLen = Math.min(pe.lengthM, remTail);
        const pMin = prev.reversed ? 0 : pe.lengthM - occLen;
        const pMax = prev.reversed ? occLen : pe.lengthM;
        pushOcc(pe.id, pMin, pMax, tr.trainId);
        remTail -= occLen;
      }
    }
  }

  // 駅ホームに滞泊中の非稼働編成もその番線を占有扱いとする（現在走行中の編成は除外）
  if (parkedTrainsets && parkedTrainsets.length > 0) {
    let hasStationParked = false;
    for (let i = 0; i < parkedTrainsets.length; i++) {
      if (!parkedTrainsets[i].depotGroupId) {
        hasStationParked = true;
        break;
      }
    }
    if (hasStationParked) {
      const activeTrainsetIds = new Set<string>();
      for (let i = 0; i < activeTrains.length; i++) {
        const tr = activeTrains[i];
        activeTrainsetIds.add(tr.trainsetId ?? tr.trainId);
      }
      for (let i = 0; i < parkedTrainsets.length; i++) {
        const p = parkedTrainsets[i];
        if (p.depotGroupId || activeTrainsetIds.has(p.trainsetId)) continue;
        const nd = cache.nodeById.get(p.nodeId);
        if (nd?.kind === "station" && nd.stationGroupId && nd.platformNumber !== undefined) {
          occupiedPlatformKeys.add(`${nd.stationGroupId}:${nd.platformNumber}`);
        }
      }
    }
  }

  const suspendedEdgeIds = new Set<string>();
  const faultEdgeIds = new Set<string>();
  if (incidents.length > 0) {
    for (let i = 0; i < incidents.length; i++) {
      const inc = incidents[i];
      if (inc.resolved) continue;
      const eids = getIncidentAffectedEdgeIds(inc);
      if (eids.length === 0) continue;
      if (inc.type === "LINE_SUSPENSION" && (inc.slowLimitKmh ?? 0) === 0) {
        for (const eid of eids) suspendedEdgeIds.add(eid);
      } else if (inc.type === "SIGNAL_POINT_FAULT") {
        for (const eid of eids) faultEdgeIds.add(eid);
      }
    }
  }

  const hasAnyOcc =
    occupiedSpansByEdge.size > 0 ||
    occupiedPlatformKeys.size > 0 ||
    occupiedCrossingKeys.size > 0 ||
    suspendedEdgeIds.size > 0;
  const hasOccPlatforms = occupiedPlatformKeys.size > 0;
  const hasOccCrossings = occupiedCrossingKeys.size > 0;
  const hasSuspended = suspendedEdgeIds.size > 0;
  const hasOccSpans = occupiedSpansByEdge.size > 0;

  const spansOccupied = (spans: EdgeSpan[], locks?: RouteLocks): boolean => {
    if (!hasAnyOcc) return false;
    if (locks) {
      if (hasOccPlatforms && locks.platformKeys.length > 0) {
        for (let i = 0; i < locks.platformKeys.length; i++) {
          if (occupiedPlatformKeys.has(locks.platformKeys[i])) return true;
        }
      }
      if (hasOccCrossings && locks.crossingKeys.length > 0) {
        for (let i = 0; i < locks.crossingKeys.length; i++) {
          if (occupiedCrossingKeys.has(locks.crossingKeys[i])) return true;
        }
      }
    }
    if (!hasSuspended && !hasOccSpans) return false;
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      if (hasSuspended && suspendedEdgeIds.has(sp.edgeId)) return true;
      if (!hasOccSpans) continue;
      const occs = occupiedSpansByEdge.get(sp.edgeId);
      if (!occs) continue;
      for (let oi = 0; oi < occs.length; oi++) {
        const o = occs[oi];
        if (spanOverlaps(sp.minD, sp.maxD, o.minD, o.maxD)) return true;
      }
    }
    return false;
  };

  // 各信号の後方接近列車（最短距離・優先度・意図経路）を収集
  const approachingRouteEdgesByIdx = new Map<number, Set<string>>();
  const approachPriorityByIdx = new Array<{ distM: number; classRank: number } | undefined>(N);
  const approachedIndices: number[] = [];
  const classRankOf = (tc: TrainClass) => (tc === "express" ? 3 : tc === "rapid" ? 2 : tc === "local" ? 1 : 0);

  if (activeTrains.length > 0) {
    for (let ti = 0; ti < activeTrains.length; ti++) {
      const tr = activeTrains[ti];
      const leg = tr.legPaths?.[tr.currentStopIndex];
      const idx = tr.currentLegStepIndex ?? 0;
      let futureEdgeIds: Set<string> | null = null;

      const startEdge = cache.edgeById.get(tr.edgeId!);
      if (!startEdge) continue;
      const startProgM = tr.edgeReversed ? startEdge.lengthM - tr.distanceOnEdgeM : tr.distanceOnEdgeM;
      const curRank = classRankOf(tr.trainClass);

      const scanEdge = (scEdge: TrackEdge, scRev: boolean, scStartP: number, scOff: number) => {
        const eSigs = cache.signalsByEdge.get(scEdge.id);
        if (!eSigs) return;
        const sDir: "forward" | "backward" = scRev ? "backward" : "forward";
        for (let si = 0; si < eSigs.length; si++) {
          const s = eSigs[si];
          if (s.direction !== sDir) continue;
          const sProg = scRev ? scEdge.lengthM - s.t * scEdge.lengthM : s.t * scEdge.lengthM;
          if (scOff === 0 && sProg <= scStartP + 1.5) continue;
          const distM = scOff + (sProg - scStartP);
          if (distM > 2500) continue;

          const sInfo = cache.forwardInfoBySignal.get(s.id);
          if (!sInfo) continue;
          const sIdx = sInfo.sigIndex;

          const prevPrio = approachPriorityByIdx[sIdx];
          const isCloser =
            !prevPrio ||
            distM < prevPrio.distM ||
            (Math.abs(distM - prevPrio.distM) < 10 && curRank > prevPrio.classRank);

          if (!prevPrio) {
            approachPriorityByIdx[sIdx] = { distM, classRank: curRank };
            approachedIndices.push(sIdx);
          } else if (isCloser) {
            prevPrio.distM = distM;
            prevPrio.classRank = curRank;
          }

          // 分岐先進路フィルタは「その信号に最も近い先頭接近列車」の経路のみを使用する
          // （後続別番線列車の経路を合成すると、先頭列車の予定番線が占有中でも別番線空きで青現示になるバグを防ぐ）
          if (isCloser && sInfo.branches.length > 1 && leg && leg.length > 0) {
            if (!futureEdgeIds) {
              futureEdgeIds = new Set<string>();
              const endK = Math.min(leg.length, idx + 6);
              for (let k = idx; k < endK; k++) {
                futureEdgeIds.add(leg[k].edgeId);
              }
              const nextStop = tr.effectiveStops[tr.currentStopIndex + 1];
              if (nextStop?.pass && tr.legPaths?.[tr.currentStopIndex + 1]) {
                const nextLeg = tr.legPaths[tr.currentStopIndex + 1];
                for (let k = 0; k < Math.min(4, nextLeg.length); k++) {
                  futureEdgeIds.add(nextLeg[k].edgeId);
                }
              }
            }
            approachingRouteEdgesByIdx.set(sIdx, new Set(futureEdgeIds));
          }
        }
      };

      // 現在エッジ〜後続最大 2,500m 先までの接近信号を探索
      scanEdge(startEdge, tr.edgeReversed, startProgM, 0);
      let accum = Math.max(0, startEdge.lengthM - startProgM);
      if (leg) {
        for (let k = idx + 1; k < leg.length && accum < 2500; k++) {
          const ne = cache.edgeById.get(leg[k].edgeId);
          if (!ne) break;
          scanEdge(ne, leg[k].reversed, 0, accum);
          accum += ne.lengthM;
        }
      }
    }
  }

  // 第1段階: 物理占有・交差支障・駅滞泊チェックで空き進路候補を確定
  // さらに、すでに通過した信号の直下区間（スロート・交差手前）に在線中の列車が向かう進路資源は
  // 進路鎖錠（route locking）として即座に占有ロックし、対向・交差信号が開くのを防ぐ。
  const fixed = new Uint8Array(N);
  const candChoices = new Array<readonly OpenChoice[] | null>(N).fill(null);
  const clearChoices = new Array<readonly OpenChoice[] | null>(N).fill(null);
  const curAspect = new Array<SignalAspectCode>(N);
  const curSpeed = new Array<number>(N);
  const curClear = new Array<number>(N);

  const lockedSingleTrackDir = new Map<string, "forward" | "backward">();
  const lockedPlatforms = new Set<string>();
  const lockedCrossings = new Set<string>();
  const lockedConverging = new Set<string>();

  const acquireLocks = (locks: RouteLocks) => {
    for (let i = 0; i < locks.singleTrackDirs.length; i++) {
      const [eid, dir] = locks.singleTrackDirs[i];
      if (!lockedSingleTrackDir.has(eid)) lockedSingleTrackDir.set(eid, dir);
    }
    for (let i = 0; i < locks.platformKeys.length; i++) lockedPlatforms.add(locks.platformKeys[i]);
    for (let i = 0; i < locks.crossingKeys.length; i++) lockedCrossings.add(locks.crossingKeys[i]);
    for (let i = 0; i < locks.convergingEntryEdges.length; i++) lockedConverging.add(locks.convergingEntryEdges[i]);
  };

  // 通過済み信号の直下〜交差点・番線へ進入中の列車に対する進路鎖錠を事前確保
  // （まだ前方に同一方向信号が残っている場合は、その手前では事前鎖錠せず Stage 2 で自信号が開けるようにする）
  for (let ti = 0; ti < activeTrains.length; ti++) {
    const tr = activeTrains[ti];
    const edge = cache.edgeById.get(tr.edgeId!);
    if (!edge) continue;
    const myDir: "forward" | "backward" = tr.edgeReversed ? "backward" : "forward";
    if (edge.tracks === 1 && !lockedSingleTrackDir.has(edge.id)) {
      lockedSingleTrackDir.set(edge.id, myDir);
    }
    const startProg = tr.edgeReversed ? edge.lengthM - tr.distanceOnEdgeM : tr.distanceOnEdgeM;

    // 現在エッジ上で前方にある直近の同一方向信号までの距離
    let nextSigAheadDist = Number.POSITIVE_INFINITY;
    const curEdgeSigs = cache.signalsByEdge.get(edge.id);
    if (curEdgeSigs) {
      for (let si = 0; si < curEdgeSigs.length; si++) {
        const s = curEdgeSigs[si];
        if (s.direction !== myDir) continue;
        const sProg = tr.edgeReversed ? edge.lengthM - s.t * edge.lengthM : s.t * edge.lengthM;
        if (sProg > startProg + 1.5) {
          const d = sProg - startProg;
          if (d < nextSigAheadDist) nextSigAheadDist = d;
        }
      }
    }

    // すでに信号を通過し、次の信号がないまま交差へ向かっている場合のみ交差を鎖錠
    if (cache.hasCrossings) {
      const curXings = cache.crossingsByEdge.get(edge.id);
      if (curXings) {
        for (let xi = 0; xi < curXings.length; xi++) {
          const x = curXings[xi];
          const xProg = tr.edgeReversed ? edge.lengthM - x.distOnSelfM : x.distOnSelfM;
          const distToX = xProg - startProg;
          if (distToX >= -40 && distToX < nextSigAheadDist && distToX <= 1200) {
            lockedCrossings.add(x.crossingKey);
          }
        }
      }
    }

    // すでに場内信号等を通過し、次の防護信号なしに進入中の駅番線・単線区間を鎖錠
    const leg = tr.legPaths?.[tr.currentStopIndex];
    const idx = tr.currentLegStepIndex ?? 0;
    if (leg && leg.length > 0 && !Number.isFinite(nextSigAheadDist)) {
      let acc = Math.max(0, edge.lengthM - startProg);
      for (let k = idx + 1; k < leg.length && acc < 800; k++) {
        const ne = cache.edgeById.get(leg[k].edgeId);
        if (!ne) break;
        const sDir: "forward" | "backward" = leg[k].reversed ? "backward" : "forward";
        const pk = cache.platformKeyByEdge.get(ne.id);
        if (pk) lockedPlatforms.add(pk);
        if (ne.tracks === 1 && !lockedSingleTrackDir.has(ne.id)) {
          lockedSingleTrackDir.set(ne.id, sDir);
        }
        if (cache.hasCrossings) {
          const xings = cache.crossingsByEdge.get(ne.id);
          if (xings) {
            for (let xi = 0; xi < xings.length; xi++) lockedCrossings.add(xings[xi].crossingKey);
          }
        }
        // この下流エッジに同一方向信号があれば、そこから先は次の信号が防護する
        const nSigs = cache.signalsByEdge.get(ne.id);
        if (nSigs && nSigs.some((s) => s.direction === sDir)) break;
        acc += ne.lengthM;
      }
    }
  }

  const hasFaults = faultEdgeIds.size > 0;
  for (let i = 0; i < N; i++) {
    const info = ordered[i];

    if (hasSuspended && suspendedEdgeIds.has(info.edge.id)) {
      curAspect[i] = "R";
      curSpeed[i] = 0;
      curClear[i] = 0;
      fixed[i] = 1;
      continue;
    }
    if (hasFaults && faultEdgeIds.has(info.edge.id)) {
      curAspect[i] = info.faultAspect.aspect;
      curSpeed[i] = info.faultAspect.speedLimitKmh;
      curClear[i] = info.faultAspect.clearBlocks;
      fixed[i] = 1;
      continue;
    }

    if (spansOccupied(info.sharedSpans, info.sharedLocks)) {
      curAspect[i] = "R";
      curSpeed[i] = 0;
      curClear[i] = 0;
      fixed[i] = 1;
      continue;
    }

    if (info.directChoice) {
      candChoices[i] = info.directChoice;
      continue;
    }

    let candidateBranches = info.branches;
    if (candidateBranches.length > 1) {
      const approachEdges = approachingRouteEdgesByIdx.get(i);
      if (approachEdges) {
        let maxOverlap = 0;
        const overlaps = candidateBranches.map((b) => {
          let count = 0;
          for (const eid of b.edgeIds) {
            if (eid !== info.edge.id && approachEdges.has(eid)) count++;
          }
          if (count > maxOverlap) maxOverlap = count;
          return count;
        });
        if (maxOverlap > 0) {
          candidateBranches = candidateBranches.filter((_, idx) => overlaps[idx] === maxOverlap);
        }
      }
    }

    let firstOcc = -1;
    for (let bi = 0; bi < candidateBranches.length; bi++) {
      if (spansOccupied(candidateBranches[bi].spans, candidateBranches[bi].locks)) {
        firstOcc = bi;
        break;
      }
    }
    let openBranches: SignalBranchInfo[];
    if (firstOcc === -1) {
      openBranches = candidateBranches;
    } else {
      openBranches = [];
      for (let bi = 0; bi < firstOcc; bi++) openBranches.push(candidateBranches[bi]);
      for (let bi = firstOcc + 1; bi < candidateBranches.length; bi++) {
        if (!spansOccupied(candidateBranches[bi].spans, candidateBranches[bi].locks)) {
          openBranches.push(candidateBranches[bi]);
        }
      }
    }

    if (candidateBranches.length > 0 && openBranches.length === 0) {
      curAspect[i] = "R";
      curSpeed[i] = 0;
      curClear[i] = 0;
      fixed[i] = 1;
      continue;
    }

    candChoices[i] = openBranches.length > 0 ? openBranches : info.deadEndChoice;
  }

  // 第2段階: 接近優先度順の相互排他連動鎖錠（単線対向・同一番線・平面交差・合流）
  const hasLockConflict = (locks: RouteLocks): boolean => {
    if (lockedSingleTrackDir.size > 0 && locks.singleTrackDirs.length > 0) {
      for (let i = 0; i < locks.singleTrackDirs.length; i++) {
        const [eid, dir] = locks.singleTrackDirs[i];
        const existingDir = lockedSingleTrackDir.get(eid);
        if (existingDir !== undefined && existingDir !== dir) return true;
      }
    }
    if (lockedPlatforms.size > 0 && locks.platformKeys.length > 0) {
      for (let i = 0; i < locks.platformKeys.length; i++) {
        if (lockedPlatforms.has(locks.platformKeys[i])) return true;
      }
    }
    if (lockedCrossings.size > 0 && locks.crossingKeys.length > 0) {
      for (let i = 0; i < locks.crossingKeys.length; i++) {
        if (lockedCrossings.has(locks.crossingKeys[i])) return true;
      }
    }
    if (lockedConverging.size > 0 && locks.convergingEntryEdges.length > 0) {
      for (let i = 0; i < locks.convergingEntryEdges.length; i++) {
        if (lockedConverging.has(locks.convergingEntryEdges[i])) return true;
      }
    }
    return false;
  };

  // 接近列車ありの少数信号のみソート（それ以外は ordered の固定順: 本線優先 → 信号ID昇順）
  if (approachedIndices.length > 1) {
    approachedIndices.sort((aIdx, bIdx) => {
      const pA = approachPriorityByIdx[aIdx]!;
      const pB = approachPriorityByIdx[bIdx]!;
      if (Math.abs(pA.distM - pB.distM) > 10) return pA.distM - pB.distM;
      if (pA.classRank !== pB.classRank) return pB.classRank - pA.classRank;
      return aIdx - bIdx;
    });
  }

  const processCandidate = (i: number) => {
    const choices = candChoices[i];
    if (!choices) return;

    let firstConflict = -1;
    for (let ci = 0; ci < choices.length; ci++) {
      if (hasLockConflict(choices[ci].locks)) {
        firstConflict = ci;
        break;
      }
    }

    let nonConflicting: readonly OpenChoice[];
    if (firstConflict === -1) {
      nonConflicting = choices;
    } else {
      const filtered: OpenChoice[] = [];
      for (let ci = 0; ci < firstConflict; ci++) filtered.push(choices[ci]);
      for (let ci = firstConflict + 1; ci < choices.length; ci++) {
        if (!hasLockConflict(choices[ci].locks)) filtered.push(choices[ci]);
      }
      nonConflicting = filtered;
    }

    if (nonConflicting.length === 0) {
      // 相互排他鎖錠により強制停止（R）
      curAspect[i] = "R";
      curSpeed[i] = 0;
      curClear[i] = 0;
      fixed[i] = 1;
      return;
    }

    // 選択した進路（単一または先頭候補）のリソースを鎖錠
    clearChoices[i] = nonConflicting;
    acquireLocks(nonConflicting[0].locks);
    curAspect[i] = "G";
    curSpeed[i] = ordered[i].edge.maxSpeedKmh;
    curClear[i] = 4;
  };

  for (let ai = 0; ai < approachedIndices.length; ai++) {
    processCandidate(approachedIndices[ai]);
  }
  for (let i = 0; i < N; i++) {
    if (approachPriorityByIdx[i] === undefined) {
      processCandidate(i);
    }
  }

  // 第3段階: 不動点反復で下流現示（鎖錠 R 含む）から上流へ最大6パス連鎖（R -> YY/Y -> YG -> G）
  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    for (let i = 0; i < N; i++) {
      if (fixed[i] === 1) continue;
      const choices = clearChoices[i];
      if (!choices || choices.length === 0) continue;
      const table = ordered[i].chainTable;

      let bestAspect: SignalAspectCode = "R";
      let bestRank = 0;
      let bestSpeed = 0;
      let bestClear = 0;

      for (let ci = 0; ci < choices.length; ci++) {
        const ch = choices[ci];
        let downAspect: SignalAspectCode = "G";
        let downClear = 4;

        if (ch.nextSignalIndex >= 0) {
          downAspect = curAspect[ch.nextSignalIndex];
          downClear = curClear[ch.nextSignalIndex];
        } else if (ch.reachesDeadEnd) {
          downAspect = "R";
          downClear = 0;
        }

        let chained: ChainedAspectEntry;
        if (downAspect === "R") {
          chained = ch.useShortOrHomeOnR ? table.onRShortOrHome : table.onRNormal;
        } else if (downAspect === "YY") {
          chained = table.onYY;
        } else if (downAspect === "Y") {
          chained = table.onY;
        } else if (downAspect === "YG") {
          chained = table.onYG;
        } else {
          chained = table.onG;
        }

        const cRank = ASPECT_RANK[chained.aspect];
        if (cRank > bestRank || (cRank === bestRank && chained.speedLimitKmh > bestSpeed)) {
          bestAspect = chained.aspect;
          bestRank = cRank;
          bestSpeed = chained.speedLimitKmh;
          bestClear = downClear >= 4 ? 5 : downClear + 1;
        }
      }

      if (curAspect[i] !== bestAspect || curSpeed[i] !== bestSpeed || curClear[i] !== bestClear) {
        curAspect[i] = bestAspect;
        curSpeed[i] = bestSpeed;
        curClear[i] = bestClear;
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (let i = 0; i < N; i++) {
    result[ordered[i].signal.id] = {
      aspect: curAspect[i],
      speedLimitKmh: curSpeed[i],
      clearBlocks: curClear[i],
    };
  }

  applyManualOverrides();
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
  preFilteredActiveTrains?: TrainRuntimeState[],
): BlockOccupancy[] {
  const blocks: BlockOccupancy[] = [];
  const activeTrainsByEdge = new Map<string, TrainRuntimeState[]>();
  const srcTrains = preFilteredActiveTrains ?? trains;
  for (const t of srcTrains) {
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
  /** 前方の停止現示（R）信号までの厳密距離 [m]（SPAD 冒進防止ハードクランプ用） */
  redSignalDistM?: number;
  /** 無信号の平面交差支障手前の停止距離 [m] */
  crossingStopDistM?: number;
  /** 無信号区間の前方在線・同番線占有手前の停止距離 [m] */
  obstacleStopDistM?: number;
  /** 信号未設置の対向分岐手前の停止距離 [m] */
  unprotectedTurnoutStopDistM?: number;
  nextSignalId?: string;
}

export interface ControlEvalContext {
  activeTrainsByEdge: Map<string, TrainRuntimeState[]>;
  occupiedPlatformOwners: Map<string, string[]>;
  suspendedEdgeIds: Set<string>;
  edgeSlowLimitKmh: Map<string, number>;
  emergencyGlobal: boolean;
  emergencyEdgeIds: Set<string>;
  faultedTrainIds: Set<string>;
}

/**
 * サブステップ内で複数列車の evaluateControlAuthority から共有する高速空間・支障索引を 1 回だけ構築する。
 * O(T_active × T_all × K) の多重走査を O(T_active × K) へ削減し、支障・遅延連鎖時の高負荷を解消する。
 */
export function buildControlEvalContext(
  graph: TrackGraph,
  activeTrains: TrainRuntimeState[],
  incidents: Incident[],
  parkedTrainsets?: ParkedTrainset[],
): ControlEvalContext {
  const cache = getSignalTopologyCache(graph);
  const activeTrainsByEdge = new Map<string, TrainRuntimeState[]>();
  const occupiedPlatformOwners = new Map<string, string[]>();

  const addPlatformOwner = (pk: string, ownerKey: string) => {
    const list = occupiedPlatformOwners.get(pk);
    if (list) list.push(ownerKey);
    else occupiedPlatformOwners.set(pk, [ownerKey]);
  };

  for (let i = 0; i < activeTrains.length; i++) {
    const t = activeTrains[i];
    if (!t.edgeId) continue;
    const edgeList = activeTrainsByEdge.get(t.edgeId);
    if (edgeList) edgeList.push(t);
    else activeTrainsByEdge.set(t.edgeId, [t]);

    const pk = cache.platformKeyByEdge.get(t.edgeId);
    if (pk) addPlatformOwner(pk, `T:${t.trainId}`);
    const tEdge = cache.edgeById.get(t.edgeId);
    if (tEdge && t.traveledEdges && t.traveledEdges.length > 0) {
      const oLen = computeTrainLengthM(t.cars);
      const oHeadProg = t.edgeReversed ? tEdge.lengthM - t.distanceOnEdgeM : t.distanceOnEdgeM;
      let remTail = oLen - oHeadProg;
      for (let ti = 0; ti < t.traveledEdges.length && remTail > 0; ti++) {
        const pe = cache.edgeById.get(t.traveledEdges[ti].edgeId);
        if (!pe) break;
        const pkPrev = cache.platformKeyByEdge.get(pe.id);
        if (pkPrev) addPlatformOwner(pkPrev, `T:${t.trainId}`);
        remTail -= pe.lengthM;
      }
    }
  }

  if (parkedTrainsets && parkedTrainsets.length > 0) {
    for (let i = 0; i < parkedTrainsets.length; i++) {
      const p = parkedTrainsets[i];
      if (p.depotGroupId) continue;
      const nd = cache.nodeById.get(p.nodeId);
      if (nd?.kind === "station" && nd.stationGroupId && nd.platformNumber !== undefined) {
        addPlatformOwner(`${nd.stationGroupId}:${nd.platformNumber}`, `P:${p.trainsetId}`);
      }
    }
  }

  const suspendedEdgeIds = new Set<string>();
  const edgeSlowLimitKmh = new Map<string, number>();
  let emergencyGlobal = false;
  const emergencyEdgeIds = new Set<string>();
  const faultedTrainIds = new Set<string>();

  const setEdgeSlow = (eid: string, limit: number) => {
    const prev = edgeSlowLimitKmh.get(eid);
    if (prev === undefined || limit < prev) edgeSlowLimitKmh.set(eid, limit);
  };

  for (let i = 0; i < incidents.length; i++) {
    const inc = incidents[i];
    if (inc.resolved) continue;
    const eids = getIncidentAffectedEdgeIds(inc);
    if (inc.type === "EMERGENCY_STOP") {
      if (eids.length === 0) emergencyGlobal = true;
      else for (let k = 0; k < eids.length; k++) emergencyEdgeIds.add(eids[k]);
    } else if (inc.type === "LINE_SUSPENSION") {
      const slow = inc.slowLimitKmh ?? 0;
      for (let k = 0; k < eids.length; k++) {
        const eid = eids[k];
        if (slow === 0) suspendedEdgeIds.add(eid);
        setEdgeSlow(eid, slow);
      }
    } else if (inc.type === "SIGNAL_POINT_FAULT") {
      const slow = inc.slowLimitKmh ?? 25;
      for (let k = 0; k < eids.length; k++) setEdgeSlow(eids[k], slow);
    } else if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId) {
      faultedTrainIds.add(inc.targetTrainId);
    }
  }

  return {
    activeTrainsByEdge,
    occupiedPlatformOwners,
    suspendedEdgeIds,
    edgeSlowLimitKmh,
    emergencyGlobal,
    emergencyEdgeIds,
    faultedTrainIds,
  };
}

/**
 * 対象列車の前方閉塞・先行列車・配置済み信号機（マルチエッジ先読み）・有効インシデントを総合し、
 * 安全運転許容速度と赤信号停止距離を返す。
 */
export function evaluateControlAuthority(
  train: TrainRuntimeState,
  allTrains: TrainRuntimeState[],
  edge: TrackEdge,
  incidents: Incident[],
  graph?: TrackGraph,
  signalAspects?: Record<string, ComputedSignalAspect>,
  upcomingEdgeId?: string,
  upcomingLegSteps?: Array<{ edgeId: string; reversed: boolean }>,
  parkedTrainsets?: ParkedTrainset[],
  evalCtx?: ControlEvalContext,
): AuthorityEvaluation {
  let incidentSlowKmh: number | undefined;
  let blockedByIncident = false;

  let suspendedEdgeIdsForAuth: Set<string>;
  if (evalCtx) {
    suspendedEdgeIdsForAuth = evalCtx.suspendedEdgeIds;
    if (evalCtx.emergencyGlobal || evalCtx.emergencyEdgeIds.has(edge.id) || evalCtx.faultedTrainIds.has(train.trainId)) {
      incidentSlowKmh = 0;
      blockedByIncident = true;
    } else {
      const slow = evalCtx.edgeSlowLimitKmh.get(edge.id);
      if (slow !== undefined) {
        incidentSlowKmh = slow;
        if (slow === 0) blockedByIncident = true;
      }
    }
  } else {
    suspendedEdgeIdsForAuth = new Set<string>();
    for (const inc of incidents) {
      if (inc.resolved) continue;
      const eids = getIncidentAffectedEdgeIds(inc);
      if (inc.type === "EMERGENCY_STOP" && (eids.length === 0 || eids.includes(edge.id))) {
        incidentSlowKmh = 0;
        blockedByIncident = true;
      } else if (inc.type === "LINE_SUSPENSION") {
        if ((inc.slowLimitKmh ?? 0) === 0) {
          for (const eid of eids) suspendedEdgeIdsForAuth.add(eid);
        }
        if (eids.includes(edge.id)) {
          incidentSlowKmh = Math.min(incidentSlowKmh ?? Number.POSITIVE_INFINITY, inc.slowLimitKmh ?? 0);
          if ((inc.slowLimitKmh ?? 0) === 0) blockedByIncident = true;
        }
      } else if (inc.type === "SIGNAL_POINT_FAULT" && eids.includes(edge.id)) {
        incidentSlowKmh = Math.min(incidentSlowKmh ?? Number.POSITIVE_INFINITY, inc.slowLimitKmh ?? 25);
      } else if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId === train.trainId) {
        incidentSlowKmh = 0;
        blockedByIncident = true;
      }
    }
  }

  const blockLenM = edge.lengthM / Math.max(1, edge.blockCount);
  const myLane = trainLaneDirection(edge, train);
  const movingForwardOnEdge = !train.edgeReversed;
  let nearestAheadM = Number.POSITIVE_INFINITY;

  const sameEdgeCandidates = evalCtx ? (evalCtx.activeTrainsByEdge.get(edge.id) ?? []) : allTrains;
  for (let i = 0; i < sameEdgeCandidates.length; i++) {
    const other = sameEdgeCandidates[i];
    if (other.trainId === train.trainId) continue;
    if (!evalCtx) {
      if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
      if (other.edgeId !== edge.id) continue;
    }

    if (edge.tracks >= 2 && trainLaneDirection(edge, other) !== myLane) continue;

    const delta = movingForwardOnEdge
      ? other.distanceOnEdgeM - train.distanceOnEdgeM
      : train.distanceOnEdgeM - other.distanceOnEdgeM;

    if (delta > 0 && delta < nearestAheadM) {
      const otherLen = other.edgeReversed === train.edgeReversed ? computeTrainLengthM(other.cars) : 0;
      nearestAheadM = Math.max(0, Math.min(nearestAheadM, delta - otherLen));
    } else if (edge.tracks === 1 && other.edgeReversed !== train.edgeReversed && Math.abs(delta) < 150) {
      nearestAheadM = 0;
    }
  }

  const cache = graph ? getSignalTopologyCache(graph) : undefined;

  // 複数エッジ走行時: 次エッジの先行列車も考慮
  const nextEdgeIdForCheck = upcomingLegSteps?.[0]?.edgeId ?? upcomingEdgeId;
  if (nextEdgeIdForCheck && cache && !Number.isFinite(nearestAheadM)) {
    const nextEdge = cache.edgeById.get(nextEdgeIdForCheck);
    if (nextEdge && nextEdge.tracks === 1) {
      const remHere = movingForwardOnEdge
        ? Math.max(0, edge.lengthM - train.distanceOnEdgeM)
        : train.distanceOnEdgeM;
      const nextEdgeCandidates = evalCtx ? (evalCtx.activeTrainsByEdge.get(nextEdge.id) ?? []) : allTrains;
      for (let i = 0; i < nextEdgeCandidates.length; i++) {
        const other = nextEdgeCandidates[i];
        if (other.trainId === train.trainId) continue;
        if (!evalCtx) {
          if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
          if (other.edgeId !== nextEdge.id) continue;
        }
        const otherHeadProg = other.edgeReversed
          ? nextEdge.lengthM - other.distanceOnEdgeM
          : other.distanceOnEdgeM;
        const otherTailProg =
          other.edgeReversed === (upcomingLegSteps?.[0]?.reversed ?? false)
            ? Math.max(0, otherHeadProg - computeTrainLengthM(other.cars))
            : otherHeadProg;
        const totalDist = remHere + otherTailProg;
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
  let redSignalDistM: number | undefined;
  let crossingStopDistM: number | undefined;
  let obstacleStopDistM: number | undefined;
  let unprotectedTurnoutStopDistM: number | undefined;
  let nextSignalId: string | undefined;

  // 無信号前方スキャン（最初の進行方向信号まで・最大1,200m）:
  // 他列車在線・同番線占有（駅重複入線防止）・信号未設置の対向分岐への進入を防止する
  if (cache && upcomingLegSteps && upcomingLegSteps.length > 0) {
    const myPlatformKey = cache.platformKeyByEdge.get(edge.id);
    const curStartProgM = movingForwardOnEdge ? train.distanceOnEdgeM : edge.lengthM - train.distanceOnEdgeM;
    const myDir: "forward" | "backward" = movingForwardOnEdge ? "forward" : "backward";

    const hasSignalAheadOnEdge = (e: TrackEdge, dir: "forward" | "backward", afterProgM: number): boolean => {
      const eSigs = cache.signalsByEdge.get(e.id);
      if (!eSigs || eSigs.length === 0) return false;
      for (let i = 0; i < eSigs.length; i++) {
        const s = eSigs[i];
        if (s.direction !== dir) continue;
        const sp = dir === "backward" ? e.lengthM - s.t * e.lengthM : s.t * e.lengthM;
        if (sp > afterProgM + 1.5) return true;
      }
      return false;
    };

    const isSignalProtectingTurnout = Boolean(
      train.passedSignalSinceStation ||
        (cache.signalsByEdge.get(edge.id)?.some((s) => {
          if (s.direction !== myDir) return false;
          const sp = myDir === "backward" ? edge.lengthM - s.t * edge.lengthM : s.t * edge.lengthM;
          return sp <= curStartProgM + 1.5;
        }) ??
          false),
    );

    if (!hasSignalAheadOnEdge(edge, myDir, curStartProgM)) {
      let occPlatformSet: Set<string> | null = null;
      const myTrainOwnerKey = `T:${train.trainId}`;
      const mySetOwnerKey = `P:${train.trainsetId ?? train.trainId}`;
      const isPlatformOccupiedByOther = (pk: string): boolean => {
        if (evalCtx) {
          const owners = evalCtx.occupiedPlatformOwners.get(pk);
          if (!owners || owners.length === 0) return false;
          for (let i = 0; i < owners.length; i++) {
            const ow = owners[i];
            if (ow !== myTrainOwnerKey && ow !== mySetOwnerKey) return true;
          }
          return false;
        }
        if (!occPlatformSet) {
          occPlatformSet = new Set<string>();
          for (let oi = 0; oi < allTrains.length; oi++) {
            const o = allTrains[oi];
            if (o.trainId === train.trainId || o.cancelled || o.status === "scheduled" || o.status === "returned") {
              continue;
            }
            if (o.edgeId) {
              const pkO = cache.platformKeyByEdge.get(o.edgeId);
              if (pkO) occPlatformSet.add(pkO);
              const oEdge = cache.edgeById.get(o.edgeId);
              if (oEdge && o.traveledEdges && o.traveledEdges.length > 0) {
                const oLen = computeTrainLengthM(o.cars);
                const oHeadProg = o.edgeReversed ? oEdge.lengthM - o.distanceOnEdgeM : o.distanceOnEdgeM;
                let remTail = oLen - oHeadProg;
                for (let ti = 0; ti < o.traveledEdges.length && remTail > 0; ti++) {
                  const pe = cache.edgeById.get(o.traveledEdges[ti].edgeId);
                  if (!pe) break;
                  const pkPrev = cache.platformKeyByEdge.get(pe.id);
                  if (pkPrev) occPlatformSet.add(pkPrev);
                  remTail -= pe.lengthM;
                }
              }
            }
          }
          if (parkedTrainsets) {
            for (let pi = 0; pi < parkedTrainsets.length; pi++) {
              const p = parkedTrainsets[pi];
              if (p.depotGroupId || p.trainsetId === (train.trainsetId ?? train.trainId)) continue;
              const nd = cache.nodeById.get(p.nodeId);
              if (nd?.kind === "station" && nd.stationGroupId && nd.platformNumber !== undefined) {
                occPlatformSet.add(`${nd.stationGroupId}:${nd.platformNumber}`);
              }
            }
          }
        }
        return occPlatformSet.has(pk);
      };

      let prevScEdge: TrackEdge = edge;
      let prevScRev = train.edgeReversed;
      let scOffset = Math.max(0, edge.lengthM - curStartProgM);
      let seenSignalProt = isSignalProtectingTurnout;

      for (let k = 0; k < upcomingLegSteps.length && scOffset <= 1200; k++) {
        const st = upcomingLegSteps[k];
        const scEdge = cache.edgeById.get(st.edgeId);
        if (!scEdge) break;
        const scDir: "forward" | "backward" = st.reversed ? "backward" : "forward";
        const jNodeId = prevScRev ? prevScEdge.fromNodeId : prevScEdge.toNodeId;

        // 対向分岐チェック（未保護のまま滑らかな出口2本以上のノードへ到達した場合に手前停止）
        if (!seenSignalProt && jNodeId) {
          const inc = cache.edgesByNode.get(jNodeId);
          if (inc && inc.length >= 3) {
            const inTan =
              prevScEdge.toNodeId === jNodeId
                ? curvatureAt(prevScEdge.p0, prevScEdge.p1, prevScEdge.p2, prevScEdge.p3, 1).tangent
                : (() => {
                    const t0 = curvatureAt(prevScEdge.p0, prevScEdge.p1, prevScEdge.p2, prevScEdge.p3, 0).tangent;
                    return { x: -t0.x, y: -t0.y };
                  })();
            let smoothOut = 0;
            for (let ei = 0; ei < inc.length; ei++) {
              const ce = inc[ei];
              if (ce.id === prevScEdge.id) continue;
              const cRev = ce.toNodeId === jNodeId;
              const rawTan = curvatureAt(ce.p0, ce.p1, ce.p2, ce.p3, cRev ? 1 : 0).tangent;
              const oTan = cRev ? { x: -rawTan.x, y: -rawTan.y } : rawTan;
              if (inTan.x * oTan.x + inTan.y * oTan.y >= -0.15) {
                smoothOut++;
                if (smoothOut >= 2) break;
              }
            }
            if (smoothOut >= 2) {
              const stopD = Math.max(0, scOffset - 10);
              if (unprotectedTurnoutStopDistM === undefined || stopD < unprotectedTurnoutStopDistM) {
                unprotectedTurnoutStopDistM = stopD;
              }
              const cap = stopD <= 6 ? 0 : computeSafeTargetSpeedKmh(stopD, SERVICE_DECEL_MPS2);
              if (cap < signalLimitKmh) {
                signalLimitKmh = cap;
                activeSignalAspect = "R";
              }
              break;
            }
          }
        }

        // 他列車が同エッジに在線していれば手前停止
        const scEdgeTrains = evalCtx ? (evalCtx.activeTrainsByEdge.get(scEdge.id) ?? []) : allTrains;
        for (let oi = 0; oi < scEdgeTrains.length; oi++) {
          const other = scEdgeTrains[oi];
          if (other.trainId === train.trainId) continue;
          if (!evalCtx) {
            if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
            if (other.edgeId !== scEdge.id) continue;
          }
          const oHead = st.reversed ? scEdge.lengthM - other.distanceOnEdgeM : other.distanceOnEdgeM;
          const oTail = other.edgeReversed === st.reversed ? Math.max(0, oHead - computeTrainLengthM(other.cars)) : oHead;
          const stopD = Math.max(0, scOffset + oTail - 20);
          if (obstacleStopDistM === undefined || stopD < obstacleStopDistM) {
            obstacleStopDistM = stopD;
          }
          if (stopD < nearestAheadM) nearestAheadM = stopD;
          const cap = stopD <= 6 ? 0 : computeSafeTargetSpeedKmh(stopD, SERVICE_DECEL_MPS2);
          if (cap < signalLimitKmh) {
            signalLimitKmh = cap;
            activeSignalAspect = "R";
          }
        }

        // 同番線占有チェック（自分の現在ホームは除外・必要時のみ遅延構築）
        const pk = cache.platformKeyByEdge.get(scEdge.id);
        if (
          (pk && pk !== myPlatformKey && isPlatformOccupiedByOther(pk)) ||
          suspendedEdgeIdsForAuth.has(scEdge.id)
        ) {
          const stopD = Math.max(0, scOffset - 12);
          if (obstacleStopDistM === undefined || stopD < obstacleStopDistM) {
            obstacleStopDistM = stopD;
          }
          if (stopD < nearestAheadM) nearestAheadM = stopD;
          const cap = stopD <= 6 ? 0 : computeSafeTargetSpeedKmh(stopD, SERVICE_DECEL_MPS2);
          if (cap < signalLimitKmh) {
            signalLimitKmh = cap;
            activeSignalAspect = "R";
          }
          break;
        }

        // このエッジに進行方向信号があれば、その先は信号自身が防護する
        if (hasSignalAheadOnEdge(scEdge, scDir, 0)) {
          seenSignalProt = true;
          break;
        }

        prevScEdge = scEdge;
        prevScRev = st.reversed;
        scOffset += scEdge.lengthM;
      }
    }
  }

  // 無信号交差箇所の防護: 現在〜前方 1,500m 経路上の交差点に他列車がいれば手前で停止
  if (cache && cache.hasCrossings) {
    const xScanSteps: Array<{ edge: TrackEdge; reversed: boolean; startProgM: number; offsetM: number }> = [
      {
        edge,
        reversed: train.edgeReversed,
        startProgM: movingForwardOnEdge ? train.distanceOnEdgeM : edge.lengthM - train.distanceOnEdgeM,
        offsetM: 0,
      },
    ];
    let xAccum = movingForwardOnEdge
      ? Math.max(0, edge.lengthM - train.distanceOnEdgeM)
      : train.distanceOnEdgeM;
    if (upcomingLegSteps) {
      for (const st of upcomingLegSteps) {
        if (xAccum > 1500) break;
        const ne = cache.edgeById.get(st.edgeId);
        if (!ne) break;
        xScanSteps.push({ edge: ne, reversed: st.reversed, startProgM: 0, offsetM: xAccum });
        xAccum += ne.lengthM;
      }
    }
    for (const sc of xScanSteps) {
      const xings = cache.crossingsByEdge.get(sc.edge.id);
      if (!xings || xings.length === 0) continue;
      for (const x of xings) {
        const xProg = sc.reversed ? sc.edge.lengthM - x.distOnSelfM : x.distOnSelfM;
        if (sc.offsetM === 0 && xProg <= sc.startProgM + 2) continue;
        const distToCross = sc.offsetM + (xProg - sc.startProgM);
        if (distToCross > 1500) continue;
        const otherEdge = cache.edgeById.get(x.otherEdgeId);
        if (!otherEdge) continue;
        const otherEdgeTrains = evalCtx ? (evalCtx.activeTrainsByEdge.get(otherEdge.id) ?? []) : allTrains;
        for (let oi = 0; oi < otherEdgeTrains.length; oi++) {
          const other = otherEdgeTrains[oi];
          if (other.trainId === train.trainId) continue;
          if (!evalCtx) {
            if (other.cancelled || other.status === "scheduled" || other.status === "returned") continue;
            if (other.edgeId !== otherEdge.id) continue;
          }
          const oLen = computeTrainLengthM(other.cars);
          const oHeadP = other.edgeReversed ? otherEdge.lengthM - other.distanceOnEdgeM : other.distanceOnEdgeM;
          const oMin = other.edgeReversed ? otherEdge.lengthM - oHeadP : Math.max(0, oHeadP - oLen);
          const oMax = other.edgeReversed ? Math.min(otherEdge.lengthM, otherEdge.lengthM - oHeadP + oLen) : oHeadP;
          if (spanOverlaps(oMin - 45, oMax + 45, x.distOnOtherM - 45, x.distOnOtherM + 45)) {
            const stopD = Math.max(0, distToCross - 28);
            if (crossingStopDistM === undefined || stopD < crossingStopDistM) {
              crossingStopDistM = stopD;
            }
            const xCap = stopD <= 10 ? 0 : computeSafeTargetSpeedKmh(stopD, SERVICE_DECEL_MPS2);
            if (xCap < signalLimitKmh) {
              signalLimitKmh = xCap;
              activeSignalAspect = "R";
            }
          }
        }
      }
    }
  }

  // 配置済み信号機がある路線では、通過済み信号ラッチ＋前方1,500mの経路信号を厳密適用
  if (cache && graph?.signals && graph.signals.length > 0 && signalAspects) {

    if (train.lastPassedSignalSpeedKmh !== undefined && train.lastPassedSignalSpeedKmh < edge.maxSpeedKmh) {
      signalLimitKmh = Math.min(signalLimitKmh, train.lastPassedSignalSpeedKmh);
      activeSignalAspect = train.lastPassedSignalAspect;
    }

    // 直近通過信号（同一エッジ内）も確認
    const matchDir: "forward" | "backward" = movingForwardOnEdge ? "forward" : "backward";
    const curEdgeSigs = cache.signalsByEdge.get(edge.id) ?? [];
    const curT = edge.lengthM > 0 ? train.distanceOnEdgeM / edge.lengthM : 0;

    let passedSameEdge: TrackSignal | undefined;
    if (movingForwardOnEdge) {
      for (let i = curEdgeSigs.length - 1; i >= 0; i--) {
        const s = curEdgeSigs[i];
        if (s.direction === matchDir && s.t <= curT + 0.002) {
          passedSameEdge = s;
          break;
        }
      }
    } else {
      for (const s of curEdgeSigs) {
        if (s.direction === matchDir && s.t >= curT - 0.002) {
          passedSameEdge = s;
          break;
        }
      }
    }
    if (passedSameEdge && signalAspects[passedSameEdge.id]) {
      const pa = signalAspects[passedSameEdge.id];
      if (pa.aspect !== "R" && pa.speedLimitKmh < signalLimitKmh) {
        signalLimitKmh = pa.speedLimitKmh;
        activeSignalAspect = pa.aspect;
      }
    }

    // 現在エッジ〜後続 legSteps 最大 1,500m 先までの同一方向信号をすべて走査
    const scanSteps: Array<{ edge: TrackEdge; reversed: boolean; startProgM: number; offsetM: number }> = [
      {
        edge,
        reversed: train.edgeReversed,
        startProgM: movingForwardOnEdge ? train.distanceOnEdgeM : edge.lengthM - train.distanceOnEdgeM,
        offsetM: 0,
      },
    ];
    let accumOffset = movingForwardOnEdge
      ? Math.max(0, edge.lengthM - train.distanceOnEdgeM)
      : train.distanceOnEdgeM;

    if (upcomingLegSteps) {
      for (const st of upcomingLegSteps) {
        if (accumOffset > 1500) break;
        const ne = cache.edgeById.get(st.edgeId);
        if (!ne) break;
        scanSteps.push({ edge: ne, reversed: st.reversed, startProgM: 0, offsetM: accumOffset });
        accumOffset += ne.lengthM;
      }
    } else if (upcomingEdgeId) {
      const ne = cache.edgeById.get(upcomingEdgeId);
      if (ne) {
        scanSteps.push({ edge: ne, reversed: false, startProgM: 0, offsetM: accumOffset });
      }
    }

    for (const scan of scanSteps) {
      const dir: "forward" | "backward" = scan.reversed ? "backward" : "forward";
      const eSigs = cache.signalsByEdge.get(scan.edge.id);
      if (!eSigs || eSigs.length === 0) continue;

      const sCount = eSigs.length;
      for (let idx = 0; idx < sCount; idx++) {
        const sig = eSigs[scan.reversed ? sCount - 1 - idx : idx];
        if (sig.direction !== dir) continue;
        const sigProg = scan.reversed
          ? scan.edge.lengthM - sig.t * scan.edge.lengthM
          : sig.t * scan.edge.lengthM;
        if (scan.offsetM === 0 && sigProg <= scan.startProgM + 1.5) continue;
        const distToSigM = scan.offsetM + (sigProg - scan.startProgM);
        if (distToSigM > 1500) break;

        const aa = signalAspects[sig.id];
        if (!aa) continue;

        if (!nextSignalId) nextSignalId = sig.id;

        if (aa.aspect === "R") {
          if (redSignalDistM === undefined || distToSigM < redSignalDistM) {
            redSignalDistM = distToSigM;
          }
          const stopCap = distToSigM <= 16 ? 0 : computeSafeTargetSpeedKmh(distToSigM - 8, SERVICE_DECEL_MPS2);
          if (stopCap <= signalLimitKmh) {
            signalLimitKmh = stopCap;
            activeSignalAspect = "R";
          }
          break; // 最初の赤信号より先の信号は確認不要
        } else if (aa.speedLimitKmh < edge.maxSpeedKmh) {
          const decelCap = Math.max(
            aa.speedLimitKmh,
            computeSafeTargetSpeedKmh(
              Math.max(0, distToSigM - 6) + computeBrakingDistanceM(aa.speedLimitKmh),
              SERVICE_DECEL_MPS2,
            ),
          );
          if (decelCap < signalLimitKmh) {
            signalLimitKmh = decelCap;
            activeSignalAspect = aa.aspect;
          }
        }
      }
      if (redSignalDistM !== undefined) break;
    }
  }

  return {
    signalLimitKmh,
    incidentSlowKmh,
    distanceToObstacleM: nearestAheadM,
    clearBlocksAhead,
    blockedByIncident,
    activeSignalAspect,
    redSignalDistM,
    crossingStopDistM,
    obstacleStopDistM,
    unprotectedTurnoutStopDistM,
    nextSignalId,
  };
}
