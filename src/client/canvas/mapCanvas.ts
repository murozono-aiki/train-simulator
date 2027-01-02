import {
  buildArcLengthTable,
  curvatureAt,
  curvatureColor,
  curveSpeedLimitKmh,
  evaluateEdgeCurvatureCorrection,
  findCrossingWithParams,
  getCachedArcLengthTable,
  offsetCubicBezier,
  orientTangentTowardChord,
  sampleByDistance,
  snapConnectionToExistingEdge,
  solveCubicConnection,
  type SnapTarget,
} from "../../core/bezier";
import {
  getEdgeAllowedDirections,
  getIncidentAffectedEdgeIds,
  isSignalBackEntryAllowed,
  TRAIN_CAR_GAP_M,
  TRAIN_CAR_LEN_M,
} from "../../core/control";
import {
  computeTrainManualHazardOverlay,
  formatManualScopeLabel,
  getTrainEffectiveManualMode,
} from "../../core/simulation";
import {
  computeStationTrackOffsets,
  DEPOT_STABLING_LEN_M,
  estimateTurnoutNumberForRadius,
  getStationDisplayGroups,
  STATION_PLATFORM_LEN_M,
  TRACK_SPACING_M,
} from "../../core/topology";
import type {
  BlockOccupancy,
  DemandField,
  DemandMap,
  PlatformDeck,
  Point2D,
  RouteWaypoint,
  SimulationState,
  TrackEdge,
  TrackGraph,
  TrackSignal,
} from "../../core/types";
import { signalAspectColor, signalAspectShortLabel, trainClassColor } from "../format";

export type CanvasTool =
  | "select"
  | "build-track"
  | "place-station"
  | "place-depot"
  | "place-signal"
  | "place-stop-marker"
  | "pick-waypoint"
  | "edit-demand"
  | "delete";

export type SelectTargetFilter = "all" | "non-track" | "track" | "station" | "signal" | "train";
export type LabelVisibilityMode = "always" | "selected";
export interface MapLabelSettings {
  station: LabelVisibilityMode;
  train: LabelVisibilityMode;
  signal: LabelVisibilityMode;
  track: LabelVisibilityMode;
}

export interface BuildTrackEvent {
  startSnap: SnapTarget | null;
  startPoint: Point2D;
  startTangent: Point2D;
  endSnap: SnapTarget | null;
  endPoint: Point2D;
  endTangent?: Point2D;
  tracks: number;
}

export interface MapCanvasOptions {
  tool: CanvasTool;
  selectFilter: SelectTargetFilter;
  labelSettings: MapLabelSettings;
  buildTrackCount: number;
  buildStationTrackCount: number;
  buildStationArrangement: "island" | "side" | "none";
  buildDepotCapacity: number;
  buildSignalDirection: "forward" | "backward" | "both";
  showDemand: boolean;
  showCurvatureGuides: boolean;
  showBlockMarkers: boolean;
  showSignals: boolean;
  selectedEdgeId: string | null;
  selectedNodeId: string | null;
  selectedSignalId: string | null;
  selectedTrainId: string | null;
  selectedParkedTrainsetId?: string | null;
  selectedStationGroupId: string | null;
  highlightedPathEdgeIds: string[];
  highlightedWaypoints: RouteWaypoint[];
  onSelectEdge: (edgeId: string) => void;
  onSelectNode: (nodeId: string) => void;
  onSelectSignal: (signalId: string) => void;
  onSelectTrain: (trainId: string) => void;
  onSelectParkedTrainset?: (trainsetId: string) => void;
  onDragStart?: (kind: "node" | "p1" | "p2", id: string) => void;
  onDragEnd?: (kind: "node" | "p1" | "p2", id: string) => void;
  onMoveControlPoint: (edgeId: string, which: "p1" | "p2", worldPos: Point2D) => void;
  onMoveNode: (nodeId: string, worldPos: Point2D) => void;
  onBuildTrackSegment: (ev: BuildTrackEvent) => { lastNodeId: string; endPoint: Point2D; endTangent: Point2D } | null;
  onPlaceStation: (point: Point2D, snap: SnapTarget | null) => void;
  onPlaceDepot: (point: Point2D, snap: SnapTarget | null) => void;
  onPlaceSignal: (edgeId: string, t: number, dir: "forward" | "backward" | "both") => void;
  onPlaceStopMarker?: (edgeId: string, t: number) => void;
  onPickWaypoint: (wp: Omit<RouteWaypoint, "id">) => void;
  onEditDemandClick?: (worldPos: Point2D) => void;
  onDeleteTarget: (kind: "edge" | "node" | "signal", id: string) => void;
}

const CAR_LEN_M = TRAIN_CAR_LEN_M;
const CAR_GAP_M = TRAIN_CAR_GAP_M;
const CAR_WIDTH_M = 22;

export interface SignalDrawMetrics {
  scale: number;
  radius: number;
  haloOffset: number;
  haloWidth: number;
  borderWidth: number;
  dividerWidth: number;
  arrowTipOffset: number;
  arrowBaseOffset: number;
  arrowHalfWidth: number;
  hitRadius: number;
}

/**
 * マップの拡大率に応じた信号機描画寸法を算出する。
 * - 拡大時（複線間隔が十分広いとき）は scale=1.0 で従来通りの固定サイズを維持。
 * - 縮小時（複線間隔 TRACK_SPACING_M * zoom が狭いとき）は平行線路と重ならないよう滑らかに縮小。
 */
export function computeSignalDrawMetrics(
  zoom: number,
  isSelected: boolean,
  isBidirectional: boolean,
): SignalDrawMetrics {
  const trackSpacingPx = TRACK_SPACING_M * Math.max(0.001, zoom);
  // 複線中心間隔の 40% 以内に信号半径＋白縁取りが収まるよう縮小（拡大時は 1.0 上限）
  const rawScale = (trackSpacingPx * 0.40) / 7.8;
  const clampedScale = Math.max(0.22, Math.min(1, rawScale));
  const scale = isSelected ? Math.max(0.55, clampedScale) : clampedScale;

  const baseR = isBidirectional ? (isSelected ? 9 : 7.2) : isSelected ? 8.5 : 6.8;
  const radius = baseR * scale;
  const arrowTipBase = isBidirectional ? 5.5 : 6.5;
  const arrowHalfBase = isBidirectional ? 3.0 : 3.5;

  return {
    scale,
    radius,
    haloOffset: 0.6 * scale,
    haloWidth: Math.max(0.75, 2.6 * scale),
    borderWidth: Math.max(0.65, (isSelected ? 2 : 1.1) * scale),
    dividerWidth: Math.max(0.6, (isBidirectional ? 1.3 : 1) * scale),
    arrowTipOffset: arrowTipBase * scale,
    arrowBaseOffset: 0.5 * scale,
    arrowHalfWidth: arrowHalfBase * scale,
    hitRadius: Math.max(7, radius + 4.5),
  };
}

