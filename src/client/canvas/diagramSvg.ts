import {
  formatManualScopeLabel,
  getTrainEffectiveManualMode,
} from "../../core/simulation";
import { computeTrainLegMargins } from "../../core/timetable";
import {
  getNodeGroupId,
  getStationDisplayGroups,
} from "../../core/topology";
import type {
  NetworkConflict,
  OvertakeConnectionCandidate,
  SimulationState,
  Timetable,
  TrackGraph,
  TrainRuntimeState,
  TrainSchedule,
  TrainStop,
} from "../../core/types";
import { escapeHtml, formatHm, trainClassColor } from "../format";

export type StationDisplayGroup = ReturnType<typeof getStationDisplayGroups>[number];

export interface DiagramLineSection {
  id: string;
  name: string;
  kind: "mainline" | "branch";
  junctionGroupId?: string;
  junctionName?: string;
  rows: StationDisplayGroup[];
}

export interface DiagramLinePlan {
  mainline: DiagramLineSection;
  branches: DiagramLineSection[];
}

/**
 * TrackGraph から本線と支線（および各支線の分岐駅）を自動抽出する。
 * OuDia / OuDiaSecond 方式の「系統別」「全線（分岐駅重複・経由なし）」描画に利用する。
 */
export function extractDiagramLines(graph: TrackGraph): DiagramLinePlan {
  const allGroups = getStationDisplayGroups(graph);
  const groupById = new Map<string, StationDisplayGroup>();
  for (const g of allGroups) groupById.set(g.id, g);

  // グループ間の無向隣接リストをグラフエッジから構築
  const adj = new Map<string, Set<string>>();
  for (const g of allGroups) adj.set(g.id, new Set());
  for (const e of graph.edges) {
    const ga = getNodeGroupId(graph, e.fromNodeId);
    const gb = getNodeGroupId(graph, e.toNodeId);
    if (ga === gb) continue;
    if (adj.has(ga) && adj.has(gb)) {
      adj.get(ga)!.add(gb);
      adj.get(gb)!.add(ga);
    }
  }

  const isBranchId = (g: StationDisplayGroup) => g.id.startsWith("st-branch");
  const mainGroups = allGroups
    .filter((g) => !isBranchId(g))
    .sort((a, b) => a.km - b.km);
  const mainIds = new Set(mainGroups.map((g) => g.id));

  // もし手動作成で branch 接頭辞が無い場合は、最長経路上のグループではなく次数の小さい孤立支線を検出
  const explicitBranches = allGroups.filter((g) => isBranchId(g));
  const branchPool = new Set<string>(explicitBranches.map((g) => g.id));

  // 自動生成支線以外の支線候補（本線駅から接続する行き止まり枝）も考慮
  if (explicitBranches.length === 0 && mainGroups.length >= 4) {
    for (const g of mainGroups) {
      if (g.kind !== "station") continue;
      const neighbors = [...(adj.get(g.id) ?? [])].filter((id) => groupById.get(id)?.kind === "station");
      // 端点車庫を含まない1接続かつ本線のキロ程端ではない駅は支線候補
      const isEnd = g.id === mainGroups.find((m) => m.kind === "station")?.id ||
        g.id === [...mainGroups].reverse().find((m) => m.kind === "station")?.id;
      if (!isEnd && neighbors.length === 1) {
        branchPool.add(g.id);
        mainIds.delete(g.id);
      }
    }
  }

  const filteredMain = mainGroups.filter((g) => mainIds.has(g.id));

  // 支線プールを連結成分ごとにまとめ、隣接する本線駅から分岐駅を特定
  const visited = new Set<string>();
  const branches: DiagramLineSection[] = [];
  let branchSeq = 1;

  for (const bId of branchPool) {
    if (visited.has(bId)) continue;
    const comp: string[] = [];
    let junctionId: string | undefined;
    const queue = [bId];
    visited.add(bId);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nb of adj.get(cur) ?? []) {
        if (mainIds.has(nb) && groupById.get(nb)?.kind === "station" && !junctionId) {
          junctionId = nb;
        } else if (branchPool.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }

    const compRows = comp
      .map((id) => groupById.get(id))
      .filter((g): g is StationDisplayGroup => Boolean(g))
      .sort((a, b) => a.km - b.km);

    const junctionGroup = junctionId ? groupById.get(junctionId) : undefined;
    const brRows = junctionGroup ? [junctionGroup, ...compRows] : compRows;
    const brName =
      compRows.length > 0 ? `${compRows[compRows.length - 1].name}支線` : `支線${branchSeq}`;

    branches.push({
      id: `branch-${branchSeq++}`,
      name: brName,
      kind: "branch",
      junctionGroupId: junctionGroup?.id,
      junctionName: junctionGroup?.name,
      rows: brRows,
    });
  }

  return {
    mainline: {
      id: "mainline",
      name: "本線",
      kind: "mainline",
      rows: filteredMain.length > 0 ? filteredMain : allGroups,
    },
    branches,
  };
}

export interface DiagramRenderParams {
  graph: TrackGraph;
  timetable: Timetable;
  sim: SimulationState | null;
  conflicts: NetworkConflict[];
  selectedTrainId: string | null;
  /** "all"（全線・分岐駅重複＆経由なし）, "mainline", または extractDiagramLines の branch.id */
  lineMode?: string;
  /** 任意の時間帯フィルタ（未指定時は timetable.startSec〜endSec） */
  viewRange?: { minT: number; maxT: number };
  /** パターンダイヤプレビュー用の仮想列車群（半透明破線で重ね描き） */
  previewTrains?: TrainSchedule[];
  /** 勾配・余裕マイナス区間のインライン警告表示（既定 true） */
  showMarginAlerts?: boolean;
  /** 待避・緩急接続候補ハイライト一覧 */
  overtakeCandidates?: OvertakeConnectionCandidate[];
  /** 選択中の待避・接続候補ID */
  selectedOvertakeCandidateId?: string | null;
}

interface PlacedRow {
  sectionId: string;
  group: StationDisplayGroup;
  y: number;
  isJunctionDuplicate?: boolean;
}

