import { autoGenerateTimetable } from "../../core/autogen";
import { exportOudiaText } from "../../core/oudia";
import {
  assignTrainToTrainset,
  createCustomTrainSchedule,
  deleteTrainsBatch,
  duplicateTrainsWithInterval,
  ensureClassPresets,
  ensureTrainsets,
  resolveUncertainPlatforms,
  shiftTrainsBatch,
  suggestTrainNumber,
} from "../../core/timetable";
import {
  analyzeStationReachability,
  computeBestStationRoute,
  computeRoutePathWithWaypoints,
  detectRouteAmbiguity,
  formatNodeDisplayName,
  getNodeGroupId,
  getStationDisplayGroups,
} from "../../core/topology";
import type { Timetable, TrackNode, TrainClass, TrainSchedule } from "../../core/types";
import { getSavedScrollPosition } from "../controllers/panelDomHelpers";
import {
  escapeHtml,
  formatHm,
  trainClassLabel,
  tryParseTimeToSec,
  waypointKindLabel,
} from "../format";
import {
  bindAutoAlignTurnbackButton,
  bindTimetableCompareBar,
  bindTimetableSubTabButtons,
  buildTimetableCompareBarHtml,
} from "./timetableCompareBar";
import { bindSelectedTrainStopEvents, buildStopRowsHtml } from "./timetableStopEditor";
import { triggerFileDownload, type ViewHost } from "./viewHost";

function buildTrainRowHtml(
  tr: TrainSchedule,
  selectedTrainId: string | undefined,
  selectedBatchIds: Set<string>,
  nodeById: Map<string, TrackNode>,
): string {
  const firstName = nodeById.get(tr.stops[0]?.nodeId ?? "")?.name ?? "-";
  const lastName = nodeById.get(tr.stops[tr.stops.length - 1]?.nodeId ?? "")?.name ?? "-";
  const carsTxt = tr.cars > 0 ? `${tr.cars}両` : "未割当";
  const checked = selectedBatchIds.has(tr.id);
  return `<tr class="${tr.id === selectedTrainId ? "row-selected" : ""}" data-pick-train="${escapeHtml(tr.id)}" style="cursor:pointer">
    <td style="text-align:center"><input type="checkbox" data-batch-check="${escapeHtml(tr.id)}" ${checked ? "checked" : ""} aria-label="${escapeHtml(tr.number)}を選択"/></td>
    <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
    <td class="num" style="color:var(--ink-muted)">${escapeHtml(tr.dutyNumber ?? "未割当")}</td>
    <td>${trainClassLabel(tr.trainClass)} ${carsTxt}</td>
    <td>${escapeHtml(firstName)}→${escapeHtml(lastName)}</td>
    <td class="num">${tr.stops[0] ? formatHm(tr.stops[0].departureSec) : "-"}</td>
  </tr>`;
}


