import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../core/autogen";
import {
  DEFAULT_MIN_ALLOWED_RADIUS_M,
  evaluateEdgeCurvatureCorrection,
  refreshEdgeGeometry,
  solveCubicConnection,
} from "../core/bezier";
import { generateRandomDemandMap, getPresetDemandMaps } from "../core/demand";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
  triggerRandomIncident,
} from "../core/simulation";
import { evaluateTimetableKpis } from "../core/timetable";
import { parseTnet, serializeTnetBinary, serializeTnetJson } from "../core/tnet";
import type {
  ControlSystem,
  CrossoverKind,
  DemandMap,
  DispatchAction,
  IncidentType,
  Point2D,
  SimulationState,
  Timetable,
  TnetDocument,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrainClass,
  TurnoutNumber,
} from "../core/types";
import { api, type AuthCredentialMeta, type AuthUser } from "./api";
import { renderDiagramSvg } from "./canvas/diagramSvg";
import { MapCanvasRenderer } from "./canvas/mapCanvas";
import { openAuthModal } from "./components/authModal";
import { openCloudModal } from "./components/cloudModal";
import {
  controlLabel,
  escapeHtml,
  formatClock,
  formatHm,
  incidentTypeLabel,
  parseHmToSec,
  statusLabel,
  trainClassLabel,
} from "./format";
import "./styles/main.css";

const DRAFT_STORAGE_KEY = "sujimia_local_draft_v1";

type BottomTab = "diagram" | "dispatch";
type MobileTab = "map" | "diagram" | "dispatch" | "edit";

class SujimiaApp {
  private root: HTMLElement;
  private presets = getPresetDemandMaps();

  private demandMap: DemandMap;
  private trackGraph: TrackGraph;
  private timetable: Timetable;
  private simState: SimulationState | null = null;

  private selectedEdgeId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedTrainId: string | null = null;

  private showDemand = true;
  private showCurvatureGuides = true;
  private showBlockMarkers = true;

  private bottomTab: BottomTab = "diagram";
  private mobileTab: MobileTab = "map";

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