interface DiagramLayoutContext {
  width: number;
  height: number;
  margin: { left: number; right: number; top: number; bottom: number };
  plotW: number;
  minT: number;
  maxT: number;
  sections: DiagramLineSection[];
  placedRows: PlacedRow[];
  dividers: Array<{ y: number; label: string }>;
  yBySectionGroup: Map<string, number>;
  rowYByGroupFallback: Map<string, number>;
  nodeGroupById: Map<string, string>;
  runtimeByTrainId: Map<string, TrainRuntimeState>;
  conflictTrainIds: Set<string>;
  conflictEdgeIds: Set<string>;
  tx: (t: number) => number;
  pickSectionForStopPair: (gA: string, gB: string) => string | null;
}

interface CachedDiagramGeometry {
  width: number;
  height: number;
  margin: { left: number; right: number; top: number; bottom: number };
  plotW: number;
  minT: number;
  maxT: number;
  sections: DiagramLineSection[];
  placedRows: PlacedRow[];
  dividers: Array<{ y: number; label: string }>;
  yBySectionGroup: Map<string, number>;
  rowYByGroupFallback: Map<string, number>;
  nodeGroupById: Map<string, string>;
  secIdSetByGroup: Map<string, string[]>;
}

const diagramGeometryCache = new WeakMap<TrackGraph, Map<string, CachedDiagramGeometry | null>>();

function getCachedDiagramGeometry(
  graph: TrackGraph,
  lineMode: string,
  minT: number,
  maxT: number,
): CachedDiagramGeometry | null {
  let byKey = diagramGeometryCache.get(graph);
  if (!byKey) {
    byKey = new Map();
    diagramGeometryCache.set(graph, byKey);
  }
  const cacheKey = `${lineMode}|${minT}|${maxT}`;
  if (byKey.has(cacheKey)) {
    return byKey.get(cacheKey) ?? null;
  }

  const plan = extractDiagramLines(graph);
  const sections: DiagramLineSection[] = [];
  if (lineMode === "mainline") {
    sections.push(plan.mainline);
  } else if (lineMode !== "all") {
    const targetBranch = plan.branches.find((b) => b.id === lineMode);
    sections.push(targetBranch ?? plan.mainline);
  } else {
    sections.push(plan.mainline, ...plan.branches);
  }

  const totalRowCount = sections.reduce((sum, s) => sum + s.rows.length, 0);
  if (totalRowCount < 2) {
    byKey.set(cacheKey, null);
    return null;
  }

  const margin = { left: 148, right: 22, top: 24, bottom: 26 };
  const rowStep = 34;
  const sectionGap = sections.length > 1 ? 30 : 0;
  const spanHours = (maxT - minT) / 3600;
  const width = spanHours > 6 ? Math.min(5200, Math.round(margin.left + margin.right + spanHours * 220)) : 960;

  const placedRows: PlacedRow[] = [];
  const dividers: Array<{ y: number; label: string }> = [];
  const yBySectionGroup = new Map<string, number>();
  const rowYByGroupFallback = new Map<string, number>();

  let curY = margin.top + 8;
  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const sec = sections[sIdx];
    if (sIdx > 0) {
      dividers.push({
        y: curY + sectionGap / 2 - 4,
        label: sec.junctionName ? `支線分岐: ${sec.junctionName} ── ${sec.name}` : sec.name,
      });
      curY += sectionGap;
    }

    const baseKm = sec.rows[0]?.km ?? 0;
    const endKm = Math.max(baseKm + 0.5, sec.rows[sec.rows.length - 1]?.km ?? baseKm + 1);
    const secHeight = Math.max((sec.rows.length - 1) * rowStep, 56);

    for (let rIdx = 0; rIdx < sec.rows.length; rIdx++) {
      const r = sec.rows[rIdx];
      const kmFrac = (r.km - baseKm) / (endKm - baseKm);
      const eqFrac = sec.rows.length > 1 ? rIdx / (sec.rows.length - 1) : 0;
      const y = curY + (kmFrac * 0.45 + eqFrac * 0.55) * secHeight;

      const isJctDup = sIdx > 0 && sec.junctionGroupId === r.id;
      placedRows.push({ sectionId: sec.id, group: r, y, isJunctionDuplicate: isJctDup });
      yBySectionGroup.set(`${sec.id}:${r.id}`, y);
      if (!rowYByGroupFallback.has(r.id)) rowYByGroupFallback.set(r.id, y);
    }
    curY += secHeight + 12;
  }

  const height = Math.max(250, Math.ceil(curY + margin.bottom));
  const plotW = width - margin.left - margin.right;

  const nodeGroupById = new Map<string, string>();
  for (const n of graph.nodes) {
    nodeGroupById.set(n.id, n.stationGroupId ?? n.depotGroupId ?? n.id);
  }

  const secIdSetByGroup = new Map<string, string[]>();
  for (const sec of sections) {
    for (const r of sec.rows) {
      const list = secIdSetByGroup.get(r.id);
      if (list) list.push(sec.id);
      else secIdSetByGroup.set(r.id, [sec.id]);
    }
  }

  const geom: CachedDiagramGeometry = {
    width,
    height,
    margin,
    plotW,
    minT,
    maxT,
    sections,
    placedRows,
    dividers,
    yBySectionGroup,
    rowYByGroupFallback,
    nodeGroupById,
    secIdSetByGroup,
  };
  if (byKey.size > 24) byKey.clear();
  byKey.set(cacheKey, geom);
  return geom;
}

function buildDiagramLayoutContext(params: DiagramRenderParams): DiagramLayoutContext | null {
  const { graph, timetable, sim, conflicts, lineMode = "all", viewRange } = params;
  const minT = viewRange ? viewRange.minT : Math.min(timetable.startSec - 600, timetable.startSec);
  const maxT = viewRange ? Math.max(minT + 1800, viewRange.maxT) : Math.max(minT + 1800, timetable.endSec);

  const geom = getCachedDiagramGeometry(graph, lineMode, minT, maxT);
  if (!geom) return null;

  const {
    width,
    height,
    margin,
    plotW,
    sections,
    placedRows,
    dividers,
    yBySectionGroup,
    rowYByGroupFallback,
    nodeGroupById,
    secIdSetByGroup,
  } = geom;
  const tx = (t: number) => margin.left + ((t - minT) / (maxT - minT)) * plotW;

  const conflictTrainIds = new Set<string>();
  const conflictEdgeIds = new Set<string>();
  for (const c of conflicts) {
    if (c.severity === "fatal") {
      for (const tid of c.trainIds) conflictTrainIds.add(tid);
      for (const eid of c.edgeIds) conflictEdgeIds.add(eid);
    }
  }

  const runtimeByTrainId = new Map<string, TrainRuntimeState>();
  if (sim) {
    for (const rt of sim.trains) {
      runtimeByTrainId.set(rt.trainId, rt);
    }
  }

  const pickSectionForStopPair = (gA: string, gB: string): string | null => {
    const sa = secIdSetByGroup.get(gA);
    const sb = secIdSetByGroup.get(gB);
    if (!sa || !sb) return null;
    for (const s of sa) {
      if (sb.includes(s)) return s;
    }
    return null;
  };

  return {
    width,
    height,
    margin,
    plotW,
    minT,
    maxT,
    sections,
    placedRows,
    dividers,
    yBySectionGroup,
    rowYByGroupFallback,
    nodeGroupById,
    runtimeByTrainId,
    conflictTrainIds,
    conflictEdgeIds,
    tx,
    pickSectionForStopPair,
  };
}

