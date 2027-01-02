import type { LayoutMode } from "../state/workspaceState";
import { escapeHtml, formatClock } from "../format";
import type { BannerKind, ViewHost } from "./viewHost";

export function updateTopbarLiveStats(host: ViewHost) {
  const sim = host.simState;
  if (!sim) return;
  const clockEl = host.queryRoot("#kpi-clock");
  if (clockEl) clockEl.textContent = formatClock(sim.timeSec);
  const ontimeEl = host.queryRoot("#kpi-ontime");
  if (ontimeEl) ontimeEl.textContent = `${Math.round(sim.kpi.onTimeRate * 100)}%`;
  const delayEl = host.queryRoot("#kpi-delay");
  if (delayEl) {
    delayEl.textContent = `${Math.round(sim.kpi.avgDelaySec / 60)}分${Math.round(sim.kpi.avgDelaySec % 60)}秒`;
  }
  const manBtn = host.queryRoot<HTMLButtonElement>("#btn-topbar-manual-count");
  if (manBtn) {
    const ms = host.getManualTrainSummary(sim);
    manBtn.textContent =
      ms.total === 0
        ? "手動: 0本"
        : ms.nonBlockCount > 0
          ? `手動: ${ms.total}本（無閉塞 ${ms.nonBlockCount}）`
          : `手動: ${ms.total}本`;
    manBtn.classList.toggle("is-danger", ms.nonBlockCount > 0);
    manBtn.classList.toggle("is-warn", ms.total > 0 && ms.nonBlockCount === 0);
  }
}