export function renderTimetableTrainsSubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const groups = getStationDisplayGroups(host.trackGraph);
  const selectedTrain =
    host.timetable.trains.find((t) => t.id === host.selectedTrainId) ?? host.timetable.trains[0];
  if (selectedTrain && host.selectedTrainId !== selectedTrain.id) {
    host.selectedTrainId = selectedTrain.id;
  }

  const trainsets = ensureTrainsets(host.trackGraph, host.timetable);
  const assignOptions =
    `<option value="">未割当（スジのみ）</option>` +
    trainsets
      .map(
        (ts) =>
          `<option value="${escapeHtml(ts.id)}">${escapeHtml(ts.dutyNumber)}（${escapeHtml(ts.id)}・${ts.cars}両）</option>`,
      )
      .join("");

  const validNodeIds = new Set(host.trackGraph.nodes.map((n) => n.id));
  const fallbackStart = groups[0]?.representativeNodeId ?? "";
  const fallbackEnd = groups[groups.length - 1]?.representativeNodeId ?? fallbackStart;
  if (!validNodeIds.has(host.customTrainDraft.startNodeId)) host.customTrainDraft.startNodeId = fallbackStart;
  if (!validNodeIds.has(host.customTrainDraft.endNodeId)) host.customTrainDraft.endNodeId = fallbackEnd;
  if (host.customTrainDraft.trainsetId && !trainsets.some((ts) => ts.id === host.customTrainDraft.trainsetId)) {
    host.customTrainDraft.trainsetId = "";
  }

  const existingTrainIds = new Set(host.timetable.trains.map((t) => t.id));
  for (const sid of Array.from(host.selectedBatchTrainIds)) {
    if (!existingTrainIds.has(sid)) host.selectedBatchTrainIds.delete(sid);
  }
  const allBatchSelected =
    host.timetable.trains.length > 0 &&
    host.selectedBatchTrainIds.size === host.timetable.trains.length;

  const nodeById = new Map(host.trackGraph.nodes.map((n) => [n.id, n]));
  const INITIAL_TRAIN_CHUNK = 120;
  const initialTrains = host.timetable.trains.slice(0, INITIAL_TRAIN_CHUNK);
  const remainingTrains = host.timetable.trains.slice(INITIAL_TRAIN_CHUNK);
  const trainListRows = initialTrains
    .map((tr) => buildTrainRowHtml(tr, selectedTrain?.id, host.selectedBatchTrainIds, nodeById))
    .join("");
  const stopRows = selectedTrain ? buildStopRowsHtml(host, selectedTrain, nodeById) : "";

  const groupOptions = groups
    .map(
      (g) =>
        `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
    )
    .join("");

  const stopMarkers = host.trackGraph.nodes.filter((n) => n.kind === "stop_marker");
  const wpOptionsHtml = [
    `<optgroup label="駅">${groups.filter((g) => g.kind === "station").map((g) => `<option value="station:${escapeHtml(g.id)}:${escapeHtml(`駅 ${g.name}`)}">${escapeHtml(g.name)}</option>`).join("")}</optgroup>`,
    ...(stopMarkers.length > 0
      ? [
          `<optgroup label="停止目標（入換・折返し）">${stopMarkers.map((m) => `<option value="node:${escapeHtml(m.id)}:${escapeHtml(`停目 ${m.name}`)}">${escapeHtml(m.name)} [停目]</option>`).join("")}</optgroup>`,
        ]
      : []),
    `<optgroup label="信号">${(host.trackGraph.signals ?? []).map((s) => `<option value="signal:${escapeHtml(s.id)}:${escapeHtml(`信号 ${s.name}`)}">${escapeHtml(s.name)}（${s.direction === "forward" ? "順" : "逆"}）</option>`).join("")}</optgroup>`,
    `<optgroup label="線路区間">${host.trackGraph.edges.filter((e) => e.edgeRole === "mainline" || e.edgeRole === "crossover").slice(0, 40).map((e) => `<option value="edge:${escapeHtml(e.id)}:${escapeHtml(`線路 ${e.id}`)}">${escapeHtml(e.id)}${e.edgeRole === "crossover" ? " [渡り]" : ""}</option>`).join("")}</optgroup>`,
  ].join("");

  let failingLeg: { fromNodeId: string; toNodeId: string; label: string } | null = null;
  if (selectedTrain && selectedTrain.stops.length >= 2) {
    for (let i = 0; i < selectedTrain.stops.length - 1; i++) {
      const sa = selectedTrain.stops[i];
      const sb = selectedTrain.stops[i + 1];
      const wps = sa.viaWaypoints ?? (i === 0 ? selectedTrain.waypoints : undefined);
      const p = computeRoutePathWithWaypoints(host.trackGraph, sa.nodeId, sb.nodeId, wps ?? []);
      if (!p || (sa.nodeId !== sb.nodeId && p.length === 0)) {
        failingLeg = {
          fromNodeId: sa.nodeId,
          toNodeId: sb.nodeId,
          label: `${formatNodeDisplayName(host.trackGraph, sa.nodeId)}→${formatNodeDisplayName(host.trackGraph, sb.nodeId)}`,
        };
        break;
      }
    }
  }

  const amb =
    selectedTrain && selectedTrain.stops.length >= 2
      ? detectRouteAmbiguity(
          host.trackGraph,
          selectedTrain.stops[0].nodeId,
          selectedTrain.stops[selectedTrain.stops.length - 1].nodeId,
          selectedTrain.waypoints ?? [],
        )
      : null;

  const isUnreachable = Boolean(failingLeg || !amb?.primaryPath);
  const idDraft = selectedTrain
    ? host.trainIdentityDraftById.get(selectedTrain.id) ?? {
        number: selectedTrain.number,
        trainsetId: selectedTrain.trainsetId ?? "",
      }
    : null;

  const wpChips = (selectedTrain?.waypoints ?? [])
    .map(
      (w, idx) =>
        `<span class="wp-chip">${idx + 1}. [${waypointKindLabel(w.kind)}] ${escapeHtml(w.label)} <button type="button" data-del-wp="${escapeHtml(w.id)}" aria-label="経由地削除">×</button></span>`,
    )
    .join("");

  const pickWpActive = host.tool === "pick-waypoint";
  const headerCarsTxt = selectedTrain
    ? selectedTrain.cars > 0
      ? `${selectedTrain.cars}両`
      : "編成未割当"
    : "";
  const evalRes = host.getEval();
  const diagnostics = host.getDiagnostics();
  const errDiagCount = diagnostics.filter((d) => d.severity === "error").length;
  const warnDiagCount = diagnostics.length - errDiagCount;
  const warpConflicts = evalRes.conflicts.filter((c) => c.kind === "trainset_warp");
  const platMismatchConflicts = warpConflicts.filter((c) => c.id.startsWith("cf-warp-plat-"));
  const selectedTrainWarps = selectedTrain
    ? warpConflicts.filter((c) => c.trainIds.includes(selectedTrain.id))
    : [];
  const batchCount = host.selectedBatchTrainIds.size;
  const uncertainPlatCount = host.timetable.trains.reduce(
    (sum, tr) => sum + tr.stops.filter((s) => s.platformUncertain).length,
    0,
  );

  el.innerHTML = `
    ${subtabHtml}
    ${buildTimetableCompareBarHtml(host)}
    ${
      uncertainPlatCount > 0
        ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
             <span>OuDia取込による未確定番線（複数番線駅）が <strong>${uncertainPlatCount}</strong> 箇所あります。</span>
             <button type="button" id="btn-resolve-uncertain-plats" class="primary" style="min-height:24px;padding:1px 8px">未確定番線を自動補完</button>
           </div>`
        : ""
    }
    ${
      diagnostics.length > 0
        ? `<div class="diag-bar ${errDiagCount > 0 ? "is-error" : "is-warn"}">
             <div class="btn-row" style="justify-content:space-between;width:100%">
               <span>リアルタイム診断: エラー <strong>${errDiagCount}</strong> 件 / 警告 <strong>${warnDiagCount}</strong> 件（編集は続行できます）</span>
               <button type="button" id="btn-toggle-diags" style="min-height:22px;padding:1px 7px">${host.showDiagnosticsPanel ? "閉じる" : "一覧を見る"}</button>
             </div>
             ${
               host.showDiagnosticsPanel
                 ? `<ul class="diag-list">${diagnostics
                     .slice(0, 30)
                     .map(
                       (d) =>
                         `<li class="${d.severity === "error" ? "diag-err" : "diag-warn"}" data-diag-train="${escapeHtml(d.trainIds[0] ?? "")}" style="cursor:pointer">[${escapeHtml(d.kind)}] ${escapeHtml(d.message)}</li>`,
                     )
                     .join("")}</ul>`
                 : ""
             }
           </div>`
        : ""
    }
    ${
      warpConflicts.length > 0
        ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
             <span>番線不整合・運用ワープ警告が ${warpConflicts.length} 件あります（${escapeHtml(warpConflicts[0].message)}）</span>
             ${
               platMismatchConflicts.length > 0
                 ? `<button type="button" id="btn-auto-align-turnback-platforms" class="primary" style="min-height:24px;padding:1px 8px">番線不整合を自動修正</button>`
                 : ""
             }
           </div>`
        : ""
    }
    <div class="stack-split">
      <div id="section-train-list" class="panel-section">
        <div class="btn-row" style="justify-content:space-between;margin-bottom:4px">
          <h3 style="border:none;margin:0;padding:0">列車一覧（${host.timetable.trains.length}本）</h3>
          <div class="btn-row" style="font-size:0.72rem">
            ${
              batchCount > 0 || host.copiedTrainIds.length > 0
                ? `<span class="status-tag">選択 ${batchCount}本</span>
                   <label class="tool-label">シフト<input type="number" id="inp-batch-shift" value="${escapeHtml(host.batchShiftMin)}" style="width:44px;min-height:22px;padding:1px 3px"/>分</label>
                   <button type="button" id="btn-batch-shift-minus" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">−シフト</button>
                   <button type="button" id="btn-batch-shift-plus" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">＋シフト</button>
                   <button type="button" id="btn-batch-copy" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">コピー</button>
                   <button type="button" id="btn-batch-paste" ${host.copiedTrainIds.length === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">貼付</button>
                   <label class="tool-label"><input type="number" id="inp-batch-dup-int" min="1" max="120" value="${escapeHtml(host.batchDupIntervalMin)}" style="width:42px;min-height:22px;padding:1px 3px"/>分×<input type="number" id="inp-batch-dup-cnt" min="1" max="20" value="${escapeHtml(host.batchDupCount)}" style="width:36px;min-height:22px;padding:1px 3px"/>回</label>
                   <button type="button" id="btn-batch-dup" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">複製</button>
                   <button type="button" id="btn-batch-del" class="danger" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">削除</button>`
                : `<span style="color:var(--ink-muted)">チェックボックスで複数選択・一括シフト/複製が可能</span>`
            }
          </div>
        </div>
        <div class="inner-split">
          <div data-scroll-key="train-list" class="panel-scroll-box">
            <table class="ledger-table">
              <thead><tr><th style="width:24px;text-align:center"><input type="checkbox" id="chk-batch-all" ${allBatchSelected ? "checked" : ""} aria-label="全列車選択"/></th><th>列番</th><th>運用</th><th>種別</th><th>区間</th><th>始発</th></tr></thead>
              <tbody id="tbody-train-list">${trainListRows || `<tr><td colspan="6">列車なし</td></tr>`}</tbody>
            </table>
          </div>
          <form id="form-add-custom-train" class="inner-add-box">
            <h4>列車の追加</h4>
            <div class="field-grid">
              <div class="field"><label for="ct-class">種別</label>
                <select id="ct-class">
                  <option value="local" ${host.customTrainDraft.trainClass === "local" ? "selected" : ""}>普通</option>
                  <option value="rapid" ${host.customTrainDraft.trainClass === "rapid" ? "selected" : ""}>快速</option>
                  <option value="express" ${host.customTrainDraft.trainClass === "express" ? "selected" : ""}>特急</option>
                  <option value="deadhead" ${host.customTrainDraft.trainClass === "deadhead" ? "selected" : ""}>回送</option>
                </select>
              </div>
              <div class="field"><label for="ct-dep">始発時刻</label><input id="ct-dep" type="text" value="${escapeHtml(host.customTrainDraft.depText)}"/></div>
              <div class="field"><label for="ct-start">始発駅・車庫</label><select id="ct-start">${groupOptions}</select></div>
              <div class="field"><label for="ct-end">終着駅・車庫</label><select id="ct-end">${groupOptions}</select></div>
              <div class="field"><label for="ct-set">割当編成（任意・両数連動）</label><select id="ct-set">${assignOptions}</select></div>
              <div class="field"><label for="ct-wp">経由地（任意・環状/支線/停目用）</label>
                <select id="ct-wp"><option value="">指定なし</option>${wpOptionsHtml}</select>
              </div>
              <div class="field"><label for="ct-sb-dwell">入換・SB停車秒（任意）</label>
                <input id="ct-sb-dwell" type="number" min="5" max="600" placeholder="自動(停目30/駅90)" style="min-height:26px"/>
              </div>
            </div>
            <div style="font-size:0.69rem;color:var(--ink-muted);margin-bottom:4px">※両数は割当編成で自動決定。出庫・入庫は車庫を選んで回送スジを追加してください。</div>
            <div id="ct-reach-box" style="margin-bottom:5px"></div>
            <div class="btn-row">
              <button type="submit" class="primary">列車を追加（種別停車自動適用）</button>
              <button type="button" id="btn-auto-tt-mini">ダイヤ自動生成</button>
              <button type="button" id="btn-import-oud" title="OuDia(.oud/.oud2)テキストから列車時刻表を取込">.oud読込</button>
              <button type="button" id="btn-export-oud" title="現在のダイヤをOuDia(.oud)形式で出力">.oud出力</button>
            </div>
          </form>
        </div>
      </div>

      <div id="section-train-stops" class="panel-section">
        <div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
          <h3 style="border:none;margin:0;padding:0">
            ${selectedTrain ? `駅別発着時刻: ${escapeHtml(selectedTrain.number)}（${trainClassLabel(selectedTrain.trainClass)} ${headerCarsTxt} / ${selectedTrain.direction === "outbound" ? "下り奇数" : "上り偶数"}）` : "列車を選択してください"}
          </h3>
          <div class="btn-row">
            ${selectedTrain ? `<button type="button" id="btn-recalc-train-times" style="min-height:24px;padding:1px 7px">時刻自動調整</button>` : ""}
            <label class="tool-label"><input type="checkbox" id="chk-cascade-time" ${host.cascadeTimeEdit ? "checked" : ""}/>以降の時刻を連動シフト</label>
            ${selectedTrain ? `<button type="button" id="btn-del-train" class="danger">列車削除</button>` : ""}
          </div>
        </div>
        ${
          selectedTrain && idDraft
            ? `<div class="btn-row" style="margin-bottom:5px;justify-content:space-between">
                 <div class="btn-row">
                   <label class="tool-label">列車番号 <input type="text" id="inp-edit-tr-num" value="${escapeHtml(idDraft.number)}" style="width:76px;min-height:24px;padding:1px 4px"/></label>
                   <label class="tool-label">割当編成 <select id="sel-edit-tr-set" style="min-height:24px;padding:1px 4px">${assignOptions}</select></label>
                   <button type="button" id="btn-apply-tr-id" style="min-height:24px;padding:1px 8px">番号・割当更新</button>
                 </div>
                 <div class="btn-row" style="font-size:0.71rem">
                   <label class="tool-label">以降自動:
                     <select id="sel-autofill-plat-policy" aria-label="自動補完の番線方針" style="min-height:22px;padding:1px 4px;font-size:0.71rem">
                       <option value="free-first" ${host.autoFillPlatformPolicy === "free-first" ? "selected" : ""}>空き番線優先</option>
                       <option value="keep-fixed" ${host.autoFillPlatformPolicy === "keep-fixed" ? "selected" : ""}>番線固定</option>
                     </select>
                   </label>
                   <label class="tool-label"><input type="checkbox" id="chk-autofill-preserve" ${host.autoFillPreserveManual ? "checked" : ""}/>手入力・SB保護</label>
                   <label class="tool-label"><input type="checkbox" id="chk-autofill-pair" ${host.autoFillAutoPairTurnback ? "checked" : ""}/>折返し自動ペア</label>
                 </div>
               </div>
               <div data-scroll-key="stop-table" class="panel-scroll-box">
                 <table class="ledger-table">
                   <thead><tr><th>駅・車庫</th><th>着時刻</th><th>発／通過時刻</th><th>余裕</th><th>通過</th><th>番線</th><th>自動</th></tr></thead>
                   <tbody>${stopRows}</tbody>
                 </table>
               </div>
               <div class="panel-fixed-foot">
                 <div class="btn-row" style="justify-content:space-between">
                   <strong style="font-size:0.75rem">運行経路・経由地（支線・環状線用）</strong>
                   <div class="btn-row">
                     <span class="status-tag ${isUnreachable ? "danger" : amb?.ambiguous ? "warn" : "ok"}">${isUnreachable ? "到達不能" : amb?.ambiguous ? "複数経路あり" : "経路一意"}</span>
                     ${isUnreachable ? `<button type="button" id="btn-tr-open-reach" style="min-height:22px;padding:1px 7px">到達経路図で確認</button>` : ""}
                   </div>
                 </div>
                 ${selectedTrainWarps.map((wc) => `<div class="warning-box" style="margin:3px 0">${escapeHtml(wc.message)}</div>`).join("")}
                 ${
                   failingLeg
                     ? `<div class="warning-box" style="margin:3px 0">区間 <strong>${escapeHtml(failingLeg.label)}</strong> が到達不能です。「到達経路図で確認」から各駅の接続・信号方向を確認してください。</div>`
                     : amb
                       ? `<div style="font-size:0.72rem;color:var(--ink-muted);margin:2px 0">${escapeHtml(amb.message)}</div>`
                       : ""
                 }
                 <div class="waypoint-strip">${wpChips || `<span style="font-size:0.72rem;color:var(--ink-muted)">経由地未指定（最短・信号許可経路で走行）</span>`}</div>
                 <div class="btn-row">
                   <select id="sel-add-wp" aria-label="経由地候補" style="max-width:210px">${wpOptionsHtml}</select>
                   <button type="button" id="btn-add-wp">経由地を追加</button>
                   <button type="button" id="btn-pick-wp-map" class="${pickWpActive ? "active" : ""}">${pickWpActive ? "地図から選択中…（終了）" : "地図から選択"}</button>
                 </div>
               </div>`
            : `<div class="info-box">上の列車一覧から編集対象を選択してください。</div>`
        }
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);
  bindTimetableCompareBar(host, el);
  bindAutoAlignTurnbackButton(host, el);
  bindTrainsListAndBatchEvents(host, el, {
    selectedTrain,
    remainingTrains,
    initialChunk: INITIAL_TRAIN_CHUNK,
    nodeById,
  });
  bindCustomTrainFormEvents(host, el);
  if (selectedTrain && idDraft) {
    bindSelectedTrainStopEvents(host, el, selectedTrain, idDraft, failingLeg);
  }
}

