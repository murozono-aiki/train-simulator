import {
  buildArcLengthTable,
  curvatureAt,
  curvatureColor,
  curveSpeedLimitKmh,
  evaluateEdgeCurvatureCorrection,
  sampleByDistance,
  snapConnectionToExistingEdge,
  solveCubicConnection,
  type SnapTarget,
} from "../../core/bezier";
import { laneKindForTrainClass } from "../../core/control";
import { layoutSpec } from "../../core/topology";
import type {
  DemandField,
  DemandMap,
  Point2D,
  SimulationState,
  StationLayout,
  TrackCount,
  TrackEdge,
  TrackGraph,
  TrackNode,
} from "../../core/types";
import { trainClassColor } from "../format";

export type CanvasTool =
  | "select"
  | "build-track"
  | "place-station"
  | "place-depot"
  | "place-crossover"
  | "delete";

export interface BuildTrackEvent {
  startSnap: SnapTarget | null;
  startPoint: Point2D;
  startTangent: Point2D;
  endSnap: SnapTarget | null;
  endPoint: Point2D;
  endTangent?: Point2D;
  tracks: TrackCount;
}

export interface MapCanvasOptions {
  tool: CanvasTool;
  buildTrackCount: TrackCount;
  buildStationLayout: StationLayout;
  buildDepotCapacity: number;
  showDemand: boolean;
  showCurvatureGuides: boolean;
  showBlockMarkers: boolean;
  selectedEdgeId: string | null;
  selectedNodeId: string | null;
  selectedTrainId: string | null;
  onSelectEdge: (edgeId: string) => void;
  onSelectNode: (nodeId: string) => void;
  onSelectTrain: (trainId: string) => void;
  onMoveControlPoint: (edgeId: string, which: "p1" | "p2", worldPos: Point2D) => void;
  onMoveNode: (nodeId: string, worldPos: Point2D) => void;
  onBuildTrackSegment: (ev: BuildTrackEvent) => { lastNodeId: string; endPoint: Point2D; endTangent: Point2D } | null;
  onPlaceStation: (point: Point2D, snap: SnapTarget | null) => void;
  onPlaceDepot: (point: Point2D, snap: SnapTarget | null) => void;
  onPlaceCrossover: (nodeId: string) => void;
  onDeleteTarget: (kind: "edge" | "node" | "crossover", id: string) => void;
}

const CAR_LEN_M = 76; // 視認性とリアルな編成比のバランス（ズーム時も両数が数えられるサイズ）
const CAR_GAP_M = 12;