export class MapCanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private opts: MapCanvasOptions;

  private zoom = 0.04;
  private panX = 0;
  private panY = 0;
  private fitted = false;

  private dragMode: "none" | "pan" | "p1" | "p2" | "node" = "none";
  private lastPointer: Point2D = { x: 0, y: 0 };
  private dragId: string | null = null;
  private panStartButton = 0;
  private panDraggedPx = 0;

  private chainStartPoint: Point2D | null = null;
  private chainStartTangent: Point2D | null = null;
  private chainStartSnap: SnapTarget | null = null;
  private hoverWorld: Point2D | null = null;
  private hoverSnap: SnapTarget | null = null;

  private latestDemand: DemandMap | null = null;
  private latestGraph: TrackGraph | null = null;
  private latestSim: SimulationState | null = null;

  private fieldCanvas: HTMLCanvasElement | null = null;
  private cachedFieldRef: DemandField | null = null;
  private cachedFieldShowDemand: boolean | null = null;
  private fieldIdMap = new WeakMap<DemandField, number>();
  private nextFieldId = 1;

  // 静的背景・軌道レイヤ用オフスクリーンキャッシュ
  private staticLayerCanvas: HTMLCanvasElement | null = null;
  private staticLayerKey = "";
  private graphIdMap = new WeakMap<TrackGraph, number>();
  private nextGraphId = 1;

  // graph 参照単位キャッシュ（再生中に毎フレーム再計算しない）
  private cachedGraphRef: TrackGraph | null = null;
  private cachedDisplayGroups: ReturnType<typeof getStationDisplayGroups> = [];
  private cachedDiamonds: Point2D[] = [];
  private cachedDegreeMap = new Map<string, number>();
  private cachedAllowedDirByEdge = new Map<string, { forward: boolean; backward: boolean }>();
  private cachedEdgeById = new Map<string, TrackEdge>();

  constructor(canvas: HTMLCanvasElement, opts: MapCanvasOptions) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D Canvasコンテキストを取得できませんでした。");
    }
    this.ctx = ctx;
    this.opts = opts;
    this.bindEvents();
  }

  public updateOptions(partial: Partial<MapCanvasOptions>) {
    const prevTool = this.opts.tool;
    this.opts = { ...this.opts, ...partial };
    if (partial.tool && partial.tool !== prevTool) {
      this.cancelBuildChain();
    }
  }

  public cancelBuildChain() {
    this.chainStartPoint = null;
    this.chainStartTangent = null;
    this.chainStartSnap = null;
    this.redraw();
  }

  /**
   * マップの4端が表示画面の中央を越えて外側へ離れないよう panX/panY をクランプする。
   */
  private clampPan() {
    if (!this.latestDemand) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || 0;
    const h = rect.height || 0;
    if (w < 50 || h < 50) return;
    const minPanX = w / 2 - this.latestDemand.widthMeters * this.zoom;
    const maxPanX = w / 2;
    const minPanY = h / 2 - this.latestDemand.heightMeters * this.zoom;
    const maxPanY = h / 2;
    this.panX = Math.max(minPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(minPanY, Math.min(maxPanY, this.panY));
  }

  public fitToDemand(demandMap: DemandMap) {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width || 900);
    const h = Math.max(240, rect.height || 460);
    const sx = (w * 0.94) / demandMap.widthMeters;
    const sy = (h * 0.92) / demandMap.heightMeters;
    this.zoom = Math.max(0.008, Math.min(sx, sy));
    this.panX = (w - demandMap.widthMeters * this.zoom) / 2;
    this.panY = (h - demandMap.heightMeters * this.zoom) / 2;
    this.fitted = true;
    this.latestDemand = demandMap;
    this.clampPan();
  }

  public focusWorldPoint(pt: Point2D, targetZoom = 0.22) {
    const rect = this.canvas.getBoundingClientRect();
    this.zoom = Math.max(0.008, Math.min(2.5, targetZoom));
    this.panX = rect.width / 2 - pt.x * this.zoom;
    this.panY = rect.height / 2 - pt.y * this.zoom;
    this.clampPan();
    this.redraw();
  }

  public zoomBy(factor: number) {
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const wx = (cx - this.panX) / this.zoom;
    const wy = (cy - this.panY) / this.zoom;
    this.zoom = Math.max(0.008, Math.min(2.5, this.zoom * factor));
    this.panX = cx - wx * this.zoom;
    this.panY = cy - wy * this.zoom;
    this.clampPan();
    this.redraw();
  }

  public panBy(dxPx: number, dyPx: number) {
    this.panX += dxPx;
    this.panY += dyPx;
    this.clampPan();
    this.redraw();
  }

  public resetView() {
    if (this.latestDemand) {
      this.fitToDemand(this.latestDemand);
      this.redraw();
    }
  }

  private screenToWorld(sx: number, sy: number): Point2D {
    return {
      x: (sx - this.panX) / this.zoom,
      y: (sy - this.panY) / this.zoom,
    };
  }

  private worldToScreen(wx: number, wy: number): Point2D {
    return {
      x: wx * this.zoom + this.panX,
      y: wy * this.zoom + this.panY,
    };
  }

  private computeLegacyOffsets(tracks: number): number[] {
    const sp = Math.max(TRACK_SPACING_M, 5 / Math.max(0.008, this.zoom));
    if (tracks <= 1) return [0];
    return Array.from({ length: tracks }, (_, i) => (i - (tracks - 1) / 2) * sp);
  }

  private buildFieldCache(field: DemandField) {
    const c = document.createElement("canvas");
    c.width = field.gridCols;
    c.height = field.gridRows;
    const fctx = c.getContext("2d");
    if (!fctx) return;

    const img = fctx.createImageData(field.gridCols, field.gridRows);
    for (let i = 0; i < field.gridCols * field.gridRows; i++) {
      const e = field.elevationGrid[i] ?? 30;
      const o = field.originGrid[i] ?? 0;
      const d = field.destGrid[i] ?? 0;

      let r = 247;
      let g = 246;
      let b = 242;

      if (e < 14) {
        r = 216;
        g = 229;
        b = 236;
      } else if (e > 62) {
        const hf = Math.min(1, (e - 62) / 38);
        r -= hf * 24;
        g -= hf * 16;
        b -= hf * 28;
      } else if (e > 44) {
        const hf = (e - 44) / 18;
        r -= hf * 8;
        g -= hf * 5;
        b -= hf * 11;
      }

      if (this.opts.showDemand && e >= 14) {
        const oF = Math.min(1, o / 100) * 0.42;
        const dF = Math.min(1, d / 100) * 0.48;
        r = r * (1 - oF - dF * 0.8) + 195 * oF + 168 * dF * 0.8;
        g = g * (1 - oF - dF * 0.8) + 216 * oF + 188 * dF * 0.8;
        b = b * (1 - oF - dF * 0.8) + 198 * oF + 214 * dF * 0.8;
      }

      img.data[i * 4] = Math.max(0, Math.min(255, Math.round(r)));
      img.data[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(g)));
      img.data[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(b)));
      img.data[i * 4 + 3] = 255;
    }
    fctx.putImageData(img, 0, 0);
    this.fieldCanvas = c;
    this.cachedFieldRef = field;
    this.cachedFieldShowDemand = this.opts.showDemand;
  }

  private getSignalScreenPos(
    graph: TrackGraph,
    sig: TrackSignal,
  ): { x: number; y: number; angle: number; world: Point2D; tangent: Point2D } | null {
    const edge = graph.edges.find((e) => e.id === sig.edgeId);
    if (!edge) return null;
    const c = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, sig.t);
    const dirSign = sig.direction === "forward" ? 1 : -1;
    const tx = c.tangent.x * dirSign;
    const ty = c.tangent.y * dirSign;
    // 隣接する複線・複々線でも所属線路が一目で分かるよう線路中心線上に直接重ねる
    const world = { x: c.point.x, y: c.point.y };
    const sp = this.worldToScreen(world.x, world.y);
    return { x: sp.x, y: sp.y, angle: Math.atan2(ty, tx), world, tangent: { x: tx, y: ty } };
  }

  private groupSignalsForRendering(
    graph: TrackGraph,
  ): Array<
    | { kind: "single"; sig: TrackSignal; pos: { x: number; y: number; angle: number; world: Point2D; tangent: Point2D } }
    | {
        kind: "bidirectional";
        fwd: TrackSignal;
        bwd: TrackSignal;
        pos: { x: number; y: number; angle: number; world: Point2D; tangent: Point2D };
      }
  > {
    const signals = graph.signals ?? [];
    const byEdge = new Map<string, TrackSignal[]>();
    for (const s of signals) {
      const list = byEdge.get(s.edgeId);
      if (list) list.push(s);
      else byEdge.set(s.edgeId, [s]);
    }

    const out: Array<
      | { kind: "single"; sig: TrackSignal; pos: { x: number; y: number; angle: number; world: Point2D; tangent: Point2D } }
      | {
          kind: "bidirectional";
          fwd: TrackSignal;
          bwd: TrackSignal;
          pos: { x: number; y: number; angle: number; world: Point2D; tangent: Point2D };
        }
    > = [];
    const used = new Set<string>();

    for (const [edgeId, list] of byEdge.entries()) {
      const edge = graph.edges.find((e) => e.id === edgeId);
      if (!edge) continue;
      const fwds = list.filter((s) => s.direction === "forward");
      const bwds = list.filter((s) => s.direction === "backward");

      for (const f of fwds) {
        if (used.has(f.id)) continue;
        // 同一位置または近接（t差<=0.05 かつ実距離<=80m）の逆向き信号を双方向ペア化
        let partner: TrackSignal | null = null;
        let bestDt = Number.POSITIVE_INFINITY;
        for (const b of bwds) {
          if (used.has(b.id)) continue;
          const dt = Math.abs(f.t - b.t);
          if (dt <= 0.05 && dt * edge.lengthM <= 80 && dt < bestDt) {
            bestDt = dt;
            partner = b;
          }
        }
        if (partner) {
          used.add(f.id);
          used.add(partner.id);
          const midT = (f.t + partner.t) * 0.5;
          const c = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, midT);
          const sp = this.worldToScreen(c.point.x, c.point.y);
          out.push({
            kind: "bidirectional",
            fwd: f,
            bwd: partner,
            pos: {
              x: sp.x,
              y: sp.y,
              angle: Math.atan2(c.tangent.y, c.tangent.x),
              world: { x: c.point.x, y: c.point.y },
              tangent: { x: c.tangent.x, y: c.tangent.y },
            },
          });
        } else {
          used.add(f.id);
          const pos = this.getSignalScreenPos(graph, f);
          if (pos) out.push({ kind: "single", sig: f, pos });
        }
      }

      for (const b of bwds) {
        if (used.has(b.id)) continue;
        used.add(b.id);
        const pos = this.getSignalScreenPos(graph, b);
        if (pos) out.push({ kind: "single", sig: b, pos });
      }
    }

    return out;
  }

  private hitTestSignal(sx: number, sy: number): TrackSignal | null {
    if (!this.latestGraph?.signals) return null;
    const grouped = this.groupSignalsForRendering(this.latestGraph);
    for (const item of grouped) {
      const isSelected =
        item.kind === "bidirectional"
          ? this.opts.selectedSignalId === item.fwd.id || this.opts.selectedSignalId === item.bwd.id
          : this.opts.selectedSignalId === item.sig.id;
      const m = computeSignalDrawMetrics(this.zoom, isSelected, item.kind === "bidirectional");
      if (Math.hypot(sx - item.pos.x, sy - item.pos.y) > m.hitRadius) continue;
      if (item.kind === "single") {
        return item.sig;
      }
      // 双方向信号: fwd 進行方向に対するクリック位置の内積で左右半円（fwd / bwd）を選択
      const dx = sx - item.pos.x;
      const dy = sy - item.pos.y;
      const dot = dx * item.pos.tangent.x + dy * item.pos.tangent.y;
      return dot <= 0 ? item.fwd : item.bwd;
    }
    return null;
  }

  private bindEvents() {
    this.canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
    });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const before = this.screenToWorld(sx, sy);
        const factor = e.deltaY < 0 ? 1.18 : 0.85;
        this.zoom = Math.max(0.008, Math.min(2.5, this.zoom * factor));
        this.panX = sx - before.x * this.zoom;
        this.panY = sy - before.y * this.zoom;
        this.clampPan();
        this.redraw();
      },
      { passive: false },
    );

    this.canvas.addEventListener("pointerdown", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const world = this.screenToWorld(sx, sy);
      this.lastPointer = { x: sx, y: sy };

      // 全ツール共通: 右ドラッグ / 中ボタンドラッグ / Shift・Alt+左ドラッグで地図移動
      if (e.button === 2 || e.button === 1 || (e.button === 0 && (e.shiftKey || e.altKey))) {
        this.dragMode = "pan";
        this.panStartButton = e.button;
        this.panDraggedPx = 0;
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }

      if (!this.latestGraph) return;

      // 需要・地形編集モード
      if (this.opts.tool === "edit-demand") {
        this.opts.onEditDemandClick?.(world);
        return;
      }

      // 経由地ピックモード
      if (this.opts.tool === "pick-waypoint") {
        const hitSig = this.hitTestSignal(sx, sy);
        if (hitSig) {
          this.opts.onPickWaypoint({
            kind: "signal",
            refId: hitSig.id,
            label: `信号 ${hitSig.name}`,
          });
          return;
        }
        for (const node of this.latestGraph.nodes) {
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 14) {
            if (node.stationGroupId && node.kind === "station") {
              this.opts.onPickWaypoint({
                kind: "station",
                refId: node.stationGroupId,
                label: `駅 ${node.name}`,
              });
            } else if (node.kind === "station") {
              this.opts.onPickWaypoint({
                kind: "station",
                refId: node.id,
                label: `駅 ${node.name}`,
              });
            } else {
              this.opts.onPickWaypoint({
                kind: "node",
                refId: node.id,
                label: `地点 ${node.name}`,
              });
            }
            return;
          }
        }
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(200, 18 / this.zoom));
        if (snap?.kind === "edge" && snap.edgeId) {
          this.opts.onPickWaypoint({
            kind: "edge",
            refId: snap.edgeId,
            edgeT: snap.t ?? 0.5,
            label: `線路 ${snap.edgeId}`,
          });
        }
        return;
      }

      // 停止目標設置モード（信号設置と同様に線路上をクリック）
      if (this.opts.tool === "place-stop-marker") {
        const snapSm = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(220, 22 / this.zoom));
        if (snapSm?.kind === "edge" && snapSm.edgeId && snapSm.t !== undefined) {
          this.opts.onPlaceStopMarker?.(snapSm.edgeId, Math.max(0.05, Math.min(0.95, snapSm.t)));
        }
        return;
      }

      // 信号設置モード
      if (this.opts.tool === "place-signal") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(220, 22 / this.zoom));
        if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
          this.opts.onPlaceSignal(
            snap.edgeId,
            Math.max(0.05, Math.min(0.95, snap.t)),
            this.opts.buildSignalDirection,
          );
        }
        return;
      }

      // 線路敷設モード（DeckEleven方式・1..12本任意並設・接続で自動渡り線）
      if (this.opts.tool === "build-track") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(180, 20 / this.zoom));
        const pt = snap ? snap.point : world;
        if (!this.chainStartPoint) {
          this.chainStartPoint = pt;
          this.chainStartSnap = snap;
          this.chainStartTangent = snap ? snap.tangent : null;
          this.hoverWorld = pt;
          this.redraw();
        } else {
          if (Math.hypot(pt.x - this.chainStartPoint.x, pt.y - this.chainStartPoint.y) < 80) {
            return;
          }
          const chord = {
            x: pt.x - this.chainStartPoint.x,
            y: pt.y - this.chainStartPoint.y,
          };
          const dir = this.chainStartTangent
            ? orientTangentTowardChord(this.chainStartTangent, chord)
            : chord;
          const endTan = snap ? orientTangentTowardChord(snap.tangent, chord) : undefined;
          const created = this.opts.onBuildTrackSegment({
            startSnap: this.chainStartSnap,
            startPoint: this.chainStartPoint,
            startTangent: dir,
            endSnap: snap,
            endPoint: pt,
            endTangent: endTan,
            tracks: this.opts.buildTrackCount,
          });
          if (created) {
            if (snap?.kind === "node" || snap?.kind === "edge") {
              this.cancelBuildChain();
            } else {
              this.chainStartPoint = created.endPoint;
              this.chainStartTangent = created.endTangent;
              this.chainStartSnap = {
                kind: "node",
                nodeId: created.lastNodeId,
                point: created.endPoint,
                tangent: created.endTangent,
                distanceM: 0,
              };
              this.redraw();
            }
          }
        }
        return;
      }

      if (this.opts.tool === "place-station") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(200, 18 / this.zoom));
        this.opts.onPlaceStation(snap ? snap.point : world, snap);
        return;
      }

      if (this.opts.tool === "place-depot") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(260, 22 / this.zoom));
        this.opts.onPlaceDepot(world, snap);
        return;
      }

      if (this.opts.tool === "delete") {
        const hitSig = this.hitTestSignal(sx, sy);
        if (hitSig) {
          this.opts.onDeleteTarget("signal", hitSig.id);
          return;
        }
        for (const node of this.latestGraph.nodes) {
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 14) {
            this.opts.onDeleteTarget("node", node.id);
            return;
          }
        }
        for (const edge of this.latestGraph.edges) {
          const lut = getCachedArcLengthTable(edge);
          for (const s of lut.samples) {
            const sp = this.worldToScreen(s.point.x, s.point.y);
            if (Math.hypot(sx - sp.x, sy - sp.y) <= 10) {
              this.opts.onDeleteTarget("edge", edge.id);
              return;
            }
          }
        }
        return;
      }

      // select モード（selectFilter で選択対象を絞り込み可能）
      this.canvas.setPointerCapture(e.pointerId);
      const filter = this.opts.selectFilter;
      const allowSignal = filter === "all" || filter === "non-track" || filter === "signal";
      const allowTrain = filter === "all" || filter === "non-track" || filter === "train";
      const allowStation = filter === "all" || filter === "non-track" || filter === "station";
      const allowTrack = filter === "all" || filter === "track";

      // 信号機ヒットテスト
      if (allowSignal && (this.opts.showSignals || filter === "signal")) {
        const hitSig = this.hitTestSignal(sx, sy);
        if (hitSig) {
          this.opts.onSelectSignal(hitSig.id);
          return;
        }
      }

      // 制御点ハンドル
      if (allowTrack && this.opts.selectedEdgeId) {
        const edge = this.latestGraph.edges.find((ed) => ed.id === this.opts.selectedEdgeId);
        if (edge) {
          const sp1 = this.worldToScreen(edge.p1.x, edge.p1.y);
          const sp2 = this.worldToScreen(edge.p2.x, edge.p2.y);
          if (Math.hypot(sx - sp1.x, sy - sp1.y) <= 13) {
            this.dragMode = "p1";
            this.dragId = edge.id;
            this.opts.onDragStart?.("p1", edge.id);
            return;
          }
          if (Math.hypot(sx - sp2.x, sy - sp2.y) <= 13) {
            this.dragMode = "p2";
            this.dragId = edge.id;
            this.opts.onDragStart?.("p2", edge.id);
            return;
          }
        }
      }

      // 走行中・停車中・待機中列車
      if (allowTrain && this.latestSim) {
        for (const tr of this.latestSim.trains) {
          if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
          const sp = this.worldToScreen(tr.position.x, tr.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= (filter === "train" ? 22 : 15)) {
            this.opts.onSelectTrain(tr.trainId);
            return;
          }
        }
        // 駅・車庫に留置中・折返し待機中の編成（無番号編成含む）も車両位置ベースでクリック選択可能
        if (this.latestSim.parkedTrainsets) {
          const hitTol = filter === "train" ? 24 : 16;
          for (const p of this.latestSim.parkedTrainsets) {
            const samplePts = this.getParkedTrainsetSamplePoints(this.latestGraph, p);
            let hit = false;
            for (const pt of samplePts) {
              const sp = this.worldToScreen(pt.x, pt.y);
              if (Math.hypot(sx - sp.x, sy - sp.y) <= hitTol) {
                hit = true;
                break;
              }
            }
            if (hit) {
              if (this.opts.onSelectParkedTrainset) {
                this.opts.onSelectParkedTrainset(p.trainsetId);
              } else {
                const targetTrain = this.latestSim.trains.find(
                  (t) => !t.cancelled && (t.trainsetId ?? t.trainId) === p.trainsetId,
                );
                if (targetTrain) this.opts.onSelectTrain(targetTrain.trainId);
              }
              return;
            }
          }
        }
      }

      // 駅・車庫・停止目標（線路以外フィルタ時は分岐点・車止めを対象外とし、ノードドラッグを完全禁止）
      if (allowStation) {
        const isNonTrackLocked = filter === "non-track";
        for (const node of this.latestGraph.nodes) {
          if (isNonTrackLocked) {
            if (node.kind !== "station" && node.kind !== "depot" && node.kind !== "stop_marker") {
              continue;
            }
          } else if (
            filter === "station" &&
            node.kind !== "station" &&
            node.kind !== "depot" &&
            node.kind !== "stop_marker" &&
            !node.stationGroupId &&
            !node.depotGroupId
          ) {
            continue;
          }
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= (filter === "station" || isNonTrackLocked ? 18 : 11)) {
            this.opts.onSelectNode(node.id);
            if (isNonTrackLocked) {
              // 線路以外モードでは一切のノード移動を行わず、ドラッグ時は地図パンのみ許可する
              this.dragMode = "pan";
              this.panStartButton = e.button;
              this.panDraggedPx = 0;
            } else {
              this.dragMode = "node";
              this.dragId = node.id;
              this.opts.onDragStart?.("node", node.id);
            }
            return;
          }
        }
      }

      // エッジ
      if (allowTrack) {
        for (const edge of this.latestGraph.edges) {
          const lut = getCachedArcLengthTable(edge);
          for (const s of lut.samples) {
            const sp = this.worldToScreen(s.point.x, s.point.y);
            if (Math.hypot(sx - sp.x, sy - sp.y) <= (filter === "track" ? 13 : 9)) {
              this.opts.onSelectEdge(edge.id);
              return;
            }
          }
        }
      }

      this.dragMode = "pan";
      this.panStartButton = e.button;
      this.panDraggedPx = 0;
    });

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // パン移動はツール種類に関わらず最優先で処理（線路敷設中でも右ドラッグ・中ドラッグで移動可能）
      if (this.dragMode === "pan") {
        const dx = sx - this.lastPointer.x;
        const dy = sy - this.lastPointer.y;
        this.panDraggedPx += Math.hypot(dx, dy);
        this.panX += dx;
        this.panY += dy;
        this.lastPointer = { x: sx, y: sy };
        this.clampPan();
        const worldAfter = this.screenToWorld(sx, sy);
        if (this.opts.tool !== "select" && this.latestGraph) {
          this.hoverWorld = worldAfter;
          this.hoverSnap = snapConnectionToExistingEdge(
            this.latestGraph,
            worldAfter,
            Math.max(180, 20 / this.zoom),
          );
        }
        this.redraw();
        return;
      }

      const world = this.screenToWorld(sx, sy);

      if (this.opts.tool !== "select" && this.latestGraph) {
        this.hoverWorld = world;
        this.hoverSnap = snapConnectionToExistingEdge(
          this.latestGraph,
          world,
          Math.max(180, 20 / this.zoom),
        );
        this.redraw();
        return;
      }

      if (this.dragMode === "none") return;

      // 「選択・編集 = 線路以外」のときは一切の路線形状ドラッグ編集を禁止する
      if (this.opts.selectFilter === "non-track") return;

      if ((this.dragMode === "p1" || this.dragMode === "p2") && this.dragId) {
        this.opts.onMoveControlPoint(this.dragId, this.dragMode, {
          x: Math.round(world.x),
          y: Math.round(world.y),
        });
        return;
      }

      if (this.dragMode === "node" && this.dragId) {
        this.opts.onMoveNode(this.dragId, {
          x: Math.round(world.x),
          y: Math.round(world.y),
        });
      }
    });

    const endDrag = () => {
      // ドラッグなしの短い右クリック（<= 5px）のみ連続敷設を終了する
      if (this.dragMode === "pan" && this.panStartButton === 2 && this.panDraggedPx <= 5) {
        this.cancelBuildChain();
      }
      if ((this.dragMode === "node" || this.dragMode === "p1" || this.dragMode === "p2") && this.dragId) {
        this.opts.onDragEnd?.(this.dragMode, this.dragId);
      }
      this.dragMode = "none";
      this.dragId = null;
      this.panStartButton = 0;
      this.panDraggedPx = 0;
    };
    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);

    this.canvas.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.cancelBuildChain();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        this.zoomBy(1.2);
      } else if (e.key === "-") {
        e.preventDefault();
        this.zoomBy(0.84);
      } else if (e.key === "0") {
        e.preventDefault();
        this.resetView();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.panBy(50, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.panBy(-50, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.panBy(0, 50);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.panBy(0, -50);
      }
    });
  }

  public render(demandMap: DemandMap, graph: TrackGraph, sim: SimulationState | null) {
    this.latestDemand = demandMap;
    this.latestGraph = graph;
    this.latestSim = sim;

    if (!this.fitted) {
      this.fitToDemand(demandMap);
    }
    this.redraw();
  }

  private ensureGraphCaches(graph: TrackGraph) {
    if (this.cachedGraphRef === graph) return;
    this.cachedGraphRef = graph;
    this.cachedDisplayGroups = getStationDisplayGroups(graph);

    const deg = new Map<string, number>();
    const edgeById = new Map<string, TrackEdge>();
    for (const e of graph.edges) {
      edgeById.set(e.id, e);
      deg.set(e.fromNodeId, (deg.get(e.fromNodeId) ?? 0) + 1);
      deg.set(e.toNodeId, (deg.get(e.toNodeId) ?? 0) + 1);
    }
    this.cachedDegreeMap = deg;
    this.cachedEdgeById = edgeById;

    const sigByEdge = new Map<string, TrackSignal[]>();
    for (const s of graph.signals ?? []) {
      const list = sigByEdge.get(s.edgeId);
      if (list) list.push(s);
      else sigByEdge.set(s.edgeId, [s]);
    }
    const allowed = new Map<string, { forward: boolean; backward: boolean }>();
    for (const e of graph.edges) {
      allowed.set(e.id, getEdgeAllowedDirections(e, sigByEdge.get(e.id)));
    }
    this.cachedAllowedDirByEdge = allowed;

    const diamonds: Point2D[] = [];
    for (let i = 0; i < graph.edges.length; i++) {
      for (let j = i + 1; j < graph.edges.length; j++) {
        const hit = findCrossingWithParams(graph.edges[i], graph.edges[j]);
        if (hit) diamonds.push(hit.point);
      }
    }
    this.cachedDiamonds = diamonds;
  }

  private getGraphId(graph: TrackGraph): number {
    let id = this.graphIdMap.get(graph);
    if (!id) {
      id = this.nextGraphId++;
      this.graphIdMap.set(graph, id);
    }
    return id;
  }

  private getFieldId(field: DemandField | undefined): number {
    if (!field) return 0;
    let id = this.fieldIdMap.get(field);
    if (!id) {
      id = this.nextFieldId++;
      this.fieldIdMap.set(field, id);
    }
    return id;
  }

  private buildStaticLayerKey(
    graph: TrackGraph,
    width: number,
    height: number,
    dpr: number,
    sim: SimulationState | null,
  ): string {
    const incSigParts: string[] = [];
    if (sim) {
      for (const inc of sim.incidents) {
        if (inc.resolved) continue;
        if (inc.type === "LINE_SUSPENSION" || inc.type === "SIGNAL_POINT_FAULT") {
          const eids = getIncidentAffectedEdgeIds(inc);
          if (eids.length > 0) incSigParts.push(`${inc.type}:${eids.join(",")}`);
        }
      }
    }
    const hlSig = this.opts.highlightedPathEdgeIds.length > 0
      ? this.opts.highlightedPathEdgeIds.join(",")
      : "";
    return [
      this.getGraphId(graph),
      this.getFieldId(this.latestDemand?.demandField),
      this.latestDemand?.demandField?.seed ?? 0,
      width,
      height,
      dpr,
      this.zoom.toFixed(5),
      this.panX.toFixed(1),
      this.panY.toFixed(1),
      this.opts.showDemand ? 1 : 0,
      this.opts.showCurvatureGuides ? 1 : 0,
      this.opts.labelSettings.station,
      this.opts.labelSettings.track,
      this.opts.tool === "select" ? 1 : 0,
      this.opts.selectFilter,
      this.opts.selectedEdgeId ?? "",
      this.opts.selectedNodeId ?? "",
      this.opts.selectedStationGroupId ?? "",
      hlSig,
      incSigParts.join("|"),
    ].join(";");
  }

  private redraw() {
    if (!this.latestDemand || !this.latestGraph) return;
    const graph = this.latestGraph;
    this.ensureGraphCaches(graph);

    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(200, Math.floor(rect.width));
    const height = Math.max(200, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (this.canvas.width !== width * dpr || this.canvas.height !== height * dpr) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
    }

    this.clampPan();

    // 可視ワールド矩形（ビューポートカリング用）
    const viewMin = this.screenToWorld(0, 0);
    const viewMax = this.screenToWorld(width, height);
    const margin = 600;
    const cMinX = viewMin.x - margin;
    const cMinY = viewMin.y - margin;
    const cMaxX = viewMax.x + margin;
    const cMaxY = viewMax.y + margin;

    const layerKey = this.buildStaticLayerKey(graph, width, height, dpr, this.latestSim);
    if (!this.staticLayerCanvas || this.staticLayerKey !== layerKey) {
      if (!this.staticLayerCanvas) {
        this.staticLayerCanvas = document.createElement("canvas");
      }
      if (this.staticLayerCanvas.width !== width * dpr || this.staticLayerCanvas.height !== height * dpr) {
        this.staticLayerCanvas.width = width * dpr;
        this.staticLayerCanvas.height = height * dpr;
      }
      const sctx = this.staticLayerCanvas.getContext("2d");
      if (sctx) {
        sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        sctx.fillStyle = "#ecebe6";
        sctx.fillRect(0, 0, width, height);

        sctx.save();
        sctx.translate(this.panX, this.panY);
        sctx.scale(this.zoom, this.zoom);

        this.drawTerrainAndDemand(sctx, this.latestDemand);
        this.drawGrid(sctx, this.latestDemand);
        this.drawPlatforms(sctx, graph);

        const hlSet = new Set(this.opts.highlightedPathEdgeIds);
        for (const edge of graph.edges) {
          const lut = getCachedArcLengthTable(edge);
          if (
            lut.bounds.maxX < cMinX ||
            lut.bounds.minX > cMaxX ||
            lut.bounds.maxY < cMinY ||
            lut.bounds.minY > cMaxY
          ) {
            continue;
          }
          this.drawEdge(sctx, edge, lut, undefined, this.latestSim, hlSet.has(edge.id));
        }

        this.drawCrossoverDiamonds(sctx);
        this.drawNodes(sctx, graph);
        sctx.restore();
      }
      this.staticLayerKey = layerKey;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.staticLayerCanvas) {
      ctx.drawImage(this.staticLayerCanvas, 0, 0, width, height);
    }

    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);

    // 占有閉塞マーカー（動的層）
    if (this.opts.showBlockMarkers && this.latestSim) {
      this.drawOccupiedBlocks(ctx, this.latestSim, cMinX, cMinY, cMaxX, cMaxY);
    }

    if (this.latestSim) {
      this.drawIncidentZones(ctx, this.latestSim);
      this.drawManualHazardOverlay(ctx, graph, this.latestSim);
    }
    this.drawGroupLabels(ctx, this.latestSim);
    this.drawParkedTrainsets(ctx, graph, this.latestSim);

    if (this.latestSim) {
      this.drawTrainsDetailed(ctx, this.latestSim);
    }

    this.drawWaypointMarkers(ctx, graph);
    this.drawToolPreview(ctx, graph);

    ctx.restore();

    if (this.opts.showSignals) {
      this.drawSignalsOverlay(ctx, graph, this.latestSim);
    }

    // 列車名称・手動警告バナー・選択留置編成ラベルは常に信号機より上層に描画する
    if (this.latestSim) {
      ctx.save();
      ctx.translate(this.panX, this.panY);
      ctx.scale(this.zoom, this.zoom);
      this.drawTrainLabelsOverlay(ctx, graph, this.latestSim);
      ctx.restore();
    }

    this.drawScaleBar(ctx, width, height);
  }

  private drawOccupiedBlocks(
    ctx: CanvasRenderingContext2D,
    sim: SimulationState,
    cMinX: number,
    cMinY: number,
    cMaxX: number,
    cMaxY: number,
  ) {
    const r = Math.max(22, 4.5 / this.zoom);
    ctx.fillStyle = "rgba(155, 44, 44, 0.25)";
    ctx.strokeStyle = "#9b2c2c";
    ctx.lineWidth = 1.1 / this.zoom;
    for (const blk of sim.blocks) {
      if (!blk.occupiedByTrainId) continue;
      const edge = this.cachedEdgeById.get(blk.edgeId);
      if (!edge) continue;
      const lut = getCachedArcLengthTable(edge);
      if (
        lut.bounds.maxX < cMinX ||
        lut.bounds.minX > cMaxX ||
        lut.bounds.maxY < cMinY ||
        lut.bounds.minY > cMaxY
      ) {
        continue;
      }
      const count = Math.max(1, edge.blockCount);
      const frac = (blk.blockIndex + 0.5) / count;
      const s = lut.samples[Math.min(lut.samples.length - 1, Math.floor(frac * (lut.samples.length - 1)))];
      ctx.beginPath();
      ctx.arc(s.point.x, s.point.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  private drawTerrainAndDemand(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    if (demand.demandField) {
      if (
        !this.fieldCanvas ||
        this.cachedFieldRef !== demand.demandField ||
        this.cachedFieldShowDemand !== this.opts.showDemand
      ) {
        this.buildFieldCache(demand.demandField);
      }
      if (this.fieldCanvas) {
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(this.fieldCanvas, 0, 0, demand.widthMeters, demand.heightMeters);
        ctx.restore();
      }

      // 広域地名ラベル（駅名「表示」モードのみ）
      if (this.opts.labelSettings.station === "always") {
        ctx.save();
        ctx.font = `${Math.max(10.5 / this.zoom, 170)}px sans-serif`;
        ctx.fillStyle = "rgba(65, 72, 80, 0.65)";
        ctx.textAlign = "center";
        for (const town of demand.demandField.towns) {
          ctx.fillText(town.name, town.position.x, town.position.y - 360);
        }
        ctx.restore();
      }
      return;
    }

    ctx.fillStyle = "#f7f6f2";
    ctx.fillRect(0, 0, demand.widthMeters, demand.heightMeters);
  }

  private drawGrid(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    const step = this.zoom >= 0.2 ? 500 : this.zoom >= 0.08 ? 1000 : this.zoom >= 0.035 ? 2000 : 5000;
    ctx.strokeStyle = "rgba(120, 120, 112, 0.14)";
    ctx.lineWidth = 0.8 / this.zoom;
    ctx.beginPath();
    for (let x = 0; x <= demand.widthMeters; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, demand.heightMeters);
    }
    for (let y = 0; y <= demand.heightMeters; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(demand.widthMeters, y);
    }
    ctx.stroke();

    ctx.strokeStyle = "#a8a8a0";
    ctx.lineWidth = 1.2 / this.zoom;
    ctx.strokeRect(0, 0, demand.widthMeters, demand.heightMeters);
  }

  private drawPlatforms(ctx: CanvasRenderingContext2D, graph: TrackGraph) {
    const platforms: PlatformDeck[] = graph.platforms ?? [];
    for (const p of platforms) {
      const dx = p.end.x - p.start.x;
      const dy = p.end.y - p.start.y;
      const len = Math.hypot(dx, dy);
      if (len < 1) continue;
      const angle = Math.atan2(dy, dx);
      const isSelected = this.opts.selectedStationGroupId === p.stationGroupId;

      ctx.save();
      ctx.translate((p.start.x + p.end.x) / 2, (p.start.y + p.end.y) / 2);
      ctx.rotate(angle);
      ctx.fillStyle = isSelected ? "#dde6f0" : "#e5e1d6";
      ctx.strokeStyle = isSelected ? "#26466d" : "#5a5f66";
      ctx.lineWidth = (isSelected ? 1.4 : 0.9) / this.zoom;
      ctx.fillRect(-len / 2, -p.widthM / 2, len, p.widthM);
      ctx.strokeRect(-len / 2, -p.widthM / 2, len, p.widthM);

      // 安全線（拡大時）
      if (this.zoom >= 0.08) {
        ctx.strokeStyle = "#d97706";
        ctx.lineWidth = 0.85 / this.zoom;
        ctx.beginPath();
        ctx.moveTo(-len / 2 + 10, -p.widthM * 0.36);
        ctx.lineTo(len / 2 - 10, -p.widthM * 0.36);
        ctx.moveTo(-len / 2 + 10, p.widthM * 0.36);
        ctx.lineTo(len / 2 - 10, p.widthM * 0.36);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  private drawEdge(
    ctx: CanvasRenderingContext2D,
    edge: TrackEdge,
    lut: ReturnType<typeof buildArcLengthTable>,
    edgeBlocks: BlockOccupancy[] | undefined,
    sim: SimulationState | null,
    isRouteHighlighted: boolean,
  ) {
    const isSelected = this.opts.selectedEdgeId === edge.id;
    const isCrossover = edge.edgeRole === "crossover";
    const isTurnout = edge.edgeRole === "turnout";
    const isStabling = edge.edgeRole === "stabling";
    const offsets = edge.tracks > 1 ? this.computeLegacyOffsets(edge.tracks) : [0];
    const maxAbs = Math.max(...offsets.map(Math.abs), 0);

    const hasSuspension = sim?.incidents.some(
      (i) => !i.resolved && i.type === "LINE_SUSPENSION" && getIncidentAffectedEdgeIds(i).includes(edge.id),
    );
    const hasSignalFault = sim?.incidents.some(
      (i) => !i.resolved && i.type === "SIGNAL_POINT_FAULT" && getIncidentAffectedEdgeIds(i).includes(edge.id),
    );

    if (isRouteHighlighted) {
      ctx.save();
      ctx.strokeStyle = "rgba(37, 99, 235, 0.34)";
      ctx.lineWidth = Math.max(24, 9 / this.zoom);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(edge.p0.x, edge.p0.y);
      ctx.bezierCurveTo(edge.p1.x, edge.p1.y, edge.p2.x, edge.p2.y, edge.p3.x, edge.p3.y);
      ctx.stroke();
      ctx.restore();
    }

    const ballastWidthPx = isStabling ? 4 : maxAbs * 2 * this.zoom + (isCrossover ? 7 : 5.5);
    ctx.save();
    ctx.strokeStyle = isSelected
      ? "rgba(38, 70, 109, 0.32)"
      : isCrossover
        ? "rgba(29, 78, 216, 0.22)"
        : "rgba(145, 142, 134, 0.32)";
    ctx.lineWidth = ballastWidthPx / this.zoom;
    ctx.beginPath();
    ctx.moveTo(edge.p0.x, edge.p0.y);
    ctx.bezierCurveTo(edge.p1.x, edge.p1.y, edge.p2.x, edge.p2.y, edge.p3.x, edge.p3.y);
    ctx.stroke();
    ctx.restore();

    if (this.zoom >= 0.18) {
      ctx.save();
      ctx.strokeStyle = "rgba(92, 84, 72, 0.45)";
      ctx.lineWidth = 1 / this.zoom;
      const tieHalf = 11;
      ctx.beginPath();
      for (const off of offsets) {
        for (let s = 20; s < lut.totalLengthM; s += 42) {
          const pt = sampleByDistance(lut, s);
          const cx = pt.point.x + pt.normal.x * off;
          const cy = pt.point.y + pt.normal.y * off;
          ctx.moveTo(cx - pt.normal.x * tieHalf, cy - pt.normal.y * tieHalf);
          ctx.lineTo(cx + pt.normal.x * tieHalf, cy + pt.normal.y * tieHalf);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // 同色の連続サンプル区間を1回の stroke にバッチ化して高速描画
    ctx.lineWidth = (isSelected ? 2.4 : isCrossover ? 2.1 : 1.55) / this.zoom;
    const fixedColor = hasSuspension
      ? "#be185d"
      : hasSignalFault
        ? "#b45309"
        : isCrossover
          ? "#1d4ed8"
          : isStabling
            ? "#52606d"
            : isTurnout
              ? "#3f4650"
              : null;

    if (fixedColor) {
      ctx.strokeStyle = fixedColor;
      ctx.beginPath();
      for (const off of offsets) {
        for (let i = 0; i < lut.samples.length; i++) {
          const s = lut.samples[i];
          const px = s.point.x + s.normal.x * off;
          const py = s.point.y + s.normal.y * off;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
      }
      ctx.stroke();
    } else {
      let curColor = "";
      for (let i = 0; i < lut.samples.length - 1; i++) {
        const a = lut.samples[i];
        const b = lut.samples[i + 1];
        const col = curvatureColor(Math.min(a.radiusM, b.radiusM));
        if (col !== curColor) {
          if (curColor) ctx.stroke();
          curColor = col;
          ctx.strokeStyle = col;
          ctx.beginPath();
        }
        for (const off of offsets) {
          ctx.moveTo(a.point.x + a.normal.x * off, a.point.y + a.normal.y * off);
          ctx.lineTo(b.point.x + b.normal.x * off, b.point.y + b.normal.y * off);
        }
      }
      if (curColor) ctx.stroke();
    }

    // 信号による一方通行エッジの進行方向シェブロン
    const allowed = this.cachedAllowedDirByEdge.get(edge.id) ?? { forward: true, backward: true };
    if (allowed.forward !== allowed.backward && edge.lengthM > 220 && this.zoom >= 0.045) {
      const mid = sampleByDistance(lut, edge.lengthM * 0.5);
      const dirSign = allowed.forward ? 1 : -1;
      const ang = Math.atan2(mid.tangent.y * dirSign, mid.tangent.x * dirSign);
      const sz = Math.max(24, 5 / this.zoom);
      ctx.save();
      ctx.translate(mid.point.x, mid.point.y);
      ctx.rotate(ang);
      ctx.fillStyle = "#1f2937";
      ctx.beginPath();
      ctx.moveTo(sz, 0);
      ctx.lineTo(-sz * 0.7, -sz * 0.55);
      ctx.lineTo(-sz * 0.7, sz * 0.55);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    // 閉塞占有表示
    if (edgeBlocks && edgeBlocks.length > 0) {
      const count = Math.max(1, edge.blockCount);
      for (const blk of edgeBlocks) {
        const frac = (blk.blockIndex + 0.5) / count;
        const s = lut.samples[Math.min(lut.samples.length - 1, Math.floor(frac * (lut.samples.length - 1)))];
        ctx.fillStyle = "rgba(155, 44, 44, 0.25)";
        ctx.strokeStyle = "#9b2c2c";
        ctx.lineWidth = 1.1 / this.zoom;
        ctx.beginPath();
        ctx.arc(s.point.x, s.point.y, Math.max(22, 4.5 / this.zoom), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 接円ガイド・急曲線補正案
    const minSample = lut.samples.reduce((best, s) => (s.radiusM < best.radiusM ? s : best), lut.samples[0]);
    if (this.opts.showCurvatureGuides && isSelected && minSample.osculatingCenter && minSample.radiusM < 5000) {
      ctx.save();
      ctx.strokeStyle = minSample.radiusM < 160 ? "#9b2c2c" : "rgba(38, 70, 109, 0.45)";
      ctx.lineWidth = 1.1 / this.zoom;
      ctx.setLineDash([70, 50]);
      ctx.beginPath();
      ctx.arc(minSample.osculatingCenter.x, minSample.osculatingCenter.y, minSample.radiusM, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(minSample.point.x, minSample.point.y);
      ctx.lineTo(minSample.osculatingCenter.x, minSample.osculatingCenter.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    if (edge.minCurveRadiusM < 160) {
      const check = evaluateEdgeCurvatureCorrection(edge, 160);
      if (check.suggestedCorrection) {
        ctx.save();
        ctx.strokeStyle = "#b45309";
        ctx.lineWidth = 1.6 / this.zoom;
        ctx.setLineDash([80, 50]);
        ctx.beginPath();
        ctx.moveTo(edge.p0.x, edge.p0.y);
        ctx.bezierCurveTo(
          check.suggestedCorrection.p1.x,
          check.suggestedCorrection.p1.y,
          check.suggestedCorrection.p2.x,
          check.suggestedCorrection.p2.y,
          edge.p3.x,
          edge.p3.y,
        );
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    // 文字情報表示設定（線路）に従ったラベル表示
    const showEdgeLabel =
      this.opts.labelSettings.track === "always"
        ? isSelected || edge.minCurveRadiusM < 160 || (isCrossover && this.zoom >= 0.08)
        : isSelected;
    if (showEdgeLabel) {
      const midSample = lut.samples[Math.floor(lut.samples.length / 2)];
      const rText =
        Number.isFinite(lut.minRadiusM) && lut.minRadiusM < 20000
          ? `R${Math.round(lut.minRadiusM)}`
          : "直線";
      const roleTag = isCrossover
        ? `渡り#${edge.turnoutNumber ?? 12}`
        : edge.edgeRole === "platform"
          ? `${edge.platformNumber ?? ""}番`
          : edge.controlSystem;
      const label = `${rText}・${roleTag}`;
      ctx.save();
      const fs = Math.max(8.5 / this.zoom, 62);
      ctx.font = `${fs}px monospace`;
      const tw = ctx.measureText(label).width;
      const bx = midSample.point.x - tw / 2 - 18;
      const by = midSample.point.y - fs * 1.65;
      ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#fef2f2" : isCrossover ? "#eff6ff" : "rgba(255,255,255,0.9)";
      ctx.strokeStyle = edge.minCurveRadiusM < 160 ? "#9b2c2c" : isCrossover ? "#1d4ed8" : "#bdbdb6";
      ctx.lineWidth = 0.8 / this.zoom;
      ctx.fillRect(bx, by, tw + 36, fs * 1.25);
      ctx.strokeRect(bx, by, tw + 36, fs * 1.25);
      ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#9b2c2c" : isCrossover ? "#1e3a8a" : "#222";
      ctx.fillText(label, bx + 18, by + fs * 0.96);
      ctx.restore();
    }

    // 選択中エッジのベジェ制御点（「線路以外」フィルタ時は路線編集ロックのため非表示）
    if (isSelected && this.opts.tool === "select" && this.opts.selectFilter !== "non-track") {
      ctx.save();
      ctx.strokeStyle = "#26466d";
      ctx.lineWidth = 1 / this.zoom;
      ctx.setLineDash([45, 35]);
      ctx.beginPath();
      ctx.moveTo(edge.p0.x, edge.p0.y);
      ctx.lineTo(edge.p1.x, edge.p1.y);
      ctx.moveTo(edge.p3.x, edge.p3.y);
      ctx.lineTo(edge.p2.x, edge.p2.y);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [lbl, pt] of [
        ["P1", edge.p1],
        ["P2", edge.p2],
      ] as const) {
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#26466d";
        ctx.lineWidth = 2 / this.zoom;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 5.5 / this.zoom, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#26466d";
        ctx.font = `bold ${9.5 / this.zoom}px monospace`;
        ctx.fillText(lbl, pt.x + 8 / this.zoom, pt.y - 4 / this.zoom);
      }
      ctx.restore();
    }
  }

  private drawCrossoverDiamonds(ctx: CanvasRenderingContext2D) {
    if (this.cachedDiamonds.length === 0) return;
    const r = Math.max(14, 5 / this.zoom);
    ctx.save();
    ctx.fillStyle = "#1d4ed8";
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1 / this.zoom;
    for (const hit of this.cachedDiamonds) {
      ctx.beginPath();
      ctx.moveTo(hit.x, hit.y - r);
      ctx.lineTo(hit.x + r, hit.y);
      ctx.lineTo(hit.x, hit.y + r);
      ctx.lineTo(hit.x - r, hit.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawNodes(ctx: CanvasRenderingContext2D, graph: TrackGraph) {
    const degree = this.cachedDegreeMap;

    for (const node of graph.nodes) {
      const isSelected = this.opts.selectedNodeId === node.id;
      const deg = degree.get(node.id) ?? 0;

      // 停止目標（先頭車両の停止位置のみを示す標識）
      if (node.kind === "stop_marker") {
        const r = Math.max(16, 5 / this.zoom);
        ctx.save();
        ctx.translate(node.position.x, node.position.y);
        ctx.rotate(node.orientationRad ?? 0);
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = isSelected ? "#26466d" : "#b91c1c";
        ctx.lineWidth = (isSelected ? 2.6 : 1.8) / this.zoom;
        ctx.beginPath();
        ctx.rect(-r, -r, r * 2, r * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-r * 0.6, -r * 0.6);
        ctx.lineTo(r * 0.6, r * 0.6);
        ctx.moveTo(r * 0.6, -r * 0.6);
        ctx.lineTo(-r * 0.6, r * 0.6);
        ctx.stroke();
        ctx.restore();
        if (isSelected || this.zoom >= 0.16) {
          ctx.save();
          ctx.fillStyle = "#7f1d1d";
          ctx.font = `bold ${Math.max(9 / this.zoom, 58)}px sans-serif`;
          ctx.textAlign = "center";
          ctx.fillText(node.name, node.position.x, node.position.y - r * 1.6);
          ctx.restore();
        }
        continue;
      }

      // 車止め（車庫終端・bumper）
      if (node.kind === "depot" || node.kind === "bumper") {
        const ang = node.orientationRad ?? 0;
        ctx.save();
        ctx.translate(node.position.x, node.position.y);
        ctx.rotate(ang);
        ctx.strokeStyle = isSelected ? "#26466d" : "#9b2c2c";
        ctx.lineWidth = 2.8 / this.zoom;
        ctx.beginPath();
        ctx.moveTo(0, -18);
        ctx.lineTo(0, 18);
        ctx.stroke();
        ctx.restore();
        continue;
      }

      // 分岐器（次数 >= 3）はフログマーカーで明確化
      if (deg >= 3) {
        const r = Math.max(14, 3.6 / this.zoom);
        ctx.save();
        ctx.fillStyle = isSelected ? "#26466d" : "#ffffff";
        ctx.strokeStyle = isSelected ? "#26466d" : "#1f2937";
        ctx.lineWidth = 1.4 / this.zoom;
        ctx.beginPath();
        ctx.arc(node.position.x, node.position.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (isSelected || (node.kind === "station" && this.zoom >= 0.14)) {
        const r = Math.max(10, 3 / this.zoom);
        ctx.save();
        ctx.fillStyle = isSelected ? "#26466d" : "#4b5563";
        ctx.beginPath();
        ctx.arc(node.position.x, node.position.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // 番線番号（拡大時）
      if (node.kind === "station" && node.platformNumber && this.zoom >= 0.22) {
        ctx.save();
        ctx.fillStyle = "#1f2937";
        ctx.font = `bold ${7.5 / this.zoom}px monospace`;
        ctx.textAlign = "center";
        ctx.fillText(String(node.platformNumber), node.position.x, node.position.y - 16);
        ctx.restore();
      }
    }
  }

  private drawIncidentZones(ctx: CanvasRenderingContext2D, sim: SimulationState) {
    for (const inc of sim.incidents) {
      if (inc.resolved || !inc.affectedZone) continue;
      const { center, radiusM, label } = inc.affectedZone;
      const remainHours = Math.max(1, Math.round((inc.estimatedClearAtSec - sim.timeSec) / 3600));
      const count = getIncidentAffectedEdgeIds(inc).length;

      ctx.save();
      ctx.fillStyle = "rgba(185, 28, 28, 0.11)";
      ctx.strokeStyle = "#9b2c2c";
      ctx.lineWidth = 2.2 / this.zoom;
      ctx.setLineDash([120, 70]);
      ctx.beginPath();
      ctx.arc(center.x, center.y, radiusM, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      const fs = Math.max(10.5 / this.zoom, 220);
      ctx.font = `bold ${fs}px sans-serif`;
      ctx.textAlign = "center";
      const txt = `${label ?? "強風規制エリア"}（${count}線不通・回復見込約${remainHours}h）`;
      const tw = ctx.measureText(txt).width;
      const ly = center.y - radiusM - fs * 0.45;
      ctx.fillStyle = "rgba(254, 242, 242, 0.94)";
      ctx.strokeStyle = "#9b2c2c";
      ctx.lineWidth = 1 / this.zoom;
      ctx.fillRect(center.x - tw / 2 - 48, ly - fs * 0.92, tw + 96, fs * 1.28);
      ctx.strokeRect(center.x - tw / 2 - 48, ly - fs * 0.92, tw + 96, fs * 1.28);
      ctx.fillStyle = "#9b2c2c";
      ctx.fillText(txt, center.x, ly);
      ctx.restore();
    }
  }

  /**
   * 選択列車が手動進路／無閉塞運転中のとき、予定進路ハイライト・徐行注意区間・前方在線／不通危険区間の
   * 斜線ハッチングと警告バッジをマップ上へ同時描画する。
   */
  private drawManualHazardOverlay(
    ctx: CanvasRenderingContext2D,
    graph: TrackGraph,
    sim: SimulationState,
  ) {
    const selId = this.opts.selectedTrainId;
    if (!selId) return;
    const overlay = computeTrainManualHazardOverlay(sim, graph, selId);
    if (!overlay) return;

    const strokeEdgeCurve = (edge: TrackEdge) => {
      ctx.beginPath();
      ctx.moveTo(edge.p0.x, edge.p0.y);
      ctx.bezierCurveTo(edge.p1.x, edge.p1.y, edge.p2.x, edge.p2.y, edge.p3.x, edge.p3.y);
      ctx.stroke();
    };

    ctx.save();
    // 1) 手動予定進路ライン（通常選択の青と明確に区別するアンバー破線）
    ctx.strokeStyle = overlay.mode === "non_block" ? "rgba(217, 119, 6, 0.52)" : "rgba(217, 119, 6, 0.44)";
    ctx.lineWidth = Math.max(26, 9 / this.zoom);
    ctx.lineCap = "round";
    ctx.setLineDash([Math.max(90, 14 / this.zoom), Math.max(55, 8 / this.zoom)]);
    for (const eid of overlay.plannedEdgeIds) {
      const edge = this.cachedEdgeById.get(eid);
      if (edge) strokeEdgeCurve(edge);
    }
    ctx.setLineDash([]);

    // 2) 無閉塞運転時の前方徐行注意区間（25km/h上限ゾーン）
    if (overlay.mode === "non_block" && overlay.cautionEdgeIds.length > 0) {
      ctx.strokeStyle = "rgba(234, 179, 8, 0.42)";
      ctx.lineWidth = Math.max(38, 13 / this.zoom);
      ctx.lineCap = "butt";
      for (const eid of overlay.cautionEdgeIds) {
        const edge = this.cachedEdgeById.get(eid);
        if (edge) strokeEdgeCurve(edge);
      }
    }

    // 3) 在線あり／不通危険区間の赤橙ハッチング＋占有列車番号バッジ
    const hatchSpan = Math.max(24, 6 / this.zoom);
    const hatchStep = Math.max(70, 14 / this.zoom);
    for (const hz of overlay.occupiedHazardEdges) {
      const edge = this.cachedEdgeById.get(hz.edgeId);
      if (!edge) continue;
      const lut = getCachedArcLengthTable(edge);
      ctx.strokeStyle = hz.suspended ? "#be185d" : "#dc2626";
      ctx.lineWidth = Math.max(3.5, 2.2 / this.zoom);
      ctx.beginPath();
      for (let d = hatchStep * 0.5; d < lut.totalLengthM; d += hatchStep) {
        const s = sampleByDistance(lut, d);
        const hx = (s.normal.x + s.tangent.x * 0.55) * hatchSpan;
        const hy = (s.normal.y + s.tangent.y * 0.55) * hatchSpan;
        ctx.moveTo(s.point.x - hx, s.point.y - hy);
        ctx.lineTo(s.point.x + hx, s.point.y + hy);
      }
      ctx.stroke();

      const mid = sampleByDistance(lut, lut.totalLengthM * 0.5);
      const badgeTxt = hz.suspended
        ? `⚠ 不通区間${hz.occupantNumbers.length > 0 ? `・在線:${hz.occupantNumbers.join(",")}` : ""}`
        : `⚠ 在線:${hz.occupantNumbers.join(",")}`;
      const fs = Math.max(9 / this.zoom, 88);
      ctx.font = `bold ${fs}px monospace`;
      const tw = ctx.measureText(badgeTxt).width;
      const bx = mid.point.x - tw / 2 - 24;
      const by = mid.point.y + Math.max(50, 10 / this.zoom);
      ctx.fillStyle = "rgba(185, 28, 28, 0.94)";
      ctx.fillRect(bx, by, tw + 48, fs * 1.3);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(badgeTxt, bx + 24, by + fs * 0.98);
    }

    ctx.restore();
  }

  /**
   * 留置・待機編成のクリック判定およびラベル位置用の代表座標群（先頭・中央・後尾）を返す。
   */
  private getParkedTrainsetSamplePoints(
    graph: TrackGraph,
    p: NonNullable<SimulationState["parkedTrainsets"]>[number],
  ): Point2D[] {
    const carCount = Math.max(1, p.cars);
    const totalLen = carCount * CAR_LEN_M + (carCount - 1) * CAR_GAP_M;
    if (p.depotGroupId && p.stablingSlot !== undefined) {
      const edge = graph.edges.find(
        (e) =>
          e.depotGroupId === p.depotGroupId &&
          e.edgeRole === "stabling" &&
          e.stablingSlot === p.stablingSlot,
      );
      if (edge) {
        const lut = getCachedArcLengthTable(edge);
        const startD = Math.max(10, edge.lengthM - 30 - totalLen);
        const endD = Math.max(10, edge.lengthM - 30);
        const midD = (startD + endD) * 0.5;
        return [
          sampleByDistance(lut, midD).point,
          sampleByDistance(lut, startD).point,
          sampleByDistance(lut, endD).point,
        ];
      }
    }
    const nd = graph.nodes.find((n) => n.id === p.nodeId);
    if (!nd) return [];
    const ang = nd.orientationRad ?? 0;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const arrivedEnd: 1 | -1 = p.arrivedEndSign ?? p.facingSign ?? 1;
    const endX = arrivedEnd * (STATION_PLATFORM_LEN_M / 2 - 28);
    const midOff = endX - arrivedEnd * (totalLen * 0.5);
    const startOff = endX - arrivedEnd * (CAR_LEN_M * 0.5);
    const tailOff = endX - arrivedEnd * Math.max(CAR_LEN_M * 0.5, totalLen - CAR_LEN_M * 0.5);
    return [
      { x: nd.position.x + cos * midOff, y: nd.position.y + sin * midOff },
      { x: nd.position.x + cos * startOff, y: nd.position.y + sin * startOff },
      { x: nd.position.x + cos * tailOff, y: nd.position.y + sin * tailOff },
    ];
  }

  private drawGroupLabels(ctx: CanvasRenderingContext2D, sim: SimulationState | null) {
    const groups = this.cachedDisplayGroups;
    const fs = Math.max(10 / this.zoom, 118);
    ctx.save();
    ctx.font = `bold ${fs}px sans-serif`;
    ctx.textAlign = "center";

    for (const g of groups) {
      if (this.opts.labelSettings.station === "selected" && g.id !== this.opts.selectedStationGroupId) {
        continue;
      }
      let text: string;
      let isAlert = false;
      if (g.kind === "depot") {
        const ds = sim?.depots.find((d) => d.depotNodeId === g.id);
        const cap = g.stablingCapacity ?? g.trackCount;
        const cnt = ds?.stabledTrainsetIds.length ?? 0;
        isAlert = Boolean(ds?.overflow);
        text = `${g.name}（${cnt}/${cap}）`;
      } else {
        text = `${g.name}（${g.trackCount}線）`;
      }
      const tw = ctx.measureText(text).width;
      const lx = g.position.x;
      const yOffset = g.kind === "depot" ? -Math.max(180, g.trackCount * 38) : Math.max(210, g.trackCount * 58);
      const ly = g.position.y + yOffset;
      ctx.fillStyle = isAlert ? "#fee2e2" : "rgba(255,255,255,0.92)";
      ctx.fillRect(lx - tw / 2 - 28, ly - fs * 0.92, tw + 56, fs * 1.24);
      ctx.fillStyle = isAlert ? "#9b2c2c" : g.id === this.opts.selectedStationGroupId ? "#1e3a8a" : "#1a1a1a";
      ctx.fillText(text, lx, ly);
    }
    ctx.restore();
  }

  /**
   * 非稼働の各ユニーク編成を、自身の実際の物理留置線（車庫 stablingSlot）または待機ホーム（station）上に描画する。
   */
  private drawParkedTrainsets(
    ctx: CanvasRenderingContext2D,
    graph: TrackGraph,
    sim: SimulationState | null,
  ) {
    const parked = sim?.parkedTrainsets;
    if (!parked || parked.length === 0) return;

    for (const p of parked) {
      const isSelectedParked = this.opts.selectedParkedTrainsetId === p.trainsetId;
      const carCount = Math.max(1, p.cars);
      // 車両長は実寸固定（ズームアウト時にホームからはみ出すのを防止）
      const carLen = CAR_LEN_M;
      const gap = CAR_GAP_M;
      const carW = Math.max(CAR_WIDTH_M, Math.min(44, 3.2 / this.zoom));
      const color = p.trainClass === "deadhead" ? "#52606d" : trainClassColor(p.trainClass);

      // 1) 車庫留置スロットなら該当実留置エッジ上に車止め手前 30m 基準で配置
      if (p.depotGroupId && p.stablingSlot !== undefined) {
        const edge = graph.edges.find(
          (e) =>
            e.depotGroupId === p.depotGroupId &&
            e.edgeRole === "stabling" &&
            e.stablingSlot === p.stablingSlot,
        );
        if (edge) {
          const lut = getCachedArcLengthTable(edge);
          for (let c = 0; c < carCount; c++) {
            const dist = Math.max(carLen / 2 + 6, edge.lengthM - 30 - carLen / 2 - c * (carLen + gap));
            const s = sampleByDistance(lut, dist);
            ctx.save();
            ctx.translate(s.point.x, s.point.y);
            ctx.rotate(Math.atan2(s.tangent.y, s.tangent.x));
            ctx.fillStyle = color;
            ctx.strokeStyle = isSelectedParked ? "#f59e0b" : "#ffffff";
            ctx.lineWidth = (isSelectedParked ? 2.0 : 0.8) / this.zoom;
            ctx.fillRect(-carLen / 2, -carW / 2, carLen, carW);
            ctx.strokeRect(-carLen / 2, -carW / 2, carLen, carW);
            ctx.restore();
          }
          continue;
        }
      }

      // 2) 駅待機・夜間滞泊・折返し待機: 到着ホーム端（28m手前）に本体を据え置き、
      // 折返し反転済み（facing !== arrivedEnd）なら最後尾をホーム端に置いたまま逆側の端に前照灯を描く
      const node = graph.nodes.find((n) => n.id === p.nodeId);
      if (!node) continue;
      const arrivedEnd: 1 | -1 = p.arrivedEndSign ?? p.facingSign ?? 1;
      const facing: 1 | -1 = p.facingSign ?? arrivedEnd;
      const endX = arrivedEnd * (STATION_PLATFORM_LEN_M / 2 - 28);
      ctx.save();
      ctx.translate(node.position.x, node.position.y);
      ctx.rotate(node.orientationRad ?? 0);
      for (let c = 0; c < carCount; c++) {
        // c=0 が arrivedEnd 側（通常は先頭、折返し時は最後尾）
        const ox = endX - arrivedEnd * (carLen / 2 + c * (carLen + gap));
        ctx.fillStyle = color;
        ctx.strokeStyle = isSelectedParked ? "#f59e0b" : "#ffffff";
        ctx.lineWidth = (isSelectedParked ? 2.0 : 0.8) / this.zoom;
        ctx.fillRect(ox - carLen / 2, -carW / 2, carLen, carW);
        ctx.strokeRect(ox - carLen / 2, -carW / 2, carLen, carW);
        const isHeadCar = facing === arrivedEnd ? c === 0 : c === carCount - 1;
        if (isHeadCar) {
          ctx.fillStyle = "#fef08a";
          ctx.fillRect(
            facing > 0 ? ox + carLen / 2 - carLen * 0.16 : ox - carLen / 2 + carLen * 0.02,
            -carW * 0.35,
            carLen * 0.14,
            carW * 0.7,
          );
        }
      }
      ctx.restore();
    }
  }

  /**
   * 列車を1両ずつ分割し、複数エッジ（traveledEdges）を跨いで3次ベジェ弧長に沿って連接描画する。
   * 1両目の前端が正確に headProg（先頭位置）に一致するよう実寸配置する。
   */
  private drawTrainsDetailed(
    ctx: CanvasRenderingContext2D,
    sim: SimulationState,
  ) {
    const getLut = (e: TrackEdge) => getCachedArcLengthTable(e);

    for (const tr of sim.trains) {
      if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
      const isSelected = this.opts.selectedTrainId === tr.trainId;
      const bodyColor =
        tr.status === "faulted"
          ? "#9b2c2c"
          : tr.status === "held"
            ? "#b45309"
            : trainClassColor(tr.trainClass);
      const carCount = Math.max(1, tr.cars);
      // 車両長は実寸固定（ズームアウト時のホームはみ出しを解消）
      const carLen = CAR_LEN_M;
      const gap = CAR_GAP_M;
      const carW = Math.max(CAR_WIDTH_M, Math.min(44, 3.2 / this.zoom));

      const curEdge = tr.edgeId ? this.cachedEdgeById.get(tr.edgeId) ?? null : null;

      // 低ズーム LOD: 広域表示では 1 編成を 1 つのカプセル矩形で高速描画
      if (this.zoom < 0.025) {
        const lodLen = Math.max(carCount * (carLen + gap), 10 / this.zoom);
        const lodW = Math.max(carW, 5.5 / this.zoom);
        ctx.save();
        ctx.translate(tr.position.x, tr.position.y);
        ctx.rotate(tr.headingRad);
        ctx.fillStyle = bodyColor;
        ctx.strokeStyle = isSelected ? "#f59e0b" : "#ffffff";
        ctx.lineWidth = (isSelected ? 1.8 : 0.9) / this.zoom;
        ctx.fillRect(-lodLen * 0.7, -lodW / 2, lodLen, lodW);
        ctx.strokeRect(-lodLen * 0.7, -lodW / 2, lodLen, lodW);
        ctx.restore();
      } else if (curEdge) {
        const chain: Array<{ edge: TrackEdge; reversed: boolean }> = [
          { edge: curEdge, reversed: tr.edgeReversed },
          ...(tr.traveledEdges ?? [])
            .map((h) => {
              const e = this.cachedEdgeById.get(h.edgeId);
              return e ? { edge: e, reversed: h.reversed } : null;
            })
            .filter((x): x is { edge: TrackEdge; reversed: boolean } => Boolean(x)),
        ];
        const offsets = curEdge.tracks > 1 ? this.computeLegacyOffsets(curEdge.tracks) : [0];
        const laneOff =
          curEdge.tracks === 2
            ? tr.direction === "outbound"
              ? offsets[0]
              : offsets[1]
            : curEdge.tracks >= 4
              ? tr.direction === "outbound"
                ? offsets[1]
                : offsets[2]
              : 0;

        // 現在エッジ始端からの進行済み距離（最前端ノーズ位置）
        const headProg = tr.edgeReversed
          ? curEdge.lengthM - tr.distanceOnEdgeM
          : tr.distanceOnEdgeM;

        for (let c = 0; c < carCount; c++) {
          const remBack = carLen / 2 + c * (carLen + gap);
          let targetIdx = 0;
          let progOnTarget = headProg - remBack;

          while (progOnTarget < 0 && targetIdx < chain.length - 1) {
            targetIdx++;
            progOnTarget += chain[targetIdx].edge.lengthM;
          }
          const seg = chain[targetIdx];
          const lut = getLut(seg.edge);
          const sPos = seg.reversed
            ? Math.max(0, Math.min(seg.edge.lengthM, seg.edge.lengthM - progOnTarget))
            : Math.max(0, Math.min(seg.edge.lengthM, progOnTarget));
          const samp = sampleByDistance(lut, sPos);
          const cx = samp.point.x + (targetIdx === 0 ? samp.normal.x * laneOff : 0);
          const cy = samp.point.y + (targetIdx === 0 ? samp.normal.y * laneOff : 0);
          const headRad = Math.atan2(
            seg.reversed ? -samp.tangent.y : samp.tangent.y,
            seg.reversed ? -samp.tangent.x : samp.tangent.x,
          );

          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(headRad);
          ctx.fillStyle = bodyColor;
          ctx.strokeStyle = isSelected ? "#f59e0b" : "#ffffff";
          ctx.lineWidth = (isSelected ? 1.8 : 0.85) / this.zoom;
          ctx.fillRect(-carLen / 2, -carW / 2, carLen, carW);
          ctx.strokeRect(-carLen / 2, -carW / 2, carLen, carW);
          if (c === 0) {
            ctx.fillStyle = "#fef08a";
            ctx.fillRect(carLen / 2 - carLen * 0.16, -carW * 0.35, carLen * 0.14, carW * 0.7);
          }
          ctx.restore();
        }
      } else {
        ctx.save();
        ctx.translate(tr.position.x, tr.position.y);
        ctx.rotate(tr.headingRad);
        const total = carCount * (carLen + gap);
        for (let c = 0; c < carCount; c++) {
          const ox = total / 2 - carLen / 2 - c * (carLen + gap);
          ctx.fillStyle = bodyColor;
          ctx.strokeStyle = isSelected ? "#f59e0b" : "#ffffff";
          ctx.lineWidth = (isSelected ? 1.8 : 0.85) / this.zoom;
          ctx.fillRect(ox - carLen / 2, -carW / 2, carLen, carW);
          ctx.strokeRect(ox - carLen / 2, -carW / 2, carLen, carW);
        }
        ctx.restore();
      }

    }
  }

  /**
   * 列車名称ラベル・選択留置編成ラベル・手動前方在線警告を信号機より前面に描画する。
   */
  private drawTrainLabelsOverlay(
    ctx: CanvasRenderingContext2D,
    graph: TrackGraph,
    sim: SimulationState,
  ) {
    // 1) 選択中の留置・待機編成ラベル
    if (this.opts.selectedParkedTrainsetId && sim.parkedTrainsets) {
      const p = sim.parkedTrainsets.find((x) => x.trainsetId === this.opts.selectedParkedTrainsetId);
      if (p) {
        const pts = this.getParkedTrainsetSamplePoints(graph, p);
        const anchor = pts[0];
        if (anchor) {
          const ts = sim.timetable.trainsets?.find((t) => t.id === p.trainsetId);
          const tag = ts?.dutyNumber ? `[${ts.dutyNumber}]` : p.trainsetId;
          const statusTxt = p.depotGroupId ? "留置中" : "待機中";
          const label = `${tag}(${p.cars}両) ${statusTxt}`;
          const fs = Math.max(8.5 / this.zoom, 88);
          ctx.save();
          ctx.font = `bold ${fs}px monospace`;
          const tw = ctx.measureText(label).width;
          const lx = anchor.x - tw / 2 - 20;
          const ly = anchor.y - Math.max(120, 14 / this.zoom);
          ctx.fillStyle = "#b45309";
          ctx.strokeStyle = "#fef08a";
          ctx.lineWidth = Math.max(1.5, 1.2 / this.zoom);
          ctx.fillRect(lx, ly - fs, tw + 40, fs * 1.24);
          ctx.strokeRect(lx, ly - fs, tw + 40, fs * 1.24);
          ctx.fillStyle = "#ffffff";
          ctx.fillText(label, lx + 20, ly - fs * 0.12);
          ctx.restore();
        }
      }
    }

    // 2) 稼働中列車の名称・速度・遅延・手動モードラベル
    for (const tr of sim.trains) {
      if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
      const isSelected = this.opts.selectedTrainId === tr.trainId;
      const effMode = getTrainEffectiveManualMode(tr);
      const showTrainLabel =
        this.opts.labelSettings.train === "always" || isSelected || effMode !== "auto";
      if (!showTrainLabel) continue;

      const fs = Math.max(8.5 / this.zoom, 88);
      ctx.save();
      ctx.font = `bold ${fs}px monospace`;
      const delayMin = Math.floor(tr.delaySec / 60);
      const paceTag = tr.pacingActive ? " 調整" : "";
      const scopeShort = formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, sim.timeSec);
      const doorTag = tr.manualDoorState === "open" ? " [客扱中]" : "";
      const manualTag =
        effMode === "non_block"
          ? ` [無閉塞 ${scopeShort}]`
          : tr.manualReverse
            ? " [退行 25k]"
            : effMode === "manual_route"
              ? ` [手動進路 ${scopeShort}]`
              : "";
      const congTag = (tr.congestionPct ?? 0) >= 100 ? ` 混${tr.congestionPct}%` : "";
      const label = `${tr.number}(${tr.cars}両) ${Math.round(tr.speedKmh)}k${delayMin >= 1 ? ` +${delayMin}m` : paceTag}${manualTag}${doorTag}${congTag}`;
      const tw = ctx.measureText(label).width;
      const lx = tr.position.x - tw / 2 - 20;
      const ly = tr.position.y - Math.max(120, 14 / this.zoom);
      ctx.fillStyle =
        effMode === "non_block"
          ? "#b91c1c"
          : tr.faulted || delayMin >= 3
            ? "#9b2c2c"
            : tr.manualReverse
              ? "#0f766e"
              : effMode === "manual_route" || tr.heldByUser
                ? "#b45309"
                : "#1f2937";
      ctx.fillRect(lx, ly - fs, tw + 40, fs * 1.24);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, lx + 20, ly - fs * 0.12);
      ctx.restore();
    }

    // 3) 選択列車の手動運転前方在線警告バナー（信号より前面）
    const selId = this.opts.selectedTrainId;
    if (selId) {
      const overlay = computeTrainManualHazardOverlay(sim, graph, selId);
      if (overlay?.aheadOccupied) {
        const tr = sim.trains.find((t) => t.trainId === selId);
        if (tr) {
          const warnTxt = "⚠ 前方在線あり（衝突注意）";
          const fs = Math.max(9.5 / this.zoom, 94);
          ctx.save();
          ctx.font = `bold ${fs}px sans-serif`;
          const tw = ctx.measureText(warnTxt).width;
          const wx = tr.position.x - tw / 2 - 26;
          const wy = tr.position.y - Math.max(255, 30 / this.zoom);
          ctx.fillStyle = "#b91c1c";
          ctx.strokeStyle = "#fef08a";
          ctx.lineWidth = Math.max(2, 1.5 / this.zoom);
          ctx.fillRect(wx, wy - fs, tw + 52, fs * 1.34);
          ctx.strokeRect(wx, wy - fs, tw + 52, fs * 1.34);
          ctx.fillStyle = "#ffffff";
          ctx.fillText(warnTxt, wx + 26, wy - fs * 0.08);
          ctx.restore();
        }
      }
    }
  }

  private drawWaypointMarkers(ctx: CanvasRenderingContext2D, graph: TrackGraph) {
    if (this.opts.highlightedWaypoints.length === 0) return;
    ctx.save();
    for (let i = 0; i < this.opts.highlightedWaypoints.length; i++) {
      const wp = this.opts.highlightedWaypoints[i];
      let pt: Point2D | null = null;
      if (wp.kind === "signal") {
        const sig = graph.signals?.find((s) => s.id === wp.refId);
        const edge = sig ? graph.edges.find((e) => e.id === sig.edgeId) : null;
        if (sig && edge) pt = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, sig.t).point;
      } else if (wp.kind === "edge") {
        const edge = graph.edges.find((e) => e.id === wp.refId);
        if (edge) pt = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, wp.edgeT ?? 0.5).point;
      } else if (wp.kind === "station") {
        const g = graph.stationGroups?.find((sg) => sg.id === wp.refId);
        const n = g ? null : graph.nodes.find((nd) => nd.id === wp.refId);
        pt = g?.position ?? n?.position ?? null;
      } else {
        pt = graph.nodes.find((nd) => nd.id === wp.refId)?.position ?? null;
      }
      if (!pt) continue;
      const r = Math.max(40, 8 / this.zoom);
      ctx.fillStyle = "#2563eb";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.6 / this.zoom;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = `bold ${Math.max(9 / this.zoom, 54)}px monospace`;
      ctx.textAlign = "center";
      ctx.fillText(String(i + 1), pt.x, pt.y + r * 0.35);
    }
    ctx.restore();
  }

  private drawSignalsOverlay(
    ctx: CanvasRenderingContext2D,
    graph: TrackGraph,
    sim: SimulationState | null,
  ) {
    const items = this.groupSignalsForRendering(graph);
    for (const item of items) {
      const pos = item.pos;

      if (item.kind === "bidirectional") {
        const fwdInfo = sim?.signalAspects?.[item.fwd.id];
        const bwdInfo = sim?.signalAspects?.[item.bwd.id];
        const fwdCode = fwdInfo?.aspect ?? "G";
        const bwdCode = bwdInfo?.aspect ?? "G";
        const isSelected =
          this.opts.selectedSignalId === item.fwd.id ||
          this.opts.selectedSignalId === item.bwd.id;
        const m = computeSignalDrawMetrics(this.zoom, isSelected, true);
        const r = m.radius;

        ctx.save();
        ctx.translate(pos.x, pos.y);

        // 進行方向へ回転（+x = forward 進行方向、-x = backward 進行方向）
        ctx.save();
        ctx.rotate(pos.angle);

        // 白縁取りハロー（線路上でも視認性を確保・縮小時は平行線路に重ならないよう比例縮小）
        ctx.strokeStyle = "rgba(255,255,255,0.92)";
        ctx.lineWidth = m.haloWidth;
        ctx.beginPath();
        ctx.arc(0, 0, r + m.haloOffset, 0, Math.PI * 2);
        ctx.stroke();

        // 左半円（-x 側 / +π/2..3π/2）: forward 列車が向かってくる側 → fwd 現示色
        ctx.fillStyle = signalAspectColor(fwdCode);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, Math.PI / 2, Math.PI * 1.5, false);
        ctx.closePath();
        ctx.fill();

        // 右半円（+x 側 / -π/2..+π/2）: backward 列車が向かってくる側 → bwd 現示色
        ctx.fillStyle = signalAspectColor(bwdCode);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
        ctx.closePath();
        ctx.fill();

        // 中央仕切り線と外周枠
        ctx.strokeStyle = "#111827";
        ctx.lineWidth = m.dividerWidth;
        ctx.beginPath();
        ctx.moveTo(0, -r);
        ctx.lineTo(0, r);
        ctx.stroke();

        ctx.strokeStyle = isSelected ? "#f59e0b" : "#111827";
        ctx.lineWidth = m.borderWidth;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.stroke();

        // 双方向の小さな三角矢印（両端・縮小時はスケール連動）
        ctx.fillStyle = "#111827";
        ctx.beginPath();
        ctx.moveTo(r + m.arrowTipOffset, 0);
        ctx.lineTo(r + m.arrowBaseOffset, -m.arrowHalfWidth);
        ctx.lineTo(r + m.arrowBaseOffset, m.arrowHalfWidth);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(-(r + m.arrowTipOffset), 0);
        ctx.lineTo(-(r + m.arrowBaseOffset), -m.arrowHalfWidth);
        ctx.lineTo(-(r + m.arrowBaseOffset), m.arrowHalfWidth);
        ctx.closePath();
        ctx.fill();

        ctx.restore();

        const showSigLabel =
          this.opts.labelSettings.signal === "always"
            ? isSelected || this.zoom >= 0.14
            : isSelected;
        if (showSigLabel) {
          const txt = `${item.fwd.name}:${signalAspectShortLabel(fwdCode)} / ${item.bwd.name}:${signalAspectShortLabel(bwdCode)}`;
          ctx.font = "bold 9px monospace";
          const tw = ctx.measureText(txt).width;
          ctx.fillStyle = "rgba(255,255,255,0.94)";
          ctx.strokeStyle = isSelected ? "#26466d" : "#9ca3af";
          ctx.lineWidth = 0.8;
          ctx.fillRect(-tw / 2 - 3, -24, tw + 6, 13);
          ctx.strokeRect(-tw / 2 - 3, -24, tw + 6, 13);
          ctx.fillStyle = "#111827";
          ctx.fillText(txt, -tw / 2, -14);
        }

        ctx.restore();
        continue;
      }

      // 単方向信号（線路上・矢印側半円黒塗り）
      const sig = item.sig;
      const aspectInfo = sim?.signalAspects?.[sig.id];
      const code = aspectInfo?.aspect ?? "G";
      const isSelected = this.opts.selectedSignalId === sig.id;
      const dotColor = signalAspectColor(code);
      const m = computeSignalDrawMetrics(this.zoom, isSelected, false);
      const r = m.radius;

      ctx.save();
      ctx.translate(pos.x, pos.y);

      // 進行方向へ回転（+x: 進行・矢印側、-x: 接近列車・現示側）
      ctx.save();
      ctx.rotate(pos.angle);

      // 白縁取りハロー（線路上での視認性確保・縮小時は平行線路に重ならないよう比例縮小）
      ctx.strokeStyle = "rgba(255,255,255,0.92)";
      ctx.lineWidth = m.haloWidth;
      ctx.beginPath();
      ctx.arc(0, 0, r + m.haloOffset, 0, Math.PI * 2);
      ctx.stroke();

      // 1) 矢印側半円（-π/2 .. +π/2）: 黒塗りで背面・進行先を明示
      ctx.fillStyle = "#111827";
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
      ctx.closePath();
      ctx.fill();

      // 2) 対向列車側半円（+π/2 .. 3π/2）: 現在の信号現示色
      ctx.fillStyle = dotColor;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, Math.PI / 2, Math.PI * 1.5, false);
      ctx.closePath();
      ctx.fill();

      // 中央仕切り線と外周枠
      ctx.strokeStyle = "#111827";
      ctx.lineWidth = m.dividerWidth;
      ctx.beginPath();
      ctx.moveTo(0, -r);
      ctx.lineTo(0, r);
      ctx.stroke();

      ctx.strokeStyle = isSelected ? "#f59e0b" : "#111827";
      ctx.lineWidth = m.borderWidth;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();

      // 3) 進行方向矢印（+x 側）。背面進入可の信号機は反対側（-x 側）にも矢印を描画
      ctx.fillStyle = "#111827";
      ctx.beginPath();
      ctx.moveTo(r + m.arrowTipOffset, 0);
      ctx.lineTo(r + m.arrowBaseOffset, -m.arrowHalfWidth);
      ctx.lineTo(r + m.arrowBaseOffset, m.arrowHalfWidth);
      ctx.closePath();
      ctx.fill();

      if (isSignalBackEntryAllowed(sig, this.cachedEdgeById.get(sig.edgeId))) {
        ctx.beginPath();
        ctx.moveTo(-(r + m.arrowTipOffset), 0);
        ctx.lineTo(-(r + m.arrowBaseOffset), -m.arrowHalfWidth);
        ctx.lineTo(-(r + m.arrowBaseOffset), m.arrowHalfWidth);
        ctx.closePath();
        ctx.fill();
      }

      ctx.restore();

      // 手動現示オーバーライド中の信号には「M」バッジを重ねて明示
      if (sim?.manualSignalOverrides?.[sig.id]) {
        const badgeR = Math.max(3.4, 5.5 * m.scale);
        ctx.fillStyle = "#f59e0b";
        ctx.strokeStyle = "#111827";
        ctx.lineWidth = Math.max(0.7, m.scale);
        ctx.beginPath();
        ctx.arc(r + 2 * m.scale, -r - 1 * m.scale, badgeR, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (m.scale >= 0.42) {
          ctx.fillStyle = "#111827";
          ctx.font = `bold ${Math.max(6, Math.round(8 * m.scale))}px monospace`;
          ctx.textAlign = "center";
          ctx.fillText("M", r + 2 * m.scale, -r + 2 * m.scale);
          ctx.textAlign = "left";
        }
      }

      // 選択時または十分拡大時は信号名・現示速度を表示（非回転・文字表示設定「信号」対応）
      const showSingleSigLabel =
        this.opts.labelSettings.signal === "always"
          ? isSelected || this.zoom >= 0.14
          : isSelected;
      if (showSingleSigLabel) {
        const speedTxt = code === "R" ? "0" : String(aspectInfo?.speedLimitKmh ?? "");
        const txt = `${sig.name} ${signalAspectShortLabel(code)}${speedTxt}`;
        ctx.font = "bold 9.5px monospace";
        const tw = ctx.measureText(txt).width;
        ctx.fillStyle = "rgba(255,255,255,0.94)";
        ctx.strokeStyle = isSelected ? "#26466d" : "#9ca3af";
        ctx.lineWidth = 0.8;
        ctx.fillRect(-tw / 2 - 3, -24, tw + 6, 13);
        ctx.strokeRect(-tw / 2 - 3, -24, tw + 6, 13);
        ctx.fillStyle = "#111827";
        ctx.fillText(txt, -tw / 2, -14);
      }

      ctx.restore();
    }

    // 手動分岐器鎖錠のオーバーレイ描画（開通先方向を強調表示）
    if (sim?.manualSwitchOverrides) {
      for (const [nodeId, targetEdgeId] of Object.entries(sim.manualSwitchOverrides)) {
        const nd = graph.nodes.find((n) => n.id === nodeId);
        const edge = this.cachedEdgeById.get(targetEdgeId);
        if (!nd || !edge) continue;
        const screenPt = this.worldToScreen(nd.position.x, nd.position.y);
        const rev = edge.toNodeId === nd.id;
        const tan = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, rev ? 1 : 0).tangent;
        const dx = rev ? -tan.x : tan.x;
        const dy = rev ? -tan.y : tan.y;
        const ang = Math.atan2(dy, dx);
        ctx.save();
        ctx.translate(screenPt.x, screenPt.y);
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(0, 0, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.rotate(ang);
        ctx.fillStyle = "#f59e0b";
        ctx.beginPath();
        ctx.moveTo(16, 0);
        ctx.lineTo(7, -4.5);
        ctx.lineTo(7, 4.5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }
  }

  private drawToolPreview(ctx: CanvasRenderingContext2D, _graph: TrackGraph) {
    if (this.opts.tool === "select" || !this.hoverWorld) return;
    const snapPt = this.hoverSnap ? this.hoverSnap.point : this.hoverWorld;

    if (this.opts.tool === "build-track" && this.chainStartPoint) {
      const startPt = this.chainStartPoint;
      const chordVec = { x: snapPt.x - startPt.x, y: snapPt.y - startPt.y };
      const chordLen = Math.hypot(chordVec.x, chordVec.y);
      const startTan = this.chainStartTangent
        ? orientTangentTowardChord(this.chainStartTangent, chordVec)
        : chordVec;
      const endTan = this.hoverSnap
        ? orientTangentTowardChord(this.hoverSnap.tangent, chordVec)
        : undefined;
      const solved = solveCubicConnection({
        start: startPt,
        startTangent: startTan,
        end: snapPt,
        endTangent: endTan,
        minAllowedRadiusM: 160,
      });

      const count = Math.max(1, Math.min(12, this.opts.buildTrackCount));
      const isXO =
        count === 1 &&
        Boolean(this.chainStartSnap && this.hoverSnap) &&
        chordLen <= 950;

      ctx.save();
      ctx.strokeStyle = isXO ? "#1d4ed8" : solved.warning ? "#b45309" : "#26466d";
      ctx.lineWidth = 1.9 / this.zoom;
      ctx.setLineDash([55, 35]);
      for (let i = 0; i < count; i++) {
        const off = (i - (count - 1) / 2) * TRACK_SPACING_M;
        const c = offsetCubicBezier(solved.p0, solved.p1, solved.p2, solved.p3, off);
        ctx.beginPath();
        ctx.moveTo(c.p0.x, c.p0.y);
        ctx.bezierCurveTo(c.p1.x, c.p1.y, c.p2.x, c.p2.y, c.p3.x, c.p3.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      const mid = curvatureAt(solved.p0, solved.p1, solved.p2, solved.p3, 0.5).point;
      const rStr =
        Number.isFinite(solved.minRadiusM) && solved.minRadiusM < 20000
          ? `R=${Math.round(solved.minRadiusM)}m`
          : "直線";
      const spd = curveSpeedLimitKmh(solved.minRadiusM, 120);
      const xoNote = isXO ? ` [渡り線 #${estimateTurnoutNumberForRadius(solved.minRadiusM)} 推定]` : "";
      const txt = `${count}本 ${rStr} / ${Math.round(solved.lengthM)}m / ${spd}km/h${xoNote}${solved.warning ? " [急曲線]" : ""}`;
      const fs = Math.max(9.5 / this.zoom, 100);
      ctx.font = `bold ${fs}px monospace`;
      const tw = ctx.measureText(txt).width;
      ctx.fillStyle = isXO ? "#eff6ff" : solved.warning ? "#fffbeb" : "#eff6ff";
      ctx.strokeStyle = isXO ? "#1d4ed8" : solved.warning ? "#b45309" : "#26466d";
      ctx.lineWidth = 1 / this.zoom;
      ctx.fillRect(mid.x - tw / 2 - 24, mid.y - fs * 1.9, tw + 48, fs * 1.38);
      ctx.strokeRect(mid.x - tw / 2 - 24, mid.y - fs * 1.9, tw + 48, fs * 1.38);
      ctx.fillStyle = isXO ? "#1e3a8a" : solved.warning ? "#92400e" : "#1e3a5f";
      ctx.fillText(txt, mid.x - tw / 2, mid.y - fs * 0.9);
      ctx.restore();
    }

    if (this.opts.tool === "place-station") {
      const { trackYs, platforms } = computeStationTrackOffsets(
        this.opts.buildStationTrackCount,
        this.opts.buildStationArrangement,
      );
      const ang = this.hoverSnap?.kind === "edge" ? Math.atan2(this.hoverSnap.tangent.y, this.hoverSnap.tangent.x) : 0;
      ctx.save();
      ctx.translate(snapPt.x, snapPt.y);
      ctx.rotate(ang);
      ctx.strokeStyle = "#15803d";
      ctx.fillStyle = "rgba(21, 128, 61, 0.14)";
      ctx.lineWidth = 1.6 / this.zoom;
      for (const p of platforms) {
        ctx.fillRect(-STATION_PLATFORM_LEN_M / 2, p.y - p.widthM / 2, STATION_PLATFORM_LEN_M, p.widthM);
        ctx.strokeRect(-STATION_PLATFORM_LEN_M / 2, p.y - p.widthM / 2, STATION_PLATFORM_LEN_M, p.widthM);
      }
      for (const ty of trackYs) {
        ctx.beginPath();
        ctx.moveTo(-STATION_PLATFORM_LEN_M / 2, ty);
        ctx.lineTo(STATION_PLATFORM_LEN_M / 2, ty);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (this.opts.tool === "place-stop-marker") {
      const r = Math.max(16, 5 / this.zoom);
      ctx.save();
      ctx.translate(snapPt.x, snapPt.y);
      ctx.strokeStyle = "#b91c1c";
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 1.8 / this.zoom;
      ctx.setLineDash([20, 14]);
      ctx.fillRect(-r, -r, r * 2, r * 2);
      ctx.strokeRect(-r, -r, r * 2, r * 2);
      ctx.setLineDash([]);
      ctx.restore();
    }

    if (this.opts.tool === "place-depot") {
      const cap = this.opts.buildDepotCapacity;
      ctx.save();
      ctx.translate(this.hoverWorld.x, this.hoverWorld.y);
      ctx.strokeStyle = "#26466d";
      ctx.lineWidth = 1.5 / this.zoom;
      ctx.setLineDash([45, 30]);
      for (let i = 0; i < cap; i++) {
        const ly = i * TRACK_SPACING_M;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(Math.max(260, i * 260) + DEPOT_STABLING_LEN_M, ly);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    // カーソル/スナップ円
    ctx.save();
    ctx.strokeStyle = this.hoverSnap ? "#15803d" : "#26466d";
    ctx.lineWidth = 2 / this.zoom;
    ctx.beginPath();
    ctx.arc(snapPt.x, snapPt.y, Math.max(55, 7 / this.zoom), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawScaleBar(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const candidates = [100, 200, 500, 1000, 2000, 5000];
    let barM = 1000;
    for (const c of candidates) {
      if (c * this.zoom >= 55) {
        barM = c;
        break;
      }
      barM = c;
    }
    const barPx = barM * this.zoom;
    const x = width - barPx - 14;
    const y = height - 14;
    if (x < 12) return;
    ctx.save();
    ctx.strokeStyle = "#333333";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x, y);
    ctx.lineTo(x + barPx, y);
    ctx.lineTo(x + barPx, y - 4);
    ctx.stroke();
    ctx.fillStyle = "#333333";
    ctx.font = "10px monospace";
    ctx.textAlign = "right";
    ctx.fillText(barM >= 1000 ? `${barM / 1000} km` : `${barM} m`, x + barPx, y - 6);
    ctx.restore();
  }
}

export { curvatureAt };