function bindTrainsListAndBatchEvents(
  host: ViewHost,
  el: HTMLElement,
  ctx: {
    selectedTrain: TrainSchedule | undefined;
    remainingTrains: TrainSchedule[];
    initialChunk: number;
    nodeById: Map<string, TrackNode>;
  },
) {
  const { selectedTrain, remainingTrains, initialChunk, nodeById } = ctx;

  el.querySelector("#btn-resolve-uncertain-plats")?.addEventListener("click", () => {
    const res = resolveUncertainPlatforms(host.trackGraph, host.timetable);
    host.commitDocumentEdit(
      "未確定番線の自動補完",
      () => {
        host.timetable = res.timetable;
      },
      {
        banner: {
          message: `未確定番線 ${res.resolvedStops} 箇所（${res.affectedTrains}本）を空き番線・方向基準で自動補完しました。`,
          kind: "ok",
        },
      },
    );
  });

  el.querySelector("#sel-autofill-plat-policy")?.addEventListener("change", (e) => {
    host.autoFillPlatformPolicy = (e.target as HTMLSelectElement).value as typeof host.autoFillPlatformPolicy;
  });
  el.querySelector("#chk-autofill-preserve")?.addEventListener("change", (e) => {
    host.autoFillPreserveManual = (e.target as HTMLInputElement).checked;
  });
  el.querySelector("#chk-autofill-pair")?.addEventListener("change", (e) => {
    host.autoFillAutoPairTurnback = (e.target as HTMLInputElement).checked;
  });

  el.querySelector("#btn-toggle-diags")?.addEventListener("click", () => {
    host.showDiagnosticsPanel = !host.showDiagnosticsPanel;
    host.renderTimetablePane();
  });
  el.querySelectorAll<HTMLElement>("[data-diag-train]").forEach((li) => {
    li.addEventListener("click", () => {
      const tid = li.dataset.diagTrain;
      if (!tid) return;
      host.selectedTrainId = tid;
      host.refreshSelectedHighlightOnly();
      host.renderTimetablePane();
      host.renderCanvas();
    });
  });

  el.querySelector<HTMLInputElement>("#chk-batch-all")?.addEventListener("change", (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    if (checked) host.selectedBatchTrainIds = new Set(host.timetable.trains.map((t) => t.id));
    else host.selectedBatchTrainIds.clear();
    host.renderTimetablePane();
  });

  const tbodyTrainList = el.querySelector<HTMLTableSectionElement>("#tbody-train-list");
  tbodyTrainList?.addEventListener("click", (e) => {
    const tgt = e.target as HTMLElement | null;
    if (tgt?.matches("[data-batch-check]")) return;
    const row = tgt?.closest<HTMLElement>("[data-pick-train]");
    if (!row) return;
    host.selectedTrainId = row.dataset.pickTrain ?? null;
    host.refreshSelectedHighlightOnly();
    host.renderTimetablePane();
    host.renderCanvas();
  });
  tbodyTrainList?.addEventListener("change", (e) => {
    const chk = (e.target as HTMLElement | null)?.closest<HTMLInputElement>("[data-batch-check]");
    if (!chk) return;
    const tid = chk.dataset.batchCheck!;
    if (chk.checked) host.selectedBatchTrainIds.add(tid);
    else host.selectedBatchTrainIds.delete(tid);
    host.renderTimetablePane();
  });

  if (host.trainListChunkRaf !== null) {
    cancelAnimationFrame(host.trainListChunkRaf);
    host.trainListChunkRaf = null;
  }
  if (tbodyTrainList && remainingTrains.length > 0) {
    const trainListBox = el.querySelector<HTMLElement>('[data-scroll-key="train-list"]');
    const targetSavedScroll = getSavedScrollPosition(el, "train-list");
    let userScrolledTrainList = false;
    const onUserScroll = () => {
      userScrolledTrainList = true;
    };
    trainListBox?.addEventListener("wheel", onUserScroll, { passive: true, once: true });
    trainListBox?.addEventListener("pointerdown", onUserScroll, { passive: true, once: true });

    let offset = 0;
    const appendNextChunk = () => {
      host.trainListChunkRaf = null;
      if (!tbodyTrainList.isConnected) return;
      const slice = remainingTrains.slice(offset, offset + initialChunk);
      if (slice.length === 0) return;
      tbodyTrainList.insertAdjacentHTML(
        "beforeend",
        slice.map((tr) => buildTrainRowHtml(tr, selectedTrain?.id, host.selectedBatchTrainIds, nodeById)).join(""),
      );
      if (trainListBox && targetSavedScroll && !userScrolledTrainList) {
        trainListBox.scrollTop = targetSavedScroll.top;
        trainListBox.scrollLeft = targetSavedScroll.left;
      }
      offset += slice.length;
      if (offset < remainingTrains.length) {
        host.trainListChunkRaf = requestAnimationFrame(appendNextChunk);
      }
    };
    host.trainListChunkRaf = requestAnimationFrame(appendNextChunk);
  }

  const shiftInp = el.querySelector<HTMLInputElement>("#inp-batch-shift");
  shiftInp?.addEventListener("input", () => {
    host.batchShiftMin = shiftInp.value;
  });
  const dupIntInp = el.querySelector<HTMLInputElement>("#inp-batch-dup-int");
  dupIntInp?.addEventListener("input", () => {
    host.batchDupIntervalMin = dupIntInp.value;
  });
  const dupCntInp = el.querySelector<HTMLInputElement>("#inp-batch-dup-cnt");
  dupCntInp?.addEventListener("input", () => {
    host.batchDupCount = dupCntInp.value;
  });

  const runBatchShift = (sign: 1 | -1) => {
    const ids = Array.from(host.selectedBatchTrainIds);
    const mins = Math.max(1, Math.round(Math.abs(Number(host.batchShiftMin) || 5)));
    if (ids.length === 0) return;
    host.commitDocumentEdit(
      `一括シフト（${ids.length}本 / ${sign > 0 ? "+" : "-"}${mins}分）`,
      () => {
        host.timetable = shiftTrainsBatch(host.timetable, ids, sign * mins * 60);
      },
      { banner: { message: `${ids.length} 本の列車を ${sign > 0 ? "+" : "-"}${mins} 分シフトしました。`, kind: "ok" } },
    );
  };
  el.querySelector("#btn-batch-shift-minus")?.addEventListener("click", () => runBatchShift(-1));
  el.querySelector("#btn-batch-shift-plus")?.addEventListener("click", () => runBatchShift(1));
  el.querySelector("#btn-batch-copy")?.addEventListener("click", () => {
    host.copiedTrainIds = Array.from(host.selectedBatchTrainIds);
    host.renderTimetablePane();
    host.setBanner(`${host.copiedTrainIds.length} 本の列車をコピーしました（「貼付」で複製できます）。`, "info");
  });
  el.querySelector("#btn-batch-paste")?.addEventListener("click", () => {
    if (host.copiedTrainIds.length === 0) return;
    const mins = Math.max(1, Math.round(Math.abs(Number(host.batchShiftMin) || 5)));
    let createdCount = 0;
    host.commitDocumentEdit(
      `コピー貼付（${host.copiedTrainIds.length}本）`,
      () => {
        const res = duplicateTrainsWithInterval(host.trackGraph, host.timetable, host.copiedTrainIds, mins * 60, 1);
        host.timetable = res.timetable;
        host.selectedBatchTrainIds = new Set(res.createdIds);
        createdCount = res.createdIds.length;
      },
      { banner: { message: `${createdCount} 本の列車を +${mins} 分ずらして貼り付けました（未割当スジ）。`, kind: "ok" } },
    );
  });
  el.querySelector("#btn-batch-dup")?.addEventListener("click", () => {
    const ids = Array.from(host.selectedBatchTrainIds);
    const intMin = Math.max(1, Math.round(Number(host.batchDupIntervalMin) || 10));
    const cnt = Math.max(1, Math.min(20, Math.round(Number(host.batchDupCount) || 1)));
    if (ids.length === 0) return;
    let createdCount = 0;
    host.commitDocumentEdit(
      `間隔複製（${ids.length}本×${cnt}回）`,
      () => {
        const res = duplicateTrainsWithInterval(host.trackGraph, host.timetable, ids, intMin * 60, cnt);
        host.timetable = res.timetable;
        createdCount = res.createdIds.length;
      },
      { banner: { message: `${intMin}分間隔×${cnt}回で ${createdCount} 本の列車を複製しました（未割当スジ）。`, kind: "ok" } },
    );
  });
  el.querySelector("#btn-batch-del")?.addEventListener("click", () => {
    const ids = Array.from(host.selectedBatchTrainIds);
    if (ids.length === 0) return;
    host.commitDocumentEdit(
      `一括削除（${ids.length}本）`,
      () => {
        host.timetable = deleteTrainsBatch(host.timetable, ids);
        host.selectedBatchTrainIds.clear();
        host.selectedTrainId = host.timetable.trains[0]?.id ?? null;
      },
      { banner: { message: `${ids.length} 本の列車を削除しました（上部「元に戻す」で復元可）。`, kind: "info" } },
    );
  });
}

