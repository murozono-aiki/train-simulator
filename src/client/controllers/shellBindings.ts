import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../core/autogen";
import { createBlankDemandMap, generateProceduralDemandMap } from "../../core/demand";
import { parseOudiaText } from "../../core/oudia";
import { triggerRandomIncident } from "../../core/simulation";
import { parseTnet } from "../../core/tnet";
import type {
  DemandMap,
  IncidentType,
  SignalAspectPreset,
  Timetable,
  TrackGraph,
} from "../../core/types";
import type { CanvasTool, MapLabelSettings, SelectTargetFilter } from "../canvas/mapCanvas";
import type { WorkspaceView } from "../state/workspaceState";
import type { BannerKind, ViewHost } from "../views/viewHost";

export interface ShellBindingHost extends ViewHost {
  labelSettings: MapLabelSettings;
  buildTrackCount: number;
  buildStationTrackCount: number;
  buildStationArrangement: "island" | "side" | "none";
  buildDepotCapacity: number;
  buildSignalDirection: "forward" | "backward" | "both";
  buildSignalPreset: SignalAspectPreset;
  buildSignalBackEntry: boolean;
  showDemand: boolean;
  showCurvatureGuides: boolean;
  showBlockMarkers: boolean;
  showSignals: boolean;
  demandEditMode: "add-nucleus" | "remove-nucleus" | "river" | "hill";
  demandNucleusKind: "cbd" | "city" | "suburb" | "port" | "resort";
  demandNucleusName: string;
  selectedIncidentChoice: "RANDOM" | IncidentType;
  shortcutsModalOpen: boolean;
  mapSetupModalOpen: boolean;
  reportModalOpen: boolean;
  setPrimaryView(view: WorkspaceView): void;
  setSecondaryView(view: WorkspaceView): void;
  swapPanes(): void;
  openPopoutForView(view: WorkspaceView, mode?: "popup" | "pip"): Promise<void>;
  applyPaneBasis(): void;
  setBottomCollapsed(collapsed: boolean): void;
  syncMobilePaneVisibility(): void;
  loadNewDocument(
    doc: { demandMap: DemandMap; trackGraph: TrackGraph; timetable: Timetable },
    undoLabel: string | null,
    banner?: { message: string; kind?: BannerKind },
  ): void;
}

const LABEL_PREFIXES: Record<keyof MapLabelSettings, { short: string; full: string }> = {
  station: { short: "駅名", full: "駅名・地名" },
  train: { short: "列車", full: "列車情報" },
  signal: { short: "信号", full: "信号現示文字" },
  track: { short: "線路", full: "線路・曲線情報" },
};

export function syncToolControlsFromStateDom(host: ShellBindingHost, root: HTMLElement) {
  const d = root.querySelector<HTMLInputElement>("#chk-demand");
  if (d) d.checked = host.showDemand;
  const s = root.querySelector<HTMLInputElement>("#chk-signals");
  if (s) s.checked = host.showSignals;
  const g = root.querySelector<HTMLInputElement>("#chk-guides");
  if (g) g.checked = host.showCurvatureGuides;
  const b = root.querySelector<HTMLInputElement>("#chk-blocks");
  if (b) b.checked = host.showBlockMarkers;
  const sf = root.querySelector<HTMLSelectElement>("#sel-select-filter");
  if (sf) sf.value = host.selectFilter;
  root.querySelectorAll<HTMLButtonElement>("[data-label-key]").forEach((btn) => {
    const key = btn.dataset.labelKey as keyof MapLabelSettings;
    const meta = LABEL_PREFIXES[key];
    const isAlways = host.labelSettings[key] === "always";
    btn.textContent = `${meta.short}:${isAlways ? "表示" : "選択時"}`;
    btn.classList.toggle("active", isAlways);
    btn.setAttribute("aria-pressed", String(isAlways));
    btn.title = `${meta.full}の表示切替（クリックで「${isAlways ? "選択時のみ" : "表示"}」へ）`;
  });
}