  constructor(root: HTMLElement) {
    this.root = root;

    // ローカル下書きがあれば復元、なければ初期シナリオのみ読込（自動生成はプリセット初期配置）
    const defaultDemand = this.presets[0];
    this.demandMap = defaultDemand;
    this.trackGraph = autoGenerateTrackNetwork(defaultDemand);
    this.timetable = autoGenerateTimetable(defaultDemand, this.trackGraph);
    this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
    this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;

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
      }
    } catch {
      // 破損下書きは無視して既定値で起動
    }
  }

  private saveLocalDraft() {
    try {
      const doc = this.buildTnetDocument(this.demandMap.name);
      localStorage.setItem(DRAFT_STORAGE_KEY, serializeTnetJson(doc));
    } catch {
      // ストレージ容量超過時は無視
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
    if (this.playing) {
      this.stopLoop();
    } else {
      this.startLoop();
    }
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
      if (this.bottomTab === "diagram" || this.mobileTab === "diagram") {
        this.renderDiagramPane();
      }
      if (this.bottomTab === "dispatch" || this.mobileTab === "dispatch") {
        this.renderDispatchPane();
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

        <nav class="mobile-tabs" aria-label="表示切替">
          <button type="button" data-mobile-tab="map" class="active">運行観察</button>
          <button type="button" data-mobile-tab="diagram">スジ図</button>
          <button type="button" data-mobile-tab="dispatch">運行整理</button>
          <button type="button" data-mobile-tab="edit">簡易編成</button>
        </nav>

        <main class="workspace">
          <section id="map-pane" class="pane map-pane mobile-visible" aria-label="路線・需要マップ">
            <div class="pane-header">
              <h2 class="pane-title">路線図・3次ベジェ曲率半径 R</h2>
              <div class="btn-row" style="margin:0">
                <label style="font-size:0.75rem;display:inline-flex;align-items:center;gap:3px"><input type="checkbox" id="chk-demand" checked/>需要OD</label>
                <label style="font-size:0.75rem;display:inline-flex;align-items:center;gap:3px"><input type="checkbox" id="chk-guides" checked/>接円ガイド</label>
                <label style="font-size:0.75rem;display:inline-flex;align-items:center;gap:3px"><input type="checkbox" id="chk-blocks" checked/>閉塞占有</label>
                <button type="button" id="btn-zoom-in" aria-label="拡大" style="min-height:28px;padding:2px 7px">＋</button>
                <button type="button" id="btn-zoom-out" aria-label="縮小" style="min-height:28px;padding:2px 7px">－</button>
                <button type="button" id="btn-zoom-reset" aria-label="全体表示" style="min-height:28px;padding:2px 7px">全体</button>
              </div>
            </div>
            <div class="canvas-wrap">
              <canvas id="track-canvas" tabindex="0" aria-label="路線マップキャンバス。矢印キーで移動、プラス/マイナスで拡大縮小、0でリセット"></canvas>
              <div class="canvas-legend">
                <span><span class="legend-swatch" style="background:#2C4A5E"></span>R≥800m</span>
                <span><span class="legend-swatch" style="background:#2A6B52"></span>450–799m</span>
                <span><span class="legend-swatch" style="background:#9C6E21"></span>250–449m</span>
                <span><span class="legend-swatch" style="background:#B35224"></span>160–249m</span>
                <span><span class="legend-swatch" style="background:#8F2D27"></span>R&lt;160m（警告）</span>
              </div>
            </div>
          </section>

          <aside id="inspector-pane" class="pane inspector-pane" aria-label="設計・ダイヤ編集パネル">
            <div class="pane-header">
              <h2 class="pane-title">配線・曲線・ダイヤ編成</h2>
            </div>
            <div id="inspector-body" class="pane-body"></div>
          </aside>

          <section id="bottom-pane" class="pane bottom-pane" aria-label="スジ図・運行整理パネル">
            <div class="pane-header">
              <div class="bottom-tabs" role="tablist">
                <button type="button" role="tab" data-bottom-tab="diagram" class="active">スジ図（ダイヤグラム）</button>
                <button type="button" role="tab" data-bottom-tab="dispatch">トラブル・運行整理</button>
              </div>
              <div class="btn-row" style="margin:0">
                <select id="sel-incident-type" aria-label="トラブル種別" style="min-height:30px;padding:2px 6px;font-size:0.76rem">
                  <option value="RANDOM">ランダム支障</option>
                  <option value="PASSENGER_SURGE">旅客集中</option>
                  <option value="VEHICLE_FAULT">車両故障</option>
                  <option value="EMERGENCY_STOP">非常停止ボタン</option>
                  <option value="SIGNAL_POINT_FAULT">信号・ポイント故障</option>
                  <option value="LINE_SUSPENSION">線区不通（強風規制）</option>
                </select>
                <button type="button" id="btn-trigger-incident" class="danger" style="min-height:30px;padding:4px 10px">トラブル発生</button>
              </div>
            </div>
            <div id="bottom-body" class="pane-body"></div>
          </section>
        </main>

        <input id="tnet-file-input" type="file" accept=".tnet,.json,application/json,application/octet-stream" class="sr-only" />
        <footer class="footer-note">
          スジミア（Sujimia）｜資金繰り・段階アンロック・OAuth・3D描画なし。現実の保安装置・運転整理を参考にした軽量2Dシミュレーター（実運用システムと完全一致するものではありません）。
        </footer>
      </div>
    `;

    // 表示オプション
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

    // 下部タブ切替
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.bottomTab = btn.dataset.bottomTab as BottomTab;
        this.root.querySelectorAll("[data-bottom-tab]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        this.renderBottomPane();
      });
    });

    // モバイルタブ切替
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
      if (window.innerWidth < 960) {
        this.mobileTab = "dispatch";
        this.syncMobilePaneVisibility();
      }
      this.root.querySelectorAll("[data-bottom-tab]").forEach((b) => {
        b.classList.toggle("active", (b as HTMLButtonElement).dataset.bottomTab === "dispatch");
      });
      this.setBanner(`支障発生: ${last.title} — ${last.description}`, "danger");
      this.renderAll();
    });

    // .tnet インポート処理
    const fileInput = this.root.querySelector("#tnet-file-input") as HTMLInputElement;
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = await parseTnet(buf);
      if (!parsed.ok) {
        // エラー時は現行キャンバス状態を一切破壊しない
        this.setBanner(`インポート失敗（既存路線は保持）: ${parsed.error}`, "danger");
        return;
      }
      this.applyLoadedDocument(parsed.document);
      this.setBanner(
        `.tnet 読込完了（形式: ${parsed.formatDetected} / 路線: ${parsed.document.name}）。`,
        "ok",
      );
    });

    // キーボードショートカット（Spaceで再生/停止）
    window.addEventListener("keydown", (e) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === " ") {
        e.preventDefault();
        this.togglePlay();
      }
    });

    window.addEventListener("resize", () => this.renderCanvas());
  }

  private syncMobilePaneVisibility() {
    this.root.querySelectorAll("[data-mobile-tab]").forEach((b) => {
      b.classList.toggle("active", (b as HTMLButtonElement).dataset.mobileTab === this.mobileTab);
    });
    const mapPane = this.root.querySelector("#map-pane")!;
    const inspectorPane = this.root.querySelector("#inspector-pane")!;
    const bottomPane = this.root.querySelector("#bottom-pane")!;
    mapPane.classList.toggle("mobile-visible", this.mobileTab === "map");
    inspectorPane.classList.toggle("mobile-visible", this.mobileTab === "edit");
    bottomPane.classList.toggle(
      "mobile-visible",
      this.mobileTab === "diagram" || this.mobileTab === "dispatch",
    );
    if (this.mobileTab === "diagram") {
      this.bottomTab = "diagram";
      this.renderBottomPane();
    } else if (this.mobileTab === "dispatch") {
      this.bottomTab = "dispatch";
      this.renderBottomPane();
    } else if (this.mobileTab === "map") {
      this.renderCanvas();
    }
  }

  private initCanvas() {
    const canvas = this.root.querySelector("#track-canvas") as HTMLCanvasElement;
    this.canvasRenderer = new MapCanvasRenderer(canvas, {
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
        this.renderInspector();
      },
      onSelectNode: (nodeId) => {
        this.selectedNodeId = nodeId;
        this.canvasRenderer?.updateOptions({ selectedNodeId: nodeId });
        this.renderCanvas();
        this.renderInspector();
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
    });
  }

  private updateEdgeControlPoint(edgeId: string, which: "p1" | "p2", worldPos: Point2D) {
    this.trackGraph = {
      ...this.trackGraph,
      edges: this.trackGraph.edges.map((e) => {
        if (e.id !== edgeId) return e;
        return refreshEdgeGeometry({ ...e, [which]: worldPos });
      }),
    };
    this.saveLocalDraft();
    this.renderCanvas();
    this.renderInspector();
  }

  private applyLoadedDocument(doc: TnetDocument) {
    this.stopLoop();
    this.demandMap = doc.demandMap;
    this.trackGraph = doc.trackGraph;
    this.timetable = doc.timetable;
    this.selectedEdgeId = doc.trackGraph.edges[0]?.id ?? null;
    this.selectedNodeId = doc.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.canvasRenderer?.fitToDemand(this.demandMap);
    this.saveLocalDraft();
    this.renderAll();
  }

  private renderAll() {
    this.renderTopbar();
    this.renderBanners();
    this.renderCanvas();
    this.renderInspector();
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
    const scenarioOptions = this.presets
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${p.id === this.demandMap.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`,
      )
      .join("");

    const phase1Badge = evalRes.isPhase1Complete
      ? `<span class="badge-ok" data-testid="phase1-badge">ダイヤ目標 達成</span>`
      : `<span class="badge-warn" data-testid="phase1-badge">ダイヤ編成中</span>`;

    const phase2Badge = sim?.phase2Complete
      ? `<span class="badge-ok" data-testid="phase2-badge">運行整理 完了</span>`
      : (sim?.kpi.activeIncidentCount ?? 0) > 0
        ? `<span class="badge-danger" data-testid="phase2-badge">支障対応中 (${sim?.kpi.activeIncidentCount})</span>`
        : "";

    el.innerHTML = `
      <div class="brand-group">
        <h1 class="brand-title">スジミア</h1>
        <span class="brand-sub">Sujimia</span>
        ${phase1Badge}
        ${phase2Badge}
      </div>

      <div class="topbar-kpis">
        <span class="kpi-chip"><span class="kpi-chip-label">時刻</span><span class="kpi-chip-value" id="kpi-clock">${formatClock(sim?.timeSec ?? this.timetable.startSec)}</span></span>
        <span class="kpi-chip"><span class="kpi-chip-label">輸送率</span><span class="kpi-chip-value">${Math.round(evalRes.transportAchievementRate * 100)}%</span></span>
        <span class="kpi-chip"><span class="kpi-chip-label">時間目標</span><span class="kpi-chip-value">${Math.round(evalRes.travelTimeAchievementRate * 100)}%</span></span>
        <span class="kpi-chip"><span class="kpi-chip-label">定時率</span><span class="kpi-chip-value" id="kpi-ontime">${Math.round((sim?.kpi.onTimeRate ?? 1) * 100)}%</span></span>
        <span class="kpi-chip"><span class="kpi-chip-label">平均遅延</span><span class="kpi-chip-value" id="kpi-delay">${Math.round((sim?.kpi.avgDelaySec ?? 0) / 60)}分${Math.round((sim?.kpi.avgDelaySec ?? 0) % 60)}秒</span></span>
      </div>

      <div class="topbar-controls">
        <select id="sel-scenario" aria-label="需要マップ切替">
          ${scenarioOptions}
          <option value="__random__">新規ランダム需要マップ</option>
        </select>
        <button type="button" id="btn-play" class="${this.playing ? "active" : "brass"}">${this.playing ? "一時停止" : "運行再生"}</button>
        <select id="sel-speed" aria-label="再生倍率">
          ${[1, 5, 15, 60].map((v) => `<option value="${v}" ${this.speedMultiplier === v ? "selected" : ""}>${v}x</option>`).join("")}
        </select>
        <button type="button" id="btn-reset-sim" class="ghost-dark">初期化</button>
        <button type="button" id="btn-fps" class="ghost-dark" title="描画フレームレート上限">${this.fpsCap}fps</button>
        <button type="button" id="btn-export-tnet" class="ghost-dark">.tnet 出力</button>
        <button type="button" id="btn-import-tnet" class="ghost-dark">.tnet 読込</button>
        <button type="button" id="btn-cloud" class="ghost-dark">クラウド</button>
        <button type="button" id="btn-auth" class="ghost-dark">${this.currentUser ? escapeHtml(this.currentUser.displayName) : "ログイン"}</button>
      </div>
    `;

    el.querySelector("#sel-scenario")?.addEventListener("change", (e) => {
      const val = (e.target as HTMLSelectElement).value;
      const nextDemand =
        val === "__random__"
          ? generateRandomDemandMap()
          : this.presets.find((p) => p.id === val) ?? this.presets[0];
      this.demandMap = nextDemand;
      this.trackGraph = autoGenerateTrackNetwork(nextDemand);
      this.timetable = autoGenerateTimetable(nextDemand, this.trackGraph);
      this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
      this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
      this.canvasRenderer?.fitToDemand(nextDemand);
      this.resetSimulation();
      this.setBanner(`需要マップ「${nextDemand.name}」を読み込みました。`, "info");
    });

    el.querySelector("#btn-play")?.addEventListener("click", () => this.togglePlay());
    el.querySelector("#sel-speed")?.addEventListener("change", (e) => {
      this.speedMultiplier = Number((e.target as HTMLSelectElement).value);
    });
    el.querySelector("#btn-reset-sim")?.addEventListener("click", () => {
      this.resetSimulation();
      this.setBanner("運行シミュレーションを始発時刻にリセットしました。", "info");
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
      this.setBanner(`.tnet ファイル（${Math.round(bin.byteLength / 1024 * 10) / 10} KB, gzip圧縮）を出力しました。`, "ok");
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
        `<div class="notice-banner ${this.bannerKind === "info" ? "" : this.bannerKind}" role="alert" data-testid="status-banner">
          <span>${escapeHtml(this.bannerMsg)}</span>
          <button type="button" id="btn-dismiss-banner" style="min-height:26px;padding:2px 8px">閉じる</button>
        </div>`,
      );
    }

    if (evalRes.isPhase1Complete && !this.simState?.phase2Complete) {
      items.push(
        `<div class="notice-banner ok" data-testid="phase1-complete-banner">
          <span><strong>ダイヤ作成フェーズ達成</strong>：輸送達成率 ${Math.round(evalRes.transportAchievementRate * 100)}%・移動時間目標達成率 ${Math.round(evalRes.travelTimeAchievementRate * 100)}%（致命競合 0 件）。「運行再生」や「トラブル発生」で運行整理へ進めます。</span>
        </div>`,
      );
    }

    if (this.simState?.phase2Complete) {
      const reasonText =
        this.simState.phase2Reason === "all_returned"
          ? "全列車の運行終了・車庫帰着"
          : "定時運行率85%以上・平均遅延90秒以内を維持";
      items.push(
        `<div class="notice-banner ok" data-testid="phase2-complete-banner">
          <span><strong>運行整理フェーズ完了</strong>：${reasonText}を達成しました。</span>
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
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedTrainId: this.selectedTrainId,
    });
    this.canvasRenderer?.render(this.demandMap, this.trackGraph, this.simState);
  }

  private renderInspector() {
    const el = this.root.querySelector("#inspector-body")!;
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
          `<option value="${escapeHtml(e.id)}" ${e.id === selectedEdge?.id ? "selected" : ""}>${escapeHtml(e.id)}（R=${Number.isFinite(e.minCurveRadiusM) && e.minCurveRadiusM < 20000 ? `${Math.round(e.minCurveRadiusM)}m` : "直線"} / ${e.controlSystem}）</option>`,
      )
      .join("");

    const nodeOptions = this.trackGraph.nodes
      .map(
        (n) =>
          `<option value="${escapeHtml(n.id)}" ${n.id === selectedNode?.id ? "selected" : ""}>${escapeHtml(n.name)}（${n.kind === "depot" ? "車庫" : "駅"}）</option>`,
      )
      .join("");

    const conflictHtml = evalRes.conflicts.length
      ? evalRes.conflicts
          .slice(0, 4)
          .map((c) => `<div class="warning-box">${escapeHtml(c.message)}</div>`)
          .join("")
      : `<div class="info-box">配線・ダイヤの致命的な競合はありません。</div>`;

    const xoRows = this.trackGraph.crossovers
      .map((x) => {
        const n = this.trackGraph.nodes.find((nd) => nd.id === x.nodeId);
        return `<tr>
          <td>${escapeHtml(n?.name ?? x.nodeId)}</td>
          <td>${x.kind === "scissors" ? "両渡り" : "片渡り"}</td>
          <td class="num">#${x.turnoutNumber}</td>
          <td><button type="button" data-del-xo="${escapeHtml(x.id)}" style="min-height:24px;padding:1px 6px">削除</button></td>
        </tr>`;
      })
      .join("");

    el.innerHTML = `
      <div class="desktop-rec-note">
        ベジェ制御点の精密調整や新規複線・渡り線構築はデスクトップ画面での操作を推奨します（自動生成や簡易操作はモバイルでも利用できます）。
      </div>

      <div class="section-block">
        <h3 class="section-title">自動生成（独立実行・省略可）</h3>
        <div class="btn-row">
          <button type="button" id="btn-auto-track" class="primary">路線を自動生成</button>
          <button type="button" id="btn-auto-timetable" class="brass">ダイヤを自動生成</button>
        </div>
        <div class="btn-row">
          <button type="button" id="btn-clear-timetable">ダイヤ初期化</button>
          <button type="button" id="btn-add-station">新規駅を追加・接続</button>
        </div>
      </div>

      <div class="section-block">
        <h3 class="section-title">区間・3次ベジェ曲線編集（数値代替）</h3>
        <div class="field" style="margin-bottom:6px">
          <label for="sel-edge">編集対象区間</label>
          <select id="sel-edge">${edgeOptions}</select>
        </div>
        ${
          selectedEdge
            ? `
          <div class="field-grid">
            <div class="field"><label for="ed-control">制御方式</label>
              <select id="ed-control">
                ${(["ATS", "ATC", "CBTC"] as ControlSystem[]).map((c) => `<option value="${c}" ${selectedEdge.controlSystem === c ? "selected" : ""}>${controlLabel(c)}</option>`).join("")}
              </select>
            </div>
            <div class="field"><label for="ed-tracks">線路数</label>
              <select id="ed-tracks">
                <option value="2" ${selectedEdge.tracks === 2 ? "selected" : ""}>複線</option>
                <option value="1" ${selectedEdge.tracks === 1 ? "selected" : ""}>単線</option>
              </select>
            </div>
            <div class="field"><label for="ed-grade">勾配 (‰)</label><input id="ed-grade" type="number" step="1" value="${selectedEdge.gradePermille}"/></div>
            <div class="field"><label for="ed-slow">臨時徐行 (km/h, 空で解除)</label><input id="ed-slow" type="number" min="15" max="130" value="${selectedEdge.tempSlowLimitKmh ?? ""}"/></div>
            <div class="field"><label for="ed-p1x">制御点 P1.x (m)</label><input id="ed-p1x" type="number" step="50" value="${Math.round(selectedEdge.p1.x)}"/></div>
            <div class="field"><label for="ed-p1y">制御点 P1.y (m)</label><input id="ed-p1y" type="number" step="50" value="${Math.round(selectedEdge.p1.y)}"/></div>
            <div class="field"><label for="ed-p2x">制御点 P2.x (m)</label><input id="ed-p2x" type="number" step="50" value="${Math.round(selectedEdge.p2.x)}"/></div>
            <div class="field"><label for="ed-p2y">制御点 P2.y (m)</label><input id="ed-p2y" type="number" step="50" value="${Math.round(selectedEdge.p2.y)}"/></div>
          </div>
          <div class="field-grid">
            <div class="field"><label for="ed-target-r">目標曲率半径 R (m)</label><input id="ed-target-r" type="number" min="80" max="2000" value="500"/></div>
            <div class="field" style="justify-content:flex-end"><button type="button" id="btn-apply-edge">区間設定を反映</button></div>
          </div>
          <div class="btn-row">
            <button type="button" id="btn-solve-r">目標Rで曲線を再算出</button>
            <button type="button" id="btn-test-tight">急曲線テスト(R&lt;160m)</button>
          </div>
          ${
            curveCheck?.warning && curveCheck.suggestedCorrection
              ? `<div class="warning-box">
                   <strong>曲率警告：</strong>${escapeHtml(curveCheck.warning.message)}<br/>
                   ${escapeHtml(curveCheck.suggestedCorrection.description)}<br/>
                   <button type="button" id="btn-apply-correction" class="brass" style="margin-top:4px;min-height:28px">補正案を適用</button>
                 </div>`
              : `<div class="info-box">最小曲率半径: <span class="num"><strong>${Number.isFinite(selectedEdge.minCurveRadiusM) && selectedEdge.minCurveRadiusM < 20000 ? `${Math.round(selectedEdge.minCurveRadiusM)} m` : "直線"}</strong></span> / 全長: <span class="num">${selectedEdge.lengthM} m</span> / 閉塞数: <span class="num">${selectedEdge.blockCount}</span></div>`
          }
        `
            : ""
        }
      </div>

      <div class="section-block">
        <h3 class="section-title">渡り線・分岐器（進路照査）</h3>
        <div class="field-grid">
          <div class="field"><label for="xo-node">配置駅</label><select id="xo-node">${nodeOptions}</select></div>
          <div class="field"><label for="xo-kind">種別</label>
            <select id="xo-kind">
              <option value="single">片渡り</option>
              <option value="scissors">両渡り（シーサス）</option>
            </select>
          </div>
          <div class="field"><label for="xo-num">番数</label>
            <select id="xo-num">
              <option value="8">#8（35km/h）</option>
              <option value="10">#10（45km/h）</option>
              <option value="12" selected>#12（55km/h）</option>
              <option value="16">#16（70km/h）</option>
            </select>
          </div>
          <div class="field" style="justify-content:flex-end"><button type="button" id="btn-add-xo">渡り線を追加</button></div>
        </div>
        <table class="ledger-table">
          <thead><tr><th>駅</th><th>種別</th><th>番数</th><th>操作</th></tr></thead>
          <tbody>${xoRows || `<tr><td colspan="4">未配置</td></tr>`}</tbody>
        </table>
      </div>

      <div class="section-block">
        <h3 class="section-title">ダイヤ検証・列車追加</h3>
        ${conflictHtml}
        <form id="form-add-train" style="margin-top:6px">
          <div class="field-grid">
            <div class="field"><label for="tr-class">種別</label>
              <select id="tr-class">
                <option value="local">普通</option>
                <option value="rapid">快速</option>
                <option value="express">特急</option>
              </select>
            </div>
            <div class="field"><label for="tr-dir">方向</label>
              <select id="tr-dir">
                <option value="outbound">下り</option>
                <option value="inbound">上り</option>
              </select>
            </div>
            <div class="field"><label for="tr-dep">始発時刻</label><input id="tr-dep" type="time" value="07:45"/></div>
            <div class="field" style="justify-content:flex-end"><button type="submit">列車を追加</button></div>
          </div>
        </form>
      </div>
    `;

    el.querySelector("#btn-auto-track")?.addEventListener("click", () => {
      this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
      this.selectedEdgeId = this.trackGraph.edges[1]?.id ?? this.trackGraph.edges[0]?.id ?? null;
      this.selectedNodeId = this.trackGraph.nodes.find((n) => n.kind === "station")?.id ?? null;
      this.resetSimulation();
      this.setBanner("需要分布から路線網・渡り線・3次ベジェ軌道を自動生成しました。", "ok");
    });

    el.querySelector("#btn-auto-timetable")?.addEventListener("click", () => {
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.resetSimulation();
      this.setBanner("現行配線に基づき、競合回避・緩急接続を考慮したダイヤを自動生成しました。", "ok");
    });

    el.querySelector("#btn-clear-timetable")?.addEventListener("click", () => {
      this.timetable = { startSec: 7 * 3600, endSec: 9 * 3600 + 30 * 60, trains: [] };
      this.resetSimulation();
      this.setBanner("ダイヤを初期化しました。手動追加または自動生成を実行できます。", "info");
    });

    el.querySelector("#btn-add-station")?.addEventListener("click", () => {
      const stations = this.trackGraph.nodes.filter((n) => n.kind === "station").sort((a, b) => a.km - b.km);
      const last = stations[stations.length - 1];
      if (!last) return;
      const newId = `n-st-ext-${stations.length + 1}`;
      const newPos = {
        x: Math.min(this.demandMap.widthMeters - 400, last.position.x + 1100),
        y: Math.max(500, Math.min(this.demandMap.heightMeters - 500, last.position.y - 320)),
      };
      const solved = solveCubicConnection({
        start: last.position,
        startTangent: { x: 1, y: 0 },
        end: newPos,
        minAllowedRadiusM: DEFAULT_MIN_ALLOWED_RADIUS_M,
      });
      const newEdge: TrackEdge = refreshEdgeGeometry({
        id: `e-ext-${this.trackGraph.edges.length + 1}`,
        fromNodeId: last.id,
        toNodeId: newId,
        p0: solved.p0,
        p1: solved.p1,
        p2: solved.p2,
        p3: solved.p3,
        tracks: 2,
        gradePermille: 8,
        controlSystem: "ATS",
        maxSpeedKmh: 110,
        minCurveRadiusM: solved.minRadiusM,
        lengthM: solved.lengthM,
        blockCount: 2,
      });
      const newNode: TrackNode = {
        id: newId,
        name: `新延伸駅${stations.length + 1}`,
        kind: "station",
        position: newPos,
        tracks: 2,
        hasPassingSiding: false,
        canTurnback: true,
        km: Number((last.km + newEdge.lengthM / 1000).toFixed(2)),
      };
      this.trackGraph = {
        ...this.trackGraph,
        nodes: [...this.trackGraph.nodes, newNode],
        edges: [...this.trackGraph.edges, newEdge],
      };
      this.selectedEdgeId = newEdge.id;
      this.selectedNodeId = newNode.id;
      this.resetSimulation();
      this.setBanner(`既存線路「${last.name}」から「${newNode.name}」へ延伸接続しました。`, "ok");
    });

    el.querySelector("#sel-edge")?.addEventListener("change", (e) => {
      this.selectedEdgeId = (e.target as HTMLSelectElement).value;
      this.renderCanvas();
      this.renderInspector();
    });

    el.querySelector("#btn-apply-edge")?.addEventListener("click", () => {
      if (!selectedEdge) return;
      const controlSystem = (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem;
      const tracks = Number((el.querySelector("#ed-tracks") as HTMLSelectElement).value) as 1 | 2;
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
            ? refreshEdgeGeometry({
                ...e,
                controlSystem,
                tracks,
                gradePermille,
                tempSlowLimitKmh,
                p1,
                p2,
              })
            : e,
        ),
      };
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner(`区間 ${selectedEdge.id} の設定・3次ベジェ制御点を反映しました。`, "ok");
    });

    el.querySelector("#btn-solve-r")?.addEventListener("click", () => {
      if (!selectedEdge) return;
      const targetRadiusM = Number((el.querySelector("#ed-target-r") as HTMLInputElement).value) || 500;
      const solved = solveCubicConnection({
        start: selectedEdge.p0,
        startTangent: {
          x: selectedEdge.p1.x - selectedEdge.p0.x,
          y: selectedEdge.p1.y - selectedEdge.p0.y,
        },
        end: selectedEdge.p3,
        endTangent: {
          x: selectedEdge.p3.x - selectedEdge.p2.x,
          y: selectedEdge.p3.y - selectedEdge.p2.y,
        },
        targetRadiusM,
        minAllowedRadiusM: DEFAULT_MIN_ALLOWED_RADIUS_M,
      });
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.map((e) =>
          e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1: solved.p1, p2: solved.p2 }) : e,
        ),
      };
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner(
        solved.warning ? solved.warning.message : `目標半径 R=${targetRadiusM}m 付近へ曲線を更新しました。`,
        solved.warning ? "warn" : "ok",
      );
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

    el.querySelector("#btn-add-xo")?.addEventListener("click", () => {
      const nodeId = (el.querySelector("#xo-node") as HTMLSelectElement).value;
      const kind = (el.querySelector("#xo-kind") as HTMLSelectElement).value as CrossoverKind;
      const turnoutNumber = Number((el.querySelector("#xo-num") as HTMLSelectElement).value) as TurnoutNumber;
      this.trackGraph = {
        ...this.trackGraph,
        crossovers: [
          ...this.trackGraph.crossovers,
          {
            id: `xo-${Date.now()}`,
            nodeId,
            kind,
            turnoutNumber,
            allowedDirection: kind === "single" ? "up-to-down" : undefined,
          },
        ],
      };
      this.saveLocalDraft();
      this.renderAll();
      this.setBanner(`${kind === "scissors" ? "両渡り" : "片渡り"} #${turnoutNumber} を配置しました。`, "ok");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-del-xo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.delXo!;
        this.trackGraph = {
          ...this.trackGraph,
          crossovers: this.trackGraph.crossovers.filter((x) => x.id !== id),
        };
        this.saveLocalDraft();
        this.renderAll();
      });
    });

    el.querySelector("#form-add-train")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const stations = this.trackGraph.nodes.filter((n) => n.kind === "station").sort((a, b) => a.km - b.km);
      if (stations.length < 2) return;
      const trainClass = (el.querySelector("#tr-class") as HTMLSelectElement).value as TrainClass;
      const direction = (el.querySelector("#tr-dir") as HTMLSelectElement).value as "outbound" | "inbound";
      const depSec = parseHmToSec((el.querySelector("#tr-dep") as HTMLInputElement).value, 7 * 3600 + 2700);
      const seq = direction === "outbound" ? stations : [...stations].reverse();
      let t = depSec;
      const stops = seq.map((st, idx) => {
        const pass = trainClass === "express" && idx > 0 && idx < seq.length - 1 && !st.hasPassingSiding;
        const dwell = pass ? 0 : 30;
        if (idx > 0) t += trainClass === "express" ? 130 : trainClass === "rapid" ? 150 : 180;
        const s = {
          nodeId: st.id,
          arrivalSec: t,
          departureSec: t + dwell,
          pass,
          platform: direction === "outbound" ? 2 : 3,
          turnback: idx === seq.length - 1,
        };
        t += dwell;
        return s;
      });
      const num = `${trainClass === "express" ? "90" : trainClass === "rapid" ? "35" : "15"}${this.timetable.trains.length + 1}M`;
      this.timetable = {
        ...this.timetable,
        trains: [
          ...this.timetable.trains,
          {
            id: `tr-manual-${Date.now()}`,
            number: num,
            name: `${trainClassLabel(trainClass)} ${num}`,
            trainClass,
            direction,
            cars: trainClass === "local" ? 4 : 6,
            capacity: trainClass === "local" ? 580 : 870,
            stops,
          },
        ],
      };
      this.resetSimulation();
      this.setBanner(`列車 ${num} をダイヤに追加しました。`, "ok");
    });
  }

  private renderBottomPane() {
    if (this.bottomTab === "diagram") {
      this.renderDiagramPane();
    } else {
      this.renderDispatchPane();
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

  private renderDispatchPane() {
    const el = this.root.querySelector("#bottom-body")!;
    const sim = this.simState;
    if (!sim) return;

    const turnbackStations = this.trackGraph.nodes.filter((n) => n.kind === "station" && n.canTurnback);
    const passingStations = this.trackGraph.nodes.filter((n) => n.kind === "station" && n.hasPassingSiding);

    const incHtml = sim.incidents.length
      ? sim.incidents
          .slice()
          .reverse()
          .map(
            (inc) => `<div class="incident-card ${inc.resolved ? "resolved" : ""}">
              <div>
                <strong>${inc.resolved ? "【復旧】" : "【支障】"}${escapeHtml(inc.title)}</strong>
                <span style="font-size:0.74rem;color:var(--muted)">（${incidentTypeLabel(inc.type)}）</span><br/>
                <span style="font-size:0.78rem">${escapeHtml(inc.description)}</span>
              </div>
              ${
                !inc.resolved && inc.type === "EMERGENCY_STOP"
                  ? `<button type="button" class="primary" data-clear-inc="${escapeHtml(inc.id)}">安全確認・抑止解除</button>`
                  : ""
              }
            </div>`,
          )
          .join("")
      : `<div class="info-box">現在有効なトラブルはありません。右上の「トラブル発生」ボタンから支障訓練を開始できます。</div>`;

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
          <td class="num"><strong>${escapeHtml(tr.number)}</strong><br/>${trainClassLabel(tr.trainClass)}</td>
          <td>${statusLabel(tr.status)}<br/><span style="font-size:0.7rem;color:var(--muted)">${escapeHtml(tr.limitReason)}</span></td>
          <td class="num">${Math.round(tr.speedKmh)} km/h</td>
          <td class="num">${delayMin >= 1 ? `+${delayMin}分` : "定時"}</td>
          <td class="action-cell">
            ${
              tr.cancelled || tr.status === "returned"
                ? `<span style="color:var(--muted);font-size:0.72rem">整理済</span>`
                : `
                <button type="button" data-dispatch="toggle-hold" data-train-id="${escapeHtml(tr.trainId)}">${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                ${passTarget ? `<button type="button" data-dispatch="passing" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(passTarget.id)}">待避変更</button>` : ""}
                <button type="button" data-dispatch="reorder" data-train-id="${escapeHtml(tr.trainId)}">先発順序</button>
                ${midTurn ? `<button type="button" data-dispatch="short-turn" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(midTurn.id)}">山切り</button>` : ""}
                ${tr.faulted ? `<button type="button" class="brass" data-dispatch="swap" data-train-id="${escapeHtml(tr.trainId)}">車両差替</button>` : ""}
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
        (l) =>
          `<li><span class="num" style="color:var(--muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
      )
      .join("");

    el.innerHTML = `
      ${incHtml}
      <table class="ledger-table">
        <thead>
          <tr><th>列車</th><th>状態 / 制限要因</th><th>速度</th><th>遅延</th><th>運行整理操作</th></tr>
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