function buildDynamicLayerParts(ctx: DiagramLayoutContext, timetable: Timetable, simNowSec?: number): string[] {
  const {
    width,
    margin,
    minT,
    maxT,
    yBySectionGroup,
    rowYByGroupFallback,
    nodeGroupById,
    runtimeByTrainId,
    conflictTrainIds,
    tx,
    pickSectionForStopPair,
  } = ctx;
  const parts: string[] = [];
  const padSec = 300;
  const cullMin = minT - padSec;
  const cullMax = maxT + padSec;
  let manualRouteCount = 0;
  let nonBlockCount = 0;

  for (const train of timetable.trains) {
    if (train.isSpare || train.stops.length < 2) continue;
    const rt = runtimeByTrainId.get(train.id);
    if (!rt) continue;
    const effMode = !rt.cancelled && rt.status !== "returned" ? getTrainEffectiveManualMode(rt) : "auto";
    if (effMode === "non_block") nonBlockCount++;
    else if (effMode === "manual_route") manualRouteCount++;
    const hasShortTurn = Boolean(rt.shortTurnNodeId);
    const hasTrail = rt.actualTrail.length >= 2;
    if (!hasShortTurn && !hasTrail && effMode === "auto") continue;

    const isCancelled = rt.cancelled;
    const isConflict = conflictTrainIds.has(train.id);
    const baseColor = isConflict
      ? "#b91c1c"
      : isCancelled
        ? "#999999"
        : trainClassColor(train.trainClass);

    if (hasShortTurn && rt.shortTurnNodeId) {
      const effectiveStops = rt.effectiveStops;
      const lastStop = effectiveStops[effectiveStops.length - 1];
      if (lastStop && lastStop.arrivalSec >= cullMin && lastStop.arrivalSec <= cullMax) {
        const gId = nodeGroupById.get(rt.shortTurnNodeId) ?? getNodeGroupId({ nodes: [], edges: [], crossovers: [] }, rt.shortTurnNodeId);
        const stY = rowYByGroupFallback.get(gId);
        if (stY !== undefined) {
          parts.push(
            `<circle cx="${tx(lastStop.arrivalSec).toFixed(1)}" cy="${stY.toFixed(1)}" r="4" fill="#9c5f10" stroke="#fff" stroke-width="1"/>`,
          );
        }
      }
    }

    if (hasTrail) {
      const trail = rt.actualTrail;
      const tFirst = trail[0].timeSec;
      const tLast = trail[trail.length - 1].timeSec;
      if (tLast < cullMin || tFirst > cullMax) continue;

      let curTrailSeg: { secId: string; pts: string[] } | null = null;
      const trailSegs: Array<{ pts: string[] }> = [];
      for (let i = 0; i < trail.length - 1; i++) {
        const a = trail[i];
        const b = trail[i + 1];
        if (b.timeSec < cullMin || a.timeSec > cullMax) {
          curTrailSeg = null;
          continue;
        }
        const gA = a.nodeId ? (nodeGroupById.get(a.nodeId) ?? a.nodeId) : null;
        const gB = b.nodeId ? (nodeGroupById.get(b.nodeId) ?? b.nodeId) : null;
        if (!gA || !gB) {
          curTrailSeg = null;
          continue;
        }
        const secId = pickSectionForStopPair(gA, gB);
        if (!secId) {
          curTrailSeg = null;
          continue;
        }
        const yA = yBySectionGroup.get(`${secId}:${gA}`);
        const yB = yBySectionGroup.get(`${secId}:${gB}`);
        if (yA === undefined || yB === undefined) {
          curTrailSeg = null;
          continue;
        }
        if (!curTrailSeg || curTrailSeg.secId !== secId) {
          curTrailSeg = { secId, pts: [`${tx(a.timeSec).toFixed(1)},${yA.toFixed(1)}`] };
          trailSegs.push(curTrailSeg);
        }
        curTrailSeg.pts.push(`${tx(b.timeSec).toFixed(1)},${yB.toFixed(1)}`);
      }
      for (const ts of trailSegs) {
        if (ts.pts.length >= 2) {
          parts.push(
            `<polyline points="${ts.pts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="2.4" opacity="0.95"/>`,
          );
        }
      }
    }

    // 予測スジ（3色スジ: 計画=細線 / 実績=太線 / 予測=橙点線）— 時間窓外列車は内側ループ前に早期除外
    if (
      !rt.cancelled &&
      rt.status !== "returned" &&
      (rt.delaySec > 20 || rt.heldByUser || rt.faulted) &&
      rt.effectiveStops.length >= 2
    ) {
      const predDelay = rt.heldByUser || rt.faulted ? Math.max(rt.delaySec, 120) : rt.delaySec;
      const startIdx = Math.max(0, Math.min(rt.currentStopIndex, rt.effectiveStops.length - 1));
      const firstPredT = rt.effectiveStops[startIdx].departureSec + predDelay;
      const lastPredT = rt.effectiveStops[rt.effectiveStops.length - 1].arrivalSec + predDelay;
      if (lastPredT < cullMin || firstPredT > cullMax) {
        // 時間窓外の予測スジは描画をスキップ
      } else {
      let curPredSeg: { secId: string; pts: string[] } | null = null;
      const predSegs: Array<{ pts: string[] }> = [];
      for (let i = startIdx; i < rt.effectiveStops.length - 1; i++) {
        const sA = rt.effectiveStops[i];
        const sB = rt.effectiveStops[i + 1];
        const tA = Math.max(ctx.minT - 300, sA.departureSec + predDelay * Math.pow(0.92, i - startIdx));
        const tB = Math.max(tA + 10, sB.arrivalSec + predDelay * Math.pow(0.92, i - startIdx + 1));
        if (tB < cullMin || tA > cullMax) {
          curPredSeg = null;
          continue;
        }
        const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
        const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
        const secId = pickSectionForStopPair(gA, gB);
        if (!secId) {
          curPredSeg = null;
          continue;
        }
        const yA = yBySectionGroup.get(`${secId}:${gA}`);
        const yB = yBySectionGroup.get(`${secId}:${gB}`);
        if (yA === undefined || yB === undefined) {
          curPredSeg = null;
          continue;
        }
        if (!curPredSeg || curPredSeg.secId !== secId) {
          curPredSeg = { secId, pts: [`${tx(tA).toFixed(1)},${yA.toFixed(1)}`] };
          predSegs.push(curPredSeg);
        }
        curPredSeg.pts.push(`${tx(tB).toFixed(1)},${yB.toFixed(1)}`);
      }
      for (const ps of predSegs) {
        if (ps.pts.length >= 2) {
          parts.push(
            `<polyline points="${ps.pts.join(" ")}" fill="none" stroke="#d97706" stroke-width="1.8" stroke-dasharray="3,2" opacity="0.88" data-predicted-train-id="${escapeHtml(train.id)}"/>`,
          );
        }
      }
      }
    }

    // 手動進路・無閉塞モードの動的バッジ（スジ図上でもモード状態を即時可視化）
    if (effMode !== "auto") {
      const anchorPt = rt.actualTrail[rt.actualTrail.length - 1];
      const anchorStop = rt.effectiveStops[Math.min(rt.currentStopIndex, rt.effectiveStops.length - 1)];
      const badgeT = simNowSec ?? anchorPt?.timeSec ?? anchorStop?.departureSec;
      const anchorNodeId = anchorPt?.nodeId ?? anchorStop?.nodeId;
      if (badgeT !== undefined && badgeT >= cullMin && badgeT <= cullMax && anchorNodeId) {
        const gId = nodeGroupById.get(anchorNodeId) ?? anchorNodeId;
        const yPos = rowYByGroupFallback.get(gId);
        if (yPos !== undefined) {
          const bx = tx(badgeT);
          const scopeShort = formatManualScopeLabel(rt.manualScope, rt.manualOverrideUntilSec, simNowSec);
          const badgeTxt = effMode === "non_block" ? `${train.number}[無閉塞:${scopeShort}]` : `${train.number}[手動進路]`;
          const fillCol = effMode === "non_block" ? "#b91c1c" : "#b45309";
          const bw = Math.max(54, badgeTxt.length * 5.6 + 8);
          parts.push(
            `<g data-manual-badge-train-id="${escapeHtml(train.id)}"><rect x="${(bx + 3).toFixed(1)}" y="${(yPos - 13).toFixed(1)}" width="${bw.toFixed(1)}" height="12" rx="2" fill="${fillCol}" opacity="0.94"/><text x="${(bx + 6).toFixed(1)}" y="${(yPos - 4).toFixed(1)}" font-size="8" font-weight="bold" fill="#ffffff" font-family="monospace">${escapeHtml(badgeTxt)}</text></g>`,
          );
        }
      }
    }
  }

  if (manualRouteCount > 0 || nonBlockCount > 0) {
    const legendTxt = `手動介入中: ${manualRouteCount + nonBlockCount}本（手動進路 ${manualRouteCount} / 無閉塞 ${nonBlockCount}）`;
    const lx = Math.max(margin.left + 8, width - margin.right - 230);
    parts.push(
      `<g data-manual-legend="1"><rect x="${lx.toFixed(1)}" y="${(margin.top + 3).toFixed(1)}" width="224" height="16" rx="2" fill="${nonBlockCount > 0 ? "#fef2f2" : "#fffbeb"}" stroke="${nonBlockCount > 0 ? "#b91c1c" : "#b45309"}" stroke-width="1"/><text x="${(lx + 6).toFixed(1)}" y="${(margin.top + 14).toFixed(1)}" font-size="9.5" font-weight="bold" fill="${nonBlockCount > 0 ? "#991b1b" : "#92400e"}">${escapeHtml(legendTxt)}</text></g>`,
    );
  }
  return parts;
}

