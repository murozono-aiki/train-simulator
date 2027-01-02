import {
  alignTrainsetTurnbackPlatforms,
  computeTimetableComparisonMetrics,
} from "../../core/timetable";
import { getStationDisplayGroups } from "../../core/topology";
import { escapeHtml } from "../format";
import { capturePanelScrollSnapshot } from "../controllers/panelDomHelpers";
import { isBaselineCompatibleWithGraph } from "../state/appLifecycle";
import type { TimetableSubTab, ViewHost } from "./viewHost";

export function buildTimetableSubTabHtml(activeTab: TimetableSubTab): string {
  return `
    <div class="subtab-bar">
      <button type="button" id="btn-subtab-trains" class="${activeTab === "trains" ? "active" : ""}">列車ダイヤ（スジ）</button>
      <button type="button" id="btn-subtab-pattern" class="${activeTab === "pattern" ? "active" : ""}">パターンダイヤ</button>
      <button type="button" id="btn-subtab-classes" class="${activeTab === "classes" ? "active" : ""}">種別・停車駅設定</button>
      <button type="button" id="btn-subtab-duties" class="${activeTab === "duties" ? "active" : ""}">車両編成・割当</button>
      <button type="button" id="btn-subtab-box-duty" class="${activeTab === "box-duty" ? "active" : ""}">箱ダイヤ</button>
      <button type="button" id="btn-subtab-station-tt" class="${activeTab === "station-tt" ? "active" : ""}">駅時刻表</button>
      <button type="button" id="btn-subtab-reach" class="${activeTab === "reachability" ? "active" : ""}">到達経路図（接続診断）</button>
    </div>
  `;
}

export function bindTimetableSubTabButtons(host: ViewHost, el: HTMLElement) {
  const switchTo = (tab: TimetableSubTab) => {
    if (host.timetableSubTab === tab) return;
    host.timetableSubTab = tab;
    if (
      host.timetable.trains.length >= 25 &&
      (tab === "trains" || tab === "duties" || tab === "box-duty" || tab === "station-tt" || tab === "reachability")
    ) {
      const panel = host.getPanelEl("timetable");
      if (panel) {
        capturePanelScrollSnapshot(panel);
        panel.dataset.loadingPlaceholder = "1";
        panel.innerHTML = `${buildTimetableSubTabHtml(host.timetableSubTab)}<div class="panel-section" style="padding:24px;text-align:center;color:var(--ink-muted)">読み込み中…</div>`;
        bindTimetableSubTabButtons(host, panel);
      }
      host.scheduleAfterPaint("timetable", () => {
        if (!host.isViewVisible("timetable")) return;
        host.renderTimetablePane();
        host.clearPanelDirty("timetable");
      });
    } else {
      host.renderTimetablePane();
    }
    host.renderCanvas();
  };
  el.querySelector("#btn-subtab-trains")?.addEventListener("click", () => switchTo("trains"));
  el.querySelector("#btn-subtab-pattern")?.addEventListener("click", () => switchTo("pattern"));
  el.querySelector("#btn-subtab-classes")?.addEventListener("click", () => switchTo("classes"));
  el.querySelector("#btn-subtab-duties")?.addEventListener("click", () => switchTo("duties"));
  el.querySelector("#btn-subtab-box-duty")?.addEventListener("click", () => switchTo("box-duty"));
  el.querySelector("#btn-subtab-station-tt")?.addEventListener("click", () => switchTo("station-tt"));
  el.querySelector("#btn-subtab-reach")?.addEventListener("click", () => switchTo("reachability"));
}