export function syncToolStripDom(host: ShellBindingHost, root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tool === host.tool);
  });
  root.querySelectorAll<HTMLElement>("[data-tool-opts]").forEach((el) => {
    el.classList.toggle("hidden", el.dataset.toolOpts !== host.tool);
  });
  const sf = root.querySelector<HTMLSelectElement>("#sel-select-filter");
  if (sf && sf.value !== host.selectFilter) sf.value = host.selectFilter;
  host.canvasRenderer?.updateOptions({
    tool: host.tool,
    selectFilter: host.selectFilter,
    labelSettings: { ...host.labelSettings },
    buildTrackCount: host.buildTrackCount,
    buildStationTrackCount: host.buildStationTrackCount,
    buildStationArrangement: host.buildStationArrangement,
    buildDepotCapacity: host.buildDepotCapacity,
    buildSignalDirection: host.buildSignalDirection,
  });
  const hint = root.querySelector("#canvas-hint");
  if (hint) {
    const panNote = "右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動";
    const hints: Record<CanvasTool, string> = {
      select: `選択モード: 対象フィルタで絞り込み可能 / ${panNote}`,
      "build-track": `線路敷設（1〜12本）: 接続で自動渡り線 / 短い右クリック・Escで中断 / ${panNote}`,
      "place-station": `駅設置: 任意位置をクリックして実番線・ホーム生成 / ${panNote}`,
      "place-depot": `車庫設置: 任意位置をクリックして梯子分岐・留置線生成 / ${panNote}`,
      "place-signal": `信号設置: 線路エッジ上をクリック（双方向は両半円表示） / ${panNote}`,
      "place-stop-marker": `停止目標: 線路上をクリックして先頭車両の停止位置目標を設置（入換・折返し・スイッチバック用） / ${panNote}`,
      "pick-waypoint": `経由地選択: 駅・信号・線路をクリック / Escで終了 / ${panNote}`,
      "edit-demand": `需要編集: 地図をクリックして都市核配置・河川/丘陵ペイント・削除 / ${panNote}`,
      delete: `削除: 対象をクリック / ${panNote}`,
    };
    hint.textContent = hints[host.tool];
  }
}