/**
 * 運行再生中に差分更新する動的レイヤ（実績スジ・途中折返しマーカー・手動モードバッジ）の SVG HTML のみを返す。
 */
export function renderDiagramDynamicLayerHtml(params: DiagramRenderParams): string {
  const ctx = buildDiagramLayoutContext(params);
  if (!ctx) return "";
  return buildDynamicLayerParts(ctx, params.timetable, params.sim?.timeSec).join("");
}

/**
 * スジ図ドラッグ中に #diagram-preview-layer へ差し込むゴーストスジ＆スナップ時刻表示を生成する。
 * 全面再描画や競合診断を一切走らせず、対象列車のみ O(停車駅数) で描画する（ADR-030準拠）。
 */
export function renderDiagramDragGhostHtml(params: {
  graph: TrackGraph;
  timetable: Timetable;
  ghostStops: TrainStop[];
  lineMode?: string;
  viewRange?: { minT: number; maxT: number };
  labelText: string;
}): string {
  const ctx = buildDiagramLayoutContext({
    graph: params.graph,
    timetable: params.timetable,
    sim: null,
    conflicts: [],
    selectedTrainId: null,
    lineMode: params.lineMode ?? "all",
    viewRange: params.viewRange,
  });
  if (!ctx || params.ghostStops.length < 2) return "";
  const { nodeGroupById, pickSectionForStopPair, yBySectionGroup, tx } = ctx;
  const parts: string[] = [];
  let prevSecId: string | null = null;
  const segs: string[][] = [];
  let labelX = 0;
  let labelY = 0;
  for (let i = 0; i < params.ghostStops.length - 1; i++) {
    const sA = params.ghostStops[i];
    const sB = params.ghostStops[i + 1];
    const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
    const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
    const secId = pickSectionForStopPair(gA, gB);
    if (!secId) {
      prevSecId = null;
      continue;
    }
    const yA = yBySectionGroup.get(`${secId}:${gA}`);
    const yB = yBySectionGroup.get(`${secId}:${gB}`);
    if (yA === undefined || yB === undefined) {
      prevSecId = null;
      continue;
    }
    if (prevSecId !== secId) {
      segs.push([`${tx(sA.arrivalSec).toFixed(1)},${yA.toFixed(1)}`]);
      if (labelX === 0) {
        labelX = tx(sA.departureSec);
        labelY = yA;
      }
      prevSecId = secId;
    }
    if (!sA.pass && sA.departureSec > sA.arrivalSec) {
      segs[segs.length - 1].push(`${tx(sA.departureSec).toFixed(1)},${yA.toFixed(1)}`);
    }
    segs[segs.length - 1].push(`${tx(sB.arrivalSec).toFixed(1)},${yB.toFixed(1)}`);
    if (!sB.pass && sB.departureSec > sB.arrivalSec) {
      segs[segs.length - 1].push(`${tx(sB.departureSec).toFixed(1)},${yB.toFixed(1)}`);
    }
  }
  for (const seg of segs) {
    if (seg.length >= 2) {
      parts.push(
        `<polyline points="${seg.join(" ")}" fill="none" stroke="#0d9488" stroke-width="2.6" stroke-dasharray="5,3" opacity="0.92" data-drag-ghost="1"/>`,
      );
    }
  }
  if (labelX > 0 && params.labelText) {
    const bw = Math.max(82, params.labelText.length * 6.2 + 12);
    parts.push(
      `<rect x="${(labelX + 6).toFixed(1)}" y="${Math.max(ctx.margin.top + 2, labelY - 16).toFixed(1)}" width="${bw.toFixed(1)}" height="16" rx="2" fill="#0f766e" opacity="0.94"/>`,
      `<text x="${(labelX + 11).toFixed(1)}" y="${Math.max(ctx.margin.top + 13, labelY - 5).toFixed(1)}" font-size="9.5" font-weight="bold" fill="#ffffff" font-family="monospace">${escapeHtml(params.labelText)}</text>`,
    );
  }
  return parts.join("");
}