export function buildTimetableCompareBarHtml(host: ViewHost): string {
  const cur = computeTimetableComparisonMetrics(
    host.demandMap,
    host.trackGraph,
    host.timetable,
    host.getEval(),
    host.getDiagnostics(),
  );
  if (!host.baselineSnapshot || !isBaselineCompatibleWithGraph(host.baselineSnapshot, host.demandMap, host.trackGraph)) {
    return `
      <div id="tt-compare-bar" class="tt-compare-bar">
        <span>ダイヤ案比較（Before / After）: 改正前の基準案を保存すると編成数・警告数・達成率の差分比較と差し戻しが可能です。</span>
        <div class="btn-row">
          <button type="button" id="btn-tt-save-baseline">基準案を保存</button>
        </div>
      </div>
    `;
  }
  const base = host.baselineSnapshot.metrics;
  const fmtDiff = (after: number, before: number, lowerIsBetter: boolean, unit = "") => {
    const d = after - before;
    if (d === 0) return `<span>(±0)</span>`;
    const better = lowerIsBetter ? d < 0 : d > 0;
    const cls = better ? "compare-diff-better" : "compare-diff-worse";
    return `<span class="${cls}">(${d > 0 ? "+" : ""}${d}${unit})</span>`;
  };
  const warnTip = `時隔:${cur.warnings.headway} 番線:${cur.warnings.platform} 折返:${cur.warnings.turnback} 物理:${cur.warnings.physics} 未確定:${cur.warnings.uncertainPlatform}`;
  return `
    <div id="tt-compare-bar" class="tt-compare-bar">
      <div class="tt-compare-metrics">
        <strong>比較中（基準: ${escapeHtml(host.baselineSnapshot.savedAt)}）</strong>
        <span class="tt-compare-chip">列車 ${base.trainCount}→${cur.trainCount} ${fmtDiff(cur.trainCount, base.trainCount, false)}</span>
        <span class="tt-compare-chip">必要編成 ${base.requiredFleetCount}→${cur.requiredFleetCount} ${fmtDiff(cur.requiredFleetCount, base.requiredFleetCount, true)}</span>
        <span class="tt-compare-chip" title="${escapeHtml(warnTip)}">警告 ${base.warnings.total}→${cur.warnings.total} ${fmtDiff(cur.warnings.total, base.warnings.total, true)}</span>
        <span class="tt-compare-chip">時間達成 ${base.travelTimeAchieveRate}%→${cur.travelTimeAchieveRate}% ${fmtDiff(cur.travelTimeAchieveRate, base.travelTimeAchieveRate, false, "%")}</span>
        <span class="tt-compare-chip">輸送達成 ${base.transportAchieveRate}%→${cur.transportAchieveRate}% ${fmtDiff(cur.transportAchieveRate, base.transportAchieveRate, false, "%")}</span>
      </div>
      <div class="btn-row">
        <button type="button" id="btn-tt-save-baseline">基準案を更新</button>
        <button type="button" id="btn-tt-rollback-baseline" class="danger">基準案へ差し戻す</button>
        <button type="button" id="btn-tt-clear-baseline">比較解除</button>
      </div>
    </div>
  `;
}

export function bindTimetableCompareBar(host: ViewHost, el: HTMLElement) {
  el.querySelector("#btn-tt-save-baseline")?.addEventListener("click", () => {
    host.saveBaselineSnapshot();
  });

  el.querySelector("#btn-tt-rollback-baseline")?.addEventListener("click", () => {
    const snap = host.baselineSnapshot;
    if (!snap) return;
    if (!isBaselineCompatibleWithGraph(snap, host.demandMap, host.trackGraph)) {
      host.clearBaselineSnapshot();
      host.setBanner("基準案は現在の路線構成と一致しないため解除しました。", "warn");
      return;
    }
    host.commitDocumentEdit(
      "基準案へ差し戻し",
      () => {
        host.timetable = structuredClone(snap.timetable);
        host.selectedTrainId = host.timetable.trains[0]?.id ?? null;
      },
      { banner: { message: `基準案（${snap.savedAt}保存）へダイヤを差し戻しました。`, kind: "ok" } },
    );
  });

  el.querySelector("#btn-tt-clear-baseline")?.addEventListener("click", () => {
    host.clearBaselineSnapshot();
    host.setBanner("ダイヤ比較スナップショットを解除しました。", "info");
  });
}