export function bindToolStripEvents(host: ShellBindingHost, root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
    btn.addEventListener("click", () => {
      host.tool = btn.dataset.tool as CanvasTool;
      host.syncToolStrip();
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
    const inp = root.querySelector(inpSel) as HTMLInputElement;
    const clamp = (v: number) => Math.max(min, Math.min(max, Math.round(v)));
    root.querySelector(decSel)?.addEventListener("click", () => {
      const next = clamp(Number(inp.value) - 1);
      inp.value = String(next);
      onChange(next);
    });
    root.querySelector(incSel)?.addEventListener("click", () => {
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
    host.buildTrackCount = v;
    host.canvasRenderer?.updateOptions({ buildTrackCount: v });
  });
  bindStepper("#btn-st-dec", "#inp-build-station-tracks", "#btn-st-inc", 1, 12, (v) => {
    host.buildStationTrackCount = v;
    host.canvasRenderer?.updateOptions({ buildStationTrackCount: v });
  });
  bindStepper("#btn-dp-dec", "#inp-build-depot-cap", "#btn-dp-inc", 1, 16, (v) => {
    host.buildDepotCapacity = v;
    host.canvasRenderer?.updateOptions({ buildDepotCapacity: v });
  });

  root.querySelector("#sel-station-arr")?.addEventListener("change", (e) => {
    host.buildStationArrangement = (e.target as HTMLSelectElement).value as "island" | "side" | "none";
    host.canvasRenderer?.updateOptions({ buildStationArrangement: host.buildStationArrangement });
  });
  root.querySelector("#sel-signal-dir")?.addEventListener("change", (e) => {
    host.buildSignalDirection = (e.target as HTMLSelectElement).value as "forward" | "backward" | "both";
    const backChk = root.querySelector<HTMLInputElement>("#chk-signal-back-entry");
    if (backChk) {
      backChk.disabled = host.buildSignalDirection === "both";
      if (host.buildSignalDirection === "both") {
        backChk.checked = false;
        host.buildSignalBackEntry = false;
      }
    }
    host.canvasRenderer?.updateOptions({ buildSignalDirection: host.buildSignalDirection });
  });
  root.querySelector("#chk-signal-back-entry")?.addEventListener("change", (e) => {
    host.buildSignalBackEntry = (e.target as HTMLInputElement).checked;
  });
  root.querySelector("#sel-signal-preset")?.addEventListener("change", (e) => {
    host.buildSignalPreset = (e.target as HTMLSelectElement).value as SignalAspectPreset;
  });
  root.querySelector("#sel-demand-edit-mode")?.addEventListener("change", (e) => {
    host.demandEditMode = (e.target as HTMLSelectElement).value as "add-nucleus" | "remove-nucleus" | "river" | "hill";
  });
  root.querySelector("#sel-demand-nucleus-kind")?.addEventListener("change", (e) => {
    host.demandNucleusKind = (e.target as HTMLSelectElement).value as "cbd" | "city" | "suburb" | "port" | "resort";
  });
  root.querySelector("#inp-demand-nucleus-name")?.addEventListener("input", (e) => {
    host.demandNucleusName = (e.target as HTMLInputElement).value;
  });

  const bindCanvasToggle = (sel: string, setter: (v: boolean) => void) => {
    root.querySelector(sel)?.addEventListener("change", (e) => {
      setter((e.target as HTMLInputElement).checked);
      host.saveUiPrefs();
      host.renderCanvas();
    });
  };
  bindCanvasToggle("#chk-demand", (v) => {
    host.showDemand = v;
    host.canvasRenderer?.updateOptions({ showDemand: v });
  });
  bindCanvasToggle("#chk-signals", (v) => {
    host.showSignals = v;
    host.canvasRenderer?.updateOptions({ showSignals: v });
  });
  bindCanvasToggle("#chk-guides", (v) => {
    host.showCurvatureGuides = v;
    host.canvasRenderer?.updateOptions({ showCurvatureGuides: v });
  });
  bindCanvasToggle("#chk-blocks", (v) => {
    host.showBlockMarkers = v;
    host.canvasRenderer?.updateOptions({ showBlockMarkers: v });
  });

  root.querySelector("#sel-select-filter")?.addEventListener("change", (e) => {
    host.selectFilter = (e.target as HTMLSelectElement).value as SelectTargetFilter;
    host.tool = "select";
    host.canvasRenderer?.updateOptions({ selectFilter: host.selectFilter, tool: "select" });
    host.saveUiPrefs();
    host.syncToolStrip();
    if (host.isViewVisible("track")) {
      host.renderTrackEditorPane();
      host.clearPanelDirty("track");
    } else {
      host.markPanelsDirty(["track"]);
    }
    host.renderCanvas();
    if (host.selectFilter === "non-track") {
      host.setBanner("選択対象を「線路以外」にしました。分岐点ドラッグを含む一切の路線形状編集がロックされます。", "info");
    }
  });

  root.querySelectorAll<HTMLButtonElement>("[data-label-key]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.labelKey as keyof MapLabelSettings;
      const next = host.labelSettings[key] === "always" ? "selected" : "always";
      host.labelSettings = { ...host.labelSettings, [key]: next };
      const meta = LABEL_PREFIXES[key];
      const isAlways = next === "always";
      btn.textContent = `${meta.short}:${isAlways ? "表示" : "選択時"}`;
      btn.classList.toggle("active", isAlways);
      btn.setAttribute("aria-pressed", String(isAlways));
      btn.title = `${meta.full}の表示切替（クリックで「${isAlways ? "選択時のみ" : "表示"}」へ）`;
      host.canvasRenderer?.updateOptions({ labelSettings: { ...host.labelSettings } });
      host.saveUiPrefs();
      host.renderCanvas();
    });
  });

  root.querySelector("#btn-zoom-in")?.addEventListener("click", () => host.canvasRenderer?.zoomBy(1.22));
  root.querySelector("#btn-zoom-out")?.addEventListener("click", () => host.canvasRenderer?.zoomBy(0.82));
  root.querySelector("#btn-zoom-reset")?.addEventListener("click", () => host.canvasRenderer?.resetView());
}