export function renderTopbarView(host: ViewHost) {
  const el = host.queryRoot("#topbar");
  if (!el) return;
  const evalRes = host.getEval();
  const sim = host.simState;
  const ms = host.getManualTrainSummary(sim);

  const phase1Tag = evalRes.isPhase1Complete
    ? `<span class="status-tag ok" data-testid="phase1-badge">ダイヤ目標達成</span>`
    : `<span class="status-tag warn" data-testid="phase1-badge">ダイヤ編成中</span>`;

  const phase2Tag = sim?.phase2Complete
    ? `<span class="status-tag ok" data-testid="phase2-badge">整理完了</span>`
    : (sim?.kpi.activeIncidentCount ?? 0) > 0
      ? `<span class="status-tag danger" data-testid="phase2-badge">支障${sim?.kpi.activeIncidentCount}</span>`
      : "";

  const manualCountLabel =
    ms.total === 0
      ? "手動: 0本"
      : ms.nonBlockCount > 0
        ? `手動: ${ms.total}本（無閉塞 ${ms.nonBlockCount}）`
        : `手動: ${ms.total}本`;
  const manualBtnCls = ms.nonBlockCount > 0 ? "is-danger" : ms.total > 0 ? "is-warn" : "";
  const layoutMode = host.workspace.layoutMode;

  el.innerHTML = `
    <div class="topbar-left">
      <h1 class="brand-title">スジミア</h1>
      <span class="brand-sub">Sujimia</span>
      <span class="sep"></span>
      <span class="stat-inline">時刻 <strong id="kpi-clock">${formatClock(sim?.timeSec ?? host.timetable.startSec)}</strong></span>
      <span class="stat-inline">輸送 <strong>${Math.round(evalRes.transportAchievementRate * 100)}%</strong></span>
      <span class="stat-inline">時間 <strong>${Math.round(evalRes.travelTimeAchievementRate * 100)}%</strong></span>
      <span class="stat-inline">定時 <strong id="kpi-ontime">${Math.round((sim?.kpi.onTimeRate ?? 1) * 100)}%</strong></span>
      <span class="stat-inline">平均遅延 <strong id="kpi-delay">${Math.round((sim?.kpi.avgDelaySec ?? 0) / 60)}分${Math.round((sim?.kpi.avgDelaySec ?? 0) % 60)}秒</strong></span>
      ${phase1Tag}
      ${phase2Tag}
      <button type="button" id="btn-topbar-manual-count" class="topbar-manual-btn ${manualBtnCls}" title="手動進路・無閉塞運転中の列車一覧と一括解除へ移動">${manualCountLabel}</button>
    </div>

    <div class="topbar-right">
      <span class="layout-switch-group" role="group" aria-label="画面分割">
        <button type="button" id="btn-layout-horizontal" data-layout-mode="horizontal" class="${layoutMode === "horizontal" ? "active" : ""}" title="左右2分割表示">左右</button>
        <button type="button" id="btn-layout-vertical" data-layout-mode="vertical" class="${layoutMode === "vertical" ? "active" : ""}" title="上下2分割表示">上下</button>
        <button type="button" id="btn-layout-single" data-layout-mode="single" class="${layoutMode === "single" ? "active" : ""}" title="主ペインのみ1画面表示">1画面</button>
      </span>
      <span class="layout-switch-group" role="group" aria-label="ワークフロー切替">
        <button type="button" id="btn-wf-track" title="路線マップ＋配線・設備">配線</button>
        <button type="button" id="btn-wf-timetable" title="スジ図＋時刻表・運用">ダイヤ</button>
        <button type="button" id="btn-wf-dispatch" title="路線マップ＋運行整理">指令</button>
      </span>
      <span class="sep"></span>
      <button type="button" id="btn-undo" ${!host.canUndo() ? "disabled" : ""} title="直前の変更を元に戻す（Ctrl+Z）">元に戻す</button>
      <button type="button" id="btn-redo" ${!host.canRedo() ? "disabled" : ""} title="元に戻した変更をやり直す（Ctrl+Y）">やり直し</button>
      <span class="sep"></span>
      <button type="button" id="btn-new-map" title="新しいランダム連続需要マップを生成">新規マップ</button>
      <button type="button" id="btn-map-setup" title="サイズ・都市核・駅数・高頻度ダイヤを指定して新規マップを生成">マップ設定</button>
      <button type="button" id="btn-play" class="${host.playing ? "active" : "primary"}">${host.playing ? "一時停止" : "運行再生"}</button>
      <select id="sel-speed" aria-label="再生倍率">
        ${[1, 5, 15, 30, 60, 120].map((v) => `<option value="${v}" ${host.speedMultiplier === v ? "selected" : ""}>${v}x</option>`).join("")}
      </select>
      <button type="button" id="btn-reset-sim">初期化</button>
      <button type="button" id="btn-fps" title="描画FPS切替（自動 → 60fps → 30fps）">${host.fpsButtonLabel()}</button>
      <button type="button" id="btn-shortcuts" title="キーボードショートカット一覧（?）">?</button>
      <span class="sep"></span>
      <button type="button" id="btn-export-tnet">.tnet出力</button>
      <button type="button" id="btn-import-tnet">.tnet読込</button>
      <button type="button" id="btn-cloud">クラウド</button>
      <button type="button" id="btn-auth">${host.currentUser ? escapeHtml(host.currentUser.displayName) : "ログイン"}</button>
    </div>
  `;

  el.querySelectorAll<HTMLButtonElement>("[data-layout-mode]").forEach((btn) => {
    btn.addEventListener("click", () => host.setLayoutMode(btn.dataset.layoutMode as LayoutMode));
  });
  el.querySelector("#btn-wf-track")?.addEventListener("click", () => host.applyWorkflowPreset("track"));
  el.querySelector("#btn-wf-timetable")?.addEventListener("click", () => host.applyWorkflowPreset("timetable"));
  el.querySelector("#btn-wf-dispatch")?.addEventListener("click", () => host.applyWorkflowPreset("dispatch"));
  el.querySelector("#btn-topbar-manual-count")?.addEventListener("click", () => {
    if (!host.isViewVisible("dispatch")) {
      host.applyWorkflowPreset("dispatch");
    } else {
      host.renderDispatchPane();
    }
    const summaryEl = host.getPanelEl("dispatch")?.querySelector("#dispatch-manual-summary");
    summaryEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  el.querySelector("#btn-shortcuts")?.addEventListener("click", () => host.toggleShortcutsModal());
  el.querySelector("#btn-undo")?.addEventListener("click", () => host.undo());
  el.querySelector("#btn-redo")?.addEventListener("click", () => host.redo());
  el.querySelector("#btn-new-map")?.addEventListener("click", () => host.createRandomNewMap());
  el.querySelector("#btn-map-setup")?.addEventListener("click", () => host.toggleMapSetupModal(true));
  el.querySelector("#btn-play")?.addEventListener("click", () => host.togglePlay());
  el.querySelector("#sel-speed")?.addEventListener("change", (e) => {
    host.speedMultiplier = Number((e.target as HTMLSelectElement).value);
    host.saveUiPrefs();
  });
  el.querySelector("#btn-reset-sim")?.addEventListener("click", () => {
    host.resetSimulation();
    host.setBanner("シミュレーションを始発時刻に戻しました。", "info");
  });
  el.querySelector("#btn-fps")?.addEventListener("click", () => host.cycleFpsMode());
  el.querySelector("#btn-export-tnet")?.addEventListener("click", () => {
    void host.exportTnetFile();
  });
  el.querySelector("#btn-import-tnet")?.addEventListener("click", () => {
    host.queryRoot<HTMLInputElement>("#tnet-file-input")?.click();
  });
  el.querySelector("#btn-cloud")?.addEventListener("click", () => host.openCloudSaveModal());
  el.querySelector("#btn-auth")?.addEventListener("click", () => host.openAuthDialog());
}

export function renderBannersView(
  host: ViewHost,
  bannerMsg: string,
  bannerKind: BannerKind,
  onDismiss: () => void,
) {
  const el = host.queryRoot("#banner-area");
  if (!el) return;
  const evalRes = host.getEval();
  const items: string[] = [];

  if (bannerMsg) {
    items.push(
      `<div class="notice-bar ${bannerKind === "info" ? "" : bannerKind}" role="alert" data-testid="status-banner">
        <span>${escapeHtml(bannerMsg)}</span>
        <button type="button" id="btn-dismiss-banner" style="min-height:22px;padding:1px 6px">閉じる</button>
      </div>`,
    );
  }

  if (host.simState?.phase2Complete) {
    const reasonText =
      host.simState.phase2Reason === "all_returned"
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
  el.querySelector("#btn-dismiss-banner")?.addEventListener("click", onDismiss);
}