/**
 * スジ図左端の駅名・キロ程・分岐見出し軸を固定表示（position: sticky）するためのオーバーレイ SVG を返す。
 * #diagram-svg と完全に同一の Y 座標系・高さを共有する。
 */
export function renderDiagramStickyAxisSvg(params: DiagramRenderParams): string {
  const ctx = buildDiagramLayoutContext(params);
  if (!ctx) return "";
  const { height, margin, placedRows, dividers } = ctx;
  const w = margin.left;
  const parts: string[] = [];
  parts.push(
    `<svg id="diagram-axis-svg" class="diagram-axis-sticky" viewBox="0 0 ${w} ${height}" width="${w}" height="${height}" style="width:${w}px;height:${height}px;min-width:${w}px" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`,
  );
  parts.push(`<rect x="0" y="0" width="${w}" height="${height}" fill="#ffffff"/>`);
  parts.push(
    `<text x="6" y="${margin.top - 7}" font-size="9.5" font-weight="bold" fill="#57606a">km</text>`,
  );
  parts.push(
    `<text x="${w - 8}" y="${margin.top - 7}" text-anchor="end" font-size="9.5" font-weight="bold" fill="#57606a">駅・車庫</text>`,
  );
  parts.push(
    `<line x1="0" y1="${margin.top}" x2="${w}" y2="${margin.top}" stroke="#d8d8d0" stroke-width="0.8"/>`,
  );

  for (const div of dividers) {
    parts.push(
      `<rect x="0" y="${(div.y - 10).toFixed(1)}" width="${w}" height="18" fill="#eaeae5" stroke="#9c9c94" stroke-width="0.8"/>`,
    );
    parts.push(
      `<text x="${w - 8}" y="${(div.y + 3).toFixed(1)}" text-anchor="end" font-size="9.5" font-weight="bold" fill="#26466d">分岐</text>`,
    );
  }

  for (const pr of placedRows) {
    const r = pr.group;
    const isDepot = r.kind === "depot";
    const stroke = pr.isJunctionDuplicate
      ? "#26466d"
      : isDepot
        ? "#b0b0a8"
        : r.hasPassingSiding
          ? "#5a5a54"
          : "#c8c8c2";
    parts.push(
      `<line x1="${w - 5}" y1="${pr.y.toFixed(1)}" x2="${w}" y2="${pr.y.toFixed(1)}" stroke="${stroke}" stroke-width="${pr.isJunctionDuplicate || r.hasPassingSiding ? 1.2 : 0.8}"/>`,
    );
    const tag = pr.isJunctionDuplicate
      ? " [分岐]"
      : isDepot
        ? ` [庫${r.stablingCapacity ?? r.trackCount}]`
        : ` (${r.trackCount}線)`;
    parts.push(
      `<text x="${w - 8}" y="${(pr.y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="${pr.isJunctionDuplicate ? "#26466d" : isDepot ? "#555" : "#1a1a1a"}" font-weight="${pr.isJunctionDuplicate ? "bold" : "normal"}">${escapeHtml(r.name)}${escapeHtml(tag)}</text>`,
    );
    parts.push(
      `<text x="6" y="${(pr.y + 3.5).toFixed(1)}" font-size="9" fill="#666" font-family="monospace">${r.km.toFixed(1)}k</text>`,
    );
  }

  parts.push(
    `<line x1="${(w - 0.5).toFixed(1)}" y1="0" x2="${(w - 0.5).toFixed(1)}" y2="${height}" stroke="#bdbdb6" stroke-width="1"/>`,
  );
  parts.push(`</svg>`);
  return parts.join("");
}

/**
 * 現実の鉄道方式（OuDia / OuDiaSecond 方式）に準拠した SVG スジ図。
 * - 系統別ビュー（本線 / 各支線）
 * - 全線ビュー（本線 → 分岐帯 → 分岐駅派生行 → 支線、非経由区間は「経由なし」としてスキップ描画）
 * - 静的計画層（#diagram-static-layer）と動的実績層（#diagram-dynamic-layer）を分離し、時間窓外をカリング
 */