export function bindWorkspaceControls(host: ShellBindingHost, root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>("[data-primary-view]").forEach((btn) => {
    btn.addEventListener("click", () => host.setPrimaryView(btn.dataset.primaryView as WorkspaceView));
  });
  root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
    btn.addEventListener("click", () => host.setSecondaryView(btn.dataset.bottomTab as WorkspaceView));
  });
  root.querySelector("#btn-swap-panes")?.addEventListener("click", () => host.swapPanes());
  root.querySelector("#btn-popout-primary")?.addEventListener("click", () => {
    void host.openPopoutForView(host.workspace.primaryView, "popup");
  });
  root.querySelector("#btn-pip-primary")?.addEventListener("click", () => {
    void host.openPopoutForView(host.workspace.primaryView, "pip");
  });
  root.querySelector("#btn-popout-secondary")?.addEventListener("click", () => {
    void host.openPopoutForView(host.workspace.secondaryView, "popup");
  });
  root.querySelector("#btn-pip-secondary")?.addEventListener("click", () => {
    void host.openPopoutForView(host.workspace.secondaryView, "pip");
  });

  const applySecondaryPct = (pct: number) => {
    const minP = host.workspace.layoutMode === "horizontal" ? 20 : 16;
    const maxP = host.workspace.layoutMode === "horizontal" ? 80 : 84;
    host.workspace = {
      ...host.workspace,
      bottomPanePct: Math.max(minP, Math.min(maxP, Math.round(pct))),
    };
    host.applyPaneBasis();
    if (host.isViewVisible("map")) host.renderCanvas();
  };
  const resizer = root.querySelector<HTMLElement>("#pane-resizer");
  if (resizer) {
    let resizing = false;
    resizer.addEventListener("pointerdown", (e) => {
      if (host.workspace.layoutMode === "single") return;
      resizing = true;
      resizer.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    resizer.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      const ws = root.querySelector<HTMLElement>(".workspace");
      if (!ws) return;
      const rect = ws.getBoundingClientRect();
      host.workspace = { ...host.workspace, bottomCollapsed: false };
      root.querySelector("#bottom-pane")?.classList.remove("collapsed");
      if (host.workspace.layoutMode === "horizontal") {
        if (rect.width <= 0) return;
        applySecondaryPct(((rect.right - e.clientX) / rect.width) * 100);
      } else {
        if (rect.height <= 0) return;
        applySecondaryPct(((rect.bottom - e.clientY) / rect.height) * 100);
      }
    });
    const stopResize = () => {
      if (!resizing) return;
      resizing = false;
      host.saveUiPrefs();
    };
    resizer.addEventListener("pointerup", stopResize);
    resizer.addEventListener("pointercancel", stopResize);
  }

  root.querySelector("#btn-expand-bottom")?.addEventListener("click", () => {
    host.setBottomCollapsed(false);
    if (host.workspace.layoutMode === "horizontal") {
      applySecondaryPct(host.workspace.bottomPanePct >= 56 ? 44 : 66);
    } else {
      applySecondaryPct(host.workspace.bottomPanePct >= 60 ? 38 : 74);
    }
    host.saveUiPrefs();
  });

  root.querySelector("#btn-toggle-bottom")?.addEventListener("click", () => {
    host.setBottomCollapsed(!host.workspace.bottomCollapsed);
  });

  root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      host.workspace = { ...host.workspace, mobileTab: btn.dataset.mobileTab as WorkspaceView };
      host.syncMobilePaneVisibility();
    });
  });

  root.querySelector("#sel-incident-type")?.addEventListener("change", (e) => {
    host.selectedIncidentChoice = (e.target as HTMLSelectElement).value as "RANDOM" | IncidentType;
  });
  root.querySelector("#btn-trigger-incident")?.addEventListener("click", () => {
    if (!host.simState) return;
    host.captureSimSnapshot("支障発生前");
    const forced = host.selectedIncidentChoice === "RANDOM" ? undefined : host.selectedIncidentChoice;
    const seedVal = host.incidentSeedInput.trim();
    const seedOverride = seedVal && Number.isFinite(Number(seedVal)) ? Number(seedVal) : undefined;
    host.simState = triggerRandomIncident(host.simState, host.trackGraph, forced, seedOverride);
    const last = host.simState.incidents[host.simState.incidents.length - 1];
    host.setSecondaryView("dispatch");
    host.markPanelsDirty(["dispatch"]);
    if (window.innerWidth < 960) {
      host.workspace = { ...host.workspace, mobileTab: "dispatch" };
      host.syncMobilePaneVisibility();
    }
    host.setBanner(`支障発生: ${last.title} — ${last.description}`, "danger");
    host.renderAll();
  });
}

