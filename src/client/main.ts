import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../core/autogen";
import {
  DEFAULT_MIN_ALLOWED_RADIUS_M,
  evaluateEdgeCurvatureCorrection,
  refreshEdgeGeometry,
  type SnapTarget,
} from "../core/bezier";
import { createSignalAspectConfig } from "../core/control";
import { generateProceduralDemandMap } from "../core/demand";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
  triggerRandomIncident,
} from "../core/simulation";
import {
  appendDutyTrip,
  assignTrainToTrainset,
  changeTrainStopPlatform,
  createCustomTrainSchedule,
  createTrainset,
  deleteTrainset,
  ensureTrainsets,
  evaluateTimetableKpis,
  getTrainsetDuties,
  getUnassignedTrains,
  reorderTrainInDuty,
  suggestTrainNumber,
  updateTrainIdentity,
  updateTrainsetSpec,
  updateTrainStopTimes,
  updateTrainWaypoints,
} from "../core/timetable";
import { parseTnet, serializeTnetBinary, serializeTnetJson } from "../core/tnet";
import {
  buildDepotTopology,
  buildParallelTrackBundle,
  buildStationTopology,
  computeNodeOrientation,
  computeRoutePathWithWaypoints,
  detectRouteAmbiguity,
  getStationDisplayGroups,
  makeScurveEdge,
  resizeDepotTracks,
  resizeStationTracks,
  splitEdgeAtPoint,
} from "../core/topology";
import type {
  ControlSystem,
  DemandMap,
  DispatchAction,
  EdgeRole,
  IncidentType,
  Point2D,
  RouteWaypoint,
  SignalAspectCode,
  SignalAspectPreset,
  SimulationState,
  Timetable,
  TnetDocument,
  TrackGraph,
  TrackSignal,
  TrainClass,
  TurnoutNumber,
} from "../core/types";
import { api, type AuthCredentialMeta, type AuthUser } from "./api";
import { extractDiagramLines, renderDiagramSvg } from "./canvas/diagramSvg";
import {
  MapCanvasRenderer,
  type BuildTrackEvent,
  type CanvasTool,
  type MapLabelMode,
  type SelectTargetFilter,
} from "./canvas/mapCanvas";
import { openAuthModal } from "./components/authModal";
import { openCloudModal } from "./components/cloudModal";
import {
  controlLabel,
  escapeHtml,
  formatClock,
  formatHm,
  formatHmsInput,
  incidentTypeLabel,
  parseTimeToSec,
  signalAspectLabel,
  statusLabel,
  trackCountLabel,
  trainClassLabel,
  waypointKindLabel,
} from "./format";
import "./styles/main.css";

const DRAFT_STORAGE_KEY = "sujimia_local_draft_v4";

type BottomTab = "diagram" | "timetable" | "dispatch" | "track";
type MobileTab = "map" | "diagram" | "timetable" | "dispatch" | "track";

class SujimiaApp {
  private root: HTMLElement;

  private demandMap: DemandMap;
  private trackGraph: TrackGraph;
  private timetable: Timetable;
  private simState: SimulationState | null = null;

  private tool: CanvasTool = "select";
  private selectFilter: SelectTargetFilter = "all";
  private labelMode: MapLabelMode = "all";
  private buildTrackCount = 2;
  private buildStationTrackCount = 2;
  private buildStationArrangement: "island" | "side" | "none" = "island";
  private buildDepotCapacity = 4;
  private buildSignalDirection: "forward" | "backward" | "both" = "forward";
  private buildSignalPreset: SignalAspectPreset = "3-aspect";

  private selectedEdgeId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedSignalId: string | null = null;
  private selectedStationGroupId: string | null = null;
  private selectedTrainId: string | null = null;

  private showDemand = true;
  private showCurvatureGuides = true;
  private showBlockMarkers = true;
  private showSignals = true;

  private bottomTab: BottomTab = "diagram";
  private timetableSubTab: "trains" | "duties" = "trains";
  private diagramLineMode = "all";
  private selectedTrainsetId: string | null = null;
  private mobileTab: MobileTab = "map";
  private bottomCollapsed = false;
  private bottomPanePct = 38;
  private cascadeTimeEdit = true;

  private playing = false;
  private speedMultiplier = 15;
  private fpsCap: 60 | 30 = 60;
  private rafId: number | null = null;
  private lastFrameTs = 0;
  private lastDiagramRedrawTs = 0;
  private lastDispatchRedrawTs = 0;

  // 解析・ハイライトキャッシュ（再生中に毎フレーム Dijkstra や全セクタ集計を実行しない）
  private cachedHighlight: { edgeIds: string[]; waypoints: RouteWaypoint[] } = { edgeIds: [], waypoints: [] };
  private cachedEval: ReturnType<typeof evaluateTimetableKpis> | null = null;

  private bannerMsg = "";
  private bannerKind: "ok" | "warn" | "danger" | "info" = "info";
  private selectedIncidentChoice: "RANDOM" | IncidentType = "RANDOM";

  private currentUser: AuthUser | null = null;
  private currentCreds: AuthCredentialMeta[] = [];

  private canvasRenderer: MapCanvasRenderer | null = null;
  private seqCounter = 100;

  constructor(root: HTMLElement) {
    this.root = root;

    this.demandMap = generateProceduralDemandMap(20261230);
    this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
    this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
    this.selectDefaults();

    this.restoreLocalDraft();
    this.invalidateAnalysisCache();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);