export function renderDiagramSvg(params: DiagramRenderParams): string {
  const {
    graph,
    timetable,
    sim,
    selectedTrainId,
    lineMode = "all",
    previewTrains,
    showMarginAlerts = true,
    overtakeCandidates = [],
    selectedOvertakeCandidateId = null,
  } = params;
  const ctx = buildDiagramLayoutContext(params);
  if (!ctx) {
    return `<svg id="diagram-svg" viewBox="0 0 800 160" xmlns="http://www.w3.org/2000/svg"><text x="20" y="80" fill="#555" font-size="13">駅を2つ以上配置するとスジ図が表示されます。</text></svg>`;
  }

  const {
    width,
    height,
    margin,
    plotW,
    minT,
    maxT,
    placedRows,
    dividers,
    yBySectionGroup,
    nodeGroupById,
    runtimeByTrainId,
    conflictTrainIds,
    conflictEdgeIds,
    tx,
    pickSectionForStopPair,
  } = ctx;

  const padSec = 300;
  const cullMin = minT - padSec;
  const cullMax = maxT + padSec;

  const parts: string[] = [];
  parts.push(
    `<svg id="diagram-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="width:${width}px;height:${height}px;min-width:${width}px;display:block;flex:0 0 auto" data-line-mode="${escapeHtml(lineMode)}" data-min-t="${minT}" data-max-t="${maxT}" data-plot-left="${margin.left}" data-plot-w="${plotW}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="列車運行図表（スジ図）">`,
  );
  parts.push(`<g id="diagram-static-layer">`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);

  // 朝夕ラッシュ時間帯の薄い背景帯
  for (const [rStart, rEnd, rLabel] of [
    [7 * 3600, 9 * 3600, "朝ラッシュ"],
    [17.5 * 3600, 20 * 3600, "夕ラッシュ"],
  ] as const) {
    const a = Math.max(minT, rStart);
    const b = Math.min(maxT, rEnd);
    if (b <= a) continue;
    const rx = tx(a);
    const rw = tx(b) - rx;
    parts.push(
      `<rect x="${rx.toFixed(1)}" y="${margin.top}" width="${rw.toFixed(1)}" height="${height - margin.top - margin.bottom}" fill="rgba(217, 119, 6, 0.06)"/>`,
    );
    parts.push(
      `<text x="${(rx + rw / 2).toFixed(1)}" y="${margin.top + 11}" text-anchor="middle" font-size="8.5" fill="#9a6324">${rLabel}</text>`,
    );
  }

  // 縦罫線（10分細線 / 30分太線）
  for (let t = Math.ceil(minT / 600) * 600; t <= maxT; t += 600) {
    const x = tx(t);
    const isMajor = t % 1800 === 0;
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${margin.top}" x2="${x.toFixed(1)}" y2="${height - margin.bottom}" stroke="${isMajor ? "#bdbdb6" : "#e5e5e0"}" stroke-width="${isMajor ? 1.1 : 0.7}"/>`,
    );
    if (isMajor) {
      parts.push(
        `<text x="${x.toFixed(1)}" y="${margin.top - 7}" text-anchor="middle" font-size="10" fill="#444" font-family="monospace">${formatHm(t)}</text>`,
      );
      parts.push(
        `<text x="${x.toFixed(1)}" y="${height - 9}" text-anchor="middle" font-size="10" fill="#444" font-family="monospace">${formatHm(t)}</text>`,
      );
    }
  }

  // 分岐区切り帯（OuDiaSecond 方式）
  for (const div of dividers) {
    parts.push(
      `<rect x="0" y="${(div.y - 10).toFixed(1)}" width="${width}" height="18" fill="#eaeae5" stroke="#9c9c94" stroke-width="0.8"/>`,
    );
    parts.push(
      `<text x="${margin.left - 8}" y="${(div.y + 3).toFixed(1)}" text-anchor="end" font-size="9.5" font-weight="bold" fill="#26466d">分岐</text>`,
    );
    parts.push(
      `<text x="${margin.left + 8}" y="${(div.y + 3).toFixed(1)}" font-size="9.5" font-weight="bold" fill="#26466d">${escapeHtml(div.label)}</text>`,
    );
  }

  // 横罫線（駅・車庫グループ）
  for (const pr of placedRows) {
    const r = pr.group;
    const isDepot = r.kind === "depot";
    const stroke = pr.isJunctionDuplicate
      ? "#26466d"
      : isDepot
        ? "#b0b0a8"
        : r.hasPassingSiding
          ? "#5a5a54"
          : "#c8c8c2";
    const dash = isDepot ? `stroke-dasharray="3,2"` : pr.isJunctionDuplicate ? `stroke-dasharray="5,2"` : "";
    parts.push(
      `<line x1="${margin.left}" y1="${pr.y.toFixed(1)}" x2="${width - margin.right}" y2="${pr.y.toFixed(1)}" stroke="${stroke}" stroke-width="${pr.isJunctionDuplicate || r.hasPassingSiding ? 1.2 : 0.8}" ${dash}/>`,
    );
    const tag = pr.isJunctionDuplicate
      ? " [分岐]"
      : isDepot
        ? ` [庫${r.stablingCapacity ?? r.trackCount}]`
        : ` (${r.trackCount}線)`;
    parts.push(
      `<text x="${margin.left - 8}" y="${(pr.y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="${pr.isJunctionDuplicate ? "#26466d" : isDepot ? "#555" : "#1a1a1a"}" font-weight="${pr.isJunctionDuplicate ? "bold" : "normal"}">${escapeHtml(r.name)}${escapeHtml(tag)}</text>`,
    );
    parts.push(
      `<text x="6" y="${(pr.y + 3.5).toFixed(1)}" font-size="9" fill="#666" font-family="monospace">${r.km.toFixed(1)}k</text>`,
    );
  }

  // 計画スジ（同一セクション連続セグメント単位で描画＝非経由区間スキップ・時間窓カリング）
  for (const train of timetable.trains) {
    if (train.isSpare || train.stops.length < 2) continue;
    const rt = runtimeByTrainId.get(train.id);
    const effectiveStops = rt?.effectiveStops ?? train.stops;
    const firstStop = effectiveStops[0];
    const lastStop = effectiveStops[effectiveStops.length - 1];
    if (firstStop && lastStop && (lastStop.departureSec < cullMin || firstStop.arrivalSec > cullMax)) {
      continue;
    }

    const isCancelled = rt?.cancelled ?? false;
    const isSelected = selectedTrainId === train.id;
    const isConflict = conflictTrainIds.has(train.id);
    const isDeadhead = Boolean(train.isDeadhead || train.trainClass === "deadhead");
    const baseColor = isConflict
      ? "#b91c1c"
      : isCancelled
        ? "#999999"
        : trainClassColor(train.trainClass);
    const dash = isCancelled
      ? "3,3"
      : isDeadhead
        ? "6,3"
        : rt && rt.delaySec > 30
          ? "4,2"
          : "none";

    const segments: Array<{ sectionId: string; pts: string[]; firstNodeGroup: string; lastNodeGroup: string; firstX: number; lastX: number }> = [];
    let currentSeg: (typeof segments)[number] | null = null;

    for (let i = 0; i < effectiveStops.length - 1; i++) {
      const sA = effectiveStops[i];
      const sB = effectiveStops[i + 1];
      const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
      const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
      const secId = pickSectionForStopPair(gA, gB);
      if (!secId) {
        currentSeg = null;
        continue;
      }
      const yA = yBySectionGroup.get(`${secId}:${gA}`);
      const yB = yBySectionGroup.get(`${secId}:${gB}`);
      if (yA === undefined || yB === undefined) {
        currentSeg = null;
        continue;
      }

      if (!currentSeg || currentSeg.sectionId !== secId) {
        currentSeg = {
          sectionId: secId,
          pts: [`${tx(sA.arrivalSec).toFixed(1)},${yA.toFixed(1)}`],
          firstNodeGroup: gA,
          lastNodeGroup: gA,
          firstX: tx(sA.arrivalSec),
          lastX: tx(sA.arrivalSec),
        };
        if (!sA.pass && sA.departureSec > sA.arrivalSec) {
          currentSeg.pts.push(`${tx(sA.departureSec).toFixed(1)},${yA.toFixed(1)}`);
        }
        segments.push(currentSeg);
      }

      currentSeg.pts.push(`${tx(sB.arrivalSec).toFixed(1)},${yB.toFixed(1)}`);
      currentSeg.lastNodeGroup = gB;
      currentSeg.lastX = tx(sB.arrivalSec);
      if (!sB.pass && sB.departureSec > sB.arrivalSec) {
        currentSeg.pts.push(`${tx(sB.departureSec).toFixed(1)},${yB.toFixed(1)}`);
        currentSeg.lastX = tx(sB.departureSec);
      }
    }

    for (let si = 0; si < segments.length; si++) {
      const seg = segments[si];
      if (seg.pts.length >= 2) {
        parts.push(
          `<polyline points="${seg.pts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="${isSelected ? 2.8 : isConflict ? 2.4 : isDeadhead ? 1.3 : 1.6}" stroke-dasharray="${dash}" opacity="${isCancelled ? 0.45 : 0.92}" data-train-id="${escapeHtml(train.id)}" data-drag-train-id="${escapeHtml(train.id)}" style="cursor:ew-resize"><title>${escapeHtml(train.number)}（左右ドラッグで一括シフト / クリックで選択）</title></polyline>`,
        );
        if (si === 0) {
          const [sx, sy] = seg.pts[0].split(",");
          parts.push(
            `<text x="${Number(sx) + 2}" y="${Number(sy) - 2}" font-size="8.5" fill="${baseColor}" font-family="monospace" data-train-id="${escapeHtml(train.id)}" style="cursor:pointer">${escapeHtml(train.number)}</text>`,
          );
        }
      }
      // 分岐駅直通列車: 本線側分岐駅行 ↔ 支線側分岐駅行の細い直通連絡線（破線）
      const nextSeg = segments[si + 1];
      if (nextSeg && seg.lastNodeGroup === nextSeg.firstNodeGroup) {
        const y1 = yBySectionGroup.get(`${seg.sectionId}:${seg.lastNodeGroup}`);
        const y2 = yBySectionGroup.get(`${nextSeg.sectionId}:${nextSeg.firstNodeGroup}`);
        if (y1 !== undefined && y2 !== undefined && Math.abs(y1 - y2) > 4) {
          parts.push(
            `<line x1="${seg.lastX.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${nextSeg.firstX.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${baseColor}" stroke-width="0.9" stroke-dasharray="2,2" opacity="0.65"/>`,
          );
        }
      }
    }

    // 勾配・余裕マイナス（物理所要超過）のインライン警告オーバーレイ
    if (showMarginAlerts && !isCancelled && effectiveStops.length >= 2) {
      const margins = computeTrainLegMargins(graph, train);
      for (const m of margins) {
        if (m.marginSec >= -5) continue;
        const sA = effectiveStops[m.fromStopIndex];
        const sB = effectiveStops[m.toStopIndex];
        if (!sA || !sB) continue;
        const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
        const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
        const secId = pickSectionForStopPair(gA, gB);
        if (!secId) continue;
        const yA = yBySectionGroup.get(`${secId}:${gA}`);
        const yB = yBySectionGroup.get(`${secId}:${gB}`);
        if (yA === undefined || yB === undefined) continue;
        const x1 = tx(sA.departureSec);
        const x2 = tx(sB.arrivalSec);
        const mx = (x1 + x2) * 0.5;
        const my = (yA + yB) * 0.5;
        const tip = `所要不足: ${train.number} 余裕 ${m.marginSec}秒（設定 ${m.scheduledSec}秒 < 基準 ${m.basePhysicsSec}秒）`;
        parts.push(
          `<g data-margin-alert="1" data-train-id="${escapeHtml(train.id)}"><title>${escapeHtml(tip)}</title><line x1="${x1.toFixed(1)}" y1="${yA.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${yB.toFixed(1)}" stroke="#e11d48" stroke-width="3.2" stroke-dasharray="3,2" opacity="0.88"/><circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="4.5" fill="#e11d48" stroke="#fff" stroke-width="1"/><text x="${mx.toFixed(1)}" y="${(my + 2.8).toFixed(1)}" text-anchor="middle" font-size="7.5" font-weight="bold" fill="#fff">!</text></g>`,
        );
      }
    }

    // 選択中列車の各駅ドラッグハンドル（左右ドラッグで当該駅以降の時刻をスナップ調整）
    if (isSelected && !isCancelled) {
      for (let i = 0; i < effectiveStops.length; i++) {
        const st = effectiveStops[i];
        if (st.departureSec < cullMin || st.arrivalSec > cullMax) continue;
        const gId = nodeGroupById.get(st.nodeId) ?? st.nodeId;
        const stY = ctx.rowYByGroupFallback.get(gId);
        if (stY === undefined) continue;
        const hx = tx(st.pass ? st.arrivalSec : st.departureSec);
        parts.push(
          `<circle cx="${hx.toFixed(1)}" cy="${stY.toFixed(1)}" r="4.8" fill="#ffffff" stroke="#0d9488" stroke-width="2" data-drag-train-id="${escapeHtml(train.id)}" data-drag-stop-idx="${i}" style="cursor:ew-resize"><title>${escapeHtml(train.number)} 第${i + 1}駅（${formatHm(st.pass ? st.arrivalSec : st.departureSec)}）左右ドラッグで時刻調整</title></circle>`,
        );
      }
    }

    // スイッチバック（方向転換）駅マーカー ⇄
    for (const st of effectiveStops) {
      if (!st.switchback) continue;
      const gId = nodeGroupById.get(st.nodeId) ?? st.nodeId;
      const sbY = ctx.rowYByGroupFallback.get(gId);
      if (sbY !== undefined) {
        parts.push(
          `<text x="${(tx(st.arrivalSec) + 2).toFixed(1)}" y="${(sbY - 3).toFixed(1)}" font-size="10" font-weight="bold" fill="#7c3aed" data-switchback-marker="1">⇄</text>`,
        );
      }
    }
  }

  if (conflictEdgeIds.size > 0) {
    parts.push(
      `<text x="${margin.left + 8}" y="${margin.top + 13}" font-size="10.5" font-weight="bold" fill="#9b2c2c">競合・行き違い不能箇所あり（赤線）</text>`,
    );
  }
  parts.push(`</g>`);

  // 動的レイヤ（実績スジ・途中折返しマーカー・手動モードバッジのみ再生中に差分更新）
  parts.push(`<g id="diagram-dynamic-layer">`);
  parts.push(...buildDynamicLayerParts(ctx, timetable, sim?.timeSec));
  parts.push(`</g>`);

  // 待避・緩急接続の候補ハイライト層
  if (overtakeCandidates.length > 0) {
    parts.push(`<g id="diagram-overtake-layer">`);
    for (const cand of overtakeCandidates) {
      if (cand.timeSec < cullMin || cand.timeSec > cullMax) continue;
      const secId = pickSectionForStopPair(cand.precedeStationGroupId, cand.nextStationGroupId);
      const yA = secId ? yBySectionGroup.get(`${secId}:${cand.precedeStationGroupId}`) : ctx.rowYByGroupFallback.get(cand.precedeStationGroupId);
      const yB = secId ? yBySectionGroup.get(`${secId}:${cand.nextStationGroupId}`) : ctx.rowYByGroupFallback.get(cand.nextStationGroupId);
      if (yA === undefined || yB === undefined) continue;
      const cx = tx(cand.timeSec);
      const cy = (yA + yB) * 0.5;
      const isSelCand = selectedOvertakeCandidateId === cand.id;
      const fill = cand.kind === "overtake" ? "#d97706" : "#2563eb";
      const label = cand.kind === "overtake" ? "待" : "接";
      const tip = `${cand.kind === "overtake" ? "待避候補" : "緩急接続候補"}: ${cand.slowNumber} × ${cand.fastNumber}（${cand.precedeStationName}〜${cand.nextStationName}）クリックでワンクリック提案`;
      parts.push(
        `<g data-overtake-cand-id="${escapeHtml(cand.id)}" style="cursor:pointer"><title>${escapeHtml(tip)}</title><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${isSelCand ? 9 : 7}" fill="${fill}" fill-opacity="${isSelCand ? 0.96 : 0.82}" stroke="${isSelCand ? "#111827" : "#ffffff"}" stroke-width="${isSelCand ? 2 : 1.2}"/><text x="${cx.toFixed(1)}" y="${(cy + 3).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="bold" fill="#ffffff">${label}</text></g>`,
      );
    }
    parts.push(`</g>`);
  }

  // パターンダイヤ＆ドラッグゴースト用プレビュー層（常にDOM上に常駐させドラッグ中差分描画に利用）
  if (previewTrains && previewTrains.length > 0) {
    parts.push(`<g id="diagram-preview-layer" data-preview-count="${previewTrains.length}">`);
    for (const pTr of previewTrains) {
      if (pTr.stops.length < 2) continue;
      const firstStop = pTr.stops[0];
      const lastStop = pTr.stops[pTr.stops.length - 1];
      if (lastStop.departureSec < cullMin || firstStop.arrivalSec > cullMax) continue;
      const pts: string[] = [];
      let prevSecId: string | null = null;
      const segs: string[][] = [];
      for (let i = 0; i < pTr.stops.length - 1; i++) {
        const sA = pTr.stops[i];
        const sB = pTr.stops[i + 1];
        const gA = nodeGroupById.get(sA.nodeId) ?? sA.nodeId;
        const gB = nodeGroupById.get(sB.nodeId) ?? sB.nodeId;
        const secId = pickSectionForStopPair(gA, gB);
        if (!secId) {
          prevSecId = null;
          continue;
        }
        const yA = yBySectionGroup.get(`${secId}:${gA}`);
        const yB = yBySectionGroup.get(`${secId}:${gB}`);
        if (yA === undefined || yB === undefined) {
          prevSecId = null;
          continue;
        }
        if (prevSecId !== secId) {
          segs.push([`${tx(sA.arrivalSec).toFixed(1)},${yA.toFixed(1)}`]);
          prevSecId = secId;
        }
        segs[segs.length - 1].push(`${tx(sB.arrivalSec).toFixed(1)},${yB.toFixed(1)}`);
      }
      for (const seg of segs) {
        if (seg.length >= 2) {
          parts.push(
            `<polyline points="${seg.join(" ")}" fill="none" stroke="#0d9488" stroke-width="2" stroke-dasharray="5,3" opacity="0.72"/>`,
          );
          if (pts.length === 0) pts.push(seg[0]);
        }
      }
    }
    parts.push(
      `<text x="${margin.left + 8}" y="${margin.top + (conflictEdgeIds.size > 0 ? 27 : 13)}" font-size="10.5" font-weight="bold" fill="#0f766e">パターンプレビュー表示中（${previewTrains.length}本・半透明破線）</text>`,
    );
    parts.push(`</g>`);
  } else {
    parts.push(`<g id="diagram-preview-layer" data-preview-count="0"></g>`);
  }

  // 現在時刻カーソル線
  if (sim) {
    const cx = tx(sim.timeSec);
    if (cx >= margin.left && cx <= width - margin.right) {
      parts.push(
        `<line id="diagram-now-line" x1="${cx.toFixed(1)}" y1="${margin.top}" x2="${cx.toFixed(1)}" y2="${height - margin.bottom}" stroke="#9b2c2c" stroke-width="1.4" stroke-dasharray="3,2"/>`,
      );
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}