export function bindModalAndFileEvents(host: ShellBindingHost, root: HTMLElement) {
  const msPreset = root.querySelector<HTMLSelectElement>("#ms-size-preset");
  const msW = root.querySelector<HTMLInputElement>("#ms-width-km");
  const msH = root.querySelector<HTMLInputElement>("#ms-height-km");
  msPreset?.addEventListener("change", () => {
    if (!msW || !msH) return;
    if (msPreset.value === "42x26") {
      msW.value = "42";
      msH.value = "26";
    } else if (msPreset.value === "70x44") {
      msW.value = "70";
      msH.value = "44";
    } else if (msPreset.value === "100x62") {
      msW.value = "100";
      msH.value = "62";
    }
  });
  root.querySelector("#btn-close-map-setup")?.addEventListener("click", () => host.toggleMapSetupModal(false));
  root.querySelector("#btn-cancel-map-setup")?.addEventListener("click", () => host.toggleMapSetupModal(false));
  root.querySelector("#map-setup-modal")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) host.toggleMapSetupModal(false);
  });
  root.querySelector("#form-map-setup")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const widthKm = Math.round(Math.max(15, Math.min(150, Number(msW?.value || 42))));
    const heightKm = Math.round(Math.max(10, Math.min(100, Number(msH?.value || 26))));
    const mode = (root.querySelector("#ms-mode") as HTMLSelectElement).value as "random" | "custom" | "blank";
    const stationCount = Number((root.querySelector("#ms-stations") as HTMLSelectElement).value);
    const ttMode = (root.querySelector("#ms-timetable") as HTMLSelectElement).value as "none" | "standard" | "urban-dense";
    const quadTrack = (root.querySelector("#ms-quad-track") as HTMLInputElement).checked;
    const seed = Math.floor(Date.now() % 100000000);

    let nextDemand: DemandMap;
    if (mode === "blank") {
      nextDemand = createBlankDemandMap(widthKm * 1000, heightKm * 1000, "カスタム地域");
    } else {
      const mainTownCount = Math.max(8, Math.min(30, stationCount || 8));
      const branchTownCount = Math.max(6, Math.min(12, Math.round(mainTownCount * 0.4)));
      nextDemand = generateProceduralDemandMap(seed, {
        widthMeters: widthKm * 1000,
        heightMeters: heightKm * 1000,
        mainTownCount,
        branchTownCount,
      });
    }

    let nextGraph: TrackGraph;
    let nextTt: Timetable;
    if (stationCount <= 0) {
      nextGraph = { nodes: [], edges: [], crossovers: [], stationGroups: [], platforms: [], signals: [] };
      nextTt = { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] };
    } else if (stationCount <= 8 && !quadTrack) {
      nextGraph = autoGenerateTrackNetwork(nextDemand);
      nextTt =
        ttMode === "none"
          ? { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] }
          : ttMode === "urban-dense"
            ? autoGenerateTimetable(nextDemand, nextGraph, { density: "urban-dense", daytimeHeadwayMin: 8 })
            : autoGenerateTimetable(nextDemand, nextGraph);
    } else {
      nextGraph = autoGenerateTrackNetwork(nextDemand, { stationCount, includeQuadTrackCore: quadTrack });
      nextTt =
        ttMode === "none"
          ? { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] }
          : autoGenerateTimetable(nextDemand, nextGraph, {
              density: ttMode === "urban-dense" ? "urban-dense" : "standard",
              daytimeHeadwayMin: ttMode === "urban-dense" ? 8 : 10,
            });
    }

    host.toggleMapSetupModal(false);
    host.loadNewDocument(
      { demandMap: nextDemand, trackGraph: nextGraph, timetable: nextTt },
      "条件指定マップ生成",
      { message: `新規マップ（${widthKm}×${heightKm}km / 駅${stationCount} / ${ttMode}）を生成しました。`, kind: "ok" },
    );
  });

  root.querySelector("#btn-close-report")?.addEventListener("click", () => host.toggleReportModal(false));
  root.querySelector("#report-modal")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) host.toggleReportModal(false);
  });
  root.querySelector("#btn-close-shortcuts")?.addEventListener("click", () => host.toggleShortcutsModal(false));
  root.querySelector("#shortcuts-modal")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) host.toggleShortcutsModal(false);
  });

  const oudFileInput = root.querySelector("#oud-file-input") as HTMLInputElement;
  oudFileInput.addEventListener("change", async () => {
    const file = oudFileInput.files?.[0];
    oudFileInput.value = "";
    if (!file) return;
    const text = await file.text();
    const res = parseOudiaText(text, host.trackGraph, host.timetable);
    if (!res.ok) {
      host.setBanner(`OuDia読込失敗: ${res.error}`, "danger");
      return;
    }
    if (res.importedCount === 0) {
      host.setBanner(`OuDia読込: 取り込める列車がありませんでした（${res.warnings[0] ?? ""}）。`, "warn");
      return;
    }
    host.commitDocumentEdit(
      `.oud読込（${file.name}）`,
      () => {
        host.timetable = res.timetable;
      },
      {
        banner: {
          message: `.oud読込完了: ${res.importedCount}本追加${res.warnings.length > 0 ? `（警告${res.warnings.length}件）` : ""}。`,
          kind: res.warnings.length > 0 ? "warn" : "ok",
        },
      },
    );
  });

  const fileInput = root.querySelector("#tnet-file-input") as HTMLInputElement;
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    const parsed = await parseTnet(buf);
    if (!parsed.ok) {
      host.setBanner(`インポート失敗（既存路線は保持）: ${parsed.error}`, "danger");
      return;
    }
    host.loadNewDocument(
      {
        demandMap: parsed.document.demandMap,
        trackGraph: parsed.document.trackGraph,
        timetable: parsed.document.timetable,
      },
      `.tnet 読込（${parsed.document.name}）`,
      { message: `.tnet 読込完了（形式: ${parsed.formatDetected} / ${parsed.document.name}）。`, kind: "ok" },
    );
  });
}