export class MapCanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private opts: MapCanvasOptions;

  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private fitted = false;

  private dragMode: "none" | "pan" | "p1" | "p2" | "node" = "none";
  private lastPointer: Point2D = { x: 0, y: 0 };
  private dragId: string | null = null;

  // DeckEleven-style point-to-point track chain state
  private chainStartPoint: Point2D | null = null;
  private chainStartTangent: Point2D | null = null;
  private chainStartSnap: SnapTarget | null = null;
  private hoverWorld: Point2D | null = null;
  private hoverSnap: SnapTarget | null = null;

  private latestDemand: DemandMap | null = null;
  private latestGraph: TrackGraph | null = null;
  private latestSim: SimulationState | null = null;

  // オフスクリーン地形・連続需要キャッシュ
  private fieldCanvas: HTMLCanvasElement | null = null;
  private cachedFieldSeed: number | null = null;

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

  public fitToDemand(demandMap: DemandMap) {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width || 900);
    const h = Math.max(240, rect.height || 460);
    const sx = (w * 0.94) / demandMap.widthMeters;
    const sy = (h * 0.9) / demandMap.heightMeters;
    this.zoom = Math.min(sx, sy);
    this.panX = (w - demandMap.widthMeters * this.zoom) / 2;
    this.panY = (h - demandMap.heightMeters * this.zoom) / 2;
    this.fitted = true;
  }

  public zoomBy(factor: number) {
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const wx = (cx - this.panX) / this.zoom;
    const wy = (cy - this.panY) / this.zoom;
    this.zoom = Math.max(0.035, Math.min(0.95, this.zoom * factor));
    this.panX = cx - wx * this.zoom;
    this.panY = cy - wy * this.zoom;
    this.redraw();
  }

  public panBy(dxPx: number, dyPx: number) {
    this.panX += dxPx;
    this.panY += dyPx;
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

  private trackSpacingWorld(baseSpacingM = 58): number {
    // 縮小表示時も単線/複線/複々線の本数が目で数えられる最小スクリーン間隔（約5.5px）を確保
    return Math.max(baseSpacingM, 5.5 / Math.max(0.02, this.zoom));
  }

  private computeOffsets(tracks: TrackCount): number[] {
    const sp = this.trackSpacingWorld(54);
    if (tracks === 1) return [0];
    if (tracks === 2) return [-sp * 0.5, sp * 0.5];
    // 複々線: 緩行・急行のペアが視覚的に明確に4本に分かれる配置
    return [-sp * 1.65, -sp * 0.72, sp * 0.72, sp * 1.65];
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

      // 控えめな紙地図・都市計画図パレット（派手なネオン/円は排除）
      let r = 247;
      let g = 246;
      let b = 242;

      if (e < 14) {
        // 川・低地水辺
        r = 216;
        g = 229;
        b = 236;
      } else if (e > 62) {
        // 丘陵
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
        // 住宅需要（発）→ 落ち着いた淡いセージグリーン、商業/業務（着）→ 落ち着いた淡いスレートブルー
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
    this.cachedFieldSeed = field.seed * 10 + (this.opts.showDemand ? 1 : 0);
  }

  private bindEvents() {
    this.canvas.addEventListener("contextmenu", (e) => {
      if (this.chainStartPoint) {
        e.preventDefault();
        this.cancelBuildChain();
      }
    });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const before = this.screenToWorld(sx, sy);
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        this.zoom = Math.max(0.035, Math.min(0.95, this.zoom * factor));
        this.panX = sx - before.x * this.zoom;
        this.panY = sy - before.y * this.zoom;
        this.redraw();
      },
      { passive: false },
    );

    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button === 2) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const world = this.screenToWorld(sx, sy);
      this.lastPointer = { x: sx, y: sy };

      if (!this.latestGraph) return;

      // ツールごとのクリック処理
      if (this.opts.tool === "build-track") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(220, 22 / this.zoom));
        const pt = snap ? snap.point : world;
        if (!this.chainStartPoint) {
          this.chainStartPoint = pt;
          this.chainStartSnap = snap;
          this.chainStartTangent = snap ? snap.tangent : null;
          this.hoverWorld = pt;
          this.redraw();
        } else {
          if (Math.hypot(pt.x - this.chainStartPoint.x, pt.y - this.chainStartPoint.y) < 120) {
            return;
          }
          const dir = this.chainStartTangent ?? {
            x: pt.x - this.chainStartPoint.x,
            y: pt.y - this.chainStartPoint.y,
          };
          const created = this.opts.onBuildTrackSegment({
            startSnap: this.chainStartSnap,
            startPoint: this.chainStartPoint,
            startTangent: dir,
            endSnap: snap,
            endPoint: pt,
            endTangent: snap?.kind === "node" ? snap.tangent : undefined,
            tracks: this.opts.buildTrackCount,
          });
          if (created) {
            if (snap?.kind === "node" || snap?.kind === "edge") {
              // 既存駅/線路へ接続したらチェーン終了
              this.cancelBuildChain();
            } else {
              // DeckEleven風の連続敷設チェーン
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
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(180, 18 / this.zoom));
        this.opts.onPlaceStation(snap ? snap.point : world, snap);
        return;
      }

      if (this.opts.tool === "place-depot") {
        const snap = snapConnectionToExistingEdge(this.latestGraph, world, Math.max(260, 22 / this.zoom));
        this.opts.onPlaceDepot(world, snap);
        return;
      }

      if (this.opts.tool === "place-crossover") {
        for (const node of this.latestGraph.nodes) {
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 22) {
            this.opts.onPlaceCrossover(node.id);
            return;
          }
        }
        return;
      }

      if (this.opts.tool === "delete") {
        for (const node of this.latestGraph.nodes) {
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 18) {
            this.opts.onDeleteTarget("node", node.id);
            return;
          }
        }
        for (const edge of this.latestGraph.edges) {
          const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 24);
          for (const s of lut.samples) {
            const sp = this.worldToScreen(s.point.x, s.point.y);
            if (Math.hypot(sx - sp.x, sy - sp.y) <= 12) {
              this.opts.onDeleteTarget("edge", edge.id);
              return;
            }
          }
        }
        return;
      }

      // select モード
      this.canvas.setPointerCapture(e.pointerId);

      if (this.opts.selectedEdgeId) {
        const edge = this.latestGraph.edges.find((ed) => ed.id === this.opts.selectedEdgeId);
        if (edge) {
          const sp1 = this.worldToScreen(edge.p1.x, edge.p1.y);
          const sp2 = this.worldToScreen(edge.p2.x, edge.p2.y);
          if (Math.hypot(sx - sp1.x, sy - sp1.y) <= 13) {
            this.dragMode = "p1";
            this.dragId = edge.id;
            return;
          }
          if (Math.hypot(sx - sp2.x, sy - sp2.y) <= 13) {
            this.dragMode = "p2";
            this.dragId = edge.id;
            return;
          }
        }
      }

      if (this.latestSim) {
        for (const tr of this.latestSim.trains) {
          if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
          const sp = this.worldToScreen(tr.position.x, tr.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 16) {
            this.opts.onSelectTrain(tr.trainId);
            return;
          }
        }
      }

      for (const node of this.latestGraph.nodes) {
        const sp = this.worldToScreen(node.position.x, node.position.y);
        if (Math.hypot(sx - sp.x, sy - sp.y) <= 18) {
          this.opts.onSelectNode(node.id);
          this.dragMode = "node";
          this.dragId = node.id;
          return;
        }
      }

      for (const edge of this.latestGraph.edges) {
        const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 24);
        for (const s of lut.samples) {
          const sp = this.worldToScreen(s.point.x, s.point.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 12) {
            this.opts.onSelectEdge(edge.id);
            return;
          }
        }
      }

      this.dragMode = "pan";
    });

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const world = this.screenToWorld(sx, sy);

      if (this.opts.tool !== "select" && this.latestGraph) {
        this.hoverWorld = world;
        this.hoverSnap = snapConnectionToExistingEdge(
          this.latestGraph,
          world,
          Math.max(200, 20 / this.zoom),
        );
        this.redraw();
        return;
      }

      if (this.dragMode === "none") return;

      if (this.dragMode === "pan") {
        this.panX += sx - this.lastPointer.x;
        this.panY += sy - this.lastPointer.y;
        this.lastPointer = { x: sx, y: sy };
        this.redraw();
        return;
      }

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
      this.dragMode = "none";
      this.dragId = null;
    };
    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);

    this.canvas.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.cancelBuildChain();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        this.zoomBy(1.18);
      } else if (e.key === "-") {
        e.preventDefault();
        this.zoomBy(0.85);
      } else if (e.key === "0") {
        e.preventDefault();
        this.resetView();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.panBy(44, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.panBy(-44, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.panBy(0, 44);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.panBy(0, -44);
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

  private redraw() {
    if (!this.latestDemand || !this.latestGraph) return;
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(200, Math.floor(rect.width));
    const height = Math.max(200, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (this.canvas.width !== width * dpr || this.canvas.height !== height * dpr) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 静かな白紙背景
    ctx.fillStyle = "#ecebe6";
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);

    this.drawTerrainAndDemand(ctx, this.latestDemand);
    this.drawGrid(ctx, this.latestDemand);

    // 線路層（路盤→枕木→各レール）
    for (const edge of this.latestGraph.edges) {
      this.drawEdge(ctx, edge, this.latestSim);
    }

    // 車庫ヤード・駅ホーム・スロート分岐器・渡り線
    for (const node of this.latestGraph.nodes) {
      if (node.kind === "depot") {
        this.drawDepotYard(ctx, node, this.latestSim);
      } else if (node.kind === "station") {
        this.drawStationDetailed(ctx, node, this.latestGraph, this.latestSim);
      } else {
        this.drawJunctionNode(ctx, node);
      }
    }

    // 車両（全両数・曲線追従レンダリング）
    if (this.latestSim) {
      this.drawTrainsDetailed(ctx, this.latestGraph, this.latestSim);
    }

    // DeckEleven 風リアルタイム敷設プレビュー
    this.drawToolPreview(ctx);

    ctx.restore();

    // 画面右下スケールバー（1km）
    this.drawScaleBar(ctx, width, height);
  }

  private drawTerrainAndDemand(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    if (demand.demandField) {
      const cacheKey = demand.demandField.seed * 10 + (this.opts.showDemand ? 1 : 0);
      if (!this.fieldCanvas || this.cachedFieldSeed !== cacheKey) {
        this.buildFieldCache(demand.demandField);
      }
      if (this.fieldCanvas) {
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(this.fieldCanvas, 0, 0, demand.widthMeters, demand.heightMeters);
        ctx.restore();
      }

      // 地名ラベル（駅候補ではなく地図上の地域名）
      ctx.save();
      ctx.font = `${Math.max(10.5 / this.zoom, 115)}px sans-serif`;
      ctx.fillStyle = "rgba(65, 72, 80, 0.72)";
      ctx.textAlign = "center";
      for (const town of demand.demandField.towns) {
        ctx.fillText(town.name, town.position.x, town.position.y - 220);
      }
      ctx.restore();
      return;
    }

    ctx.fillStyle = "#f7f6f2";
    ctx.fillRect(0, 0, demand.widthMeters, demand.heightMeters);
  }

  private drawGrid(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    const step = 1000;
    ctx.strokeStyle = "rgba(120, 120, 112, 0.16)";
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

  private drawEdge(
    ctx: CanvasRenderingContext2D,
    edge: TrackEdge,
    sim: SimulationState | null,
  ) {
    const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 56);
    const isSelected = this.opts.selectedEdgeId === edge.id;
    const offsets = this.computeOffsets(edge.tracks);
    const maxAbs = Math.max(...offsets.map(Math.abs), 0);

    const hasSuspension = sim?.incidents.some(
      (i) => !i.resolved && i.type === "LINE_SUSPENSION" && i.targetEdgeId === edge.id,
    );
    const hasSignalFault = sim?.incidents.some(
      (i) => !i.resolved && i.type === "SIGNAL_POINT_FAULT" && i.targetEdgeId === edge.id,
    );

    // 路盤（バラスト道床）: 線数に応じた実幅
    const ballastWidthPx = maxAbs * 2 * this.zoom + 8;
    ctx.save();
    ctx.lineCap = "butt";
    ctx.strokeStyle = isSelected ? "rgba(38, 70, 109, 0.28)" : "rgba(145, 142, 134, 0.34)";
    ctx.lineWidth = ballastWidthPx / this.zoom;
    ctx.beginPath();
    ctx.moveTo(edge.p0.x, edge.p0.y);
    ctx.bezierCurveTo(edge.p1.x, edge.p1.y, edge.p2.x, edge.p2.y, edge.p3.x, edge.p3.y);
    ctx.stroke();
    ctx.restore();

    // 枕木ティック（ある程度拡大されたとき）
    if (this.zoom >= 0.11) {
      ctx.save();
      ctx.strokeStyle = "rgba(92, 84, 72, 0.5)";
      ctx.lineWidth = 1 / this.zoom;
      const tieHalf = Math.max(18, 2.2 / this.zoom);
      for (const off of offsets) {
        for (let s = 30; s < lut.totalLengthM; s += 85) {
          const pt = sampleByDistance(lut, s);
          const cx = pt.point.x + pt.normal.x * off;
          const cy = pt.point.y + pt.normal.y * off;
          ctx.beginPath();
          ctx.moveTo(cx - pt.normal.x * tieHalf, cy - pt.normal.y * tieHalf);
          ctx.lineTo(cx + pt.normal.x * tieHalf, cy + pt.normal.y * tieHalf);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 各線路（単線1本 / 複線2本 / 複々線4本）を明確に描画
    for (let i = 0; i < lut.samples.length - 1; i++) {
      const a = lut.samples[i];
      const b = lut.samples[i + 1];
      const baseColor = hasSuspension
        ? "#9b2c2c"
        : hasSignalFault
          ? "#b45309"
          : curvatureColor(Math.min(a.radiusM, b.radiusM));

      ctx.strokeStyle = baseColor;
      ctx.lineWidth = (isSelected ? 2.4 : 1.75) / this.zoom;
      for (const off of offsets) {
        ctx.beginPath();
        ctx.moveTo(a.point.x + a.normal.x * off, a.point.y + a.normal.y * off);
        ctx.lineTo(b.point.x + b.normal.x * off, b.point.y + b.normal.y * off);
        ctx.stroke();
      }
    }

    // 閉塞占有表示
    if (this.opts.showBlockMarkers && sim) {
      const edgeBlocks = sim.blocks.filter((b) => b.edgeId === edge.id && b.occupiedByTrainId);
      const count = Math.max(1, edge.blockCount);
      for (const blk of edgeBlocks) {
        const frac = (blk.blockIndex + 0.5) / count;
        const s =
          lut.samples[Math.min(lut.samples.length - 1, Math.floor(frac * (lut.samples.length - 1)))];
        let laneOff = 0;
        if (edge.tracks === 2) {
          laneOff = blk.direction === "outbound" ? offsets[0] : offsets[1];
        } else if (edge.tracks === 4) {
          laneOff =
            blk.direction === "local-outbound"
              ? offsets[0]
              : blk.direction === "express-outbound"
                ? offsets[1]
                : blk.direction === "express-inbound"
                  ? offsets[2]
                  : offsets[3];
        }
        ctx.fillStyle = "rgba(155, 44, 44, 0.25)";
        ctx.strokeStyle = "#9b2c2c";
        ctx.lineWidth = 1.2 / this.zoom;
        ctx.beginPath();
        ctx.arc(s.point.x + s.normal.x * laneOff, s.point.y + s.normal.y * laneOff, 75, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 曲率半径ラベル・接円ガイド・補正破線
    const minSample = lut.samples.reduce((best, s) => (s.radiusM < best.radiusM ? s : best), lut.samples[0]);
    const midSample = lut.samples[Math.floor(lut.samples.length / 2)];

    if (
      this.opts.showCurvatureGuides &&
      isSelected &&
      minSample.osculatingCenter &&
      minSample.radiusM < 5000
    ) {
      ctx.save();
      ctx.strokeStyle = minSample.radiusM < 160 ? "#9b2c2c" : "rgba(38, 70, 109, 0.45)";
      ctx.lineWidth = 1.1 / this.zoom;
      ctx.setLineDash([70, 50]);
      ctx.beginPath();
      ctx.arc(
        minSample.osculatingCenter.x,
        minSample.osculatingCenter.y,
        minSample.radiusM,
        0,
        Math.PI * 2,
      );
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

    // 控えめな半径・線数テキスト（選択時または急曲線時・十分ズーム時）
    if (isSelected || edge.minCurveRadiusM < 160 || this.zoom >= 0.085) {
      const rText =
        Number.isFinite(lut.minRadiusM) && lut.minRadiusM < 20000
          ? `R${Math.round(lut.minRadiusM)}`
          : "直線";
      const trackTag = edge.tracks === 4 ? "4線" : edge.tracks === 2 ? "2線" : "1線";
      const label = `${rText}・${trackTag}・${edge.controlSystem}`;
      const pt =
        Number.isFinite(minSample.radiusM) && minSample.radiusM < 20000
          ? minSample.point
          : midSample.point;
      ctx.save();
      const fs = Math.max(9 / this.zoom, 92);
      ctx.font = `${fs}px monospace`;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#fef2f2" : "rgba(255,255,255,0.88)";
      ctx.strokeStyle = edge.minCurveRadiusM < 160 ? "#9b2c2c" : "#bdbdb6";
      ctx.lineWidth = 0.8 / this.zoom;
      const bx = pt.x - tw / 2 - 30;
      const by = pt.y - maxAbs - fs * 1.9;
      ctx.fillRect(bx, by, tw + 60, fs * 1.3);
      ctx.strokeRect(bx, by, tw + 60, fs * 1.3);
      ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#9b2c2c" : "#222";
      ctx.fillText(label, bx + 30, by + fs * 1.0);
      ctx.restore();
    }

    // 選択中エッジのベジェ制御点
    if (isSelected && this.opts.tool === "select") {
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
        ctx.arc(pt.x, pt.y, 6 / this.zoom, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#26466d";
        ctx.font = `bold ${9.5 / this.zoom}px monospace`;
        ctx.fillText(lbl, pt.x + 8 / this.zoom, pt.y - 4 / this.zoom);
      }
      ctx.restore();
    }

    if (hasSuspension || hasSignalFault) {
      ctx.save();
      ctx.fillStyle = hasSuspension ? "#9b2c2c" : "#b45309";
      ctx.font = `bold ${Math.max(10 / this.zoom, 110)}px sans-serif`;
      ctx.fillText(
        hasSuspension ? "不通・規制中" : "信号/分岐故障",
        midSample.point.x - 320,
        midSample.point.y + maxAbs + 180,
      );
      ctx.restore();
    }
  }

  /**
   * 駅詳細描画：
   * - 1面1線 / 2面2線（相対）/ 1面2線（島式）/ 2面4線（待避）/ 3面6線（主要駅）
   * - スロート分岐器（本線から各番線への物理的な分岐線）
   * - ホームスラブ（点字ブロック/安全線付き）
   * - 渡り線（片渡り・両渡りシーサスクロッシング）を線路上に直接描画
   */
  private drawStationDetailed(
    ctx: CanvasRenderingContext2D,
    node: TrackNode,
    graph: TrackGraph,
    sim: SimulationState | null,
  ) {
    const layout = node.platformLayout ?? (node.hasPassingSiding ? "2p4t" : node.tracks === 1 ? "1p1t" : "2p2t");
    const spec = layoutSpec(layout);
    const angle = node.orientationRad ?? 0;
    const isSelected = this.opts.selectedNodeId === node.id;
    const surge = sim?.incidents.some(
      (i) => !i.resolved && i.type === "PASSENGER_SURGE" && i.targetNodeId === node.id,
    );

    const sp = this.trackSpacingWorld(62);
    const platLen = Math.max(460, 44 / this.zoom);
    const throatLen = Math.max(190, 18 / this.zoom);
    const platThick = Math.max(36, 4.2 / this.zoom);

    // 番線とホームのローカル Y 配置
    const trackYs: number[] = [];
    const platYs: number[] = [];
    if (layout === "1p1t") {
      trackYs.push(0);
      platYs.push(-sp * 0.78);
    } else if (layout === "2p2t") {
      trackYs.push(-sp * 0.5, sp * 0.5);
      platYs.push(-sp * 1.26, sp * 1.26);
    } else if (layout === "1p2t") {
      trackYs.push(-sp * 0.68, sp * 0.68);
      platYs.push(0);
    } else if (layout === "2p4t") {
      // 上下本線＋外側待避線の間または島式2面4線
      trackYs.push(-sp * 1.75, -sp * 0.65, sp * 0.65, sp * 1.75);
      platYs.push(-sp * 1.2, sp * 1.2);
    } else {
      // 3p6t
      trackYs.push(-sp * 2.55, -sp * 1.55, -sp * 0.55, sp * 0.55, sp * 1.55, sp * 2.55);
      platYs.push(-sp * 2.05, 0, sp * 2.05);
    }

    const incidentCrossovers = graph.crossovers.filter((x) => x.nodeId === node.id);

    ctx.save();
    ctx.translate(node.position.x, node.position.y);
    ctx.rotate(angle);

    // 構内敷地面
    const outerY = Math.max(...trackYs.map(Math.abs), ...platYs.map(Math.abs)) + platThick * 0.9;
    ctx.fillStyle = surge ? "rgba(254, 243, 199, 0.7)" : isSelected ? "rgba(38, 70, 109, 0.12)" : "rgba(235, 234, 228, 0.85)";
    ctx.strokeStyle = isSelected ? "#26466d" : "#9d9d95";
    ctx.lineWidth = (isSelected ? 1.8 : 0.9) / this.zoom;
    ctx.fillRect(-platLen / 2 - throatLen, -outerY, platLen + throatLen * 2, outerY * 2);
    ctx.strokeRect(-platLen / 2 - throatLen, -outerY, platLen + throatLen * 2, outerY * 2);

    // スロート分岐線（駅両端で各番線が本線側へ収束する線路構造を実線で明示）
    ctx.strokeStyle = "#374151";
    ctx.lineWidth = 1.65 / this.zoom;
    for (let i = 0; i < trackYs.length; i++) {
      const ty = trackYs[i];
      // 駅ホーム横の本線/副本線
      ctx.beginPath();
      ctx.moveTo(-platLen / 2, ty);
      ctx.lineTo(platLen / 2, ty);
      ctx.stroke();

      // 両端の分岐器（ターンアウト）
      const targetMainY =
        spec.tracks === 1 ? 0 : i < trackYs.length / 2 ? -sp * 0.5 : sp * 0.5;
      if (Math.abs(ty - targetMainY) > 1) {
        // 左側分岐
        ctx.beginPath();
        ctx.moveTo(-platLen / 2 - throatLen, targetMainY);
        ctx.bezierCurveTo(
          -platLen / 2 - throatLen * 0.45,
          targetMainY,
          -platLen / 2 - throatLen * 0.45,
          ty,
          -platLen / 2,
          ty,
        );
        ctx.stroke();
        // 右側分岐
        ctx.beginPath();
        ctx.moveTo(platLen / 2, ty);
        ctx.bezierCurveTo(
          platLen / 2 + throatLen * 0.45,
          ty,
          platLen / 2 + throatLen * 0.45,
          targetMainY,
          platLen / 2 + throatLen,
          targetMainY,
        );
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(-platLen / 2 - throatLen, ty);
        ctx.lineTo(-platLen / 2, ty);
        ctx.moveTo(platLen / 2, ty);
        ctx.lineTo(platLen / 2 + throatLen, ty);
        ctx.stroke();
      }
    }

    // 渡り線（片渡り・両渡りシーサスクロッシング）を実線レール上に直接描画
    for (const xo of incidentCrossovers) {
      if (trackYs.length >= 2) {
        const yTop = trackYs[Math.floor(trackYs.length / 2) - 1];
        const yBot = trackYs[Math.floor(trackYs.length / 2)];
        const xBase = platLen / 2 + throatLen * 0.45;
        const xSpan = throatLen * 0.35;
        ctx.strokeStyle = xo.faulted ? "#9b2c2c" : "#1d4ed8";
        ctx.lineWidth = 1.9 / this.zoom;
        if (xo.kind === "scissors") {
          ctx.beginPath();
          ctx.moveTo(xBase - xSpan, yTop);
          ctx.lineTo(xBase + xSpan, yBot);
          ctx.moveTo(xBase - xSpan, yBot);
          ctx.lineTo(xBase + xSpan, yTop);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(xBase - xSpan, yBot);
          ctx.lineTo(xBase + xSpan, yTop);
          ctx.stroke();
        }
      }
    }

    // ホームスラブ
    for (const py of platYs) {
      ctx.fillStyle = "#e6e2d8";
      ctx.strokeStyle = "#4b5563";
      ctx.lineWidth = 1 / this.zoom;
      ctx.fillRect(-platLen / 2, py - platThick / 2, platLen, platThick);
      ctx.strokeRect(-platLen / 2, py - platThick / 2, platLen, platThick);

      // 安全線（拡大時）
      if (this.zoom >= 0.08) {
        ctx.strokeStyle = "#d97706";
        ctx.lineWidth = 0.9 / this.zoom;
        ctx.beginPath();
        ctx.moveTo(-platLen / 2 + 12, py - platThick * 0.36);
        ctx.lineTo(platLen / 2 - 12, py - platThick * 0.36);
        ctx.moveTo(-platLen / 2 + 12, py + platThick * 0.36);
        ctx.lineTo(platLen / 2 - 12, py + platThick * 0.36);
        ctx.stroke();
      }
    }

    // 番線番号（拡大時）
    if (this.zoom >= 0.095) {
      ctx.fillStyle = "#1f2937";
      ctx.font = `bold ${7.5 / this.zoom}px monospace`;
      ctx.textAlign = "center";
      for (let i = 0; i < trackYs.length; i++) {
        ctx.fillText(String(i + 1), -platLen / 2 + 24, trackYs[i] + 3 / this.zoom);
      }
    }

    ctx.restore();

    // 駅名ラベル（水平・読みやすく）
    ctx.save();
    const fs = Math.max(10.5 / this.zoom, 118);
    ctx.font = `bold ${fs}px sans-serif`;
    ctx.textAlign = "center";
    const title = `${node.name}（${spec.platforms}面${spec.tracks}線${surge ? "・混雑" : ""}）`;
    const tw = ctx.measureText(title).width;
    const lx = node.position.x;
    const ly = node.position.y + outerY + fs * 1.15;
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.fillRect(lx - tw / 2 - 36, ly - fs * 0.95, tw + 72, fs * 1.25);
    ctx.fillStyle = surge ? "#9b2c2c" : "#1a1a1a";
    ctx.fillText(title, lx, ly);
    ctx.restore();
  }

  /**
   * 車庫・車両基地詳細描画：
   * - 入出庫引込線からラダー分岐群（ハシゴ状分岐）で留置線すべてへ接続
   * - 各留置線の車止め（バッファストップ）
   * - 留置中編成の全両数車両を実線上に描画
   */
  private drawDepotYard(
    ctx: CanvasRenderingContext2D,
    node: TrackNode,
    sim: SimulationState | null,
  ) {
    const cap = Math.max(1, node.stablingCapacity ?? 4);
    const depotState = sim?.depots.find((d) => d.depotNodeId === node.id);
    const parkedIds = depotState?.stabledTrainsetIds ?? [];
    const overflow = depotState?.overflow ?? false;

    const sp = this.trackSpacingWorld(54);
    const stallLen = Math.max(460, 42 / this.zoom);
    const leadLen = Math.max(160, 16 / this.zoom);
    const totalH = (cap - 1) * sp;
    const halfH = totalH / 2 + sp * 0.65;

    ctx.save();
    ctx.translate(node.position.x, node.position.y);

    // 基地敷地
    ctx.fillStyle = overflow ? "rgba(254, 226, 226, 0.85)" : "rgba(228, 228, 222, 0.88)";
    ctx.strokeStyle = overflow ? "#9b2c2c" : this.opts.selectedNodeId === node.id ? "#26466d" : "#808078";
    ctx.lineWidth = (this.opts.selectedNodeId === node.id ? 2 : 1) / this.zoom;
    ctx.fillRect(-stallLen / 2 - leadLen, -halfH, stallLen + leadLen + 55, halfH * 2);
    ctx.strokeRect(-stallLen / 2 - leadLen, -halfH, stallLen + leadLen + 55, halfH * 2);

    // ラダー分岐群と各留置線・車止め
    const entryX = -stallLen / 2 - leadLen;
    for (let i = 0; i < cap; i++) {
      const y = -totalH / 2 + i * sp;
      // 分岐リード
      ctx.strokeStyle = "#3f4650";
      ctx.lineWidth = 1.5 / this.zoom;
      ctx.beginPath();
      ctx.moveTo(entryX, 0);
      ctx.bezierCurveTo(entryX + leadLen * 0.55, 0, -stallLen / 2 - leadLen * 0.35, y, -stallLen / 2, y);
      ctx.lineTo(stallLen / 2, y);
      ctx.stroke();

      // 車止め
      ctx.strokeStyle = "#9b2c2c";
      ctx.lineWidth = 2.4 / this.zoom;
      ctx.beginPath();
      ctx.moveTo(stallLen / 2, y - 16);
      ctx.lineTo(stallLen / 2, y + 16);
      ctx.stroke();

      // 留置中編成の描画（編成両数をそのまま並べる）
      if (i < parkedIds.length) {
        const cars = 4;
        const cw = Math.min(72, (stallLen - 70) / cars - 10);
        const ch = Math.max(20, sp * 0.44);
        for (let c = 0; c < cars; c++) {
          const cx = stallLen / 2 - 22 - cw - c * (cw + 8);
          ctx.fillStyle = "#52606d";
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 0.8 / this.zoom;
          ctx.fillRect(cx, y - ch / 2, cw, ch);
          ctx.strokeRect(cx, y - ch / 2, cw, ch);
        }
      }
    }

    ctx.restore();

    // ラベル
    ctx.save();
    const fs = Math.max(9.5 / this.zoom, 108);
    ctx.font = `bold ${fs}px sans-serif`;
    ctx.textAlign = "center";
    const text = `${node.name}（留置 ${parkedIds.length}/${cap}）`;
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = overflow ? "#fee2e2" : "rgba(255,255,255,0.92)";
    ctx.fillRect(node.position.x - tw / 2 - 28, node.position.y + halfH + 14, tw + 56, fs * 1.3);
    ctx.fillStyle = overflow ? "#9b2c2c" : "#1f2937";
    ctx.fillText(text, node.position.x, node.position.y + halfH + 14 + fs);
    ctx.restore();
  }

  private drawJunctionNode(ctx: CanvasRenderingContext2D, node: TrackNode) {
    ctx.save();
    ctx.fillStyle = this.opts.selectedNodeId === node.id ? "#26466d" : "#ffffff";
    ctx.strokeStyle = "#1f2937";
    ctx.lineWidth = 1.6 / this.zoom;
    ctx.beginPath();
    ctx.arc(node.position.x, node.position.y, Math.max(48, 5.5 / this.zoom), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /**
   * 列車を1両ずつ分割し、3次ベジェ弧長に沿って全両数（例: 4両・6両）を連接描画する。
   */
  private drawTrainsDetailed(
    ctx: CanvasRenderingContext2D,
    graph: TrackGraph,
    sim: SimulationState,
  ) {
    const lutCache = new Map<string, ReturnType<typeof buildArcLengthTable>>();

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
      const carWidth = Math.max(26, 4.6 / this.zoom);

      const edge = tr.edgeId ? graph.edges.find((e) => e.id === tr.edgeId) : null;

      if (edge) {
        let lut = lutCache.get(edge.id);
        if (!lut) {
          lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 56);
          lutCache.set(edge.id, lut);
        }
        const offsets = this.computeOffsets(edge.tracks);
        let laneOff = 0;
        if (edge.tracks === 2) {
          laneOff = tr.direction === "outbound" ? offsets[0] : offsets[1];
        } else if (edge.tracks === 4) {
          const lane = laneKindForTrainClass(tr.trainClass);
          if (lane === "local") {
            laneOff = tr.direction === "outbound" ? offsets[0] : offsets[3];
          } else {
            laneOff = tr.direction === "outbound" ? offsets[1] : offsets[2];
          }
        }

        const carLen = Math.max(CAR_LEN_M, 8.5 / this.zoom);
        const gap = Math.max(CAR_GAP_M, 1.5 / this.zoom);

        for (let c = 0; c < carCount; c++) {
          const backDist = c * (carLen + gap);
          const sPos = tr.edgeReversed
            ? Math.min(edge.lengthM, tr.distanceOnEdgeM + backDist)
            : Math.max(0, tr.distanceOnEdgeM - backDist);
          const samp = sampleByDistance(lut, sPos);
          const cx = samp.point.x + samp.normal.x * laneOff;
          const cy = samp.point.y + samp.normal.y * laneOff;
          const headRad = Math.atan2(
            tr.edgeReversed ? -samp.tangent.y : samp.tangent.y,
            tr.edgeReversed ? -samp.tangent.x : samp.tangent.x,
          );

          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(headRad);
          ctx.fillStyle = bodyColor;
          ctx.strokeStyle = isSelected ? "#f59e0b" : "#ffffff";
          ctx.lineWidth = (isSelected ? 1.8 : 0.9) / this.zoom;
          ctx.fillRect(-carLen / 2, -carWidth / 2, carLen, carWidth);
          ctx.strokeRect(-carLen / 2, -carWidth / 2, carLen, carWidth);

          // 先頭車の前照灯/前面帯
          if (c === 0) {
            ctx.fillStyle = "#fef08a";
            ctx.fillRect(carLen / 2 - carLen * 0.16, -carWidth * 0.35, carLen * 0.14, carWidth * 0.7);
          }
          ctx.restore();
        }
      } else {
        // 駅停車中（直線で全両数を整列描画）
        const carLen = Math.max(CAR_LEN_M, 8.5 / this.zoom);
        const gap = Math.max(CAR_GAP_M, 1.5 / this.zoom);
        ctx.save();
        ctx.translate(tr.position.x, tr.position.y);
        ctx.rotate(tr.headingRad);
        const total = carCount * (carLen + gap);
        for (let c = 0; c < carCount; c++) {
          const ox = total / 2 - carLen / 2 - c * (carLen + gap);
          ctx.fillStyle = bodyColor;
          ctx.strokeStyle = isSelected ? "#f59e0b" : "#ffffff";
          ctx.lineWidth = (isSelected ? 1.8 : 0.9) / this.zoom;
          ctx.fillRect(ox - carLen / 2, -carWidth / 2, carLen, carWidth);
          ctx.strokeRect(ox - carLen / 2, -carWidth / 2, carLen, carWidth);
        }
        ctx.restore();
      }

      // 簡潔な列車番号・速度・定時調整/遅延ラベル
      const fs = Math.max(9 / this.zoom, 98);
      ctx.save();
      ctx.font = `bold ${fs}px monospace`;
      const delayMin = Math.floor(tr.delaySec / 60);
      const paceTag = tr.pacingActive ? " 調整" : "";
      const label = `${tr.number}(${tr.cars}両) ${Math.round(tr.speedKmh)}k${delayMin >= 1 ? ` +${delayMin}m` : paceTag}`;
      const tw = ctx.measureText(label).width;
      const lx = tr.position.x - tw / 2 - 24;
      const ly = tr.position.y - 165;
      ctx.fillStyle = tr.faulted || delayMin >= 3 ? "#9b2c2c" : tr.heldByUser ? "#b45309" : "#1f2937";
      ctx.fillRect(lx, ly - fs, tw + 48, fs * 1.25);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, lx + 24, ly - fs * 0.1);
      ctx.restore();
    }
  }

  /**
   * DeckEleven's Railroads 風ツール操作プレビュー（接続スナップ円・3次ベジェ複線プレビュー・リアルタイムR表示）
   */
  private drawToolPreview(ctx: CanvasRenderingContext2D) {
    if (this.opts.tool === "select" || !this.hoverWorld) return;

    const snapPt = this.hoverSnap ? this.hoverSnap.point : this.hoverWorld;

    if (this.opts.tool === "build-track" && this.chainStartPoint) {
      const startPt = this.chainStartPoint;
      const startTan = this.chainStartTangent ?? {
        x: snapPt.x - startPt.x,
        y: snapPt.y - startPt.y,
      };
      const solved = solveCubicConnection({
        start: startPt,
        startTangent: startTan,
        end: snapPt,
        endTangent: this.hoverSnap?.kind === "node" ? this.hoverSnap.tangent : undefined,
        minAllowedRadiusM: 160,
      });
      const offsets = this.computeOffsets(this.opts.buildTrackCount);
      const lut = buildArcLengthTable(solved.p0, solved.p1, solved.p2, solved.p3, 36);

      ctx.save();
      ctx.strokeStyle = solved.warning ? "#b45309" : "#26466d";
      ctx.lineWidth = 2 / this.zoom;
      ctx.setLineDash([65, 40]);
      for (const off of offsets) {
        ctx.beginPath();
        for (let i = 0; i < lut.samples.length; i++) {
          const s = lut.samples[i];
          const px = s.point.x + s.normal.x * off;
          const py = s.point.y + s.normal.y * off;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);

      const mid = lut.samples[Math.floor(lut.samples.length / 2)];
      const rStr =
        Number.isFinite(solved.minRadiusM) && solved.minRadiusM < 20000
          ? `R=${Math.round(solved.minRadiusM)}m`
          : "直線";
      const spd = curveSpeedLimitKmh(solved.minRadiusM, 120);
      const txt = `${rStr} / ${Math.round(solved.lengthM)}m / 上限${spd}km/h${solved.warning ? " [急曲線警告]" : ""}`;
      const fs = Math.max(10 / this.zoom, 108);
      ctx.font = `bold ${fs}px monospace`;
      const tw = ctx.measureText(txt).width;
      ctx.fillStyle = solved.warning ? "#fffbeb" : "#eff6ff";
      ctx.strokeStyle = solved.warning ? "#b45309" : "#26466d";
      ctx.lineWidth = 1 / this.zoom;
      ctx.fillRect(mid.point.x - tw / 2 - 30, mid.point.y - fs * 2, tw + 60, fs * 1.4);
      ctx.strokeRect(mid.point.x - tw / 2 - 30, mid.point.y - fs * 2, tw + 60, fs * 1.4);
      ctx.fillStyle = solved.warning ? "#92400e" : "#1e3a5f";
      ctx.fillText(txt, mid.point.x - tw / 2, mid.point.y - fs * 0.95);
      ctx.restore();
    }

    // カーソル/スナップ位置インジケータ
    ctx.save();
    ctx.strokeStyle = this.hoverSnap ? "#15803d" : "#26466d";
    ctx.lineWidth = 2 / this.zoom;
    ctx.beginPath();
    ctx.arc(snapPt.x, snapPt.y, Math.max(70, 8 / this.zoom), 0, Math.PI * 2);
    ctx.stroke();

    if (this.opts.tool === "place-station" && this.hoverSnap?.kind === "edge") {
      const tan = this.hoverSnap.tangent;
      ctx.fillStyle = "#15803d";
      ctx.font = `bold ${Math.max(9 / this.zoom, 96)}px sans-serif`;
      ctx.fillText("既存線路を分割して駅挿入", snapPt.x + 120, snapPt.y - 90);
      void tan;
    }
    ctx.restore();
  }

  private drawScaleBar(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const barM = 1000;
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
    ctx.fillText("1 km", x + barPx, y - 6);
    ctx.restore();
  }
}

export { curvatureAt };
