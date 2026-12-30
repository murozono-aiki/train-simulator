import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../core/autogen";
import {
  DEFAULT_MIN_ALLOWED_RADIUS_M,
  evaluateEdgeCurvatureCorrection,
  refreshEdgeGeometry,
  solveCubicConnection,
  type SnapTarget,
} from "../core/bezier";
import { generateProceduralDemandMap } from "../core/demand";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
  triggerRandomIncident,
} from "../core/simulation";
import {
  createCustomTrainSchedule,
  evaluateTimetableKpis,
  updateTrainStopTimes,
} from "../core/timetable";
import { parseTnet, serializeTnetBinary, serializeTnetJson } from "../core/tnet";
import { computeNodeOrientation, layoutSpec, splitEdgeAtPoint } from "../core/topology";
import type {
  ControlSystem,
  CrossoverKind,
  DemandMap,
  DispatchAction,
  IncidentType,
  Point2D,
  SimulationState,
  StationLayout,
  Timetable,
  TnetDocument,
  TrackCount,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrainClass,
  TurnoutNumber,
} from "../core/types";
import { api, type AuthCredentialMeta, type AuthUser } from "./api";
import { renderDiagramSvg } from "./canvas/diagramSvg";
import { MapCanvasRenderer, type BuildTrackEvent, type CanvasTool } from "./canvas/mapCanvas";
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
  stationLayoutLabel,
  statusLabel,
  trackCountLabel,
  trainClassLabel,
} from "./format";
import "./styles/main.css";

const DRAFT_STORAGE_KEY = "sujimia_local_draft_v2";

type BottomTab = "diagram" | "timetable" | "dispatch" | "track";
type MobileTab = "map" | "diagram" | "timetable" | "dispatch" | "track";

class SujimiaApp {
  private root: HTMLElement;

  private demandMap: DemandMap;
  private trackGraph: TrackGraph;
  private timetable: Timetable;
  private simState: SimulationState | null = null;

  private tool: CanvasTool = "select";
  private buildTrackCount: TrackCount = 2;
  private buildStationLayout: StationLayout = "2p2t";
  private buildDepotCapacity = 4;
  private buildCrossoverKind: CrossoverKind = "scissors";
  private buildTurnoutNumber: TurnoutNumber = 12;

  private selectedEdgeId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedTrainId: string | null = null;

  private showDemand = true;
  private showCurvatureGuides = true;
  private showBlockMarkers = true;

  private bottomTab: BottomTab = "diagram";
  private mobileTab: MobileTab = "map";
  private bottomCollapsed = false;
  private cascadeTimeEdit = true;

  private playing = false;
  private speedMultiplier = 15;
  private fpsCap: 60 | 30 = 60;
  private rafId: number | null = null;
  private lastFrameTs = 0;

  private bannerMsg = "";
  private bannerKind: "ok" | "warn" | "danger" | "info" = "info";
  private selectedIncidentChoice: "RANDOM" | IncidentType = "RANDOM";

  private currentUser: AuthUser | null = null;
  private currentCreds: AuthCredentialMeta[] = [];

  private canvasRenderer: MapCanvasRenderer | null = null;
  private nodeCounter = 100;

  constructor(root: HTMLElement) {
    this.root = root;

    // プリセットではなく連続2Dランダム需要マップ（Simutrans的）を初回生成
    this.demandMap = generateProceduralDemandMap(20261230);
    this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
    this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
    this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
    this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
    this.selectedTrainId = this.timetable.trains[0]?.id ?? null;

    this.restoreLocalDraft();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);

    this.mountShell();
    this.initCanvas();
    this.renderAll();
    void this.bootstrapAuth();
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
        this.selectedEdgeId = this.trackGraph.edges[0]?.id ?? null;
        this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
        this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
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