export function bindGlobalKeyboard(host: ShellBindingHost) {
  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (e.key === "z" || e.key === "Z") {
        e.preventDefault();
        if (e.shiftKey) host.redo();
        else host.undo();
      } else if (e.key === "y" || e.key === "Y") {
        e.preventDefault();
        host.redo();
      }
      return;
    }
    if (e.altKey) return;

    if (e.key === " ") {
      e.preventDefault();
      host.togglePlay();
    } else if (e.key === "?") {
      e.preventDefault();
      host.toggleShortcutsModal();
    } else if (e.key === "Escape") {
      if (host.shortcutsModalOpen) {
        host.toggleShortcutsModal(false);
        return;
      }
      if (host.mapSetupModalOpen) {
        host.toggleMapSetupModal(false);
        return;
      }
      if (host.reportModalOpen) {
        host.toggleReportModal(false);
        return;
      }
      const wasPickWp = host.tool === "pick-waypoint";
      host.tool = "select";
      host.syncToolStrip();
      host.canvasRenderer?.cancelBuildChain();
      if (wasPickWp) {
        host.markPanelsDirty(["timetable"]);
        if (host.isViewVisible("timetable")) host.renderTimetablePane();
      }
    } else if (e.key === "w" || e.key === "W") {
      host.canvasRenderer?.panBy(0, 70);
    } else if (e.key === "s" || e.key === "S") {
      host.canvasRenderer?.panBy(0, -70);
    } else if (e.key === "a" || e.key === "A") {
      host.canvasRenderer?.panBy(70, 0);
    } else if (e.key === "d" || e.key === "D") {
      host.canvasRenderer?.panBy(-70, 0);
    } else if ((e.target as HTMLElement)?.id !== "track-canvas") {
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        host.canvasRenderer?.zoomBy(1.2);
      } else if (e.key === "-") {
        e.preventDefault();
        host.canvasRenderer?.zoomBy(0.84);
      } else if (e.key === "0") {
        e.preventDefault();
        host.canvasRenderer?.resetView();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        host.canvasRenderer?.panBy(50, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        host.canvasRenderer?.panBy(-50, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        host.canvasRenderer?.panBy(0, 50);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        host.canvasRenderer?.panBy(0, -50);
      }
    }
  });

  window.addEventListener("resize", () => host.renderCanvas());
}
