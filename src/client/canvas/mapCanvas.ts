import {
  buildArcLengthTable,
  curvatureColor,
  evaluateEdgeCurvatureCorrection,
} from "../../core/bezier";
import type {
  DemandMap,
  Point2D,
  SimulationState,
  TrackEdge,
  TrackGraph,
  TrackNode,
} from "../../core/types";
import { trainClassColor } from "../format";

export interface MapCanvasOptions {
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
}

export class MapCanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private opts: MapCanvasOptions;

  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private fitted = false;

  private dragMode: "none" | "pan" | "p1" | "p2" = "none";
  private lastPointer: Point2D = { x: 0, y: 0 };
  private dragEdgeId: string | null = null;

  private latestDemand: DemandMap | null = null;
  private latestGraph: TrackGraph | null = null;
  private latestSim: SimulationState | null = null;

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
    this.opts = { ...this.opts, ...partial };
  }

  public fitToDemand(demandMap: DemandMap) {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width || 800);
    const h = Math.max(240, rect.height || 400);
    const sx = (w * 0.92) / demandMap.widthMeters;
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
    this.zoom = Math.max(0.03, Math.min(0.6, this.zoom * factor));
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

  private bindEvents() {
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const before = this.screenToWorld(sx, sy);
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.zoom = Math.max(0.03, Math.min(0.6, this.zoom * factor));
      this.panX = sx - before.x * this.zoom;
      this.panY = sy - before.y * this.zoom;
      this.redraw();
    }, { passive: false });

    this.canvas.addEventListener("pointerdown", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.lastPointer = { x: sx, y: sy };
      this.canvas.setPointerCapture(e.pointerId);

      // 選択エッジの制御点 P1/P2 ヒット判定
      if (this.latestGraph && this.opts.selectedEdgeId) {
        const edge = this.latestGraph.edges.find((ed) => ed.id === this.opts.selectedEdgeId);
        if (edge) {
          const sp1 = this.worldToScreen(edge.p1.x, edge.p1.y);
          const sp2 = this.worldToScreen(edge.p2.x, edge.p2.y);
          if (Math.hypot(sx - sp1.x, sy - sp1.y) <= 13) {
            this.dragMode = "p1";
            this.dragEdgeId = edge.id;
            return;
          }
          if (Math.hypot(sx - sp2.x, sy - sp2.y) <= 13) {
            this.dragMode = "p2";
            this.dragEdgeId = edge.id;
            return;
          }
        }
      }

      // 列車ヒット判定
      if (this.latestSim) {
        for (const tr of this.latestSim.trains) {
          if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
          const sp = this.worldToScreen(tr.position.x, tr.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 14) {
            this.opts.onSelectTrain(tr.trainId);
            return;
          }
        }
      }

      // ノードヒット判定
      if (this.latestGraph) {
        for (const node of this.latestGraph.nodes) {
          const sp = this.worldToScreen(node.position.x, node.position.y);
          if (Math.hypot(sx - sp.x, sy - sp.y) <= 14) {
            this.opts.onSelectNode(node.id);
            return;
          }
        }

        // エッジヒット判定
        for (const edge of this.latestGraph.edges) {
          const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 24);
          for (const s of lut.samples) {
            const sp = this.worldToScreen(s.point.x, s.point.y);
            if (Math.hypot(sx - sp.x, sy - sp.y) <= 10) {
              this.opts.onSelectEdge(edge.id);
              return;
            }
          }
        }
      }

      this.dragMode = "pan";
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (this.dragMode === "none") return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.dragMode === "pan") {
        this.panX += sx - this.lastPointer.x;
        this.panY += sy - this.lastPointer.y;
        this.lastPointer = { x: sx, y: sy };
        this.redraw();
        return;
      }

      if ((this.dragMode === "p1" || this.dragMode === "p2") && this.dragEdgeId) {
        const w = this.screenToWorld(sx, sy);
        this.opts.onMoveControlPoint(this.dragEdgeId, this.dragMode, {
          x: Math.round(w.x),
          y: Math.round(w.y),
        });
      }
    });

    const endDrag = () => {
      this.dragMode = "none";
      this.dragEdgeId = null;
    };
    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);

    // キーボード操作（WCAG 代替操作）
    this.canvas.addEventListener("keydown", (e) => {
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        this.zoomBy(1.15);
      } else if (e.key === "-") {
        e.preventDefault();
        this.zoomBy(0.87);
      } else if (e.key === "0") {
        e.preventDefault();
        this.resetView();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.panBy(40, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.panBy(-40, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.panBy(0, 40);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.panBy(0, -40);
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

    // 紙面背景
    ctx.fillStyle = "#F4F1EA";
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);

    this.drawGrid(ctx, this.latestDemand);
    if (this.opts.showDemand) {
      this.drawDemandZones(ctx, this.latestDemand);
    }
    for (const edge of this.latestGraph.edges) {
      this.drawEdge(ctx, edge, this.latestSim);
    }
    this.drawCrossovers(ctx, this.latestGraph);
    for (const node of this.latestGraph.nodes) {
      this.drawNode(ctx, node, this.latestSim);
    }
    if (this.latestSim) {
      this.drawTrains(ctx, this.latestSim);
    }

    ctx.restore();
  }

  private drawGrid(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    const step = 1000;
    ctx.strokeStyle = "#DED7C6";
    ctx.lineWidth = 1 / this.zoom;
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

    ctx.strokeStyle = "#B8AE96";
    ctx.lineWidth = 1.5 / this.zoom;
    ctx.strokeRect(0, 0, demand.widthMeters, demand.heightMeters);

    // 1km スケールラベル
    ctx.fillStyle = "#6C6A64";
    ctx.font = `${Math.max(10 / this.zoom, 110)}px monospace`;
    for (let x = 0; x <= demand.widthMeters; x += 2000) {
      ctx.fillText(`${x / 1000}km`, x + 60, 180);
    }
  }

  private drawDemandZones(ctx: CanvasRenderingContext2D, demand: DemandMap) {
    for (const z of demand.zones) {
      const grad = ctx.createRadialGradient(
        z.position.x,
        z.position.y,
        z.radiusM * 0.1,
        z.position.x,
        z.position.y,
        z.radiusM,
      );
      if (z.category === "office") {
        grad.addColorStop(0, "rgba(44, 74, 94, 0.24)");
        grad.addColorStop(1, "rgba(44, 74, 94, 0.02)");
      } else if (z.category === "tourism") {
        grad.addColorStop(0, "rgba(156, 122, 60, 0.25)");
        grad.addColorStop(1, "rgba(156, 122, 60, 0.02)");
      } else {
        grad.addColorStop(0, "rgba(42, 107, 82, 0.20)");
        grad.addColorStop(1, "rgba(42, 107, 82, 0.02)");
      }

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(z.position.x, z.position.y, z.radiusM, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = "rgba(95, 92, 82, 0.35)";
      ctx.setLineDash([80, 60]);
      ctx.lineWidth = 1 / this.zoom;
      ctx.beginPath();
      ctx.arc(z.position.x, z.position.y, z.radiusM, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = "#524E45";
      ctx.font = `${Math.max(9 / this.zoom, 100)}px sans-serif`;
      ctx.fillText(
        `発${z.originWeight} / 着${z.destWeight}`,
        z.position.x - z.radiusM * 0.45,
        z.position.y + z.radiusM * 0.72,
      );
    }
  }

  private drawEdge(
    ctx: CanvasRenderingContext2D,
    edge: TrackEdge,
    sim: SimulationState | null,
  ) {
    const lut = buildArcLengthTable(edge.p0, edge.p1, edge.p2, edge.p3, 52);
    const isSelected = this.opts.selectedEdgeId === edge.id;
    const hasSuspension = sim?.incidents.some(
      (i) => !i.resolved && i.type === "LINE_SUSPENSION" && i.targetEdgeId === edge.id,
    );
    const hasSignalFault = sim?.incidents.some(
      (i) => !i.resolved && i.type === "SIGNAL_POINT_FAULT" && i.targetEdgeId === edge.id,
    );

    const trackOffset = edge.tracks === 2 ? 32 : 0;

    // 路盤（太い下線）
    ctx.lineCap = "round";
    ctx.strokeStyle = isSelected ? "rgba(156, 122, 60, 0.45)" : "rgba(140, 130, 110, 0.25)";
    ctx.lineWidth = (edge.tracks === 2 ? 12 : 8) / this.zoom;
    ctx.beginPath();
    ctx.moveTo(edge.p0.x, edge.p0.y);
    ctx.bezierCurveTo(edge.p1.x, edge.p1.y, edge.p2.x, edge.p2.y, edge.p3.x, edge.p3.y);
    ctx.stroke();

    // 曲率ヒートマップ分割描画
    for (let i = 0; i < lut.samples.length - 1; i++) {
      const a = lut.samples[i];
      const b = lut.samples[i + 1];
      const color = hasSuspension
        ? "#8F2D27"
        : hasSignalFault
          ? "#B35224"
          : curvatureColor(Math.min(a.radiusM, b.radiusM));

      ctx.strokeStyle = color;
      ctx.lineWidth = (isSelected ? 3.2 : 2.3) / this.zoom;

      if (edge.tracks === 2) {
        ctx.beginPath();
        ctx.moveTo(a.point.x + a.normal.x * trackOffset, a.point.y + a.normal.y * trackOffset);
        ctx.lineTo(b.point.x + b.normal.x * trackOffset, b.point.y + b.normal.y * trackOffset);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(a.point.x - a.normal.x * trackOffset, a.point.y - a.normal.y * trackOffset);
        ctx.lineTo(b.point.x - b.normal.x * trackOffset, b.point.y - b.normal.y * trackOffset);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(a.point.x, a.point.y);
        ctx.lineTo(b.point.x, b.point.y);
        ctx.stroke();
      }
    }

    // 閉塞占有マーカー
    if (this.opts.showBlockMarkers && sim) {
      const edgeBlocks = sim.blocks.filter((b) => b.edgeId === edge.id);
      const count = Math.max(1, edge.blockCount);
      for (const blk of edgeBlocks) {
        if (!blk.occupiedByTrainId) continue;
        const frac = (blk.blockIndex + 0.5) / count;
        const s = lut.samples[Math.min(lut.samples.length - 1, Math.floor(frac * (lut.samples.length - 1)))];
        ctx.fillStyle = "rgba(143, 45, 39, 0.25)";
        ctx.strokeStyle = "#8F2D27";
        ctx.lineWidth = 1.5 / this.zoom;
        ctx.beginPath();
        ctx.arc(s.point.x, s.point.y, 130, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 曲率半径 R ラベルと接円ガイド
    const minSample = lut.samples.reduce((best, s) => (s.radiusM < best.radiusM ? s : best), lut.samples[0]);
    const midSample = lut.samples[Math.floor(lut.samples.length / 2)];
    const rLabelText = Number.isFinite(lut.minRadiusM) && lut.minRadiusM < 20000
      ? `R=${Math.round(lut.minRadiusM)}m`
      : "直線";

    const labelPt = Number.isFinite(minSample.radiusM) && minSample.radiusM < 20000 ? minSample.point : midSample.point;

    if (this.opts.showCurvatureGuides && isSelected && minSample.osculatingCenter && minSample.radiusM < 5000) {
      // 接円（曲率円）ガイド
      ctx.save();
      ctx.strokeStyle = minSample.radiusM < 160 ? "#8F2D27" : "rgba(44, 74, 94, 0.5)";
      ctx.lineWidth = 1.2 / this.zoom;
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

    // 最小半径基準下回り時は破線補正案をプレビュー
    if (edge.minCurveRadiusM < 160) {
      const check = evaluateEdgeCurvatureCorrection(edge, 160);
      if (check.suggestedCorrection) {
        ctx.save();
        ctx.strokeStyle = "#8C5316";
        ctx.lineWidth = 1.8 / this.zoom;
        ctx.setLineDash([80, 55]);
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

    // 半径 + 制御方式バッジ
    ctx.save();
    const fontSize = Math.max(10 / this.zoom, 115);
    ctx.font = `bold ${fontSize}px monospace`;
    const badge = `${rLabelText} · ${edge.controlSystem}${edge.tracks === 1 ? " · 単" : ""}`;
    const textW = ctx.measureText(badge).width;
    const padX = 50;
    const bx = labelPt.x - textW / 2 - padX;
    const by = labelPt.y - fontSize * 1.9;
    ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#F6E3E1" : "rgba(251, 249, 244, 0.94)";
    ctx.strokeStyle = edge.minCurveRadiusM < 160 ? "#8F2D27" : "#9F9478";
    ctx.lineWidth = 1 / this.zoom;
    ctx.fillRect(bx, by, textW + padX * 2, fontSize * 1.35);
    ctx.strokeRect(bx, by, textW + padX * 2, fontSize * 1.35);
    ctx.fillStyle = edge.minCurveRadiusM < 160 ? "#8F2D27" : "#1C232B";
    ctx.fillText(badge, bx + padX, by + fontSize * 1.02);
    ctx.restore();

    // 選択中エッジのベジェ制御点ハンドル
    if (isSelected) {
      ctx.save();
      ctx.strokeStyle = "#8A692B";
      ctx.lineWidth = 1.2 / this.zoom;
      ctx.setLineDash([45, 35]);
      ctx.beginPath();
      ctx.moveTo(edge.p0.x, edge.p0.y);
      ctx.lineTo(edge.p1.x, edge.p1.y);
      ctx.moveTo(edge.p3.x, edge.p3.y);
      ctx.lineTo(edge.p2.x, edge.p2.y);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [label, pt] of [
        ["P1", edge.p1],
        ["P2", edge.p2],
      ] as const) {
        ctx.fillStyle = "#C6A052";
        ctx.strokeStyle = "#1E2936";
        ctx.lineWidth = 1.8 / this.zoom;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7 / this.zoom, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = "#1E2936";
        ctx.font = `bold ${Math.max(9 / this.zoom, 100)}px monospace`;
        ctx.fillText(label, pt.x + 10 / this.zoom, pt.y - 6 / this.zoom);
      }
      ctx.restore();
    }

    // 不通・故障アイコン
    if (hasSuspension || hasSignalFault) {
      ctx.save();
      ctx.fillStyle = hasSuspension ? "#8F2D27" : "#8C5316";
      ctx.font = `bold ${Math.max(10 / this.zoom, 120)}px sans-serif`;
      ctx.fillText(
        hasSuspension ? "⚠ 不通・強風規制" : "⚠ 信号/ポイント故障",
        midSample.point.x - 450,
        midSample.point.y + 220,
      );
      ctx.restore();
    }
  }

  private drawCrossovers(ctx: CanvasRenderingContext2D, graph: TrackGraph) {
    for (const xo of graph.crossovers) {
      const node = graph.nodes.find((n) => n.id === xo.nodeId);
      if (!node) continue;
      ctx.save();
      ctx.translate(node.position.x + 180, node.position.y - 160);
      ctx.strokeStyle = xo.faulted ? "#8F2D27" : "#8A692B";
      ctx.lineWidth = 2 / this.zoom;
      const sz = 110;
      if (xo.kind === "scissors") {
        ctx.beginPath();
        ctx.moveTo(-sz, -sz * 0.5);
        ctx.lineTo(sz, sz * 0.5);
        ctx.moveTo(-sz, sz * 0.5);
        ctx.lineTo(sz, -sz * 0.5);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(-sz, sz * 0.45);
        ctx.lineTo(sz, -sz * 0.45);
        ctx.stroke();
      }
      ctx.fillStyle = xo.faulted ? "#8F2D27" : "#5B451B";
      ctx.font = `bold ${Math.max(8 / this.zoom, 92)}px monospace`;
      ctx.fillText(`${xo.kind === "scissors" ? "両渡" : "片渡"}#${xo.turnoutNumber}`, -120, -90);
      ctx.restore();
    }
  }

  private drawNode(
    ctx: CanvasRenderingContext2D,
    node: TrackNode,
    sim: SimulationState | null,
  ) {
    const isSelected = this.opts.selectedNodeId === node.id;
    const surge = sim?.incidents.some(
      (i) => !i.resolved && i.type === "PASSENGER_SURGE" && i.targetNodeId === node.id,
    );

    ctx.save();
    if (node.kind === "depot") {
      const s = 110;
      ctx.fillStyle = isSelected ? "#C6A052" : "#3E4A56";
      ctx.strokeStyle = "#1E2936";
      ctx.lineWidth = 2 / this.zoom;
      ctx.fillRect(node.position.x - s, node.position.y - s * 0.7, s * 2, s * 1.4);
      ctx.strokeRect(node.position.x - s, node.position.y - s * 0.7, s * 2, s * 1.4);
    } else {
      const r = node.hasPassingSiding ? 115 : 88;
      ctx.fillStyle = surge ? "#F6EBDC" : isSelected ? "#C6A052" : "#FBF9F4";
      ctx.strokeStyle = surge ? "#8C5316" : "#1E2936";
      ctx.lineWidth = (isSelected ? 3 : 2.2) / this.zoom;
      ctx.beginPath();
      ctx.arc(node.position.x, node.position.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (node.hasPassingSiding) {
        ctx.strokeStyle = "#1E2936";
        ctx.lineWidth = 1.2 / this.zoom;
        ctx.beginPath();
        ctx.arc(node.position.x, node.position.y, r * 0.52, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 駅名ラベル
    const fs = Math.max(11 / this.zoom, 130);
    ctx.font = `bold ${fs}px serif`;
    ctx.fillStyle = "#1C232B";
    const text = `${node.name}${surge ? " [混雑]" : ""}`;
    ctx.fillText(text, node.position.x - 160, node.position.y + 240);
    ctx.restore();
  }

  private drawTrains(ctx: CanvasRenderingContext2D, sim: SimulationState) {
    for (const tr of sim.trains) {
      if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned") continue;
      const isSelected = this.opts.selectedTrainId === tr.trainId;

      ctx.save();
      ctx.translate(tr.position.x, tr.position.y);
      ctx.rotate(tr.headingRad);

      const len = 260;
      const wid = 110;
      ctx.fillStyle =
        tr.status === "faulted"
          ? "#8F2D27"
          : tr.status === "held"
            ? "#8C5316"
            : trainClassColor(tr.trainClass);
      ctx.strokeStyle = isSelected ? "#F7D37C" : "#FAF7F0";
      ctx.lineWidth = (isSelected ? 3.2 : 1.5) / this.zoom;
      ctx.fillRect(-len / 2, -wid / 2, len, wid);
      ctx.strokeRect(-len / 2, -wid / 2, len, wid);
      ctx.restore();

      // 列車番号 & 遅延バッジ
      const fs = Math.max(9.5 / this.zoom, 110);
      ctx.save();
      ctx.font = `bold ${fs}px monospace`;
      const delayMin = Math.floor(tr.delaySec / 60);
      const label = `${tr.number} ${Math.round(tr.speedKmh)}km/h${delayMin >= 1 ? ` +${delayMin}分` : ""}`;
      const w = ctx.measureText(label).width;
      const x = tr.position.x - w / 2 - 40;
      const y = tr.position.y - 250;
      ctx.fillStyle = tr.faulted || delayMin >= 3 ? "#8F2D27" : tr.heldByUser ? "#8C5316" : "#1E2936";
      ctx.fillRect(x, y, w + 80, fs * 1.35);
      ctx.fillStyle = "#FAF7F0";
      ctx.fillText(label, x + 40, y + fs * 1.02);
      ctx.restore();
    }
  }
}