    this.mountShell();
    this.initCanvas();
    this.renderAll();
    void this.bootstrapAuth();
  }

  private selectDefaults() {
    this.selectedEdgeId =
      this.trackGraph.edges.find((e) => e.edgeRole === "mainline")?.id ??
      this.trackGraph.edges[0]?.id ??
      null;
    const groups = getStationDisplayGroups(this.trackGraph);
    const firstSt = groups.find((g) => g.kind === "station") ?? groups[0];
    this.selectedStationGroupId = firstSt?.id ?? null;
    this.selectedNodeId = firstSt?.representativeNodeId ?? this.trackGraph.nodes[0]?.id ?? null;
    this.selectedSignalId = this.trackGraph.signals?.[0]?.id ?? null;
    this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
    this.selectedTrainsetId = this.timetable.trains[0]?.trainsetId ?? null;
  }

  private restoreLocalDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw) as Partial<TnetDocument>;
      if (obj.format === "tnet" && obj.version === 1 && obj.demandMap && obj.trackGraph && obj.timetable) {
        this.demandMap = obj.demandMap;
        this.trackGraph = obj.trackGraph;
        this.timetable = obj.timetable;
        this.selectDefaults();
      }
    } catch {
      // 破損下書きは無視
    }
  }

  private saveLocalDraft() {
    try {
      const doc = this.buildTnetDocument(this.demandMap.name);
      localStorage.setItem(DRAFT_STORAGE_KEY, serializeTnetJson(doc));
    } catch {
      // ignore quota error
    }
  }

  private buildTnetDocument(name: string): TnetDocument {
    return {
      format: "tnet",
      version: 1,
      savedAt: new Date().toISOString(),
      name: name.trim() || this.demandMap.name,
      demandMap: this.demandMap,
      trackGraph: this.trackGraph,
      timetable: this.timetable,
    };
  }

  private async bootstrapAuth() {
    const url = new URL(window.location.href);
    const magicToken = url.searchParams.get("magicToken");
    if (magicToken) {
      url.searchParams.delete("magicToken");
      window.history.replaceState({}, "", url.toString());
      const verify = await api.verifyMagicLink(magicToken);
      if (verify.ok && verify.data) {
        this.currentUser = verify.data.user;
        this.currentCreds = verify.data.credentials;
        this.setBanner("メール認証リンクでログインしました。", "ok");
      } else {
        this.setBanner(verify.error ?? "認証リンクの確認に失敗しました。", "danger");
      }
      this.renderTopbar();
      return;
    }

    const me = await api.getMe();
    if (me.ok && me.data) {
      this.currentUser = me.data.user;
      this.currentCreds = me.data.credentials;
      this.renderTopbar();
    }
  }

  private setBanner(message: string, kind: "ok" | "warn" | "danger" | "info" = "info") {
    this.bannerMsg = message;
    this.bannerKind = kind;
    this.renderBanners();
  }

  private invalidateAnalysisCache() {
    this.cachedEval = null;
    this.cachedHighlight = this.computeSelectedTrainHighlight();
  }

  private getEval(): ReturnType<typeof evaluateTimetableKpis> {
    if (!this.cachedEval) {
      this.cachedEval = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
    }
    return this.cachedEval;
  }

  private resetSimulation() {
    this.stopLoop();
    this.invalidateAnalysisCache();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.saveLocalDraft();
    this.renderAll();
  }

  private togglePlay() {
    if (this.playing) this.stopLoop();
    else this.startLoop();
    this.renderTopbar();
  }

  private startLoop() {
    if (this.playing) return;
    this.playing = true;
    this.lastFrameTs = performance.now();

    const tick = (now: number) => {
      if (!this.playing) return;
      const minIntervalMs = 1000 / this.fpsCap;
      const elapsedMs = now - this.lastFrameTs;
      if (elapsedMs < minIntervalMs) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.lastFrameTs = now;
      const prevPhase2 = this.simState?.phase2Complete ?? false;
      const prevActiveInc = this.simState?.kpi.activeIncidentCount ?? 0;
      const dtSim = Math.min(elapsedMs / 1000, 0.2) * this.speedMultiplier;
      if (this.simState) {
        this.simState = stepSimulation(this.simState, this.trackGraph, dtSim);
      }
      this.updateTopbarLiveValues();
      this.renderCanvas();
      if (!this.bottomCollapsed) {
        if (this.bottomTab === "diagram" || this.mobileTab === "diagram") {
          // 毎フレームは現在時刻カーソル線のみ直接移動し、SVG 全体の再構築は 500ms 間隔にスロットル
          this.updateDiagramCursorLine();
          if (now - this.lastDiagramRedrawTs >= 500) {
            this.lastDiagramRedrawTs = now;
            this.renderDiagramPane();
          }
        } else if (this.bottomTab === "dispatch" || this.mobileTab === "dispatch") {
          if (now - this.lastDispatchRedrawTs >= 350) {
            this.lastDispatchRedrawTs = now;
            this.renderDispatchPane();
          }
        }
      }
      if (
        (this.simState?.phase2Complete ?? false) !== prevPhase2 ||
        (this.simState?.kpi.activeIncidentCount ?? 0) !== prevActiveInc
      ) {
        this.renderTopbar();
        this.renderBanners();
      }
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop() {
    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private updateDiagramCursorLine() {
    const sim = this.simState;
    if (!sim) return;
    const svg = this.root.querySelector("#diagram-svg") as SVGSVGElement | null;
    const line = this.root.querySelector("#diagram-now-line") as SVGLineElement | null;
    if (!svg || !line) return;
    const minT = Number(svg.dataset.minT);
    const maxT = Number(svg.dataset.maxT);
    const left = Number(svg.dataset.plotLeft);
    const plotW = Number(svg.dataset.plotW);
    if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) return;
    const x = left + ((sim.timeSec - minT) / (maxT - minT)) * plotW;
    line.setAttribute("x1", x.toFixed(1));
    line.setAttribute("x2", x.toFixed(1));
  }

  private computeSelectedTrainHighlight(): { edgeIds: string[]; waypoints: RouteWaypoint[] } {
    const tr = this.timetable.trains.find((t) => t.id === this.selectedTrainId);
    if (!tr || tr.stops.length < 2) return { edgeIds: [], waypoints: [] };
    const edgeIds: string[] = [];
    for (let i = 0; i < tr.stops.length - 1; i++) {
      const a = tr.stops[i];
      const b = tr.stops[i + 1];
      const wps = a.viaWaypoints ?? (i === 0 && tr.stops.length === 2 ? tr.waypoints : undefined);
      const path = computeRoutePathWithWaypoints(this.trackGraph, a.nodeId, b.nodeId, wps ?? []);
      if (path) {
        for (const s of path) edgeIds.push(s.edge.id);
      }
    }
    return { edgeIds, waypoints: tr.waypoints ?? [] };
  }

  private mountShell() {
    this.root.innerHTML = `
      <div class="app-shell">
        <header id="topbar" class="topbar"></header>
        <div id="banner-area" class="banner-area" aria-live="polite"></div>

        <nav class="mobile-tabs" aria-label="画面切替">
          <button type="button" data-mobile-tab="map" class="active">地図</button>
          <button type="button" data-mobile-tab="diagram">スジ図</button>
          <button type="button" data-mobile-tab="timetable">時刻表</button>
          <button type="button" data-mobile-tab="dispatch">運行整理</button>
          <button type="button" data-mobile-tab="track">配線</button>
        </nav>

        <main class="workspace">
          <section id="map-pane" class="pane map-pane mobile-visible" aria-label="路線・需要マップ">
            <div class="tool-strip" role="toolbar" aria-label="路線敷設・信号ツール">
              <div class="tool-group">
                <button type="button" data-tool="select" class="active">選択・編集</button>
                <select id="sel-select-filter" aria-label="選択対象フィルタ">
                  <option value="all" selected>対象: すべて</option>
                  <option value="track">対象: 線路</option>
                  <option value="station">対象: 駅・車庫</option>
                  <option value="signal">対象: 信号</option>
                  <option value="train">対象: 列車</option>
                </select>

                <button type="button" data-tool="build-track">線路敷設</button>
                <div class="stepper" title="並設する線路数（1単位・1〜12）">
                  <button type="button" id="btn-tr-dec" aria-label="敷設線路数を1減らす">−</button>
                  <input id="inp-build-tracks" type="number" min="1" max="12" step="1" value="${this.buildTrackCount}" aria-label="敷設線路数" />
                  <button type="button" id="btn-tr-inc" aria-label="敷設線路数を1増やす">＋</button>
                </div>

                <button type="button" data-tool="place-station">駅設置</button>
                <div class="stepper" title="駅番線数（1単位・1〜12）">
                  <button type="button" id="btn-st-dec" aria-label="駅番線数を1減らす">−</button>
                  <input id="inp-build-station-tracks" type="number" min="1" max="12" step="1" value="${this.buildStationTrackCount}" aria-label="駅番線数" />
                  <button type="button" id="btn-st-inc" aria-label="駅番線数を1増やす">＋</button>
                </div>
                <select id="sel-station-arr" aria-label="駅ホーム配置">
                  <option value="island" selected>島式</option>
                  <option value="side">相対</option>
                  <option value="none">ホーム無</option>
                </select>

                <button type="button" data-tool="place-depot">車庫設置</button>
                <div class="stepper" title="車庫留置線数（1単位・1〜16）">
                  <button type="button" id="btn-dp-dec" aria-label="車庫留置線数を1減らす">−</button>
                  <input id="inp-build-depot-cap" type="number" min="1" max="16" step="1" value="${this.buildDepotCapacity}" aria-label="車庫留置線数" />
                  <button type="button" id="btn-dp-inc" aria-label="車庫留置線数を1増やす">＋</button>
                </div>

                <button type="button" data-tool="place-signal">信号設置</button>
                <select id="sel-signal-dir" aria-label="信号進行方向">
                  <option value="forward">順方向→</option>
                  <option value="backward">逆方向←</option>
                  <option value="both">双方向⇄</option>
                </select>
                <select id="sel-signal-preset" aria-label="信号現示体系">
                  <option value="3-aspect">3現示(進/注/停)</option>
                  <option value="4-aspect">4現示(+減速)</option>
                  <option value="5-aspect">5現示(+警戒)</option>
                </select>

                <button type="button" data-tool="delete">削除</button>
              </div>
              <div class="tool-group">
                <label class="tool-label"><input type="checkbox" id="chk-demand" checked/>需要</label>
                <label class="tool-label"><input type="checkbox" id="chk-signals" checked/>信号</label>
                <label class="tool-label"><input type="checkbox" id="chk-guides" checked/>接円</label>
                <label class="tool-label"><input type="checkbox" id="chk-blocks" checked/>閉塞</label>
                <select id="sel-label-mode" aria-label="文字情報表示">
                  <option value="all" selected>文字: 通常</option>
                  <option value="selected">文字: 選択時のみ</option>
                  <option value="none">文字: 非表示</option>
                </select>
                <button type="button" id="btn-zoom-in" aria-label="拡大">＋</button>
                <button type="button" id="btn-zoom-out" aria-label="縮小">－</button>
                <button type="button" id="btn-zoom-reset">全体</button>
              </div>
            </div>
            <div class="canvas-wrap">
              <canvas id="track-canvas" tabindex="0" aria-label="路線マップキャンバス。右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動、+/-で拡大縮小、0で全体表示、Escで敷設中断"></canvas>
              <div id="canvas-hint" class="canvas-hint">選択モード: 駅・車庫・信号クリック編集 / 右ドラッグ・中ドラッグ・Shift+ドラッグ・矢印/WASDキーで移動（25.2km × 15.75km）</div>
            </div>
          </section>

          <div id="pane-resizer" class="pane-resizer" role="separator" aria-orientation="horizontal" aria-label="マップと下部パネルの高さ調整" tabindex="0"></div>

          <section id="bottom-pane" class="pane bottom-pane" aria-label="ダイヤ・時刻表・運行整理台帳">
            <div class="pane-header">
              <div class="bottom-tabs" role="tablist">
                <button type="button" role="tab" data-bottom-tab="diagram" class="active">スジ図</button>
                <button type="button" role="tab" data-bottom-tab="timetable">時刻表・運用</button>
                <button type="button" role="tab" data-bottom-tab="dispatch">運行整理</button>
                <button type="button" role="tab" data-bottom-tab="track">配線・設備</button>
              </div>
              <div class="btn-row">
                <select id="sel-incident-type" aria-label="トラブル種別">
                  <option value="RANDOM">ランダム支障</option>
                  <option value="PASSENGER_SURGE">旅客集中</option>
                  <option value="VEHICLE_FAULT">車両故障</option>
                  <option value="EMERGENCY_STOP">非常停止ボタン</option>
                  <option value="SIGNAL_POINT_FAULT">信号・ポイント故障</option>
                  <option value="LINE_SUSPENSION">線区不通（強風規制）</option>
                </select>
                <button type="button" id="btn-trigger-incident" class="danger">トラブル発生</button>
                <button type="button" id="btn-expand-bottom">拡大</button>
                <button type="button" id="btn-toggle-bottom">折りたたむ</button>
              </div>
            </div>
            <div id="bottom-body" class="pane-body"></div>
          </section>
        </main>

        <input id="tnet-file-input" type="file" accept=".tnet,.json,application/json,application/octet-stream" class="sr-only" />
        <footer class="footer-note">
          スジミア（Sujimia）— 広域連続需要（25.2×15.75km）・物理配線・自由信号・経路指定シミュレーター
        </footer>
      </div>
    `;

    // 工具バーイベント
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.tool = btn.dataset.tool as CanvasTool;
        this.syncToolStrip();
      });
    });

    const bindStepper = (
      decSel: string,
      inpSel: string,
      incSel: string,
      min: number,
      max: number,
      onChange: (val: number) => void,
    ) => {
      const inp = this.root.querySelector(inpSel) as HTMLInputElement;
      const clamp = (v: number) => Math.max(min, Math.min(max, Math.round(v)));
      this.root.querySelector(decSel)?.addEventListener("click", () => {
        const next = clamp(Number(inp.value) - 1);
        inp.value = String(next);
        onChange(next);
      });
      this.root.querySelector(incSel)?.addEventListener("click", () => {
        const next = clamp(Number(inp.value) + 1);
        inp.value = String(next);
        onChange(next);
      });
      inp.addEventListener("change", () => {
        const next = clamp(Number(inp.value) || min);
        inp.value = String(next);
        onChange(next);
      });
    };

    bindStepper("#btn-tr-dec", "#inp-build-tracks", "#btn-tr-inc", 1, 12, (v) => {
      this.buildTrackCount = v;
      this.canvasRenderer?.updateOptions({ buildTrackCount: v });
    });
    bindStepper("#btn-st-dec", "#inp-build-station-tracks", "#btn-st-inc", 1, 12, (v) => {
      this.buildStationTrackCount = v;
      this.canvasRenderer?.updateOptions({ buildStationTrackCount: v });
    });
    bindStepper("#btn-dp-dec", "#inp-build-depot-cap", "#btn-dp-inc", 1, 16, (v) => {
      this.buildDepotCapacity = v;
      this.canvasRenderer?.updateOptions({ buildDepotCapacity: v });
    });

    this.root.querySelector("#sel-station-arr")?.addEventListener("change", (e) => {
      this.buildStationArrangement = (e.target as HTMLSelectElement).value as "island" | "side" | "none";
      this.canvasRenderer?.updateOptions({ buildStationArrangement: this.buildStationArrangement });
    });
    this.root.querySelector("#sel-signal-dir")?.addEventListener("change", (e) => {
      this.buildSignalDirection = (e.target as HTMLSelectElement).value as "forward" | "backward" | "both";
      this.canvasRenderer?.updateOptions({ buildSignalDirection: this.buildSignalDirection });
    });
    this.root.querySelector("#sel-signal-preset")?.addEventListener("change", (e) => {
      this.buildSignalPreset = (e.target as HTMLSelectElement).value as SignalAspectPreset;
    });

    this.root.querySelector("#chk-demand")?.addEventListener("change", (e) => {
      this.showDemand = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showDemand: this.showDemand });
      this.renderCanvas();
    });
    this.root.querySelector("#chk-signals")?.addEventListener("change", (e) => {
      this.showSignals = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showSignals: this.showSignals });
      this.renderCanvas();
    });
    this.root.querySelector("#chk-guides")?.addEventListener("change", (e) => {
      this.showCurvatureGuides = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showCurvatureGuides: this.showCurvatureGuides });
      this.renderCanvas();
    });
    this.root.querySelector("#chk-blocks")?.addEventListener("change", (e) => {
      this.showBlockMarkers = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showBlockMarkers: this.showBlockMarkers });
      this.renderCanvas();
    });
    this.root.querySelector("#sel-select-filter")?.addEventListener("change", (e) => {
      this.selectFilter = (e.target as HTMLSelectElement).value as SelectTargetFilter;
      this.tool = "select";
      this.canvasRenderer?.updateOptions({ selectFilter: this.selectFilter, tool: "select" });
      this.syncToolStrip();
    });
    this.root.querySelector("#sel-label-mode")?.addEventListener("change", (e) => {
      this.labelMode = (e.target as HTMLSelectElement).value as MapLabelMode;
      this.canvasRenderer?.updateOptions({ labelMode: this.labelMode });
      this.renderCanvas();
    });
    this.root.querySelector("#btn-zoom-in")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(1.22));
    this.root.querySelector("#btn-zoom-out")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(0.82));
    this.root.querySelector("#btn-zoom-reset")?.addEventListener("click", () => this.canvasRenderer?.resetView());

    // 下部ペインの水平ドラッグリサイザー（マップ側へ広げられる）
    const applyBottomPct = (pct: number) => {
      this.bottomPanePct = Math.max(16, Math.min(84, Math.round(pct)));
      const bp = this.root.querySelector("#bottom-pane") as HTMLElement | null;
      const mp = this.root.querySelector("#map-pane") as HTMLElement | null;
      if (bp && mp && !this.bottomCollapsed) {
        bp.style.flexBasis = `${this.bottomPanePct}%`;
        mp.style.flexBasis = `${100 - this.bottomPanePct}%`;
      }
      const expandBtn = this.root.querySelector("#btn-expand-bottom") as HTMLButtonElement | null;
      if (expandBtn) expandBtn.textContent = this.bottomPanePct >= 60 ? "標準" : "拡大";
      this.renderCanvas();
    };
    const resizer = this.root.querySelector("#pane-resizer") as HTMLElement | null;
    if (resizer) {
      let resizing = false;
      resizer.addEventListener("pointerdown", (e) => {
        resizing = true;
        resizer.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      resizer.addEventListener("pointermove", (e) => {
        if (!resizing) return;
        const ws = this.root.querySelector(".workspace") as HTMLElement | null;
        if (!ws) return;
        const rect = ws.getBoundingClientRect();
        if (rect.height <= 0) return;
        const bottomPx = rect.bottom - e.clientY;
        this.bottomCollapsed = false;
        this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
        applyBottomPct((bottomPx / rect.height) * 100);
      });
      const stopResize = () => {
        resizing = false;
      };
      resizer.addEventListener("pointerup", stopResize);
      resizer.addEventListener("pointercancel", stopResize);
    }

    this.root.querySelector("#btn-expand-bottom")?.addEventListener("click", () => {
      this.bottomCollapsed = false;
      this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
      const toggleBtn = this.root.querySelector("#btn-toggle-bottom") as HTMLButtonElement | null;
      if (toggleBtn) toggleBtn.textContent = "折りたたむ";
      applyBottomPct(this.bottomPanePct >= 60 ? 38 : 74);
    });

    // 下部タブ
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.bottomTab = btn.dataset.bottomTab as BottomTab;
        this.bottomCollapsed = false;
        this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
        this.syncBottomTabs();
        this.renderBottomPane();
      });
    });

    this.root.querySelector("#btn-toggle-bottom")?.addEventListener("click", (e) => {
      this.bottomCollapsed = !this.bottomCollapsed;
      const bp = this.root.querySelector("#bottom-pane") as HTMLElement | null;
      const mp = this.root.querySelector("#map-pane") as HTMLElement | null;
      bp?.classList.toggle("collapsed", this.bottomCollapsed);
      if (bp && mp) {
        if (this.bottomCollapsed) {
          bp.style.flexBasis = "";
          mp.style.flexBasis = "100%";
        } else {
          bp.style.flexBasis = `${this.bottomPanePct}%`;
          mp.style.flexBasis = `${100 - this.bottomPanePct}%`;
        }
      }
      (e.target as HTMLButtonElement).textContent = this.bottomCollapsed ? "展開" : "折りたたむ";
      this.renderCanvas();
    });

    // モバイルタブ
    this.root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.mobileTab = btn.dataset.mobileTab as MobileTab;
        this.syncMobilePaneVisibility();
      });
    });

    // トラブル発生
    this.root.querySelector("#sel-incident-type")?.addEventListener("change", (e) => {
      this.selectedIncidentChoice = (e.target as HTMLSelectElement).value as "RANDOM" | IncidentType;
    });
    this.root.querySelector("#btn-trigger-incident")?.addEventListener("click", () => {
      if (!this.simState) return;
      const forced = this.selectedIncidentChoice === "RANDOM" ? undefined : this.selectedIncidentChoice;
      this.simState = triggerRandomIncident(this.simState, this.trackGraph, forced);
      const last = this.simState.incidents[this.simState.incidents.length - 1];
      this.bottomTab = "dispatch";
      this.bottomCollapsed = false;
      this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
      this.syncBottomTabs();
      if (window.innerWidth < 960) {
        this.mobileTab = "dispatch";
        this.syncMobilePaneVisibility();
      }
      this.setBanner(`支障発生: ${last.title} — ${last.description}`, "danger");
      this.renderAll();
    });

    // .tnet インポート
    const fileInput = this.root.querySelector("#tnet-file-input") as HTMLInputElement;
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = await parseTnet(buf);
      if (!parsed.ok) {
        this.setBanner(`インポート失敗（既存路線は保持）: ${parsed.error}`, "danger");
        return;
      }
      this.applyLoadedDocument(parsed.document);
      this.setBanner(`.tnet 読込完了（形式: ${parsed.formatDetected} / ${parsed.document.name}）。`, "ok");
    });

    window.addEventListener("keydown", (e) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === " ") {
        e.preventDefault();
        this.togglePlay();
      } else if (e.key === "Escape") {
        this.tool = "select";
        this.syncToolStrip();
        this.canvasRenderer?.cancelBuildChain();
      } else if (e.key === "w" || e.key === "W") {
        this.canvasRenderer?.panBy(0, 70);
      } else if (e.key === "s" || e.key === "S") {
        this.canvasRenderer?.panBy(0, -70);
      } else if (e.key === "a" || e.key === "A") {
        this.canvasRenderer?.panBy(70, 0);
      } else if (e.key === "d" || e.key === "D") {
        this.canvasRenderer?.panBy(-70, 0);
      }
    });

    window.addEventListener("resize", () => this.renderCanvas());
  }

  private syncToolStrip() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === this.tool);
    });
    this.canvasRenderer?.updateOptions({
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelMode: this.labelMode,
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
    });
    const hint = this.root.querySelector("#canvas-hint");
    if (hint) {
      const panNote = "右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動";
      const hints: Record<CanvasTool, string> = {
        select: `選択モード: 対象フィルタで絞り込み可能 / ${panNote}`,
        "build-track": `線路敷設（1〜12本）: 接続で自動渡り線 / 短い右クリック・Escで中断 / ${panNote}`,
        "place-station": `駅設置: 任意位置をクリックして実番線・ホーム生成 / ${panNote}`,
        "place-depot": `車庫設置: 任意位置をクリックして梯子分岐・留置線生成 / ${panNote}`,
        "place-signal": `信号設置: 線路エッジ上をクリック（双方向は両半円表示） / ${panNote}`,
        "pick-waypoint": `経由地選択: 駅・信号・線路をクリック / Escで終了 / ${panNote}`,
        delete: `削除: 対象をクリック / ${panNote}`,
      };
      hint.textContent = hints[this.tool];
    }
  }

  private syncBottomTabs() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.bottomTab === this.bottomTab);
    });
  }

  private syncMobilePaneVisibility() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.mobileTab === this.mobileTab);
    });
    const mapPane = this.root.querySelector("#map-pane")!;
    const bottomPane = this.root.querySelector("#bottom-pane")!;
    mapPane.classList.toggle("mobile-visible", this.mobileTab === "map");
    bottomPane.classList.toggle("mobile-visible", this.mobileTab !== "map");
    if (this.mobileTab !== "map") {
      this.bottomTab = this.mobileTab;
      this.bottomCollapsed = false;
      bottomPane.classList.remove("collapsed");
      this.syncBottomTabs();
      this.renderBottomPane();
    } else {
      this.renderCanvas();
    }
  }

  private initCanvas() {
    const canvas = this.root.querySelector("#track-canvas") as HTMLCanvasElement;
    this.canvasRenderer = new MapCanvasRenderer(canvas, {
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelMode: this.labelMode,
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      showSignals: this.showSignals,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedSignalId: this.selectedSignalId,
      selectedTrainId: this.selectedTrainId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: [],
      highlightedWaypoints: [],
      onSelectEdge: (edgeId) => {
        this.selectedEdgeId = edgeId;
        this.renderCanvas();
        if (this.bottomTab === "track") this.renderTrackEditorPane();
      },
      onSelectNode: (nodeId) => {
        this.selectedNodeId = nodeId;
        const n = this.trackGraph.nodes.find((nd) => nd.id === nodeId);
        if (n?.stationGroupId) this.selectedStationGroupId = n.stationGroupId;
        else if (n?.depotGroupId) this.selectedStationGroupId = n.depotGroupId;
        else if (n && (n.kind === "station" || n.kind === "depot")) this.selectedStationGroupId = n.id;
        this.renderCanvas();
        if (this.bottomTab === "track") this.renderTrackEditorPane();
      },
      onSelectSignal: (signalId) => {
        this.selectedSignalId = signalId;
        this.bottomTab = "track";
        this.bottomCollapsed = false;
        this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
        this.syncBottomTabs();
        this.renderCanvas();
        this.renderTrackEditorPane();
      },
      onSelectTrain: (trainId) => {
        this.selectedTrainId = trainId;
        this.invalidateAnalysisCache();
        this.renderCanvas();
        this.renderBottomPane();
      },
      onMoveControlPoint: (edgeId, which, worldPos) => {
        this.updateEdgeControlPoint(edgeId, which, worldPos);
      },
      onMoveNode: (nodeId, worldPos) => {
        this.moveNodeAndEndpoints(nodeId, worldPos);
      },
      onBuildTrackSegment: (ev) => this.handleBuildTrackSegment(ev),
      onPlaceStation: (pt, snap) => this.handlePlaceStation(pt, snap),
      onPlaceDepot: (pt, snap) => this.handlePlaceDepot(pt, snap),
      onPlaceSignal: (edgeId, t, dir) => this.handlePlaceSignal(edgeId, t, dir),
      onPickWaypoint: (wp) => this.handlePickWaypoint(wp),
      onDeleteTarget: (kind, id) => this.handleDeleteTarget(kind, id),
    });
  }

  private handleBuildTrackSegment(ev: BuildTrackEvent) {
    let graph = this.trackGraph;
    let startNodeId: string | undefined;
    const startIsExisting = Boolean(ev.startSnap);
    const endIsExisting = Boolean(ev.endSnap);

    if (ev.startSnap?.kind === "node" && ev.startSnap.nodeId) {
      startNodeId = ev.startSnap.nodeId;
    } else if (ev.startSnap?.kind === "edge" && ev.startSnap.edgeId && ev.startSnap.t !== undefined) {
      const jId = `n-jct-${this.seqCounter++}`;
      graph = splitEdgeAtPoint(graph, ev.startSnap.edgeId, ev.startSnap.t, {
        id: jId,
        name: `分岐${this.seqCounter}`,
        kind: "junction",
        position: ev.startPoint,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: Number((ev.startPoint.x / 1000).toFixed(2)),
      });
      startNodeId = jId;
    }

    let endNodeId: string | undefined;
    if (ev.endSnap?.kind === "node" && ev.endSnap.nodeId) {
      endNodeId = ev.endSnap.nodeId;
    } else if (ev.endSnap?.kind === "edge" && ev.endSnap.edgeId && ev.endSnap.t !== undefined) {
      const jId = `n-jct-${this.seqCounter++}`;
      graph = splitEdgeAtPoint(graph, ev.endSnap.edgeId, ev.endSnap.t, {
        id: jId,
        name: `合流${this.seqCounter}`,
        kind: "junction",
        position: ev.endPoint,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: Number((ev.endPoint.x / 1000).toFixed(2)),
      });
      endNodeId = jId;
    }

    if (startNodeId && endNodeId && startNodeId === endNodeId) return null;

    const bundle = buildParallelTrackBundle(graph, {
      idPrefix: `e-${Date.now().toString(36)}-${this.seqCounter++}`,
      startPoint: ev.startPoint,
      startTangent: ev.startTangent,
      endPoint: ev.endPoint,
      endTangent: ev.endTangent,
      count: ev.tracks,
      startNodeId,
      endNodeId,
      startIsExistingTrack: startIsExisting,
      endIsExistingTrack: endIsExisting,
    });

    this.trackGraph = bundle.graph;
    this.selectedEdgeId = bundle.createdEdgeIds[0] ?? null;
    this.invalidateAnalysisCache();
    this.saveLocalDraft();
    this.renderAll();

    const rTxt =
      Number.isFinite(bundle.minRadiusM) && bundle.minRadiusM < 20000
        ? `R=${Math.round(bundle.minRadiusM)}m`
        : "直線";
    if (bundle.isAutoCrossover) {
      this.setBanner(
        `隣接線路を接続し、渡り線（#${bundle.estimatedTurnout} 推定 / ${rTxt}）を自動形成しました。`,
        bundle.minRadiusM < 160 ? "warn" : "ok",
      );
    } else {
      this.setBanner(
        `${trackCountLabel(ev.tracks)}（物理${ev.tracks}本）を敷設しました（最小${rTxt}）。`,
        bundle.minRadiusM < 160 ? "warn" : "ok",
      );
    }

    return {
      lastNodeId: bundle.lastNodeIds[0] ?? "",
      endPoint: ev.endPoint,
      endTangent: bundle.endTangent,
    };
  }

  private handlePlaceStation(point: Point2D, snap: SnapTarget | null) {
    const existingGroups = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "station").length;
    const id = `st-${Date.now().toString(36)}-${this.seqCounter++}`;
    const name = `新駅${existingGroups + 1}`;
    let angle = 0;
    let graph = this.trackGraph;

    if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
      angle = Math.atan2(snap.tangent.y, snap.tangent.x);
      if (angle > Math.PI / 2) angle -= Math.PI;
      if (angle < -Math.PI / 2) angle += Math.PI;
    }

    const built = buildStationTopology(graph, {
      id,
      name,
      position: point,
      orientationRad: angle,
      trackCount: this.buildStationTrackCount,
      arrangement: this.buildStationArrangement,
    });
    graph = built.graph;

    // 既存エッジ上にスナップした場合、分割して西/東スロートを実接続
    if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
      const targetEdge = this.trackGraph.edges.find((e) => e.id === snap.edgeId);
      if (targetEdge) {
        const fromId = targetEdge.fromNodeId;
        const toId = targetEdge.toNodeId;
        const fromNode = graph.nodes.find((n) => n.id === fromId);
        const toNode = graph.nodes.find((n) => n.id === toId);
        if (fromNode && toNode) {
          graph = { ...graph, edges: graph.edges.filter((e) => e.id !== targetEdge.id) };
          for (let i = 0; i < built.westNodes.length; i++) {
            const wNode = built.westNodes[i];
            const eNode = built.eastNodes[i];
            graph = {
              ...graph,
              edges: [
                ...graph.edges,
                makeScurveEdge(`${id}-lw-${i + 1}`, fromId, wNode.id, fromNode.position, wNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
                makeScurveEdge(`${id}-le-${i + 1}`, eNode.id, toId, eNode.position, toNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
              ],
            };
          }
        }
      }
    }

    this.trackGraph = graph;
    this.selectedStationGroupId = id;
    this.selectedNodeId = built.centerNodes[0]?.id ?? null;
    this.resetSimulation();
    this.setBanner(`駅「${name}（${this.buildStationTrackCount}線・実番線配線）」を設置しました。`, "ok");
  }

  private handlePlaceDepot(point: Point2D, snap: SnapTarget | null) {
    const existingCount = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "depot").length;
    const id = `depot-${Date.now().toString(36)}-${this.seqCounter++}`;
    const name = `車庫${existingCount + 1}`;
    const built = buildDepotTopology(this.trackGraph, {
      id,
      name,
      entryPosition: point,
      orientationRad: 0,
      stablingCapacity: this.buildDepotCapacity,
    });
    let graph = built.graph;

    if (snap?.kind === "node" && snap.nodeId) {
      const target = graph.nodes.find((n) => n.id === snap.nodeId);
      if (target) {
        graph = {
          ...graph,
          edges: [
            ...graph.edges,
            makeScurveEdge(`${id}-lead`, target.id, built.entryNode.id, target.position, built.entryNode.position, 0, "depot_lead", 10, 45),
          ],
        };
      }
    }

    this.trackGraph = graph;
    this.selectedStationGroupId = id;
    this.selectedNodeId = built.stablingNodes[0]?.id ?? null;
    this.resetSimulation();
    this.setBanner(`車庫「${name}（実留置${this.buildDepotCapacity}線・梯子分岐）」を設置しました。`, "ok");
  }

  private handlePlaceSignal(edgeId: string, t: number, dir: "forward" | "backward" | "both") {
    const signals = [...(this.trackGraph.signals ?? [])];
    const preset = this.buildSignalPreset;
    const added: TrackSignal[] = [];

    if (dir === "forward" || dir === "both") {
      const s: TrackSignal = {
        id: `sig-${Date.now().toString(36)}-${this.seqCounter++}`,
        name: `S${signals.length + added.length + 1}`,
        edgeId,
        t: Number(t.toFixed(2)),
        direction: "forward",
        aspectConfig: createSignalAspectConfig(preset),
        kind: "block",
      };
      added.push(s);
    }
    if (dir === "backward" || dir === "both") {
      const s: TrackSignal = {
        id: `sig-${Date.now().toString(36)}-${this.seqCounter++}`,
        name: `S${signals.length + added.length + 1}`,
        edgeId,
        t: Number(t.toFixed(2)),
        direction: "backward",
        aspectConfig: createSignalAspectConfig(preset),
        kind: "block",
      };
      added.push(s);
    }

    this.trackGraph = {
      ...this.trackGraph,
      signals: [...signals, ...added],
    };
    this.selectedSignalId = added[0]?.id ?? null;
    this.resetSimulation();
    this.bottomTab = "track";
    this.syncBottomTabs();
    this.renderTrackEditorPane();
    this.setBanner(
      `信号機「${added.map((a) => a.name).join("・")}」を設置しました（${preset}）。配線・設備タブで現示・制限速度を自由に変更できます。`,
      "ok",
    );
  }

  private handlePickWaypoint(wpRaw: Omit<RouteWaypoint, "id">) {
    const tr = this.timetable.trains.find((t) => t.id === this.selectedTrainId);
    if (!tr) {
      this.setBanner("経由地を追加する対象列車を「時刻表・運用」タブで選択してください。", "warn");
      return;
    }
    const wp: RouteWaypoint = { ...wpRaw, id: `wp-${Date.now().toString(36)}-${this.seqCounter++}` };
    const nextWps = [...(tr.waypoints ?? []), wp];
    this.timetable = updateTrainWaypoints(this.timetable, tr.id, nextWps);
    this.resetSimulation();
    this.setBanner(`列車 ${tr.number} の経由地に「${wp.label}」を追加しました。`, "ok");
  }

  private handleDeleteTarget(kind: "edge" | "node" | "signal", id: string) {
    if (kind === "signal") {
      this.trackGraph = {
        ...this.trackGraph,
        signals: (this.trackGraph.signals ?? []).filter((s) => s.id !== id),
      };
      if (this.selectedSignalId === id) this.selectedSignalId = this.trackGraph.signals?.[0]?.id ?? null;
    } else if (kind === "edge") {
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.filter((e) => e.id !== id),
        signals: (this.trackGraph.signals ?? []).filter((s) => s.edgeId !== id),
        crossovers: this.trackGraph.crossovers.filter((x) => x.edgeId !== id),
      };
      if (this.selectedEdgeId === id) this.selectedEdgeId = this.trackGraph.edges[0]?.id ?? null;
    } else {
      this.trackGraph = {
        ...this.trackGraph,
        nodes: this.trackGraph.nodes.filter((n) => n.id !== id),
        edges: this.trackGraph.edges.filter((e) => e.fromNodeId !== id && e.toNodeId !== id),
        crossovers: this.trackGraph.crossovers.filter((x) => x.nodeId !== id),
      };
      if (this.selectedNodeId === id) this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
    }
    this.resetSimulation();
  }

  private updateEdgeControlPoint(edgeId: string, which: "p1" | "p2", worldPos: Point2D) {
    this.trackGraph = {
      ...this.trackGraph,
      edges: this.trackGraph.edges.map((e) =>
        e.id === edgeId ? refreshEdgeGeometry({ ...e, [which]: worldPos }) : e,
      ),
    };
    this.invalidateAnalysisCache();
    this.saveLocalDraft();
    this.renderCanvas();
    if (this.bottomTab === "track") this.renderTrackEditorPane();
  }

  private moveNodeAndEndpoints(nodeId: string, worldPos: Point2D) {
    const oldNode = this.trackGraph.nodes.find((n) => n.id === nodeId);
    if (!oldNode) return;
    const dx = worldPos.x - oldNode.position.x;
    const dy = worldPos.y - oldNode.position.y;

    let graph: TrackGraph = {
      ...this.trackGraph,
      nodes: this.trackGraph.nodes.map((n) => (n.id === nodeId ? { ...n, position: worldPos } : n)),
      edges: this.trackGraph.edges.map((e) => {
        let next = e;
        if (e.fromNodeId === nodeId) {
          next = { ...next, p0: worldPos, p1: { x: e.p1.x + dx, y: e.p1.y + dy } };
        }
        if (e.toNodeId === nodeId) {
          next = { ...next, p3: worldPos, p2: { x: e.p2.x + dx, y: e.p2.y + dy } };
        }
        return next === e ? e : refreshEdgeGeometry(next);
      }),
    };
    graph = {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === nodeId ? { ...n, orientationRad: computeNodeOrientation(graph, nodeId) } : n,
      ),
    };
    this.trackGraph = graph;
    this.invalidateAnalysisCache();
    this.saveLocalDraft();
    this.renderCanvas();
  }

  private applyLoadedDocument(doc: TnetDocument) {
    this.stopLoop();
    this.demandMap = doc.demandMap;
    this.trackGraph = doc.trackGraph;
    this.timetable = doc.timetable;
    this.selectDefaults();
    this.invalidateAnalysisCache();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.canvasRenderer?.fitToDemand(this.demandMap);
    this.saveLocalDraft();
    this.renderAll();
  }

  private renderAll() {
    this.renderTopbar();
    this.renderBanners();
    this.renderCanvas();
    this.renderBottomPane();
  }

  private updateTopbarLiveValues() {
    const sim = this.simState;
    if (!sim) return;
    const clockEl = this.root.querySelector("#kpi-clock");
    if (clockEl) clockEl.textContent = formatClock(sim.timeSec);
    const onTimeEl = this.root.querySelector("#kpi-ontime");
    if (onTimeEl) onTimeEl.textContent = `${Math.round(sim.kpi.onTimeRate * 100)}%`;
    const delayEl = this.root.querySelector("#kpi-delay");
    if (delayEl) {
      delayEl.textContent = `${Math.round(sim.kpi.avgDelaySec / 60)}分${Math.round(sim.kpi.avgDelaySec % 60)}秒`;
    }
  }

  private renderTopbar() {
    const el = this.root.querySelector("#topbar")!;
    const evalRes = this.getEval();
    const sim = this.simState;

    const phase1Tag = evalRes.isPhase1Complete
      ? `<span class="status-tag ok" data-testid="phase1-badge">ダイヤ目標達成</span>`
      : `<span class="status-tag warn" data-testid="phase1-badge">ダイヤ編成中</span>`;

    const phase2Tag = sim?.phase2Complete
      ? `<span class="status-tag ok" data-testid="phase2-badge">整理完了</span>`
      : (sim?.kpi.activeIncidentCount ?? 0) > 0
        ? `<span class="status-tag danger" data-testid="phase2-badge">支障${sim?.kpi.activeIncidentCount}</span>`
        : "";

    el.innerHTML = `
      <div class="topbar-left">
        <h1 class="brand-title">スジミア</h1>
        <span class="brand-sub">Sujimia</span>
        <span class="sep"></span>
        <span class="stat-inline">時刻 <strong id="kpi-clock">${formatClock(sim?.timeSec ?? this.timetable.startSec)}</strong></span>
        <span class="stat-inline">輸送 <strong>${Math.round(evalRes.transportAchievementRate * 100)}%</strong></span>
        <span class="stat-inline">時間 <strong>${Math.round(evalRes.travelTimeAchievementRate * 100)}%</strong></span>
        <span class="stat-inline">定時 <strong id="kpi-ontime">${Math.round((sim?.kpi.onTimeRate ?? 1) * 100)}%</strong></span>
        <span class="stat-inline">平均遅延 <strong id="kpi-delay">${Math.round((sim?.kpi.avgDelaySec ?? 0) / 60)}分${Math.round((sim?.kpi.avgDelaySec ?? 0) % 60)}秒</strong></span>
        ${phase1Tag}
        ${phase2Tag}
      </div>

      <div class="topbar-right">
        <button type="button" id="btn-new-map" title="新しい広域連続需要マップ（25.2×15.75km）を生成">新規マップ</button>
        <button type="button" id="btn-play" class="${this.playing ? "active" : "primary"}">${this.playing ? "一時停止" : "運行再生"}</button>
        <select id="sel-speed" aria-label="再生倍率">
          ${[1, 5, 15, 60].map((v) => `<option value="${v}" ${this.speedMultiplier === v ? "selected" : ""}>${v}x</option>`).join("")}
        </select>
        <button type="button" id="btn-reset-sim">初期化</button>
        <button type="button" id="btn-fps">${this.fpsCap}fps</button>
        <span class="sep"></span>
        <button type="button" id="btn-export-tnet">.tnet出力</button>
        <button type="button" id="btn-import-tnet">.tnet読込</button>
        <button type="button" id="btn-cloud">クラウド</button>
        <button type="button" id="btn-auth">${this.currentUser ? escapeHtml(this.currentUser.displayName) : "ログイン"}</button>
      </div>
    `;

    el.querySelector("#btn-new-map")?.addEventListener("click", () => {
      const seed = Math.floor(Date.now() % 100000000);
      this.demandMap = generateProceduralDemandMap(seed);
      this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.selectDefaults();
      this.canvasRenderer?.fitToDemand(this.demandMap);
      this.resetSimulation();
      this.setBanner(`新規連続需要マップ（シード ${seed} / 25.2×15.75km）を生成しました。`, "info");
    });

    el.querySelector("#btn-play")?.addEventListener("click", () => this.togglePlay());
    el.querySelector("#sel-speed")?.addEventListener("change", (e) => {
      this.speedMultiplier = Number((e.target as HTMLSelectElement).value);
    });
    el.querySelector("#btn-reset-sim")?.addEventListener("click", () => {
      this.resetSimulation();
      this.setBanner("シミュレーションを始発時刻に戻しました。", "info");
    });
    el.querySelector("#btn-fps")?.addEventListener("click", () => {
      this.fpsCap = this.fpsCap === 60 ? 30 : 60;
      this.renderTopbar();
    });
    el.querySelector("#btn-export-tnet")?.addEventListener("click", async () => {
      const doc = this.buildTnetDocument(this.demandMap.name);
      const bin = await serializeTnetBinary(doc);
      const blob = new Blob([bin as BlobPart], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${this.demandMap.id}.tnet`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      this.setBanner(`.tnet ファイル（${Math.round((bin.byteLength / 1024) * 10) / 10} KB, gzip圧縮）を出力しました。`, "ok");
    });
    el.querySelector("#btn-import-tnet")?.addEventListener("click", () => {
      (this.root.querySelector("#tnet-file-input") as HTMLInputElement).click();
    });
    el.querySelector("#btn-cloud")?.addEventListener("click", () => {
      void openCloudModal({
        buildCurrentDocument: (name) => this.buildTnetDocument(name),
        onLoadDocument: (doc) => {
          this.applyLoadedDocument(doc);
          this.setBanner(`クラウド保存路線「${doc.name}」を読み込みました。`, "ok");
        },
        onNeedAuth: () => {
          this.setBanner("クラウド保存にはログインが必要です。", "warn");
          openAuthModal(this.currentUser, this.currentCreds, {
            onAuthChange: (u, c) => {
              this.currentUser = u;
              this.currentCreds = c;
              this.renderTopbar();
            },
            onClose: () => {},
          });
        },
        onClose: () => {},
      });
    });
    el.querySelector("#btn-auth")?.addEventListener("click", () => {
      openAuthModal(this.currentUser, this.currentCreds, {
        onAuthChange: (u, c) => {
          this.currentUser = u;
          this.currentCreds = c;
          this.renderTopbar();
        },
        onClose: () => {},
      });
    });
  }

  private renderBanners() {
    const el = this.root.querySelector("#banner-area")!;
    const evalRes = this.getEval();
    const items: string[] = [];

    if (this.bannerMsg) {
      items.push(
        `<div class="notice-bar ${this.bannerKind === "info" ? "" : this.bannerKind}" role="alert" data-testid="status-banner">
          <span>${escapeHtml(this.bannerMsg)}</span>
          <button type="button" id="btn-dismiss-banner" style="min-height:22px;padding:1px 6px">閉じる</button>
        </div>`,
      );
    }

    if (this.simState?.phase2Complete) {
      const reasonText =
        this.simState.phase2Reason === "all_returned"
          ? "全列車終了・車庫帰着"
          : "定時運行率85%以上・平均遅延90秒以内維持";
      items.push(
        `<div class="notice-bar ok" data-testid="phase2-complete-banner">
          <span>運行整理フェーズ完了（${reasonText}）</span>
        </div>`,
      );
    } else if (evalRes.isPhase1Complete) {
      items.push(
        `<div class="notice-bar ok" data-testid="phase1-complete-banner">
          <span>ダイヤ目標達成（輸送 ${Math.round(evalRes.transportAchievementRate * 100)}% / 時間 ${Math.round(evalRes.travelTimeAchievementRate * 100)}% / 致命競合 0件）</span>
        </div>`,
      );
    }

    el.innerHTML = items.join("");
    el.querySelector("#btn-dismiss-banner")?.addEventListener("click", () => {
      this.bannerMsg = "";
      this.renderBanners();
    });
  }

  private renderCanvas() {
    const hl = this.cachedHighlight;
    this.canvasRenderer?.updateOptions({
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelMode: this.labelMode,
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      showSignals: this.showSignals,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedSignalId: this.selectedSignalId,
      selectedTrainId: this.selectedTrainId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: hl.edgeIds,
      highlightedWaypoints: hl.waypoints,
    });
    this.canvasRenderer?.render(this.demandMap, this.trackGraph, this.simState);
  }

  private renderBottomPane() {
    if (this.bottomTab === "diagram") {
      this.renderDiagramPane();
    } else if (this.bottomTab === "timetable") {
      this.renderTimetablePane();
    } else if (this.bottomTab === "dispatch") {
      this.renderDispatchPane();
    } else {
      this.renderTrackEditorPane();
    }
  }

  private renderDiagramPane() {
    const el = this.root.querySelector("#bottom-body")!;
    const evalRes = this.getEval();
    const plan = extractDiagramLines(this.trackGraph);
    const validModes = new Set(["all", "mainline", ...plan.branches.map((b) => b.id)]);
    if (!validModes.has(this.diagramLineMode)) {
      this.diagramLineMode = "all";
    }

    const modeButtons = [
      { id: "all", label: "全線（分岐対応）" },
      { id: "mainline", label: plan.mainline.name },
      ...plan.branches.map((b) => ({ id: b.id, label: b.name })),
    ]
      .map(
        (m) =>
          `<button type="button" data-diagram-line="${escapeHtml(m.id)}" class="${this.diagramLineMode === m.id ? "active" : ""}">${escapeHtml(m.label)}</button>`,
      )
      .join("");

    el.innerHTML = `
      <div class="diagram-toolbar">
        <div class="btn-row">
          <span style="font-size:0.72rem;color:var(--ink-muted)">表示系統:</span>
          ${modeButtons}
        </div>
        <span style="font-size:0.7rem;color:var(--ink-muted)">※全線表示では分岐駅を重複配置し、非経由区間はスキップ描画します（OuDia方式）</span>
      </div>
      <div class="diagram-wrap">${renderDiagramSvg({
        graph: this.trackGraph,
        timetable: this.timetable,
        sim: this.simState,
        conflicts: evalRes.conflicts,
        selectedTrainId: this.selectedTrainId,
        lineMode: this.diagramLineMode,
      })}</div>
    `;

    el.querySelectorAll<HTMLButtonElement>("[data-diagram-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.diagramLineMode = btn.dataset.diagramLine ?? "all";
        this.renderDiagramPane();
      });
    });

    el.querySelectorAll<SVGElement>("[data-train-id]").forEach((node) => {
      node.addEventListener("click", () => {
        this.selectedTrainId = node.dataset.trainId ?? null;
        this.invalidateAnalysisCache();
        this.renderCanvas();
        this.renderDiagramPane();
      });
    });
  }

  private renderTimetablePane() {
    const el = this.root.querySelector("#bottom-body")!;
    const subtabHtml = `
      <div class="subtab-bar">
        <button type="button" id="btn-subtab-trains" class="${this.timetableSubTab === "trains" ? "active" : ""}">列車ダイヤ（スジ）</button>
        <button type="button" id="btn-subtab-duties" class="${this.timetableSubTab === "duties" ? "active" : ""}">車両編成・割当</button>
      </div>
    `;

    if (this.timetableSubTab === "duties") {
      this.renderDutiesSubPane(el, subtabHtml);
      return;
    }

    const groups = getStationDisplayGroups(this.trackGraph);
    const depots = groups.filter((g) => g.kind === "depot");

    const selectedTrain =
      this.timetable.trains.find((t) => t.id === this.selectedTrainId) ?? this.timetable.trains[0];
    if (selectedTrain && this.selectedTrainId !== selectedTrain.id) {
      this.selectedTrainId = selectedTrain.id;
    }

    const trainsets = ensureTrainsets(this.trackGraph, this.timetable);
    const assignOptions =
      `<option value="">未割当（スジのみ）</option>` +
      trainsets
        .map(
          (ts) =>
            `<option value="${escapeHtml(ts.id)}">${escapeHtml(ts.dutyNumber)}（${escapeHtml(ts.id)}・${ts.cars}両）</option>`,
        )
        .join("");

    const trainListRows = this.timetable.trains
      .map((tr) => {
        const firstName = this.trackGraph.nodes.find((n) => n.id === tr.stops[0]?.nodeId)?.name ?? "-";
        const lastName =
          this.trackGraph.nodes.find((n) => n.id === tr.stops[tr.stops.length - 1]?.nodeId)?.name ?? "-";
        return `<tr class="${tr.id === selectedTrain?.id ? "row-selected" : ""}" data-pick-train="${escapeHtml(tr.id)}" style="cursor:pointer">
          <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
          <td class="num" style="color:var(--ink-muted)">${escapeHtml(tr.dutyNumber ?? "未割当")}</td>
          <td>${trainClassLabel(tr.trainClass)} ${tr.cars}両</td>
          <td>${escapeHtml(firstName)}→${escapeHtml(lastName)}</td>
          <td class="num">${tr.stops[0] ? formatHm(tr.stops[0].departureSec) : "-"}</td>
        </tr>`;
      })
      .join("");

    const stopRows = selectedTrain
      ? selectedTrain.stops
          .map((s, idx) => {
            const node = this.trackGraph.nodes.find((n) => n.id === s.nodeId);
            const isEnd = idx === selectedTrain.stops.length - 1;
            const isStart = idx === 0;
            return `<tr>
              <td>${escapeHtml(node?.name ?? s.nodeId)}${node?.kind === "depot" ? " [車庫]" : ""}</td>
              <td><input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="arr" value="${formatHmsInput(s.arrivalSec)}" aria-label="${escapeHtml(node?.name ?? "")}着時刻" ${isStart ? "disabled" : ""}/></td>
              <td><input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="dep" value="${formatHmsInput(s.departureSec)}" aria-label="${escapeHtml(node?.name ?? "")}発時刻" ${isEnd ? "disabled" : ""}/></td>
              <td style="text-align:center"><input type="checkbox" data-stop-idx="${idx}" data-field="pass" ${s.pass ? "checked" : ""}/></td>
              <td><input type="number" min="1" max="12" value="${s.platform}" data-stop-idx="${idx}" data-field="platform" style="width:46px;min-height:24px;padding:1px 4px"/></td>
              <td style="text-align:center"><input type="checkbox" data-stop-idx="${idx}" data-field="overtake" ${s.overtakeWait ? "checked" : ""}/></td>
            </tr>`;
          })
          .join("")
      : "";

    const groupOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
      )
      .join("");
    const depotOptions =
      `<option value="">指定なし</option>` +
      depots.map((d) => `<option value="${escapeHtml(d.representativeNodeId)}">${escapeHtml(d.name)}</option>`).join("");

    // 経由地候補オプション
    const wpOptionsHtml = [
      `<optgroup label="駅">${groups.filter((g) => g.kind === "station").map((g) => `<option value="station:${escapeHtml(g.id)}:${escapeHtml(`駅 ${g.name}`)}">${escapeHtml(g.name)}</option>`).join("")}</optgroup>`,
      `<optgroup label="信号">${(this.trackGraph.signals ?? []).map((s) => `<option value="signal:${escapeHtml(s.id)}:${escapeHtml(`信号 ${s.name}`)}">${escapeHtml(s.name)}（${s.direction === "forward" ? "順" : "逆"}）</option>`).join("")}</optgroup>`,
      `<optgroup label="線路区間">${this.trackGraph.edges.filter((e) => e.edgeRole === "mainline" || e.edgeRole === "crossover").slice(0, 40).map((e) => `<option value="edge:${escapeHtml(e.id)}:${escapeHtml(`線路 ${e.id}`)}">${escapeHtml(e.id)}${e.edgeRole === "crossover" ? " [渡り]" : ""}</option>`).join("")}</optgroup>`,
    ].join("");

    const amb =
      selectedTrain && selectedTrain.stops.length >= 2
        ? detectRouteAmbiguity(
            this.trackGraph,
            selectedTrain.stops[0].nodeId,
            selectedTrain.stops[selectedTrain.stops.length - 1].nodeId,
            selectedTrain.waypoints ?? [],
          )
        : null;

    const wpChips = (selectedTrain?.waypoints ?? [])
      .map(
        (w, idx) =>
          `<span class="wp-chip">${idx + 1}. [${waypointKindLabel(w.kind)}] ${escapeHtml(w.label)} <button type="button" data-del-wp="${escapeHtml(w.id)}" aria-label="経由地削除">×</button></span>`,
      )
      .join("");

    el.innerHTML = `
      ${subtabHtml}
      <div class="split-grid">
        <div class="panel-section">
          <h3>列車一覧（${this.timetable.trains.length}本）</h3>
          <div style="max-height:165px;overflow:auto;margin-bottom:6px">
            <table class="ledger-table">
              <thead><tr><th>列番</th><th>運用</th><th>種別</th><th>区間</th><th>始発</th></tr></thead>
              <tbody>${trainListRows || `<tr><td colspan="5">列車なし</td></tr>`}</tbody>
            </table>
          </div>
          <form id="form-add-custom-train">
            <div class="field-grid">
              <div class="field"><label for="ct-class">種別</label>
                <select id="ct-class">
                  <option value="local">普通</option>
                  <option value="rapid">快速</option>
                  <option value="express">特急</option>
                  <option value="deadhead">回送</option>
                </select>
              </div>
              <div class="field"><label for="ct-cars">両数</label>
                <select id="ct-cars">
                  <option value="2">2両</option>
                  <option value="4" selected>4両</option>
                  <option value="6">6両</option>
                  <option value="8">8両</option>
                  <option value="10">10両</option>
                </select>
              </div>
              <div class="field"><label for="ct-start">始発駅・車庫</label><select id="ct-start">${groupOptions}</select></div>
              <div class="field"><label for="ct-end">終着駅・車庫</label><select id="ct-end">${groupOptions}</select></div>
              <div class="field"><label for="ct-dep">始発時刻</label><input id="ct-dep" type="text" value="07:45:00"/></div>
              <div class="field"><label for="ct-set">割当編成（任意）</label><select id="ct-set">${assignOptions}</select></div>
              <div class="field"><label for="ct-odepot">出庫車庫</label><select id="ct-odepot">${depotOptions}</select></div>
              <div class="field"><label for="ct-rdepot">入庫車庫</label><select id="ct-rdepot">${depotOptions}</select></div>
            </div>
            <div class="btn-row">
              <button type="submit" class="primary">列車を追加（途中駅・環状可）</button>
              <button type="button" id="btn-auto-tt-mini">ダイヤ自動生成</button>
            </div>
          </form>
        </div>

        <div class="panel-section">
          <div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
            <h3 style="border:none;margin:0;padding:0">
              ${selectedTrain ? `駅別発着時刻: ${escapeHtml(selectedTrain.number)}（${trainClassLabel(selectedTrain.trainClass)} ${selectedTrain.cars}両 / ${selectedTrain.direction === "outbound" ? "下り奇数" : "上り偶数"}）` : "列車を選択してください"}
            </h3>
            <div class="btn-row">
              <label class="tool-label"><input type="checkbox" id="chk-cascade-time" ${this.cascadeTimeEdit ? "checked" : ""}/>以降の時刻を連動シフト</label>
              ${selectedTrain ? `<button type="button" id="btn-del-train" class="danger">列車削除</button>` : ""}
            </div>
          </div>
          ${
            selectedTrain
              ? `<div class="btn-row" style="margin-bottom:5px">
                   <label class="tool-label">列車番号 <input type="text" id="inp-edit-tr-num" value="${escapeHtml(selectedTrain.number)}" style="width:76px;min-height:24px;padding:1px 4px"/></label>
                   <label class="tool-label">割当編成 <select id="sel-edit-tr-set" style="min-height:24px;padding:1px 4px">${assignOptions}</select></label>
                   <button type="button" id="btn-apply-tr-id" style="min-height:24px;padding:1px 8px">番号・割当更新</button>
                 </div>
                 <div style="max-height:130px;overflow:auto">
                   <table class="ledger-table">
                     <thead><tr><th>駅・車庫</th><th>着時刻</th><th>発時刻</th><th>通過</th><th>番線</th><th>待避</th></tr></thead>
                     <tbody>${stopRows}</tbody>
                   </table>
                 </div>
                 <div style="margin-top:6px;border-top:1px solid var(--border);padding-top:5px">
                   <div class="btn-row" style="justify-content:space-between">
                     <strong style="font-size:0.75rem">運行経路・経由地（支線・環状線用）</strong>
                     <span class="status-tag ${!amb?.primaryPath ? "danger" : amb.ambiguous ? "warn" : "ok"}">${!amb?.primaryPath ? "到達不能" : amb.ambiguous ? "複数経路あり" : "経路一意"}</span>
                   </div>
                   ${amb ? `<div style="font-size:0.72rem;color:var(--ink-muted);margin:2px 0">${escapeHtml(amb.message)}</div>` : ""}
                   <div class="waypoint-strip">${wpChips || `<span style="font-size:0.72rem;color:var(--ink-muted)">経由地未指定（最短・信号許可経路で走行）</span>`}</div>
                   <div class="btn-row">
                     <select id="sel-add-wp" aria-label="経由地候補" style="max-width:210px">${wpOptionsHtml}</select>
                     <button type="button" id="btn-add-wp">経由地を追加</button>
                     <button type="button" id="btn-pick-wp-map">地図から選択</button>
                   </div>
                 </div>`
              : `<div class="info-box">左の列車一覧から編集対象を選択してください。</div>`
          }
        </div>
      </div>
    `;

    el.querySelector("#btn-subtab-trains")?.addEventListener("click", () => {
      this.timetableSubTab = "trains";
      this.renderTimetablePane();
    });
    el.querySelector("#btn-subtab-duties")?.addEventListener("click", () => {
      this.timetableSubTab = "duties";
      this.renderTimetablePane();
    });

    const ctEnd = el.querySelector("#ct-end") as HTMLSelectElement | null;
    if (ctEnd && groups.length >= 2) {
      ctEnd.value = groups[groups.length - 1].representativeNodeId;
    }

    el.querySelectorAll<HTMLElement>("[data-pick-train]").forEach((row) => {
      row.addEventListener("click", () => {
        this.selectedTrainId = row.dataset.pickTrain ?? null;
        this.invalidateAnalysisCache();
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });

    const editSetSel = el.querySelector("#sel-edit-tr-set") as HTMLSelectElement | null;
    if (editSetSel && selectedTrain) {
      editSetSel.value = selectedTrain.trainsetId ?? "";
    }

    el.querySelector("#btn-apply-tr-id")?.addEventListener("click", () => {
      if (!selectedTrain) return;
      const num = (el.querySelector("#inp-edit-tr-num") as HTMLInputElement).value;
      const nextSetId = (el.querySelector("#sel-edit-tr-set") as HTMLSelectElement).value || null;
      let nextTt = updateTrainIdentity(this.timetable, selectedTrain.id, { number: num });
      nextTt = assignTrainToTrainset(this.trackGraph, nextTt, selectedTrain.id, nextSetId);
      this.timetable = nextTt;
      this.resetSimulation();
      this.setBanner(
        `列車 ${num} を更新しました（編成: ${nextSetId ?? "未割当（スジのみ）"}）。`,
        "ok",
      );
    });

    el.querySelector("#chk-cascade-time")?.addEventListener("change", (e) => {
      this.cascadeTimeEdit = (e.target as HTMLInputElement).checked;
    });

    el.querySelector("#btn-auto-tt-mini")?.addEventListener("click", () => {
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner("ダイヤを自動生成しました（支線・途中始発・回送含む）。", "ok");
    });

    el.querySelector("#btn-del-train")?.addEventListener("click", () => {
      if (!selectedTrain) return;
      this.timetable = {
        ...this.timetable,
        trains: this.timetable.trains.filter((t) => t.id !== selectedTrain.id),
      };
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.resetSimulation();
    });

    el.querySelector("#btn-add-wp")?.addEventListener("click", () => {
      if (!selectedTrain) return;
      const raw = (el.querySelector("#sel-add-wp") as HTMLSelectElement).value;
      const [kind, refId, ...lblParts] = raw.split(":");
      if (!kind || !refId) return;
      this.handlePickWaypoint({
        kind: kind as RouteWaypoint["kind"],
        refId,
        label: lblParts.join(":") || refId,
      });
    });

    el.querySelector("#btn-pick-wp-map")?.addEventListener("click", () => {
      this.tool = "pick-waypoint";
      this.syncToolStrip();
      this.setBanner("地図上で駅・信号・線路をクリックして経由地を追加してください（Escで終了）。", "info");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-del-wp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!selectedTrain) return;
        const id = btn.dataset.delWp!;
        const nextWps = (selectedTrain.waypoints ?? []).filter((w) => w.id !== id);
        this.timetable = updateTrainWaypoints(this.timetable, selectedTrain.id, nextWps);
        this.resetSimulation();
      });
    });

    el.querySelector("#form-add-custom-train")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const trainClass = (el.querySelector("#ct-class") as HTMLSelectElement).value as TrainClass;
      const cars = Number((el.querySelector("#ct-cars") as HTMLSelectElement).value);
      const startNodeId = (el.querySelector("#ct-start") as HTMLSelectElement).value;
      const endNodeId = (el.querySelector("#ct-end") as HTMLSelectElement).value;
      const departSec = parseTimeToSec((el.querySelector("#ct-dep") as HTMLInputElement).value, 7 * 3600 + 2700);
      const trainsetId = (el.querySelector("#ct-set") as HTMLSelectElement).value || undefined;
      const originDepotNodeId = (el.querySelector("#ct-odepot") as HTMLSelectElement).value || undefined;
      const returnDepotNodeId = (el.querySelector("#ct-rdepot") as HTMLSelectElement).value || undefined;
      const sNode = this.trackGraph.nodes.find((n) => n.id === startNodeId);
      const eNode = this.trackGraph.nodes.find((n) => n.id === endNodeId);
      const dir: "outbound" | "inbound" = (sNode?.km ?? 0) <= (eNode?.km ?? 0) ? "outbound" : "inbound";
      const num = suggestTrainNumber(
        dir,
        trainClass,
        this.timetable.trains.map((t) => t.number),
      );

      const sched = createCustomTrainSchedule(this.trackGraph, {
        number: num,
        trainClass,
        cars,
        startNodeId,
        endNodeId,
        departSec,
        originDepotNodeId,
        returnDepotNodeId,
        isDeadhead: trainClass === "deadhead",
      });
      if (!sched) {
        this.setBanner("指定した始発・終着駅間が接続されていないか、信号方向により到達不能です（環状線は経由地指定が必要）。", "danger");
        return;
      }
      let nextTt: Timetable = { ...this.timetable, trains: [...this.timetable.trains, sched] };
      if (trainsetId) {
        nextTt = assignTrainToTrainset(this.trackGraph, nextTt, sched.id, trainsetId);
      }
      this.timetable = nextTt;
      this.selectedTrainId = sched.id;
      this.resetSimulation();
      this.setBanner(
        `列車 ${sched.number}（${trainClassLabel(sched.trainClass)}・${trainsetId ? `編成 ${trainsetId} 割当済` : "未割当スジ"}）を追加しました。`,
        "ok",
      );
    });

    if (selectedTrain) {
      el.querySelectorAll<HTMLInputElement>("[data-stop-idx]").forEach((inp) => {
        inp.addEventListener("change", () => {
          const idx = Number(inp.dataset.stopIdx);
          const field = inp.dataset.field!;
          const oldStop = selectedTrain.stops[idx];
          if (!oldStop) return;

          if (field === "platform") {
            const pNum = Math.max(1, Math.min(12, Number(inp.value) || 1));
            this.timetable = changeTrainStopPlatform(this.trackGraph, this.timetable, selectedTrain.id, idx, pNum);
            this.resetSimulation();
            this.setBanner(`列車 ${selectedTrain.number} の番線を ${pNum}番線 へ変更しました。`, "ok");
            return;
          }

          let patch: Parameters<typeof updateTrainStopTimes>[3] = {};
          if (field === "arr") patch = { arrivalSec: parseTimeToSec(inp.value, oldStop.arrivalSec) };
          else if (field === "dep") patch = { departureSec: parseTimeToSec(inp.value, oldStop.departureSec) };
          else if (field === "pass") patch = { pass: inp.checked };
          else if (field === "overtake") patch = { overtakeWait: inp.checked };

          this.timetable = updateTrainStopTimes(
            this.timetable,
            selectedTrain.id,
            idx,
            patch,
            field === "dep" ? this.cascadeTimeEdit : false,
          );
          this.resetSimulation();
          this.setBanner(`列車 ${selectedTrain.number} の時刻・停車設定を更新しました。`, "ok");
        });
      });
    }
  }

  private renderDutiesSubPane(el: Element, subtabHtml: string) {
    const duties = getTrainsetDuties(this.trackGraph, this.timetable);
    const unassigned = getUnassignedTrains(this.trackGraph, this.timetable);
    const groups = getStationDisplayGroups(this.trackGraph);
    const selectedDuty =
      duties.find((d) => d.trainsetId === this.selectedTrainsetId) ?? duties[0] ?? null;
    if (selectedDuty && this.selectedTrainsetId !== selectedDuty.trainsetId) {
      this.selectedTrainsetId = selectedDuty.trainsetId;
    }

    const nodeName = (id: string) =>
      this.trackGraph.nodes.find((n) => n.id === id)?.name ?? id;

    const dutyListRows = duties
      .map((d) => {
        const badge =
          d.trains.length === 0
            ? `<span class="status-tag">待機中</span>`
            : d.hasWarp
              ? `<span class="status-tag danger">不整合</span>`
              : d.isBalanced
                ? `<span class="status-tag ok">一致</span>`
                : `<span class="status-tag warn">片道</span>`;
        return `<tr class="${d.trainsetId === selectedDuty?.trainsetId ? "row-selected" : ""}" data-pick-duty="${escapeHtml(d.trainsetId)}" style="cursor:pointer">
          <td><strong>${escapeHtml(d.dutyNumber)}</strong> <span style="color:var(--ink-muted)">(${escapeHtml(d.trainsetId)})</span></td>
          <td class="num">${d.cars}両・${d.trains.length}本</td>
          <td>${badge}</td>
        </tr>`;
      })
      .join("");

    const legRows = selectedDuty
      ? selectedDuty.trains
          .map((tr, idx) => {
            const first = tr.stops[0];
            const last = tr.stops[tr.stops.length - 1];
            const dirTxt = tr.direction === "outbound" ? "下り(奇)" : "上り(偶)";
            return `<tr>
              <td class="num">${idx + 1}</td>
              <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
              <td>${trainClassLabel(tr.trainClass)}</td>
              <td>${dirTxt}</td>
              <td>${escapeHtml(nodeName(first.nodeId))}→${escapeHtml(nodeName(last.nodeId))}</td>
              <td class="num">${formatHm(first.departureSec)}→${formatHm(last.arrivalSec)}</td>
              <td class="action-cell">
                <button type="button" data-duty-move="-1" data-train-id="${escapeHtml(tr.id)}" ${idx === 0 ? "disabled" : ""} aria-label="上へ">↑</button>
                <button type="button" data-duty-move="1" data-train-id="${escapeHtml(tr.id)}" ${idx === selectedDuty.trains.length - 1 ? "disabled" : ""} aria-label="下へ">↓</button>
                <button type="button" data-duty-edit="${escapeHtml(tr.id)}">時刻編集</button>
                <button type="button" data-duty-unassign="${escapeHtml(tr.id)}">解除</button>
              </td>
            </tr>`;
          })
          .join("")
      : "";

    const destOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
      )
      .join("");

    const assignableTrains = this.timetable.trains.filter(
      (t) => !t.isSpare && t.trainsetId !== selectedDuty?.trainsetId,
    );
    const assignTrainOptions = assignableTrains
      .map((t) => {
        const first = t.stops[0];
        const last = t.stops[t.stops.length - 1];
        const owner = t.dutyNumber ? `[${t.dutyNumber}] ` : "[未割当] ";
        return `<option value="${escapeHtml(t.id)}">${escapeHtml(owner)}${escapeHtml(t.number)} ${formatHm(first?.departureSec ?? 0)} ${escapeHtml(nodeName(first?.nodeId ?? ""))}→${escapeHtml(nodeName(last?.nodeId ?? ""))}</option>`;
      })
      .join("");

    el.innerHTML = `
      ${subtabHtml}
      <div class="split-grid">
        <div class="panel-section">
          <h3>車両編成一覧（${duties.length}編成 / 未割当スジ ${unassigned.length}本）</h3>
          <div style="max-height:150px;overflow:auto;margin-bottom:6px">
            <table class="ledger-table">
              <thead><tr><th>運用番号（編成）</th><th>組成・担当</th><th>始終</th></tr></thead>
              <tbody>${dutyListRows || `<tr><td colspan="3">車両編成なし</td></tr>`}</tbody>
            </table>
          </div>
          <form id="form-add-trainset" style="border-top:1px solid var(--border);padding-top:6px">
            <div class="field-grid">
              <div class="field"><label for="ts-new-duty">運用番号</label><input id="ts-new-duty" type="text" placeholder="例: 31運用"/></div>
              <div class="field"><label for="ts-new-cars">両数</label>
                <select id="ts-new-cars">
                  <option value="2">2両</option>
                  <option value="4" selected>4両</option>
                  <option value="6">6両</option>
                  <option value="8">8両</option>
                </select>
              </div>
              <div class="field" style="grid-column:span 2"><label for="ts-new-home">所属車庫・滞泊駅</label><select id="ts-new-home">${destOptions}</select></div>
            </div>
            <button type="submit" id="btn-create-trainset" class="primary">新規車両編成を追加</button>
          </form>
        </div>

        <div class="panel-section">
          ${
            selectedDuty
              ? `<div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
                   <h3 style="border:none;margin:0;padding:0">
                     運用順序: ${escapeHtml(selectedDuty.dutyNumber)}（${escapeHtml(selectedDuty.trainsetId)} / ${selectedDuty.cars}両）
                   </h3>
                   <div class="btn-row">
                     <label class="tool-label">運用番号 <input type="text" id="inp-duty-code" value="${escapeHtml(selectedDuty.dutyNumber)}" style="width:72px;min-height:24px;padding:1px 4px"/></label>
                     <label class="tool-label">両数 <input type="number" id="inp-duty-cars" min="1" max="12" value="${selectedDuty.cars}" style="width:46px;min-height:24px;padding:1px 4px"/></label>
                     <button type="button" id="btn-save-duty-code" style="min-height:24px;padding:1px 8px">更新</button>
                     <button type="button" id="btn-del-trainset" class="danger" style="min-height:24px;padding:1px 8px" title="編成のみ削除し、列車スジは未割当として残します">編成削除</button>
                     <span class="status-tag ${selectedDuty.hasWarp ? "danger" : selectedDuty.isBalanced ? "ok" : "warn"}">${selectedDuty.hasWarp ? "ワープ/時刻逆転あり" : selectedDuty.isBalanced ? "始終配置一致" : "始終不一致"}</span>
                   </div>
                 </div>
                 <div style="font-size:0.72rem;color:var(--ink-muted);margin-bottom:4px">
                   所属: <strong>${escapeHtml(nodeName(selectedDuty.homeNodeId))}</strong> ／ 開始: <strong>${escapeHtml(nodeName(selectedDuty.startNodeId))}</strong> → 終了: <strong>${escapeHtml(nodeName(selectedDuty.endNodeId))}</strong>
                 </div>
                 <div style="max-height:130px;overflow:auto;margin-bottom:6px">
                   <table class="ledger-table">
                     <thead><tr><th>順</th><th>列車番号</th><th>種別</th><th>方向</th><th>区間</th><th>発→着</th><th>操作</th></tr></thead>
                     <tbody>${legRows || `<tr><td colspan="7">未割当（下のフォームから既存スジの割当、または新規追加が可能）</td></tr>`}</tbody>
                   </table>
                 </div>
                 <div style="border-top:1px solid var(--border);padding-top:5px;display:flex;flex-direction:column;gap:5px">
                   <div class="btn-row">
                     <strong style="font-size:0.73rem">既存スジを割当:</strong>
                     <select id="sel-assign-existing" aria-label="割り当てる列車スジ" style="max-width:300px">${assignTrainOptions || `<option value="">割当候補なし</option>`}</select>
                     <button type="button" id="btn-assign-existing-train" ${assignableTrains.length === 0 ? "disabled" : ""}>この編成へ割当</button>
                   </div>
                   <div class="btn-row">
                     <strong style="font-size:0.73rem">新規スジを追加:</strong>
                     <select id="sel-duty-next-dest" aria-label="次運用の終着駅・車庫">${destOptions}</select>
                     <select id="sel-duty-next-class" aria-label="次運用の種別">
                       <option value="local">普通</option>
                       <option value="rapid">快速</option>
                       <option value="express">特急</option>
                       <option value="deadhead">回送</option>
                     </select>
                     <label class="tool-label">折返し <input type="number" id="inp-duty-dwell" min="1" max="60" value="4" style="width:44px;min-height:24px;padding:1px 4px"/>分</label>
                     <button type="button" id="btn-append-duty-trip" class="primary">折返し・次運用を追加</button>
                     <button type="button" id="btn-return-home-depot">始発車庫へ入庫回送</button>
                   </div>
                 </div>`
              : `<div class="info-box">左の一覧から車両編成を選択または新規作成してください。</div>`
          }
        </div>
      </div>
    `;

    el.querySelector("#btn-subtab-trains")?.addEventListener("click", () => {
      this.timetableSubTab = "trains";
      this.renderTimetablePane();
    });
    el.querySelector("#btn-subtab-duties")?.addEventListener("click", () => {
      this.timetableSubTab = "duties";
      this.renderTimetablePane();
    });

    el.querySelector("#form-add-trainset")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const dutyNumber = (el.querySelector("#ts-new-duty") as HTMLInputElement).value.trim() || undefined;
      const cars = Number((el.querySelector("#ts-new-cars") as HTMLSelectElement).value) || 4;
      const homeNodeId = (el.querySelector("#ts-new-home") as HTMLSelectElement).value;
      const res = createTrainset(this.trackGraph, this.timetable, { dutyNumber, cars, homeNodeId });
      this.timetable = res.timetable;
      this.selectedTrainsetId = res.created.id;
      this.resetSimulation();
      this.setBanner(`車両編成「${res.created.dutyNumber}（${res.created.id}・${res.created.cars}両）」を追加しました。`, "ok");
    });

    el.querySelectorAll<HTMLElement>("[data-pick-duty]").forEach((row) => {
      row.addEventListener("click", () => {
        this.selectedTrainsetId = row.dataset.pickDuty ?? null;
        this.renderTimetablePane();
      });
    });

    if (!selectedDuty) return;

    el.querySelector("#btn-save-duty-code")?.addEventListener("click", () => {
      const code = (el.querySelector("#inp-duty-code") as HTMLInputElement).value.trim();
      const cars = Math.max(1, Math.min(12, Number((el.querySelector("#inp-duty-cars") as HTMLInputElement).value) || selectedDuty.cars));
      this.timetable = updateTrainsetSpec(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        dutyNumber: code || selectedDuty.dutyNumber,
        cars,
      });
      this.resetSimulation();
      this.setBanner(`編成 ${selectedDuty.trainsetId} を「${code || selectedDuty.dutyNumber}（${cars}両）」に更新しました。`, "ok");
    });

    el.querySelector("#btn-del-trainset")?.addEventListener("click", () => {
      this.timetable = deleteTrainset(this.trackGraph, this.timetable, selectedDuty.trainsetId);
      this.selectedTrainsetId = ensureTrainsets(this.trackGraph, this.timetable)[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner(`編成 ${selectedDuty.trainsetId} を削除しました（担当していた列車スジは未割当として保持）。`, "info");
    });

    el.querySelector("#btn-assign-existing-train")?.addEventListener("click", () => {
      const tid = (el.querySelector("#sel-assign-existing") as HTMLSelectElement).value;
      if (!tid) return;
      this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, tid, selectedDuty.trainsetId);
      this.resetSimulation();
      this.setBanner(`列車スジを「${selectedDuty.dutyNumber}（${selectedDuty.trainsetId}）」へ割り当てました。`, "ok");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-move]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.dataset.dutyMove) as -1 | 1;
        const trainId = btn.dataset.trainId!;
        this.timetable = reorderTrainInDuty(this.timetable, selectedDuty.trainsetId, trainId, delta);
        this.resetSimulation();
        this.setBanner(`運用 ${selectedDuty.dutyNumber} の列車順序を入れ替えました。`, "ok");
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.selectedTrainId = btn.dataset.dutyEdit ?? null;
        this.timetableSubTab = "trains";
        this.invalidateAnalysisCache();
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-unassign]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.dataset.dutyUnassign!;
        this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, tid, null);
        this.resetSimulation();
        this.setBanner("列車スジの編成割当を解除しました（列車ダイヤは保持されています）。", "info");
      });
    });

    el.querySelector("#btn-append-duty-trip")?.addEventListener("click", () => {
      const destId = (el.querySelector("#sel-duty-next-dest") as HTMLSelectElement).value;
      const tc = (el.querySelector("#sel-duty-next-class") as HTMLSelectElement).value as TrainClass;
      const dwellMin = Math.max(1, Number((el.querySelector("#inp-duty-dwell") as HTMLInputElement).value) || 4);
      const res = appendDutyTrip(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        endNodeId: destId,
        trainClass: tc,
        turnbackDwellSec: dwellMin * 60,
      });
      if (!res) {
        this.setBanner("終着位置から選択先へ到達できません（渡り線・信号方向をご確認ください）。", "danger");
        return;
      }
      this.timetable = res.timetable;
      this.selectedTrainId = res.created.id;
      this.resetSimulation();
      this.setBanner(
        `運用 ${selectedDuty.dutyNumber} に次列車 ${res.created.number}（${trainClassLabel(res.created.trainClass)}・${res.created.direction === "outbound" ? "下り奇数" : "上り偶数"}）を追加しました。`,
        "ok",
      );
    });

    el.querySelector("#btn-return-home-depot")?.addEventListener("click", () => {
      const res = appendDutyTrip(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        endNodeId: selectedDuty.homeNodeId,
        trainClass: "deadhead",
        turnbackDwellSec: 180,
      });
      if (!res) {
        this.setBanner("所属位置・車庫への入庫回送経路が見つかりませんでした。", "danger");
        return;
      }
      this.timetable = res.timetable;
      this.selectedTrainId = res.created.id;
      this.resetSimulation();
      this.setBanner(`入庫回送 ${res.created.number} を運用 ${selectedDuty.dutyNumber} の末尾に追加しました。`, "ok");
    });
  }

  private renderDispatchPane() {
    const el = this.root.querySelector("#bottom-body")!;
    const sim = this.simState;
    if (!sim) return;

    const groups = getStationDisplayGroups(this.trackGraph);
    const depotChips = sim.depots
      .map((d) => {
        const name = groups.find((g) => g.id === d.depotNodeId)?.name ?? d.depotNodeId;
        return `<span class="depot-chip ${d.overflow ? "overflow" : ""}">${escapeHtml(name)}: 留置 <strong class="num">${d.stabledTrainsetIds.length}/${d.capacity}</strong>${d.overflow ? "（超過）" : ""}</span>`;
      })
      .join("");

    const turnbackGroups = groups.filter((g) => g.kind === "station" && g.canTurnback);
    const passingGroups = groups.filter((g) => g.kind === "station" && g.hasPassingSiding);

    const incHtml = sim.incidents.length
      ? sim.incidents
          .slice()
          .reverse()
          .map(
            (inc) => `<div class="incident-row ${inc.resolved ? "resolved" : ""}">
              <span><strong>${inc.resolved ? "【復旧】" : "【支障】"}${escapeHtml(inc.title)}</strong>（${incidentTypeLabel(inc.type)}）— ${escapeHtml(inc.description)}</span>
              ${
                !inc.resolved && inc.type === "EMERGENCY_STOP"
                  ? `<button type="button" class="primary" data-clear-inc="${escapeHtml(inc.id)}">安全確認・抑止解除</button>`
                  : ""
              }
            </div>`,
          )
          .join("")
      : `<div class="info-box">現在有効なトラブルはありません。右上の「トラブル発生」から支障訓練を実行できます。</div>`;

    const trainRows = sim.trains
      .map((tr) => {
        const delayMin = Math.floor(tr.delaySec / 60);
        const rowCls = tr.cancelled
          ? "row-cancelled"
          : tr.faulted
            ? "row-danger"
            : tr.heldByUser || delayMin >= 2
              ? "row-warn"
              : "";
        const midTurn = turnbackGroups.find((g) => g.representativeNodeId !== tr.effectiveStops[0]?.nodeId);
        const passTarget = passingGroups[0];
        return `<tr class="${rowCls}">
          <td class="num"><strong>${escapeHtml(tr.number)}</strong> ${tr.dutyNumber ? `<span style="color:var(--ink-muted)">[${escapeHtml(tr.dutyNumber)}]</span> ` : ""}${trainClassLabel(tr.trainClass)} ${tr.cars}両</td>
          <td>${statusLabel(tr.status)} / ${escapeHtml(tr.limitReason)}</td>
          <td class="num">${Math.round(tr.speedKmh)} km/h</td>
          <td class="num">${delayMin >= 1 ? `+${delayMin}分` : "定時"}</td>
          <td class="action-cell">
            ${
              tr.cancelled || tr.status === "returned"
                ? `<span style="color:var(--ink-muted)">整理済</span>`
                : `
                <button type="button" data-dispatch="toggle-hold" data-train-id="${escapeHtml(tr.trainId)}">${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                ${passTarget ? `<button type="button" data-dispatch="passing" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(passTarget.representativeNodeId)}">待避変更</button>` : ""}
                <button type="button" data-dispatch="reorder" data-train-id="${escapeHtml(tr.trainId)}">先発順序</button>
                ${midTurn ? `<button type="button" data-dispatch="short-turn" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(midTurn.representativeNodeId)}">山切り</button>` : ""}
                ${tr.faulted ? `<button type="button" class="primary" data-dispatch="swap" data-train-id="${escapeHtml(tr.trainId)}">車両差替</button>` : ""}
                <button type="button" class="danger" data-dispatch="cancel" data-train-id="${escapeHtml(tr.trainId)}">全運休</button>
                `
            }
          </td>
        </tr>`;
      })
      .join("");

    const logsHtml = sim.logs
      .slice(-8)
      .reverse()
      .map(
        (l) => `<li><span class="num" style="color:var(--ink-muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
      )
      .join("");

    el.innerHTML = `
      <div class="depot-strip">${depotChips}</div>
      ${incHtml}
      <table class="ledger-table">
        <thead>
          <tr><th>列車</th><th>状態 / 速度制限要因</th><th>速度</th><th>遅延</th><th>運行整理</th></tr>
        </thead>
        <tbody>${trainRows}</tbody>
      </table>
      <ul class="log-list" aria-label="指令ログ">${logsHtml}</ul>
    `;

    el.querySelectorAll<HTMLButtonElement>("[data-clear-inc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.applyAction({ type: "CONFIRM_SAFETY_CLEAR", incidentId: btn.dataset.clearInc });
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-dispatch]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.dispatch!;
        const trainId = btn.dataset.trainId!;
        const nodeId = btn.dataset.nodeId;
        const tr = sim.trains.find((t) => t.trainId === trainId);
        if (!tr) return;
        if (kind === "toggle-hold") {
          this.applyAction(
            tr.heldByUser
              ? { type: "RELEASE_HOLD", trainId }
              : { type: "HOLD_TRAIN", trainId, reason: "運転整理" },
          );
        } else if (kind === "passing" && nodeId) {
          this.applyAction({ type: "CHANGE_PASSING_STATION", trainId, stationNodeId: nodeId });
        } else if (kind === "reorder") {
          const other = sim.trains.find((t) => t.trainId !== trainId && !t.cancelled && t.status !== "returned");
          if (other) {
            this.applyAction({
              type: "REORDER_TRAINS",
              stationNodeId: passingGroups[0]?.representativeNodeId ?? this.trackGraph.nodes[0].id,
              leadTrainId: trainId,
              yieldTrainId: other.trainId,
            });
          }
        } else if (kind === "short-turn" && nodeId) {
          this.applyAction({ type: "SHORT_TURN", trainId, turnbackNodeId: nodeId });
        } else if (kind === "swap") {
          this.applyAction({ type: "SWAP_VEHICLE", trainId });
        } else if (kind === "cancel") {
          this.applyAction({ type: "CANCEL_TRAIN", trainId });
        }
      });
    });
  }

  private renderTrackEditorPane() {
    const el = this.root.querySelector("#bottom-body")!;
    const selectedEdge =
      this.trackGraph.edges.find((e) => e.id === this.selectedEdgeId) ?? this.trackGraph.edges[0];
    const groups = getStationDisplayGroups(this.trackGraph);
    const selectedGroup =
      groups.find((g) => g.id === this.selectedStationGroupId) ?? groups[0];
    const rawGroupMeta = selectedGroup
      ? this.trackGraph.stationGroups?.find((g) => g.id === selectedGroup.id)
      : undefined;
    const signals = this.trackGraph.signals ?? [];
    const selectedSignal =
      signals.find((s) => s.id === this.selectedSignalId) ?? signals[0];
    const evalRes = this.getEval();

    const curveCheck = selectedEdge
      ? evaluateEdgeCurvatureCorrection(selectedEdge, DEFAULT_MIN_ALLOWED_RADIUS_M)
      : null;

    const edgeOptions = this.trackGraph.edges
      .map(
        (e) =>
          `<option value="${escapeHtml(e.id)}" ${e.id === selectedEdge?.id ? "selected" : ""}>${escapeHtml(e.id)}（${trackCountLabel(e.tracks)}${e.edgeRole === "crossover" ? "・渡り" : ""} / R=${Number.isFinite(e.minCurveRadiusM) && e.minCurveRadiusM < 20000 ? `${Math.round(e.minCurveRadiusM)}m` : "直線"}）</option>`,
      )
      .join("");

    const groupOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}" ${g.id === selectedGroup?.id ? "selected" : ""}>${escapeHtml(g.name)}（${g.kind === "depot" ? `車庫 ${g.stablingCapacity ?? g.trackCount}線` : `駅 ${g.trackCount}線`}）</option>`,
      )
      .join("");

    const sigOptions = signals
      .map(
        (s) =>
          `<option value="${escapeHtml(s.id)}" ${s.id === selectedSignal?.id ? "selected" : ""}>${escapeHtml(s.name)}（${s.direction === "forward" ? "順→" : "逆←"} / ${s.edgeId}）</option>`,
      )
      .join("");

    const conflictHtml = evalRes.conflicts.length
      ? evalRes.conflicts
          .slice(0, 4)
          .map((c) => `<div class="warning-box">${escapeHtml(c.message)}</div>`)
          .join("")
      : `<div class="info-box">配線・車庫容量・経路・ダイヤの致命的競合はありません。</div>`;

    const xoCount =
      this.trackGraph.edges.filter((e) => e.edgeRole === "crossover").length +
      this.trackGraph.crossovers.length;

    el.innerHTML = `
      <div class="desktop-rec-note">
        精密なベジェ制御点調整・自由配線・信号機設置はデスクトップ画面での操作を推奨します。
      </div>
      <div class="edit-grid">
        <div class="panel-section">
          <h3>自動生成・初期化</h3>
          <div class="btn-row" style="margin-bottom:6px">
            <button type="button" id="btn-auto-track" class="primary">路線を自動生成</button>
            <button type="button" id="btn-auto-timetable">ダイヤを自動生成</button>
            <button type="button" id="btn-clear-timetable">ダイヤ初期化</button>
          </div>
          <div class="info-box" style="margin-bottom:4px">
            駅 ${groups.filter((g) => g.kind === "station").length} / 車庫 ${groups.filter((g) => g.kind === "depot").length} / 線路 ${this.trackGraph.edges.length}本 / 渡り線 ${xoCount} / 信号 ${signals.length}基
          </div>
          ${conflictHtml}
        </div>

        <div class="panel-section">
          <h3>区間・3次ベジェ曲線（1単位線路数）</h3>
          <div class="field" style="margin-bottom:5px">
            <label for="sel-edge">編集対象区間</label>
            <select id="sel-edge">${edgeOptions}</select>
          </div>
          ${
            selectedEdge
              ? `<div class="field-grid">
                  <div class="field"><label for="ed-tracks">線路数 (1〜12)</label>
                    <input id="ed-tracks" type="number" min="1" max="12" step="1" value="${selectedEdge.tracks}"/>
                  </div>
                  <div class="field"><label for="ed-role">役割</label>
                    <select id="ed-role">
                      <option value="mainline" ${(selectedEdge.edgeRole ?? "mainline") === "mainline" ? "selected" : ""}>本線/支線</option>
                      <option value="crossover" ${selectedEdge.edgeRole === "crossover" ? "selected" : ""}>渡り線</option>
                      <option value="turnout" ${selectedEdge.edgeRole === "turnout" ? "selected" : ""}>分岐器側線</option>
                      <option value="platform" ${selectedEdge.edgeRole === "platform" ? "selected" : ""}>駅番線</option>
                      <option value="depot_lead" ${selectedEdge.edgeRole === "depot_lead" ? "selected" : ""}>車庫引込</option>
                      <option value="stabling" ${selectedEdge.edgeRole === "stabling" ? "selected" : ""}>留置線</option>
                    </select>
                  </div>
                  <div class="field"><label for="ed-control">制御方式</label>
                    <select id="ed-control">
                      ${(["ATS", "ATC", "CBTC"] as ControlSystem[]).map((c) => `<option value="${c}" ${selectedEdge.controlSystem === c ? "selected" : ""}>${controlLabel(c)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="field"><label for="ed-maxspd">最高速度 (km/h)</label><input id="ed-maxspd" type="number" min="15" max="160" value="${selectedEdge.maxSpeedKmh}"/></div>
                  <div class="field"><label for="ed-turnout">分岐器番数</label>
                    <select id="ed-turnout">
                      <option value="">なし</option>
                      ${([8, 10, 12, 16] as TurnoutNumber[]).map((n) => `<option value="${n}" ${selectedEdge.turnoutNumber === n ? "selected" : ""}>#${n}</option>`).join("")}
                    </select>
                  </div>
                  <div class="field"><label for="ed-slow">臨時徐行 (km/h)</label><input id="ed-slow" type="number" min="15" max="130" value="${selectedEdge.tempSlowLimitKmh ?? ""}"/></div>
                  <div class="field"><label for="ed-p1x">P1.x (m)</label><input id="ed-p1x" type="number" step="50" value="${Math.round(selectedEdge.p1.x)}"/></div>
                  <div class="field"><label for="ed-p1y">P1.y (m)</label><input id="ed-p1y" type="number" step="50" value="${Math.round(selectedEdge.p1.y)}"/></div>
                  <div class="field"><label for="ed-p2x">P2.x (m)</label><input id="ed-p2x" type="number" step="50" value="${Math.round(selectedEdge.p2.x)}"/></div>
                  <div class="field"><label for="ed-p2y">P2.y (m)</label><input id="ed-p2y" type="number" step="50" value="${Math.round(selectedEdge.p2.y)}"/></div>
                </div>
                <div class="btn-row">
                  <button type="button" id="btn-apply-edge" class="primary">反映</button>
                  <button type="button" id="btn-test-tight">急曲線テスト</button>
                </div>
                ${
                  curveCheck?.warning && curveCheck.suggestedCorrection
                    ? `<div class="warning-box">${escapeHtml(curveCheck.warning.message)} ${escapeHtml(curveCheck.suggestedCorrection.description)} <button type="button" id="btn-apply-correction" class="primary">補正案を適用</button></div>`
                    : `<div class="info-box">最小半径 R=${Number.isFinite(selectedEdge.minCurveRadiusM) && selectedEdge.minCurveRadiusM < 20000 ? `${Math.round(selectedEdge.minCurveRadiusM)}m` : "直線"} / 全長 ${selectedEdge.lengthM}m</div>`
                }`
              : ""
          }
        </div>

        <div class="panel-section">
          <h3>駅番線・車庫留置線（1単位変更）</h3>
          <div class="field" style="margin-bottom:5px">
            <label for="ed-group">対象駅・車庫</label>
            <select id="ed-group">${groupOptions}</select>
          </div>
          ${
            selectedGroup?.kind === "station"
              ? `<div class="field-grid">
                   <div class="field"><label for="ed-group-name">駅名</label><input id="ed-group-name" type="text" value="${escapeHtml(selectedGroup.name)}"/></div>
                   <div class="field"><label for="ed-group-tracks">番線数 (1〜12)</label><input id="ed-group-tracks" type="number" min="1" max="12" step="1" value="${selectedGroup.trackCount}"/></div>
                   <div class="field"><label for="ed-group-arr">ホーム配置</label>
                     <select id="ed-group-arr">
                       <option value="island" ${(rawGroupMeta?.platformArrangement ?? "island") === "island" ? "selected" : ""}>島式優先</option>
                       <option value="side" ${rawGroupMeta?.platformArrangement === "side" ? "selected" : ""}>相対式</option>
                       <option value="none" ${rawGroupMeta?.platformArrangement === "none" ? "selected" : ""}>ホーム無（操車場）</option>
                     </select>
                   </div>
                 </div>
                 <div class="btn-row">
                   <button type="button" id="btn-apply-group" class="primary">番線・ホームを再構成</button>
                   <button type="button" id="btn-focus-group">拡大表示</button>
                 </div>`
              : selectedGroup?.kind === "depot"
                ? `<div class="field-grid">
                     <div class="field"><label for="ed-group-name">車庫名</label><input id="ed-group-name" type="text" value="${escapeHtml(selectedGroup.name)}"/></div>
                     <div class="field"><label for="ed-group-tracks">留置線数 (1〜16)</label><input id="ed-group-tracks" type="number" min="1" max="16" step="1" value="${selectedGroup.stablingCapacity ?? selectedGroup.trackCount}"/></div>
                   </div>
                   <div class="btn-row">
                     <button type="button" id="btn-apply-group" class="primary">留置線を再構成</button>
                     <button type="button" id="btn-focus-group">拡大表示</button>
                   </div>`
                : `<div class="info-box">駅または車庫を選択してください。</div>`
          }
        </div>

        <div class="panel-section">
          <h3>信号機（位置・向き・現示・制限速度）</h3>
          ${
            signals.length > 0 && selectedSignal
              ? `<div class="field" style="margin-bottom:5px">
                   <label for="ed-signal">対象信号機</label>
                   <select id="ed-signal">${sigOptions}</select>
                 </div>
                 <div class="field-grid">
                   <div class="field"><label for="sig-name">名称</label><input id="sig-name" type="text" value="${escapeHtml(selectedSignal.name)}"/></div>
                   <div class="field"><label for="sig-t">位置 (0.05〜0.95)</label><input id="sig-t" type="number" min="0.05" max="0.95" step="0.05" value="${selectedSignal.t}"/></div>
                   <div class="field"><label for="sig-dir">進行方向</label>
                     <select id="sig-dir">
                       <option value="forward" ${selectedSignal.direction === "forward" ? "selected" : ""}>順方向（from→to）</option>
                       <option value="backward" ${selectedSignal.direction === "backward" ? "selected" : ""}>逆方向（to→from）</option>
                     </select>
                   </div>
                   <div class="field"><label for="sig-preset">現示体系</label>
                     <select id="sig-preset">
                       <option value="3-aspect" ${selectedSignal.aspectConfig.preset === "3-aspect" ? "selected" : ""}>3現示（進・注・停）</option>
                       <option value="4-aspect" ${selectedSignal.aspectConfig.preset === "4-aspect" ? "selected" : ""}>4現示（+減速）</option>
                       <option value="5-aspect" ${selectedSignal.aspectConfig.preset === "5-aspect" ? "selected" : ""}>5現示（+警戒）</option>
                       <option value="custom" ${selectedSignal.aspectConfig.preset === "custom" ? "selected" : ""}>カスタム</option>
                     </select>
                   </div>
                 </div>
                 <div class="signal-aspect-grid">
                   ${(["YY", "Y", "YG"] as SignalAspectCode[]).map((code) => `
                     <label class="signal-aspect-row">
                       <span><input type="checkbox" id="sig-en-${code}" ${selectedSignal.aspectConfig.enabledAspects.includes(code) ? "checked" : ""}/> ${signalAspectLabel(code)}(${code})</span>
                       <input type="number" id="sig-spd-${code}" min="10" max="130" step="5" value="${selectedSignal.aspectConfig.speedLimitsKmh[code] ?? 45}" aria-label="${signalAspectLabel(code)}制限速度"/>
                     </label>
                   `).join("")}
                   <label class="signal-aspect-row">
                     <span>進行(G)上限</span>
                     <input type="number" id="sig-spd-G" min="15" max="160" step="5" placeholder="線区" value="${selectedSignal.aspectConfig.speedLimitsKmh.G ?? ""}" aria-label="進行制限速度"/>
                   </label>
                 </div>
                 <div class="btn-row">
                   <button type="button" id="btn-apply-signal" class="primary">信号設定を反映</button>
                   <button type="button" id="btn-flip-signal">向き反転</button>
                   ${(() => {
                     const pairEdge = this.trackGraph.edges.find((e) => e.id === selectedSignal.edgeId);
                     const partner = pairEdge
                       ? signals.find(
                           (s) =>
                             s.id !== selectedSignal.id &&
                             s.edgeId === selectedSignal.edgeId &&
                             s.direction !== selectedSignal.direction &&
                             Math.abs(s.t - selectedSignal.t) <= 0.05 &&
                             Math.abs(s.t - selectedSignal.t) * pairEdge.lengthM <= 80,
                         )
                       : undefined;
                     return partner
                       ? `<button type="button" id="btn-switch-paired-signal" data-partner-id="${escapeHtml(partner.id)}">反対側(${escapeHtml(partner.name)})へ</button>`
                       : "";
                   })()}
                   <button type="button" id="btn-del-signal" class="danger">削除</button>
                 </div>`
              : `<div class="info-box">信号機が未配置です。上部の「信号設置」ツールで線路をクリックして配置できます。</div>`
          }
        </div>
      </div>
    `;

    el.querySelector("#btn-auto-track")?.addEventListener("click", () => {
      this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
      this.selectDefaults();
      this.resetSimulation();
      this.setBanner("広域マップ上に物理1線トポロジ（複々線・駅・車庫・単線支線・信号）を自動生成しました。", "ok");
    });
    el.querySelector("#btn-auto-timetable")?.addEventListener("click", () => {
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner("ダイヤを自動生成しました。", "ok");
    });
    el.querySelector("#btn-clear-timetable")?.addEventListener("click", () => {
      this.timetable = { startSec: 7 * 3600, endSec: 9 * 3600 + 30 * 60, trains: [] };
      this.selectedTrainId = null;
      this.resetSimulation();
      this.setBanner("ダイヤを初期化しました。", "info");
    });

    el.querySelector("#sel-edge")?.addEventListener("change", (e) => {
      this.selectedEdgeId = (e.target as HTMLSelectElement).value;
      this.renderCanvas();
      this.renderTrackEditorPane();
    });
    el.querySelector("#ed-group")?.addEventListener("change", (e) => {
      this.selectedStationGroupId = (e.target as HTMLSelectElement).value;
      this.renderCanvas();
      this.renderTrackEditorPane();
    });
    el.querySelector("#btn-focus-group")?.addEventListener("click", () => {
      if (selectedGroup) this.canvasRenderer?.focusWorldPoint(selectedGroup.position, 0.34);
    });
    el.querySelector("#ed-signal")?.addEventListener("change", (e) => {
      this.selectedSignalId = (e.target as HTMLSelectElement).value;
      this.renderCanvas();
      this.renderTrackEditorPane();
    });
    el.querySelector<HTMLButtonElement>("#btn-switch-paired-signal")?.addEventListener("click", (e) => {
      const pid = (e.currentTarget as HTMLButtonElement).dataset.partnerId;
      if (pid) {
        this.selectedSignalId = pid;
        this.renderCanvas();
        this.renderTrackEditorPane();
      }
    });

    el.querySelector("#btn-apply-edge")?.addEventListener("click", () => {
      if (!selectedEdge) return;
      const tracks = Math.max(1, Math.min(12, Math.round(Number((el.querySelector("#ed-tracks") as HTMLInputElement).value) || 1)));
      const edgeRole = (el.querySelector("#ed-role") as HTMLSelectElement).value as EdgeRole;
      const controlSystem = (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem;
      const maxSpeedKmh = Math.max(15, Math.min(160, Number((el.querySelector("#ed-maxspd") as HTMLInputElement).value) || 100));
      const tOutRaw = (el.querySelector("#ed-turnout") as HTMLSelectElement).value;
      const turnoutNumber = tOutRaw ? (Number(tOutRaw) as TurnoutNumber) : undefined;
      const slowRaw = (el.querySelector("#ed-slow") as HTMLInputElement).value.trim();
      const tempSlowLimitKmh = slowRaw ? Number(slowRaw) : undefined;
      const p1 = {
        x: Number((el.querySelector("#ed-p1x") as HTMLInputElement).value),
        y: Number((el.querySelector("#ed-p1y") as HTMLInputElement).value),
      };
      const p2 = {
        x: Number((el.querySelector("#ed-p2x") as HTMLInputElement).value),
        y: Number((el.querySelector("#ed-p2y") as HTMLInputElement).value),
      };
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.map((e) =>
          e.id === selectedEdge.id
            ? refreshEdgeGeometry({ ...e, tracks, edgeRole, controlSystem, maxSpeedKmh, turnoutNumber, tempSlowLimitKmh, p1, p2 })
            : e,
        ),
      };
      this.invalidateAnalysisCache();
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner(`区間 ${selectedEdge.id} を更新しました（${trackCountLabel(tracks)}）。`, "ok");
    });

    el.querySelector("#btn-test-tight")?.addEventListener("click", () => {
      if (!selectedEdge) return;
      const dx = selectedEdge.p3.x - selectedEdge.p0.x;
      const dy = selectedEdge.p3.y - selectedEdge.p0.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const nx = -dy / len;
      const ny = dx / len;
      const p1 = { x: selectedEdge.p0.x + ux * 80 + nx * 120, y: selectedEdge.p0.y + uy * 80 + ny * 120 };
      const p2 = { x: selectedEdge.p0.x + ux * 400 - nx * 700, y: selectedEdge.p0.y + uy * 400 - ny * 700 };
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.map((e) =>
          e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1, p2 }) : e,
        ),
      };
      this.invalidateAnalysisCache();
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner("急曲線（基準下回り）を適用しました。警告と破線補正案を確認できます。", "warn");
    });

    el.querySelector("#btn-apply-correction")?.addEventListener("click", () => {
      if (!selectedEdge || !curveCheck?.suggestedCorrection) return;
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.map((e) =>
          e.id === selectedEdge.id
            ? refreshEdgeGeometry({ ...e, p1: curveCheck.suggestedCorrection!.p1, p2: curveCheck.suggestedCorrection!.p2 })
            : e,
        ),
      };
      this.invalidateAnalysisCache();
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner("曲率補正案を適用しました。", "ok");
    });

    el.querySelector("#btn-apply-group")?.addEventListener("click", () => {
      if (!selectedGroup) return;
      const name = (el.querySelector("#ed-group-name") as HTMLInputElement)?.value.trim() || selectedGroup.name;
      const countVal = Math.max(
        1,
        Math.min(
          selectedGroup.kind === "depot" ? 16 : 12,
          Math.round(Number((el.querySelector("#ed-group-tracks") as HTMLInputElement).value) || 2),
        ),
      );
      if (selectedGroup.kind === "station") {
        const arr = (el.querySelector("#ed-group-arr") as HTMLSelectElement).value as "island" | "side" | "none";
        let g = resizeStationTracks(this.trackGraph, selectedGroup.id, countVal, arr);
        g = {
          ...g,
          stationGroups: g.stationGroups?.map((sg) => (sg.id === selectedGroup.id ? { ...sg, name } : sg)),
          nodes: g.nodes.map((n) => (n.stationGroupId === selectedGroup.id && n.kind === "station" ? { ...n, name } : n)),
        };
        this.trackGraph = g;
      } else {
        let g = resizeDepotTracks(this.trackGraph, selectedGroup.id, countVal);
        g = {
          ...g,
          stationGroups: g.stationGroups?.map((sg) => (sg.id === selectedGroup.id ? { ...sg, name } : sg)),
          nodes: g.nodes.map((n) => (n.depotGroupId === selectedGroup.id && n.kind === "depot" ? { ...n, name } : n)),
        };
        this.trackGraph = g;
      }
      this.resetSimulation();
      this.setBanner(`「${name}」を ${countVal}線 に再構成しました。`, "ok");
    });

    el.querySelector("#btn-apply-signal")?.addEventListener("click", () => {
      if (!selectedSignal) return;
      const name = (el.querySelector("#sig-name") as HTMLInputElement).value.trim() || selectedSignal.name;
      const t = Math.max(0.05, Math.min(0.95, Number((el.querySelector("#sig-t") as HTMLInputElement).value) || 0.5));
      const direction = (el.querySelector("#sig-dir") as HTMLSelectElement).value as "forward" | "backward";
      const preset = (el.querySelector("#sig-preset") as HTMLSelectElement).value as SignalAspectPreset;
      const enabledAspects: SignalAspectCode[] = ["R", "G"];
      if ((el.querySelector("#sig-en-YY") as HTMLInputElement).checked) enabledAspects.push("YY");
      if ((el.querySelector("#sig-en-Y") as HTMLInputElement).checked) enabledAspects.push("Y");
      if ((el.querySelector("#sig-en-YG") as HTMLInputElement).checked) enabledAspects.push("YG");
      const gRaw = (el.querySelector("#sig-spd-G") as HTMLInputElement).value.trim();
      const cfg = createSignalAspectConfig(preset, {
        enabledAspects,
        speedLimitsKmh: {
          R: 0,
          YY: Number((el.querySelector("#sig-spd-YY") as HTMLInputElement).value) || 25,
          Y: Number((el.querySelector("#sig-spd-Y") as HTMLInputElement).value) || 45,
          YG: Number((el.querySelector("#sig-spd-YG") as HTMLInputElement).value) || 70,
          G: gRaw ? Number(gRaw) : null,
        },
      });
      this.trackGraph = {
        ...this.trackGraph,
        signals: (this.trackGraph.signals ?? []).map((s) =>
          s.id === selectedSignal.id ? { ...s, name, t, direction, aspectConfig: cfg } : s,
        ),
      };
      this.resetSimulation();
      this.setBanner(`信号機「${name}」の設定を更新しました（Y=${cfg.speedLimitsKmh.Y}km/h 等）。`, "ok");
    });

    el.querySelector("#btn-flip-signal")?.addEventListener("click", () => {
      if (!selectedSignal) return;
      this.trackGraph = {
        ...this.trackGraph,
        signals: (this.trackGraph.signals ?? []).map((s) =>
          s.id === selectedSignal.id
            ? { ...s, direction: s.direction === "forward" ? "backward" : "forward" }
            : s,
        ),
      };
      this.resetSimulation();
      this.setBanner(`信号機「${selectedSignal.name}」の進行方向を反転しました。`, "ok");
    });

    el.querySelector("#btn-del-signal")?.addEventListener("click", () => {
      if (!selectedSignal) return;
      this.handleDeleteTarget("signal", selectedSignal.id);
    });
  }

  private applyAction(action: DispatchAction) {
    if (!this.simState) return;
    this.simState = applyDispatchAction(this.simState, this.trackGraph, action);
    const latestLog = this.simState.logs[this.simState.logs.length - 1];
    if (latestLog) {
      this.setBanner(latestLog.message, latestLog.level === "warn" ? "warn" : latestLog.level === "ok" ? "ok" : "info");
    }
    this.renderAll();
  }
}

const appRoot = document.getElementById("app");
if (appRoot) {
  new SujimiaApp(appRoot);
}