export function bindAutoAlignTurnbackButton(host: ViewHost, el: HTMLElement) {
  el.querySelector("#btn-auto-align-turnback-platforms")?.addEventListener("click", () => {
    const res = alignTrainsetTurnbackPlatforms(host.trackGraph, host.timetable);
    if (res.fixedCount === 0) {
      host.setBanner(
        "配線や信号方向の制約により自動修正できませんでした。渡り線の追加または番線の見直しを行ってください。",
        "warn",
      );
      return;
    }
    host.commitDocumentEdit(
      "折返し番線不整合の自動修正",
      () => {
        host.timetable = res.timetable;
      },
      {
        banner:
          res.unresolvedCount > 0
            ? {
                message: `${res.fixedCount} 件の番線不整合を自動修正しました（残り ${res.unresolvedCount} 件は配線・信号方向の見直しが必要です）。`,
                kind: "warn",
              }
            : { message: `${res.fixedCount} 件の番線不整合を自動修正しました。`, kind: "ok" },
      },
    );
  });
}

export function buildStablingSlotOptionsHtml(host: ViewHost, excludeTrainsetId?: string): string {
  const groups = getStationDisplayGroups(host.trackGraph);
  const depots = groups.filter((g) => g.kind === "depot");
  const stations = groups.filter((g) => g.kind === "station");
  const duties = host.getDuties();
  const ownerByNodeId = new Map<string, string[]>();
  for (const d of duties) {
    if (excludeTrainsetId && d.trainsetId === excludeTrainsetId) continue;
    const key = d.trains[0]?.stops[0]?.nodeId ?? d.homeNodeId;
    if (!key) continue;
    const list = ownerByNodeId.get(key) ?? [];
    list.push(d.dutyNumber);
    ownerByNodeId.set(key, list);
  }

  const depotOpts = depots
    .map((d) => {
      const slots = host.trackGraph.nodes
        .filter((n) => n.depotGroupId === d.id && n.kind === "depot")
        .sort((a, b) => (a.stablingSlot ?? 0) - (b.stablingSlot ?? 0));
      if (slots.length === 0) {
        const owners = ownerByNodeId.get(d.representativeNodeId);
        return `<option value="${escapeHtml(d.representativeNodeId)}">${escapeHtml(d.name)}${owners ? ` [使用中: ${escapeHtml(owners.join(","))}]` : " (空き)"}</option>`;
      }
      return slots
        .map((sn) => {
          const owners = ownerByNodeId.get(sn.id);
          const slotLbl = sn.stablingSlot !== undefined ? `${sn.stablingSlot}番線` : "";
          return `<option value="${escapeHtml(sn.id)}">${escapeHtml(d.name)} ${slotLbl}${owners ? ` [使用中: ${escapeHtml(owners.join(","))}]` : " (空き)"}</option>`;
        })
        .join("");
    })
    .join("");

  const stOpts = stations
    .map((s) => {
      const pNodes = host.trackGraph.nodes
        .filter((n) => n.stationGroupId === s.id && n.kind === "station")
        .sort((a, b) => (a.platformNumber ?? 0) - (b.platformNumber ?? 0));
      if (pNodes.length === 0) {
        return `<option value="${escapeHtml(s.representativeNodeId)}">${escapeHtml(s.name)}（駅滞泊）</option>`;
      }
      return pNodes
        .map(
          (pn) =>
            `<option value="${escapeHtml(pn.id)}">${escapeHtml(s.name)} ${pn.platformNumber ?? 1}番線（駅滞泊）</option>`,
        )
        .join("");
    })
    .join("");

  return `<optgroup label="車庫留置線（番線指定）">${depotOpts}</optgroup><optgroup label="駅滞泊（番線指定）">${stOpts}</optgroup>`;
}