function bindCustomTrainFormEvents(host: ViewHost, el: HTMLElement) {
  const ctClassEl = el.querySelector("#ct-class") as HTMLSelectElement;
  const ctStartEl = el.querySelector("#ct-start") as HTMLSelectElement;
  const ctEndEl = el.querySelector("#ct-end") as HTMLSelectElement;
  const ctDepEl = el.querySelector("#ct-dep") as HTMLInputElement;
  const ctSetEl = el.querySelector("#ct-set") as HTMLSelectElement;
  const ctWpEl = el.querySelector("#ct-wp") as HTMLSelectElement;
  const ctReachBox = el.querySelector("#ct-reach-box") as HTMLElement;

  ctStartEl.value = host.customTrainDraft.startNodeId;
  ctEndEl.value = host.customTrainDraft.endNodeId;
  ctSetEl.value = host.customTrainDraft.trainsetId;
  if (host.customTrainDraft.initialWaypointRaw) ctWpEl.value = host.customTrainDraft.initialWaypointRaw;

  const updateCustomTrainReachPreview = () => {
    const startId = host.customTrainDraft.startNodeId;
    const endId = host.customTrainDraft.endNodeId;
    const wpObj = host.parseWaypointRaw(host.customTrainDraft.initialWaypointRaw);
    const wps = wpObj ? [wpObj] : [];
    if (!startId || !endId) {
      ctReachBox.innerHTML = "";
      return;
    }
    const match = computeBestStationRoute(host.trackGraph, startId, endId, wps);
    if (match) {
      const fromN = host.trackGraph.nodes.find((n) => n.id === match.fromNodeId);
      const toN = host.trackGraph.nodes.find((n) => n.id === match.toNodeId);
      const platInfo =
        fromN?.platformNumber && toN?.platformNumber
          ? `（発${fromN.platformNumber}番→着${toN.platformNumber}番）`
          : "";
      ctReachBox.innerHTML = `<div class="info-box" style="margin:0;color:var(--ok);border-color:var(--ok);background:var(--ok-bg)">経路確認: 到達可能 ${(match.distanceM / 1000).toFixed(1)}km ${escapeHtml(platInfo)}</div>`;
    } else {
      const fg = getNodeGroupId(host.trackGraph, startId);
      const tg = getNodeGroupId(host.trackGraph, endId);
      const report = analyzeStationReachability(host.trackGraph);
      const reason = report.matrix[fg]?.[tg]?.reasonText ?? "経路が見つかりません";
      ctReachBox.innerHTML = `<div class="warning-box" style="margin:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px">
        <span>到達不能: ${escapeHtml(reason)}</span>
        <button type="button" id="btn-ct-open-reach" style="min-height:22px;padding:1px 6px">到達経路図で確認</button>
      </div>`;
      ctReachBox.querySelector("#btn-ct-open-reach")?.addEventListener("click", () => {
        host.openReachabilityView(fg, tg);
      });
    }
  };
  updateCustomTrainReachPreview();

  ctClassEl.addEventListener("change", () => {
    host.customTrainDraft.trainClass = ctClassEl.value as TrainClass;
  });
  ctStartEl.addEventListener("change", () => {
    host.customTrainDraft.startNodeId = ctStartEl.value;
    updateCustomTrainReachPreview();
  });
  ctEndEl.addEventListener("change", () => {
    host.customTrainDraft.endNodeId = ctEndEl.value;
    updateCustomTrainReachPreview();
  });
  ctDepEl.addEventListener("input", () => {
    host.customTrainDraft.depText = ctDepEl.value;
  });
  ctSetEl.addEventListener("change", () => {
    host.customTrainDraft.trainsetId = ctSetEl.value;
  });
  ctWpEl.addEventListener("change", () => {
    host.customTrainDraft.initialWaypointRaw = ctWpEl.value;
    updateCustomTrainReachPreview();
  });

  el.querySelector("#btn-auto-tt-mini")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      "ダイヤ自動生成",
      () => {
        host.timetable = autoGenerateTimetable(host.demandMap, host.trackGraph);
        host.trainIdentityDraftById.clear();
        host.selectedTrainId = host.timetable.trains[0]?.id ?? null;
      },
      { banner: { message: "ダイヤを自動生成しました（支線・途中始発・回送含む）。", kind: "ok" } },
    );
  });

  el.querySelector("#btn-import-oud")?.addEventListener("click", () => {
    host.queryRoot<HTMLInputElement>("#oud-file-input")?.click();
  });

  el.querySelector("#btn-export-oud")?.addEventListener("click", () => {
    const text = exportOudiaText(host.trackGraph, host.timetable);
    triggerFileDownload(new Blob([text], { type: "text/plain;charset=utf-8" }), `${host.demandMap.id}.oud`);
    host.setBanner(`OuDia形式（${host.demandMap.id}.oud）を出力しました。`, "ok");
  });

  el.querySelector("#form-add-custom-train")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const trainClass = ctClassEl.value as TrainClass;
    const startNodeId = ctStartEl.value;
    const endNodeId = ctEndEl.value;
    const parsedDep = tryParseTimeToSec(ctDepEl.value);
    if (parsedDep === null) {
      host.setBanner(`始発時刻は「07:45」または「07:45:00」形式で入力してください（入力値: ${ctDepEl.value}）。`, "warn");
      ctDepEl.focus();
      return;
    }
    const trainsetId = ctSetEl.value || undefined;
    const initWp = host.parseWaypointRaw(ctWpEl.value);
    const sNode = host.trackGraph.nodes.find((n) => n.id === startNodeId);
    const eNode = host.trackGraph.nodes.find((n) => n.id === endNodeId);
    const dir: "outbound" | "inbound" = (sNode?.km ?? 0) <= (eNode?.km ?? 0) ? "outbound" : "inbound";
    const num = suggestTrainNumber(
      dir,
      trainClass,
      host.timetable.trains.map((t) => t.number),
    );
    const classPreset = ensureClassPresets(host.trackGraph, host.timetable)[trainClass];

    const sbDwellRaw = el.querySelector<HTMLInputElement>("#ct-sb-dwell")?.value?.trim();
    const switchbackDwellSec = sbDwellRaw ? Math.max(5, Math.min(600, Number(sbDwellRaw))) : undefined;
    const sched = createCustomTrainSchedule(host.trackGraph, {
      number: num,
      trainClass,
      startNodeId,
      endNodeId,
      departSec: parsedDep,
      isDeadhead: trainClass === "deadhead",
      waypoints: initWp ? [initWp] : undefined,
      classPreset,
      existingTrains: host.timetable.trains,
      ...(switchbackDwellSec !== undefined && Number.isFinite(switchbackDwellSec)
        ? { switchbackDwellSec }
        : {}),
    });
    if (!sched) {
      host.reachOriginGroupId = getNodeGroupId(host.trackGraph, startNodeId);
      host.reachTargetGroupId = getNodeGroupId(host.trackGraph, endNodeId);
      host.setBanner("指定した始発・終着駅間が到達不能です。「到達経路図で確認」から接続・信号方向を確認してください。", "danger");
      return;
    }
    host.commitDocumentEdit(`列車追加（${sched.number}）`, () => {
      let nextTt: Timetable = { ...host.timetable, trains: [...host.timetable.trains, sched] };
      if (trainsetId) {
        nextTt = assignTrainToTrainset(host.trackGraph, nextTt, sched.id, trainsetId);
      }
      host.timetable = nextTt;
      host.selectedTrainId = sched.id;
    });
    const assignedTs = trainsetId
      ? ensureTrainsets(host.trackGraph, host.timetable).find((ts) => ts.id === trainsetId)
      : null;
    host.setBanner(
      `列車 ${sched.number}（${trainClassLabel(sched.trainClass)}・${assignedTs ? `${assignedTs.dutyNumber}/${assignedTs.cars}両` : "編成未割当スジ"}）を追加しました（種別停車・通過時刻自動調整済）。`,
      "ok",
    );
  });
}