  private resetSimulation() {
    this.stopLoop();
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
          this.renderDiagramPane();
        } else if (this.bottomTab === "dispatch" || this.mobileTab === "dispatch") {
          this.renderDispatchPane();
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
            <div class="tool-strip" role="toolbar" aria-label="路線敷設ツール">
              <div class="tool-group">
                <button type="button" data-tool="select" class="active">選択・編集</button>
                <button type="button" data-tool="build-track">線路敷設</button>
                <select id="sel-build-tracks" aria-label="敷設線路数">
                  <option value="1">単線(1)</option>
                  <option value="2" selected>複線(2)</option>
                  <option value="4">複々線(4)</option>
                </select>
                <button type="button" data-tool="place-station">駅設置</button>
                <select id="sel-build-layout" aria-label="駅ホーム構成">
                  <option value="1p1t">1面1線</option>
                  <option value="2p2t" selected>2面2線</option>
                  <option value="1p2t">1面2線(島)</option>
                  <option value="2p4t">2面4線(待避)</option>
                  <option value="3p6t">3面6線(主要)</option>
                </select>
                <button type="button" data-tool="place-depot">車庫設置</button>
                <select id="sel-build-depot-cap" aria-label="車庫留置線数">
                  <option value="2">2編成</option>
                  <option value="4" selected>4編成</option>
                  <option value="6">6編成</option>
                  <option value="8">8編成</option>
                </select>
                <button type="button" data-tool="place-crossover">渡り線</button>
                <button type="button" data-tool="delete">削除</button>
              </div>
              <div class="tool-group">
                <label class="tool-label"><input type="checkbox" id="chk-demand" checked/>需要分布</label>
                <label class="tool-label"><input type="checkbox" id="chk-guides" checked/>接円</label>
                <label class="tool-label"><input type="checkbox" id="chk-blocks" checked/>閉塞</label>
                <button type="button" id="btn-zoom-in" aria-label="拡大">＋</button>
                <button type="button" id="btn-zoom-out" aria-label="縮小">－</button>
                <button type="button" id="btn-zoom-reset">全体</button>
              </div>
            </div>
            <div class="canvas-wrap">
              <canvas id="track-canvas" tabindex="0" aria-label="路線マップキャンバス。矢印キーで移動、+/-で拡大縮小、0で全体表示、Escで敷設中断"></canvas>
              <div id="canvas-hint" class="canvas-hint">選択モード: 駅・制御点ドラッグ可 / ホイールで拡大縮小</div>
            </div>
          </section>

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
                <button type="button" id="btn-toggle-bottom">折りたたむ</button>
              </div>
            </div>
            <div id="bottom-body" class="pane-body"></div>
          </section>
        </main>

        <input id="tnet-file-input" type="file" accept=".tnet,.json,application/json,application/octet-stream" class="sr-only" />
        <footer class="footer-note">
          スジミア（Sujimia）— 連続需要・曲線幾何・ダイヤ・運行整理シミュレーター
        </footer>
      </div>
    `;

    // 工具バー
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.tool = btn.dataset.tool as CanvasTool;
        this.syncToolStrip();
      });
    });
    this.root.querySelector("#sel-build-tracks")?.addEventListener("change", (e) => {
      this.buildTrackCount = Number((e.target as HTMLSelectElement).value) as TrackCount;
      this.canvasRenderer?.updateOptions({ buildTrackCount: this.buildTrackCount });
    });
    this.root.querySelector("#sel-build-layout")?.addEventListener("change", (e) => {
      this.buildStationLayout = (e.target as HTMLSelectElement).value as StationLayout;
      this.canvasRenderer?.updateOptions({ buildStationLayout: this.buildStationLayout });
    });
    this.root.querySelector("#sel-build-depot-cap")?.addEventListener("change", (e) => {
      this.buildDepotCapacity = Number((e.target as HTMLSelectElement).value);
      this.canvasRenderer?.updateOptions({ buildDepotCapacity: this.buildDepotCapacity });
    });

    this.root.querySelector("#chk-demand")?.addEventListener("change", (e) => {
      this.showDemand = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showDemand: this.showDemand });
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
    this.root.querySelector("#btn-zoom-in")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(1.18));
    this.root.querySelector("#btn-zoom-out")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(0.84));
    this.root.querySelector("#btn-zoom-reset")?.addEventListener("click", () => this.canvasRenderer?.resetView());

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
      this.root.querySelector("#bottom-pane")?.classList.toggle("collapsed", this.bottomCollapsed);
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
      buildTrackCount: this.buildTrackCount,
      buildStationLayout: this.buildStationLayout,
      buildDepotCapacity: this.buildDepotCapacity,
    });
    const hint = this.root.querySelector("#canvas-hint");
    if (hint) {
      const hints: Record<CanvasTool, string> = {
        select: "選択モード: 駅・車庫・制御点ドラッグ可 / ホイールで拡大縮小",
        "build-track": "線路敷設（DeckEleven方式）: 始点クリック→終点クリックで連続敷設 / 右クリック・Escで終了",
        "place-station": "駅設置: 地図上の任意の場所をクリック（既存線路上なら自動分割して整列挿入）",
        "place-depot": "車庫設置: 地図上の任意の場所をクリック（留置線容量付き基地を配置・近接線へ自動接続）",
        "place-crossover": "渡り線設置: 対象の駅・分岐ノードをクリック",
        delete: "削除: 削除したい駅・車庫・線路をクリック",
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
      buildTrackCount: this.buildTrackCount,
      buildStationLayout: this.buildStationLayout,
      buildDepotCapacity: this.buildDepotCapacity,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedTrainId: this.selectedTrainId,
      onSelectEdge: (edgeId) => {
        this.selectedEdgeId = edgeId;
        this.canvasRenderer?.updateOptions({ selectedEdgeId: edgeId });
        this.renderCanvas();
        if (this.bottomTab === "track") this.renderTrackEditorPane();
      },
      onSelectNode: (nodeId) => {
        this.selectedNodeId = nodeId;
        this.canvasRenderer?.updateOptions({ selectedNodeId: nodeId });
        this.renderCanvas();
        if (this.bottomTab === "track") this.renderTrackEditorPane();
      },
      onSelectTrain: (trainId) => {
        this.selectedTrainId = trainId;
        this.canvasRenderer?.updateOptions({ selectedTrainId: trainId });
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
      onPlaceCrossover: (nodeId) => this.handlePlaceCrossover(nodeId),
      onDeleteTarget: (kind, id) => this.handleDeleteTarget(kind, id),
    });
  }

  private handleBuildTrackSegment(ev: BuildTrackEvent) {
    let graph = this.trackGraph;
    let startNodeId: string;

    if (ev.startSnap?.kind === "node" && ev.startSnap.nodeId) {
      startNodeId = ev.startSnap.nodeId;
    } else if (ev.startSnap?.kind === "edge" && ev.startSnap.edgeId && ev.startSnap.t !== undefined) {
      const jId = `n-jct-${this.nodeCounter++}`;
      const jNode: TrackNode = {
        id: jId,
        name: `分岐${this.nodeCounter}`,
        kind: "junction",
        position: ev.startPoint,
        tracks: ev.tracks,
        hasPassingSiding: false,
        canTurnback: false,
        km: 0,
      };
      graph = splitEdgeAtPoint(graph, ev.startSnap.edgeId, ev.startSnap.t, jNode);
      startNodeId = jId;
    } else {
      const jId = `n-jct-${this.nodeCounter++}`;
      const jNode: TrackNode = {
        id: jId,
        name: `端点${this.nodeCounter}`,
        kind: "junction",
        position: ev.startPoint,
        tracks: ev.tracks,
        hasPassingSiding: false,
        canTurnback: true,
        km: 0,
      };
      graph = { ...graph, nodes: [...graph.nodes, jNode] };
      startNodeId = jId;
    }

    let endNodeId: string;
    if (ev.endSnap?.kind === "node" && ev.endSnap.nodeId) {
      endNodeId = ev.endSnap.nodeId;
    } else if (ev.endSnap?.kind === "edge" && ev.endSnap.edgeId && ev.endSnap.t !== undefined) {
      const jId = `n-jct-${this.nodeCounter++}`;
      const jNode: TrackNode = {
        id: jId,
        name: `合流${this.nodeCounter}`,
        kind: "junction",
        position: ev.endPoint,
        tracks: ev.tracks,
        hasPassingSiding: false,
        canTurnback: false,
        km: 0,
      };
      graph = splitEdgeAtPoint(graph, ev.endSnap.edgeId, ev.endSnap.t, jNode);
      endNodeId = jId;
    } else {
      const jId = `n-jct-${this.nodeCounter++}`;
      const startNode = graph.nodes.find((n) => n.id === startNodeId);
      const segKm = startNode
        ? startNode.km + Math.hypot(ev.endPoint.x - startNode.position.x, ev.endPoint.y - startNode.position.y) / 1000
        : 0;
      const jNode: TrackNode = {
        id: jId,
        name: `端点${this.nodeCounter}`,
        kind: "junction",
        position: ev.endPoint,
        tracks: ev.tracks,
        hasPassingSiding: false,
        canTurnback: true,
        km: Number(segKm.toFixed(2)),
      };
      graph = { ...graph, nodes: [...graph.nodes, jNode] };
      endNodeId = jId;
    }

    if (startNodeId === endNodeId) return null;

    const solved = solveCubicConnection({
      start: ev.startPoint,
      startTangent: ev.startTangent,
      end: ev.endPoint,
      endTangent: ev.endTangent,
      minAllowedRadiusM: DEFAULT_MIN_ALLOWED_RADIUS_M,
    });
    const edgeId = `e-${Date.now().toString(36)}-${this.nodeCounter++}`;
    const newEdge: TrackEdge = refreshEdgeGeometry({
      id: edgeId,
      fromNodeId: startNodeId,
      toNodeId: endNodeId,
      p0: solved.p0,
      p1: solved.p1,
      p2: solved.p2,
      p3: solved.p3,
      tracks: ev.tracks,
      gradePermille: 4,
      controlSystem: ev.tracks === 4 ? "CBTC" : "ATS",
      maxSpeedKmh: ev.tracks === 4 ? 120 : 105,
      minCurveRadiusM: solved.minRadiusM,
      lengthM: solved.lengthM,
      blockCount: 3,
    });

    graph = { ...graph, edges: [...graph.edges, newEdge] };
    // 接続した駅・車庫の向きを更新
    graph = {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === startNodeId || n.id === endNodeId
          ? { ...n, orientationRad: computeNodeOrientation(graph, n.id) }
          : n,
      ),
    };

    this.trackGraph = graph;
    this.selectedEdgeId = newEdge.id;
    this.saveLocalDraft();
    this.renderAll();
    this.setBanner(
      solved.warning
        ? `${trackCountLabel(ev.tracks)}を敷設（警告: ${solved.warning.message}）`
        : `${trackCountLabel(ev.tracks)}を敷設しました（R=${Number.isFinite(newEdge.minCurveRadiusM) ? `${Math.round(newEdge.minCurveRadiusM)}m` : "直線"} / ${newEdge.lengthM}m）。`,
      solved.warning ? "warn" : "ok",
    );

    const endTangent = {
      x: solved.p3.x - solved.p2.x,
      y: solved.p3.y - solved.p2.y,
    };
    return { lastNodeId: endNodeId, endPoint: ev.endPoint, endTangent };
  }

  private handlePlaceStation(point: Point2D, snap: SnapTarget | null) {
    const spec = layoutSpec(this.buildStationLayout);
    const id = `n-st-${Date.now().toString(36)}-${this.nodeCounter++}`;
    const existingCount = this.trackGraph.nodes.filter((n) => n.kind === "station").length;
    const newStation: TrackNode = {
      id,
      name: `新駅${existingCount + 1}`,
      kind: "station",
      position: point,
      tracks: spec.tracks,
      platformLayout: this.buildStationLayout,
      platformCount: spec.platforms,
      hasPassingSiding: spec.hasPassingSiding,
      canTurnback: true,
      km: Number((point.x / 1000).toFixed(2)),
      orientationRad: 0,
    };

    if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
      this.trackGraph = splitEdgeAtPoint(this.trackGraph, snap.edgeId, snap.t, newStation);
      this.setBanner(`既存線路を分割し、駅「${newStation.name}（${spec.label}）」を挿入しました。`, "ok");
    } else {
      this.trackGraph = {
        ...this.trackGraph,
        nodes: [...this.trackGraph.nodes, newStation],
      };
      this.setBanner(`駅「${newStation.name}（${spec.label}）」を自由位置に設置しました。線路敷設ツールで接続できます。`, "ok");
    }
    this.selectedNodeId = id;
    this.resetSimulation();
  }

  private handlePlaceDepot(point: Point2D, snap: SnapTarget | null) {
    const id = `n-depot-${Date.now().toString(36)}-${this.nodeCounter++}`;
    const existingCount = this.trackGraph.nodes.filter((n) => n.kind === "depot").length;
    const depot: TrackNode = {
      id,
      name: `車庫${existingCount + 1}`,
      kind: "depot",
      position: point,
      tracks: this.buildDepotCapacity,
      stablingCapacity: this.buildDepotCapacity,
      hasPassingSiding: false,
      canTurnback: true,
      km: Number((point.x / 1000).toFixed(2)),
      orientationRad: 0,
    };

    let graph: TrackGraph = { ...this.trackGraph, nodes: [...this.trackGraph.nodes, depot] };

    // 近くに駅/ノードがあれば入出庫引込線を自動敷設
    if (snap?.kind === "node" && snap.nodeId) {
      const target = graph.nodes.find((n) => n.id === snap.nodeId);
      if (target) {
        const solved = solveCubicConnection({
          start: point,
          startTangent: { x: target.position.x - point.x, y: target.position.y - point.y },
          end: target.position,
          minAllowedRadiusM: 160,
        });
        graph = {
          ...graph,
          edges: [
            ...graph.edges,
            refreshEdgeGeometry({
              id: `e-depot-${this.nodeCounter++}`,
              fromNodeId: id,
              toNodeId: target.id,
              p0: solved.p0,
              p1: solved.p1,
              p2: solved.p2,
              p3: solved.p3,
              tracks: 1,
              gradePermille: 2,
              controlSystem: "ATS",
              maxSpeedKmh: 45,
              minCurveRadiusM: solved.minRadiusM,
              lengthM: solved.lengthM,
              blockCount: 1,
            }),
          ],
        };
      }
    }

    this.trackGraph = graph;
    this.selectedNodeId = id;
    this.resetSimulation();
    this.setBanner(`車庫「${depot.name}（留置${depot.stablingCapacity}編成）」を設置しました。`, "ok");
  }

  private handlePlaceCrossover(nodeId: string) {
    const node = this.trackGraph.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    this.trackGraph = {
      ...this.trackGraph,
      crossovers: [
        ...this.trackGraph.crossovers,
        {
          id: `xo-${Date.now()}`,
          nodeId,
          kind: this.buildCrossoverKind,
          turnoutNumber: this.buildTurnoutNumber,
          allowedDirection: this.buildCrossoverKind === "single" ? "up-to-down" : undefined,
        },
      ],
    };
    this.saveLocalDraft();
    this.renderAll();
    this.setBanner(
      `${node.name}に${this.buildCrossoverKind === "scissors" ? "両渡り" : "片渡り"} #${this.buildTurnoutNumber} を設置しました。`,
      "ok",
    );
  }

  private handleDeleteTarget(kind: "edge" | "node" | "crossover", id: string) {
    if (kind === "edge") {
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.filter((e) => e.id !== id),
      };
      if (this.selectedEdgeId === id) this.selectedEdgeId = this.trackGraph.edges[0]?.id ?? null;
    } else if (kind === "node") {
      this.trackGraph = {
        nodes: this.trackGraph.nodes.filter((n) => n.id !== id),
        edges: this.trackGraph.edges.filter((e) => e.fromNodeId !== id && e.toNodeId !== id),
        crossovers: this.trackGraph.crossovers.filter((x) => x.nodeId !== id),
      };
      if (this.selectedNodeId === id) this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
    } else {
      this.trackGraph = {
        ...this.trackGraph,
        crossovers: this.trackGraph.crossovers.filter((x) => x.id !== id),
      };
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
          next = {
            ...next,
            p0: worldPos,
            p1: { x: e.p1.x + dx, y: e.p1.y + dy },
          };
        }
        if (e.toNodeId === nodeId) {
          next = {
            ...next,
            p3: worldPos,
            p2: { x: e.p2.x + dx, y: e.p2.y + dy },
          };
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
    this.saveLocalDraft();
    this.renderCanvas();
  }

  private applyLoadedDocument(doc: TnetDocument) {
    this.stopLoop();
    this.demandMap = doc.demandMap;
    this.trackGraph = doc.trackGraph;
    this.timetable = doc.timetable;
    this.selectedEdgeId = doc.trackGraph.edges[0]?.id ?? null;
    this.selectedNodeId = doc.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
    this.selectedTrainId = doc.timetable.trains[0]?.id ?? null;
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
    const evalRes = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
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
        <button type="button" id="btn-new-map" title="新しいランダム連続需要マップを生成">新規マップ</button>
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
      this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
      this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.canvasRenderer?.fitToDemand(this.demandMap);
      this.resetSimulation();
      this.setBanner(`新規連続需要マップ（シード ${seed}）を生成しました。`, "info");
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
    const evalRes = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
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
    this.canvasRenderer?.updateOptions({
      tool: this.tool,
      buildTrackCount: this.buildTrackCount,
      buildStationLayout: this.buildStationLayout,
      buildDepotCapacity: this.buildDepotCapacity,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedTrainId: this.selectedTrainId,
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
    const evalRes = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
    el.innerHTML = `<div class="diagram-wrap">${renderDiagramSvg({
      graph: this.trackGraph,
      timetable: this.timetable,
      sim: this.simState,
      conflicts: evalRes.conflicts,
      selectedTrainId: this.selectedTrainId,
    })}</div>`;

    el.querySelectorAll<SVGElement>("[data-train-id]").forEach((node) => {
      node.addEventListener("click", () => {
        this.selectedTrainId = node.dataset.trainId ?? null;
        this.renderCanvas();
        this.renderDiagramPane();
      });
    });
  }

  private renderTimetablePane() {
    const el = this.root.querySelector("#bottom-body")!;
    const nodes = [...this.trackGraph.nodes]
      .filter((n) => n.kind === "station" || n.kind === "depot")
      .sort((a, b) => a.km - b.km);
    const depots = this.trackGraph.nodes.filter((n) => n.kind === "depot");

    const selectedTrain =
      this.timetable.trains.find((t) => t.id === this.selectedTrainId) ?? this.timetable.trains[0];
    if (selectedTrain && this.selectedTrainId !== selectedTrain.id) {
      this.selectedTrainId = selectedTrain.id;
    }

    const trainListRows = this.timetable.trains
      .map((tr) => {
        const firstName = this.trackGraph.nodes.find((n) => n.id === tr.stops[0]?.nodeId)?.name ?? "-";
        const lastName =
          this.trackGraph.nodes.find((n) => n.id === tr.stops[tr.stops.length - 1]?.nodeId)?.name ?? "-";
        return `<tr class="${tr.id === selectedTrain?.id ? "row-selected" : ""}" data-pick-train="${escapeHtml(tr.id)}" style="cursor:pointer">
          <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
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
              <td><input type="number" min="1" max="8" value="${s.platform}" data-stop-idx="${idx}" data-field="platform" style="width:46px;min-height:24px;padding:1px 4px"/></td>
              <td style="text-align:center"><input type="checkbox" data-stop-idx="${idx}" data-field="overtake" ${s.overtakeWait ? "checked" : ""}/></td>
            </tr>`;
          })
          .join("")
      : "";

    const nodeOptions = nodes
      .map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name)}${n.kind === "depot" ? " [車庫]" : ""}</option>`)
      .join("");
    const depotOptions =
      `<option value="">指定なし</option>` +
      depots.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join("");

    el.innerHTML = `
      <div class="split-grid">
        <div class="panel-section">
          <h3>列車一覧（${this.timetable.trains.length}本）</h3>
          <div style="max-height:175px;overflow:auto;margin-bottom:6px">
            <table class="ledger-table">
              <thead><tr><th>列番</th><th>種別</th><th>区間</th><th>始発</th></tr></thead>
              <tbody>${trainListRows || `<tr><td colspan="4">列車なし</td></tr>`}</tbody>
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
              <div class="field"><label for="ct-start">始発駅・車庫</label><select id="ct-start">${nodeOptions}</select></div>
              <div class="field"><label for="ct-end">終着駅・車庫</label><select id="ct-end">${nodeOptions}</select></div>
              <div class="field"><label for="ct-dep">始発時刻</label><input id="ct-dep" type="text" value="07:45:00"/></div>
              <div class="field"><label for="ct-set">編成ID</label><input id="ct-set" type="text" value="F${this.timetable.trains.length + 1}"/></div>
              <div class="field"><label for="ct-odepot">出庫車庫</label><select id="ct-odepot">${depotOptions}</select></div>
              <div class="field"><label for="ct-rdepot">入庫車庫</label><select id="ct-rdepot">${depotOptions}</select></div>
            </div>
            <div class="btn-row">
              <button type="submit" class="primary">列車を追加（途中駅発着可）</button>
              <button type="button" id="btn-auto-tt-mini">ダイヤ自動生成</button>
            </div>
          </form>
        </div>

        <div class="panel-section">
          <div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
            <h3 style="border:none;margin:0;padding:0">
              ${selectedTrain ? `駅別発着時刻: ${escapeHtml(selectedTrain.number)}（${trainClassLabel(selectedTrain.trainClass)} ${selectedTrain.cars}両）` : "列車を選択してください"}
            </h3>
            <div class="btn-row">
              <label class="tool-label"><input type="checkbox" id="chk-cascade-time" ${this.cascadeTimeEdit ? "checked" : ""}/>以降の時刻を連動シフト</label>
              ${selectedTrain ? `<button type="button" id="btn-del-train" class="danger">列車削除</button>` : ""}
            </div>
          </div>
          ${
            selectedTrain
              ? `<table class="ledger-table">
                   <thead><tr><th>駅・車庫</th><th>着時刻</th><th>発時刻</th><th>通過</th><th>番線</th><th>待避</th></tr></thead>
                   <tbody>${stopRows}</tbody>
                 </table>`
              : `<div class="info-box">左の列車一覧から編集対象を選択してください。</div>`
          }
          <p style="font-size:0.71rem;color:var(--ink-muted);margin:6px 0 0">
            列車はダイヤの余裕時分を使って速度を調整し、早着時も発車時刻まで待機します。遅延発生時は回復運転で最高許容速度まで引き上げます。
          </p>
        </div>
      </div>
    `;

    // 終着セレクトの初期値を末尾駅へ
    const ctEnd = el.querySelector("#ct-end") as HTMLSelectElement | null;
    if (ctEnd && nodes.length >= 2) {
      ctEnd.value = nodes[nodes.length - 1].id;
    }

    el.querySelectorAll<HTMLElement>("[data-pick-train]").forEach((row) => {
      row.addEventListener("click", () => {
        this.selectedTrainId = row.dataset.pickTrain ?? null;
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });

    el.querySelector("#chk-cascade-time")?.addEventListener("change", (e) => {
      this.cascadeTimeEdit = (e.target as HTMLInputElement).checked;
    });

    el.querySelector("#btn-auto-tt-mini")?.addEventListener("click", () => {
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner("ダイヤを自動生成しました（途中駅始発・回送・余裕時分含む）。", "ok");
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

    el.querySelector("#form-add-custom-train")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const trainClass = (el.querySelector("#ct-class") as HTMLSelectElement).value as TrainClass;
      const cars = Number((el.querySelector("#ct-cars") as HTMLSelectElement).value);
      const startNodeId = (el.querySelector("#ct-start") as HTMLSelectElement).value;
      const endNodeId = (el.querySelector("#ct-end") as HTMLSelectElement).value;
      const departSec = parseTimeToSec((el.querySelector("#ct-dep") as HTMLInputElement).value, 7 * 3600 + 2700);
      const trainsetId = (el.querySelector("#ct-set") as HTMLInputElement).value.trim() || undefined;
      const originDepotNodeId = (el.querySelector("#ct-odepot") as HTMLSelectElement).value || undefined;
      const returnDepotNodeId = (el.querySelector("#ct-rdepot") as HTMLSelectElement).value || undefined;
      const num = `${trainClass === "deadhead" ? "回" : trainClass === "express" ? "90" : trainClass === "rapid" ? "35" : "25"}${this.timetable.trains.length + 1}M`;

      const sched = createCustomTrainSchedule(this.trackGraph, {
        number: num,
        trainClass,
        cars,
        startNodeId,
        endNodeId,
        departSec,
        originDepotNodeId,
        returnDepotNodeId,
        trainsetId,
        isDeadhead: trainClass === "deadhead",
      });
      if (!sched) {
        this.setBanner("指定した始発・終着駅間が線路で接続されていません。", "danger");
        return;
      }
      this.timetable = { ...this.timetable, trains: [...this.timetable.trains, sched] };
      this.selectedTrainId = sched.id;
      this.resetSimulation();
      this.setBanner(`列車 ${sched.number}（${trainClassLabel(sched.trainClass)}・${sched.cars}両）を追加しました。`, "ok");
    });

    // 駅別発着時刻の編集反映
    if (selectedTrain) {
      el.querySelectorAll<HTMLInputElement>("[data-stop-idx]").forEach((inp) => {
        inp.addEventListener("change", () => {
          const idx = Number(inp.dataset.stopIdx);
          const field = inp.dataset.field!;
          const oldStop = selectedTrain.stops[idx];
          if (!oldStop) return;

          let patch: Parameters<typeof updateTrainStopTimes>[3] = {};
          if (field === "arr") {
            patch = { arrivalSec: parseTimeToSec(inp.value, oldStop.arrivalSec) };
          } else if (field === "dep") {
            patch = { departureSec: parseTimeToSec(inp.value, oldStop.departureSec) };
          } else if (field === "pass") {
            patch = { pass: inp.checked };
          } else if (field === "platform") {
            patch = { platform: Math.max(1, Number(inp.value) || 1) };
          } else if (field === "overtake") {
            patch = { overtakeWait: inp.checked };
          }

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

  private renderDispatchPane() {
    const el = this.root.querySelector("#bottom-body")!;
    const sim = this.simState;
    if (!sim) return;

    const depotChips = sim.depots
      .map((d) => {
        const name = this.trackGraph.nodes.find((n) => n.id === d.depotNodeId)?.name ?? d.depotNodeId;
        return `<span class="depot-chip ${d.overflow ? "overflow" : ""}">${escapeHtml(name)}: 留置 <strong class="num">${d.stabledTrainsetIds.length}/${d.capacity}</strong>${d.overflow ? "（超過）" : ""}</span>`;
      })
      .join("");

    const turnbackStations = this.trackGraph.nodes.filter((n) => n.kind === "station" && n.canTurnback);
    const passingStations = this.trackGraph.nodes.filter((n) => n.kind === "station" && n.hasPassingSiding);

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
        const midTurn = turnbackStations.find((s) => s.id !== tr.effectiveStops[0]?.nodeId);
        const passTarget = passingStations[0];
        return `<tr class="${rowCls}">
          <td class="num"><strong>${escapeHtml(tr.number)}</strong> ${trainClassLabel(tr.trainClass)} ${tr.cars}両</td>
          <td>${statusLabel(tr.status)} / ${escapeHtml(tr.limitReason)}</td>
          <td class="num">${Math.round(tr.speedKmh)} km/h</td>
          <td class="num">${delayMin >= 1 ? `+${delayMin}分` : "定時"}</td>
          <td class="action-cell">
            ${
              tr.cancelled || tr.status === "returned"
                ? `<span style="color:var(--ink-muted)">整理済</span>`
                : `
                <button type="button" data-dispatch="toggle-hold" data-train-id="${escapeHtml(tr.trainId)}">${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                ${passTarget ? `<button type="button" data-dispatch="passing" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(passTarget.id)}">待避変更</button>` : ""}
                <button type="button" data-dispatch="reorder" data-train-id="${escapeHtml(tr.trainId)}">先発順序</button>
                ${midTurn ? `<button type="button" data-dispatch="short-turn" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(midTurn.id)}">山切り</button>` : ""}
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
              stationNodeId: passingStations[0]?.id ?? this.trackGraph.nodes[0].id,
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
    const selectedNode =
      this.trackGraph.nodes.find((n) => n.id === this.selectedNodeId) ?? this.trackGraph.nodes[0];
    const evalRes = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);

    const curveCheck = selectedEdge
      ? evaluateEdgeCurvatureCorrection(selectedEdge, DEFAULT_MIN_ALLOWED_RADIUS_M)
      : null;

    const edgeOptions = this.trackGraph.edges
      .map(
        (e) =>
          `<option value="${escapeHtml(e.id)}" ${e.id === selectedEdge?.id ? "selected" : ""}>${escapeHtml(e.id)}（${trackCountLabel(e.tracks)} / R=${Number.isFinite(e.minCurveRadiusM) && e.minCurveRadiusM < 20000 ? `${Math.round(e.minCurveRadiusM)}m` : "直線"}）</option>`,
      )
      .join("");

    const nodeOptions = this.trackGraph.nodes
      .map(
        (n) =>
          `<option value="${escapeHtml(n.id)}" ${n.id === selectedNode?.id ? "selected" : ""}>${escapeHtml(n.name)}（${n.kind === "depot" ? "車庫" : n.kind === "station" ? "駅" : "分岐"}）</option>`,
      )
      .join("");

    const conflictHtml = evalRes.conflicts.length
      ? evalRes.conflicts
          .slice(0, 5)
          .map((c) => `<div class="warning-box">${escapeHtml(c.message)}</div>`)
          .join("")
      : `<div class="info-box">配線・車庫容量・ダイヤの致命的競合はありません。</div>`;

    const xoRows = this.trackGraph.crossovers
      .map((x) => {
        const n = this.trackGraph.nodes.find((nd) => nd.id === x.nodeId);
        return `<tr>
          <td>${escapeHtml(n?.name ?? x.nodeId)}</td>
          <td>${x.kind === "scissors" ? "両渡り" : "片渡り"}</td>
          <td class="num">#${x.turnoutNumber}</td>
          <td><button type="button" data-del-xo="${escapeHtml(x.id)}" style="min-height:22px;padding:1px 6px">削除</button></td>
        </tr>`;
      })
      .join("");

    el.innerHTML = `
      <div class="desktop-rec-note">
        ベジェ制御点の精密調整や新規複々線・渡り線構築はデスクトップ画面での操作を推奨します。
      </div>
      <div class="edit-grid">
        <div class="panel-section">
          <h3>自動生成・初期化</h3>
          <div class="btn-row" style="margin-bottom:6px">
            <button type="button" id="btn-auto-track" class="primary">路線を自動生成</button>
            <button type="button" id="btn-auto-timetable">ダイヤを自動生成</button>
            <button type="button" id="btn-clear-timetable">ダイヤ初期化</button>
          </div>
          ${conflictHtml}
        </div>

        <div class="panel-section">
          <h3>区間・3次ベジェ曲線（数値編集）</h3>
          <div class="field" style="margin-bottom:5px">
            <label for="sel-edge">編集対象区間</label>
            <select id="sel-edge">${edgeOptions}</select>
          </div>
          ${
            selectedEdge
              ? `<div class="field-grid">
                  <div class="field"><label for="ed-tracks">線路数</label>
                    <select id="ed-tracks">
                      <option value="1" ${selectedEdge.tracks === 1 ? "selected" : ""}>単線（1本）</option>
                      <option value="2" ${selectedEdge.tracks === 2 ? "selected" : ""}>複線（2本）</option>
                      <option value="4" ${selectedEdge.tracks === 4 ? "selected" : ""}>複々線（4本）</option>
                    </select>
                  </div>
                  <div class="field"><label for="ed-control">制御方式</label>
                    <select id="ed-control">
                      ${(["ATS", "ATC", "CBTC"] as ControlSystem[]).map((c) => `<option value="${c}" ${selectedEdge.controlSystem === c ? "selected" : ""}>${controlLabel(c)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="field"><label for="ed-grade">勾配 (‰)</label><input id="ed-grade" type="number" value="${selectedEdge.gradePermille}"/></div>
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
          <h3>駅ホーム構成・車庫容量</h3>
          <div class="field" style="margin-bottom:5px">
            <label for="ed-node">対象ノード</label>
            <select id="ed-node">${nodeOptions}</select>
          </div>
          ${
            selectedNode?.kind === "station"
              ? `<div class="field-grid">
                   <div class="field"><label for="ed-node-name">駅名</label><input id="ed-node-name" type="text" value="${escapeHtml(selectedNode.name)}"/></div>
                   <div class="field"><label for="ed-node-layout">ホーム構成</label>
                     <select id="ed-node-layout">
                       ${(["1p1t", "2p2t", "1p2t", "2p4t", "3p6t"] as StationLayout[]).map((l) => `<option value="${l}" ${(selectedNode.platformLayout ?? "2p2t") === l ? "selected" : ""}>${stationLayoutLabel(l)}</option>`).join("")}
                     </select>
                   </div>
                 </div>
                 <button type="button" id="btn-apply-node">駅設定を反映</button>`
              : selectedNode?.kind === "depot"
                ? `<div class="field-grid">
                     <div class="field"><label for="ed-node-name">車庫名</label><input id="ed-node-name" type="text" value="${escapeHtml(selectedNode.name)}"/></div>
                     <div class="field"><label for="ed-depot-cap">留置編成数</label><input id="ed-depot-cap" type="number" min="1" max="12" value="${selectedNode.stablingCapacity ?? 4}"/></div>
                   </div>
                   <button type="button" id="btn-apply-node">車庫設定を反映</button>`
                : `<div class="info-box">駅または車庫を選択すると構成を編集できます。</div>`
          }
        </div>

        <div class="panel-section">
          <h3>渡り線・分岐器</h3>
          <div class="field-grid">
            <div class="field"><label for="xo-kind">種別</label>
              <select id="xo-kind">
                <option value="single" ${this.buildCrossoverKind === "single" ? "selected" : ""}>片渡り</option>
                <option value="scissors" ${this.buildCrossoverKind === "scissors" ? "selected" : ""}>両渡り</option>
              </select>
            </div>
            <div class="field"><label for="xo-num">番数</label>
              <select id="xo-num">
                <option value="8" ${this.buildTurnoutNumber === 8 ? "selected" : ""}>#8 (35km/h)</option>
                <option value="10" ${this.buildTurnoutNumber === 10 ? "selected" : ""}>#10 (45km/h)</option>
                <option value="12" ${this.buildTurnoutNumber === 12 ? "selected" : ""}>#12 (55km/h)</option>
                <option value="16" ${this.buildTurnoutNumber === 16 ? "selected" : ""}>#16 (70km/h)</option>
              </select>
            </div>
          </div>
          <div style="max-height:110px;overflow:auto">
            <table class="ledger-table">
              <thead><tr><th>駅</th><th>種別</th><th>番数</th><th>操作</th></tr></thead>
              <tbody>${xoRows || `<tr><td colspan="4">未配置</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    el.querySelector("#btn-auto-track")?.addEventListener("click", () => {
      this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
      this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
      this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
      this.resetSimulation();
      this.setBanner("連続需要分布から路線網（単線/複線/複々線・駅・車庫）を自動生成しました。", "ok");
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
    el.querySelector("#ed-node")?.addEventListener("change", (e) => {
      this.selectedNodeId = (e.target as HTMLSelectElement).value;
      this.renderCanvas();
      this.renderTrackEditorPane();
    });
    el.querySelector("#xo-kind")?.addEventListener("change", (e) => {
      this.buildCrossoverKind = (e.target as HTMLSelectElement).value as CrossoverKind;
    });
    el.querySelector("#xo-num")?.addEventListener("change", (e) => {
      this.buildTurnoutNumber = Number((e.target as HTMLSelectElement).value) as TurnoutNumber;
    });

    el.querySelector("#btn-apply-edge")?.addEventListener("click", () => {
      if (!selectedEdge) return;
      const tracks = Number((el.querySelector("#ed-tracks") as HTMLSelectElement).value) as TrackCount;
      const controlSystem = (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem;
      const gradePermille = Number((el.querySelector("#ed-grade") as HTMLInputElement).value) || 0;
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
            ? refreshEdgeGeometry({ ...e, tracks, controlSystem, gradePermille, tempSlowLimitKmh, p1, p2 })
            : e,
        ),
      };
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
      const p1 = {
        x: selectedEdge.p0.x + ux * 80 + nx * 120,
        y: selectedEdge.p0.y + uy * 80 + ny * 120,
      };
      const p2 = {
        x: selectedEdge.p0.x + ux * 400 - nx * 700,
        y: selectedEdge.p0.y + uy * 400 - ny * 700,
      };
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.map((e) =>
          e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1, p2 }) : e,
        ),
      };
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
            ? refreshEdgeGeometry({
                ...e,
                p1: curveCheck.suggestedCorrection!.p1,
                p2: curveCheck.suggestedCorrection!.p2,
              })
            : e,
        ),
      };
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner("曲率補正案を適用しました。", "ok");
    });

    el.querySelector("#btn-apply-node")?.addEventListener("click", () => {
      if (!selectedNode) return;
      const name = (el.querySelector("#ed-node-name") as HTMLInputElement)?.value.trim() || selectedNode.name;
      if (selectedNode.kind === "station") {
        const layout = (el.querySelector("#ed-node-layout") as HTMLSelectElement).value as StationLayout;
        const spec = layoutSpec(layout);
        this.trackGraph = {
          ...this.trackGraph,
          nodes: this.trackGraph.nodes.map((n) =>
            n.id === selectedNode.id
              ? { ...n, name, platformLayout: layout, platformCount: spec.platforms, tracks: spec.tracks, hasPassingSiding: spec.hasPassingSiding }
              : n,
          ),
        };
      } else if (selectedNode.kind === "depot") {
        const cap = Math.max(1, Math.min(12, Number((el.querySelector("#ed-depot-cap") as HTMLInputElement).value) || 4));
        this.trackGraph = {
          ...this.trackGraph,
          nodes: this.trackGraph.nodes.map((n) =>
            n.id === selectedNode.id ? { ...n, name, stablingCapacity: cap, tracks: cap } : n,
          ),
        };
      }
      this.resetSimulation();
      this.setBanner(`「${name}」の設定を更新しました。`, "ok");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-del-xo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.handleDeleteTarget("crossover", btn.dataset.delXo!);
      });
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
