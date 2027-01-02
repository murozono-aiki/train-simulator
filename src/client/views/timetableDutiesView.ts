import {
  addMissingDepotDeadhead,
  appendDutyTrip,
  assignTrainToTrainset,
  autoResolveDepotSlotOverlaps,
  computeTimetableComparisonMetrics,
  createTrainset,
  deleteTrainset,
  ensureTrainsets,
  findAvailableDepotSlot,
  getUnassignedTrains,
  reorderTrainInDuty,
  updateTrainsetSpec,
} from "../../core/timetable";
import {
  formatNodeDisplayName,
  getNodeGroupId,
  getStationDisplayGroups,
} from "../../core/topology";
import type { TrainClass } from "../../core/types";
import { renderBoxDutySvg } from "../canvas/boxDutySvg";
import { escapeHtml, formatHm, trainClassLabel } from "../format";
import {
  bindAutoAlignTurnbackButton,
  bindTimetableCompareBar,
  bindTimetableSubTabButtons,
  buildStablingSlotOptionsHtml,
  buildTimetableCompareBarHtml,
} from "./timetableCompareBar";
import type { ViewHost } from "./viewHost";

export function renderBoxDutySubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const diagnostics = host.getDiagnostics();
  const dutyDiags = diagnostics.filter((d) => d.kind === "duty_continuity" || d.kind === "turnback");
  const trainsets = ensureTrainsets(host.trackGraph, host.timetable);
  const unassigned = getUnassignedTrains(host.trackGraph, host.timetable);
  const metrics = computeTimetableComparisonMetrics(
    host.demandMap,
    host.trackGraph,
    host.timetable,
    host.getEval(),
    diagnostics,
  );
  const tsById = new Map(trainsets.map((ts) => [ts.id, ts]));
  const activeTrId = host.boxSelectedTrainId ?? host.selectedTrainId;
  const activeTr = host.timetable.trains.find((t) => t.id === activeTrId) ?? null;

  const tsOpts =
    `<option value="">未割当にする</option>` +
    trainsets
      .map(
        (ts) =>
          `<option value="${escapeHtml(ts.id)}" ${activeTr?.trainsetId === ts.id ? "selected" : ""}>${escapeHtml(ts.dutyNumber)}（${escapeHtml(ts.id)}・${ts.cars}両）</option>`,
      )
      .join("");

  const unassignedRows = unassigned
    .slice(0, 20)
    .map(
      (tr) => `<tr>
        <td class="num">${escapeHtml(tr.number)}</td>
        <td>${trainClassLabel(tr.trainClass)}</td>
        <td class="num">${tr.stops[0] ? formatHm(tr.stops[0].departureSec) : "-"}</td>
        <td><button type="button" data-box-assign-unassigned="${escapeHtml(tr.id)}" ${trainsets.length === 0 ? "disabled" : ""}>選択編成へ割当</button></td>
      </tr>`,
    )
    .join("");

  const depotGapButtons = [
    ...metrics.missingOutboundDepotIds.map((tsId) => {
      const lbl = tsById.get(tsId)?.dutyNumber ?? tsId;
      return `<button type="button" data-fix-depot-out="${escapeHtml(tsId)}" style="min-height:22px;padding:1px 6px;font-size:0.7rem">${escapeHtml(lbl)} 出庫回送追加</button>`;
    }),
    ...metrics.missingInboundDepotIds.map((tsId) => {
      const lbl = tsById.get(tsId)?.dutyNumber ?? tsId;
      return `<button type="button" data-fix-depot-in="${escapeHtml(tsId)}" style="min-height:22px;padding:1px 6px;font-size:0.7rem">${escapeHtml(lbl)} 入庫回送追加</button>`;
    }),
  ].join("");

  el.innerHTML = `
    ${subtabHtml}
    ${buildTimetableCompareBarHtml(host)}
    <div id="box-duty-fleet-summary" class="box-fleet-summary">
      <span>必要編成数(ピーク): <strong>${metrics.requiredFleetCount}</strong>編成（最大同時在線 ${metrics.maxSimultaneousTrains}本）</span>
      <span>割当済稼働編成: <strong>${metrics.assignedTrainsetCount}</strong> / 全${trainsets.length}編成</span>
      <span>未割当スジ: <strong>${metrics.unassignedTrainCount}</strong>本</span>
      <span>出庫欠損: <strong>${metrics.missingOutboundDepotIds.length}</strong>件 ／ 入庫欠損: <strong>${metrics.missingInboundDepotIds.length}</strong>件</span>
      <span class="status-tag ${dutyDiags.length > 0 ? "warn" : "ok"}">運用警告 ${dutyDiags.length}件</span>
    </div>
    ${
      depotGapButtons
        ? `<div id="box-duty-depot-gaps" class="box-depot-gaps">
             <strong>出庫/入庫回送の欠損補完:</strong>
             ${depotGapButtons}
           </div>`
        : ""
    }
    <div class="btn-row" style="margin-bottom:6px;justify-content:space-between">
      <span style="font-size:0.74rem;color:var(--ink-muted)">帯グラフ（箱ダイヤ）をクリックして列車を選択し、運用編成を付け替えできます（赤枠: 駅不一致/時刻逆転、橙枠: 番線不一致/折返し不足）</span>
    </div>
    ${
      activeTr
        ? `<div class="btn-row" style="margin-bottom:6px;padding:4px 6px;background:var(--surface-sub);border:1px solid var(--border)">
             <strong>選択列車: ${escapeHtml(activeTr.number)}</strong>（${trainClassLabel(activeTr.trainClass)}）
             <label class="tool-label">割当編成 <select id="sel-box-reassign">${tsOpts}</select></label>
             <button type="button" id="btn-box-reassign" class="primary">編成を付替</button>
           </div>`
        : ""
    }
    <div class="diagram-wrap" data-scroll-key="box-duty-wrap" style="margin-bottom:8px">
      ${renderBoxDutySvg({
        graph: host.trackGraph,
        timetable: host.timetable,
        selectedTrainId: activeTrId,
        selectedTrainsetId: host.selectedTrainsetId,
        diagnostics,
      })}
    </div>
    <div class="panel-section">
      <h3>未割当スジ（${unassigned.length}本）</h3>
      <div data-scroll-key="box-duty-unassigned" class="panel-scroll-box" style="max-height:150px">
        <table class="ledger-table">
          <thead><tr><th>列番</th><th>種別</th><th>始発</th><th>操作</th></tr></thead>
          <tbody>${unassignedRows || `<tr><td colspan="4">未割当スジはありません。</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);
  bindTimetableCompareBar(host, el);

  el.querySelectorAll<HTMLButtonElement>("[data-fix-depot-out]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tsId = btn.dataset.fixDepotOut!;
      const res = addMissingDepotDeadhead(host.trackGraph, host.timetable, tsId, "outbound");
      if (res.error) {
        host.setBanner(res.error, "warn");
        return;
      }
      host.commitDocumentEdit(
        `出庫回送補完（${tsId}）`,
        () => {
          host.timetable = res.timetable;
        },
        { banner: { message: `編成 ${tsId} に出庫回送（${res.createdTrainNumber}）を追加しました。`, kind: "ok" } },
      );
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-fix-depot-in]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tsId = btn.dataset.fixDepotIn!;
      const res = addMissingDepotDeadhead(host.trackGraph, host.timetable, tsId, "inbound");
      if (res.error) {
        host.setBanner(res.error, "warn");
        return;
      }
      host.commitDocumentEdit(
        `入庫回送補完（${tsId}）`,
        () => {
          host.timetable = res.timetable;
        },
        { banner: { message: `編成 ${tsId} に入庫回送（${res.createdTrainNumber}）を追加しました。`, kind: "ok" } },
      );
    });
  });

  el.querySelectorAll<SVGElement>("[data-box-train-id]").forEach((node) => {
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      host.boxSelectedTrainId = node.dataset.boxTrainId ?? null;
      host.selectedTrainId = host.boxSelectedTrainId;
      host.selectedTrainsetId = node.dataset.boxTrainsetId ?? host.selectedTrainsetId;
      host.refreshSelectedHighlightOnly();
      host.renderTimetablePane();
      host.renderCanvas();
    });
  });
  el.querySelectorAll<SVGElement>("[data-box-trainset-id]").forEach((node) => {
    node.addEventListener("click", () => {
      host.selectedTrainsetId = node.dataset.boxTrainsetId ?? null;
      host.renderTimetablePane();
    });
  });

  el.querySelector("#btn-box-reassign")?.addEventListener("click", () => {
    if (!activeTr) return;
    const targetSetId = (el.querySelector("#sel-box-reassign") as HTMLSelectElement).value || null;
    host.commitDocumentEdit(
      `箱ダイヤ編成付替（${activeTr.number}）`,
      () => {
        host.timetable = assignTrainToTrainset(host.trackGraph, host.timetable, activeTr.id, targetSetId);
        if (targetSetId) host.selectedTrainsetId = targetSetId;
      },
      { banner: { message: `列車 ${activeTr.number} の割当編成を更新しました。`, kind: "ok" } },
    );
  });

  el.querySelectorAll<HTMLButtonElement>("[data-box-assign-unassigned]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.dataset.boxAssignUnassigned!;
      const targetSet = host.selectedTrainsetId ?? trainsets[0]?.id;
      if (!targetSet) return;
      host.commitDocumentEdit(
        "未割当スジ割当",
        () => {
          host.timetable = assignTrainToTrainset(host.trackGraph, host.timetable, tid, targetSet);
        },
        { banner: { message: `未割当スジを ${targetSet} へ割り当てました。`, kind: "ok" } },
      );
    });
  });
}

export function renderDutiesSubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const duties = host.getDuties();
  const unassigned = getUnassignedTrains(host.trackGraph, host.timetable);
  const groups = getStationDisplayGroups(host.trackGraph);
  const selectedDuty =
    duties.find((d) => d.trainsetId === host.selectedTrainsetId) ?? duties[0] ?? null;
  if (selectedDuty && host.selectedTrainsetId !== selectedDuty.trainsetId) {
    host.selectedTrainsetId = selectedDuty.trainsetId;
  }

  const validNodeIds = new Set(host.trackGraph.nodes.map((n) => n.id));
  if (!validNodeIds.has(host.newTrainsetDraft.homeNodeId)) {
    host.newTrainsetDraft.homeNodeId =
      groups.find((g) => g.kind === "depot")?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
  }
  if (!validNodeIds.has(host.dutyAppendDraft.nextDestNodeId)) {
    host.dutyAppendDraft.nextDestNodeId =
      groups[groups.length - 1]?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
  }

  const nodeName = (id: string) => host.trackGraph.nodes.find((n) => n.id === id)?.name ?? id;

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

  const assignableTrains = host.timetable.trains.filter(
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

  const dutyDraft = selectedDuty
    ? host.dutyEditDraftById.get(selectedDuty.trainsetId) ?? {
        dutyNumber: selectedDuty.dutyNumber,
        cars: String(selectedDuty.cars),
        homeNodeId: selectedDuty.trains[0]?.stops[0]?.nodeId ?? selectedDuty.homeNodeId,
      }
    : null;

  const evalRes = host.getEval();
  const slotOverlaps = evalRes.conflicts.filter((c) => c.kind === "depot_slot_overlap");
  const warpConflicts = evalRes.conflicts.filter((c) => c.kind === "trainset_warp");
  const platMismatchConflicts = warpConflicts.filter((c) => c.id.startsWith("cf-warp-plat-"));
  const newSlotOptionsHtml = buildStablingSlotOptionsHtml(host);
  const dutySlotOptionsHtml = selectedDuty ? buildStablingSlotOptionsHtml(host, selectedDuty.trainsetId) : "";

  el.innerHTML = `
    ${subtabHtml}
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
    ${
      slotOverlaps.length > 0
        ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
             <span>留置線重複が ${slotOverlaps.length} 件あります（${escapeHtml(slotOverlaps[0].message)}）</span>
             <button type="button" id="btn-auto-resolve-depot-slots" class="primary" style="min-height:24px;padding:1px 8px">留置番線の重複を自動解消</button>
           </div>`
        : ""
    }
    <div class="stack-split">
      <div id="section-duty-list" class="panel-section">
        <h3>車両編成一覧（${duties.length}編成 / 未割当スジ ${unassigned.length}本）</h3>
        <div class="inner-split">
          <div data-scroll-key="duty-list" class="panel-scroll-box">
            <table class="ledger-table">
              <thead><tr><th>運用番号（編成）</th><th>組成・担当</th><th>始終</th></tr></thead>
              <tbody>${dutyListRows || `<tr><td colspan="3">車両編成なし</td></tr>`}</tbody>
            </table>
          </div>
          <form id="form-add-trainset" class="inner-add-box">
            <h4>編成の追加</h4>
            <div class="field-grid">
              <div class="field"><label for="ts-new-duty">運用番号</label><input id="ts-new-duty" type="text" placeholder="例: 31運用" value="${escapeHtml(host.newTrainsetDraft.dutyNumber)}"/></div>
              <div class="field"><label for="ts-new-cars">両数</label>
                <select id="ts-new-cars">
                  ${[2, 4, 6, 8].map((c) => `<option value="${c}" ${host.newTrainsetDraft.cars === c ? "selected" : ""}>${c}両</option>`).join("")}
                </select>
              </div>
              <div class="field" style="grid-column:span 2"><label for="ts-new-home">所属車庫・留置番線（空き自動選択）</label><select id="ts-new-home">${newSlotOptionsHtml}</select></div>
            </div>
            <button type="submit" id="btn-create-trainset" class="primary">新規車両編成を追加</button>
          </form>
        </div>
      </div>

      <div id="section-duty-detail" class="panel-section">
        ${
          selectedDuty && dutyDraft
            ? `<div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
                 <h3 style="border:none;margin:0;padding:0">
                   運用順序: ${escapeHtml(selectedDuty.dutyNumber)}（${escapeHtml(selectedDuty.trainsetId)} / ${selectedDuty.cars}両）
                 </h3>
                 <div class="btn-row">
                   <label class="tool-label">運用番号 <input type="text" id="inp-duty-code" value="${escapeHtml(dutyDraft.dutyNumber)}" style="width:72px;min-height:24px;padding:1px 4px"/></label>
                   <label class="tool-label">両数 <input type="number" id="inp-duty-cars" min="1" max="12" value="${escapeHtml(dutyDraft.cars)}" style="width:46px;min-height:24px;padding:1px 4px"/></label>
                   <label class="tool-label">留置番線 <select id="sel-duty-home" style="min-height:24px;padding:1px 4px;max-width:190px">${dutySlotOptionsHtml}</select></label>
                   <button type="button" id="btn-save-duty-code" style="min-height:24px;padding:1px 8px">更新</button>
                   <button type="button" id="btn-del-trainset" class="danger" style="min-height:24px;padding:1px 8px" title="編成のみ削除し、列車スジは未割当として残します">編成削除</button>
                   <span class="status-tag ${selectedDuty.hasWarp ? "danger" : selectedDuty.isBalanced ? "ok" : "warn"}">${selectedDuty.hasWarp ? "ワープ/時刻逆転あり" : selectedDuty.isBalanced ? "始終配置一致" : "始終不一致"}</span>
                 </div>
               </div>
               <div style="font-size:0.72rem;color:var(--ink-muted);margin-bottom:4px">
                 所属: <strong>${escapeHtml(formatNodeDisplayName(host.trackGraph, selectedDuty.homeNodeId))}</strong> ／ 開始: <strong>${escapeHtml(formatNodeDisplayName(host.trackGraph, selectedDuty.startNodeId))}</strong> → 終了: <strong>${escapeHtml(formatNodeDisplayName(host.trackGraph, selectedDuty.endNodeId))}</strong>
               </div>
               <div data-scroll-key="duty-legs" class="panel-scroll-box">
                 <table class="ledger-table">
                   <thead><tr><th>順</th><th>列車番号</th><th>種別</th><th>方向</th><th>区間</th><th>発→着</th><th>操作</th></tr></thead>
                   <tbody>${legRows || `<tr><td colspan="7">未割当（下のフォームから既存スジの割当、または新規追加が可能）</td></tr>`}</tbody>
                 </table>
               </div>
               <div class="panel-fixed-foot" style="display:flex;flex-direction:column;gap:5px">
                 <div class="btn-row">
                   <strong style="font-size:0.73rem">既存スジを割当:</strong>
                   <select id="sel-assign-existing" aria-label="割り当てる列車スジ" style="max-width:300px">${assignTrainOptions || `<option value="">割当候補なし</option>`}</select>
                   <button type="button" id="btn-assign-existing-train" ${assignableTrains.length === 0 ? "disabled" : ""}>この編成へ割当</button>
                 </div>
                 <div class="btn-row">
                   <strong style="font-size:0.73rem">新規スジを追加:</strong>
                   <select id="sel-duty-next-dest" aria-label="次運用の終着駅・車庫">${destOptions}</select>
                   <select id="sel-duty-next-class" aria-label="次運用の種別">
                     <option value="local" ${host.dutyAppendDraft.nextClass === "local" ? "selected" : ""}>普通</option>
                     <option value="rapid" ${host.dutyAppendDraft.nextClass === "rapid" ? "selected" : ""}>快速</option>
                     <option value="express" ${host.dutyAppendDraft.nextClass === "express" ? "selected" : ""}>特急</option>
                     <option value="deadhead" ${host.dutyAppendDraft.nextClass === "deadhead" ? "selected" : ""}>回送</option>
                   </select>
                   <label class="tool-label">折返し <input type="number" id="inp-duty-dwell" min="1" max="60" value="${escapeHtml(host.dutyAppendDraft.dwellMin)}" style="width:44px;min-height:24px;padding:1px 4px"/>分</label>
                   <button type="button" id="btn-append-duty-trip" class="primary">折返し・次運用を追加</button>
                   <button type="button" id="btn-return-home-depot">始発車庫へ入庫回送</button>
                 </div>
               </div>`
            : `<div class="info-box">上の編成一覧から車両編成を選択または新規作成してください。</div>`
        }
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);
  bindAutoAlignTurnbackButton(host, el);

  el.querySelector("#btn-auto-resolve-depot-slots")?.addEventListener("click", () => {
    const res = autoResolveDepotSlotOverlaps(host.trackGraph, host.timetable);
    if (res.movedCount === 0) {
      host.setBanner("空き留置線がなく自動解消できませんでした。車庫留置線数を増設してください。", "warn");
      return;
    }
    host.commitDocumentEdit(
      "留置番線重複の自動解消",
      () => {
        host.timetable = res.timetable;
        host.dutyEditDraftById.clear();
      },
      { banner: { message: `${res.movedCount} 編成を空き留置番線へ再配置し、出庫・入庫スジも更新しました。`, kind: "ok" } },
    );
  });

  const newDutyInp = el.querySelector("#ts-new-duty") as HTMLInputElement;
  const newCarsSel = el.querySelector("#ts-new-cars") as HTMLSelectElement;
  const newHomeSel = el.querySelector("#ts-new-home") as HTMLSelectElement;
  newHomeSel.value = findAvailableDepotSlot(host.trackGraph, host.timetable, host.newTrainsetDraft.homeNodeId);
  host.newTrainsetDraft.homeNodeId = newHomeSel.value;
  newDutyInp.addEventListener("input", () => {
    host.newTrainsetDraft.dutyNumber = newDutyInp.value;
  });
  newCarsSel.addEventListener("change", () => {
    host.newTrainsetDraft.cars = Number(newCarsSel.value) || 4;
  });
  newHomeSel.addEventListener("change", () => {
    host.newTrainsetDraft.homeNodeId = newHomeSel.value;
  });

  el.querySelector("#form-add-trainset")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const dutyNumber = newDutyInp.value.trim() || undefined;
    const cars = Number(newCarsSel.value) || 4;
    const homeNodeId = newHomeSel.value;
    let createdLabel = "";
    host.commitDocumentEdit(
      "新規車両編成追加",
      () => {
        const res = createTrainset(host.trackGraph, host.timetable, { dutyNumber, cars, homeNodeId });
        host.newTrainsetDraft.dutyNumber = "";
        host.timetable = res.timetable;
        host.selectedTrainsetId = res.created.id;
        createdLabel = `${res.created.dutyNumber}（${res.created.id}・${res.created.cars}両）`;
      },
      { banner: { message: `車両編成「${createdLabel}」を追加しました。`, kind: "ok" } },
    );
  });

  el.querySelectorAll<HTMLElement>("[data-pick-duty]").forEach((row) => {
    row.addEventListener("click", () => {
      host.selectedTrainsetId = row.dataset.pickDuty ?? null;
      host.renderTimetablePane();
    });
  });

  if (!selectedDuty || !dutyDraft) return;

  const dutyCodeInp = el.querySelector("#inp-duty-code") as HTMLInputElement;
  const dutyCarsInp = el.querySelector("#inp-duty-cars") as HTMLInputElement;
  const dutyHomeSel = el.querySelector("#sel-duty-home") as HTMLSelectElement;
  if (Array.from(dutyHomeSel.options).some((o) => o.value === dutyDraft.homeNodeId)) {
    dutyHomeSel.value = dutyDraft.homeNodeId;
  }
  const saveDutyDraft = () => {
    host.dutyEditDraftById.set(selectedDuty.trainsetId, {
      dutyNumber: dutyCodeInp.value,
      cars: dutyCarsInp.value,
      homeNodeId: dutyHomeSel.value,
    });
  };
  dutyCodeInp.addEventListener("input", saveDutyDraft);
  dutyCarsInp.addEventListener("input", saveDutyDraft);
  dutyHomeSel.addEventListener("change", saveDutyDraft);
  const onDutyEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      (el.querySelector("#btn-save-duty-code") as HTMLButtonElement | null)?.click();
    }
  };
  dutyCodeInp.addEventListener("keydown", onDutyEnter);
  dutyCarsInp.addEventListener("keydown", onDutyEnter);

  const assignSel = el.querySelector("#sel-assign-existing") as HTMLSelectElement;
  if (host.dutyAppendDraft.assignTrainId && assignableTrains.some((t) => t.id === host.dutyAppendDraft.assignTrainId)) {
    assignSel.value = host.dutyAppendDraft.assignTrainId;
  }
  assignSel.addEventListener("change", () => {
    host.dutyAppendDraft.assignTrainId = assignSel.value;
  });

  const nextDestSel = el.querySelector("#sel-duty-next-dest") as HTMLSelectElement;
  const nextClassSel = el.querySelector("#sel-duty-next-class") as HTMLSelectElement;
  const dwellInp = el.querySelector("#inp-duty-dwell") as HTMLInputElement;
  nextDestSel.value = host.dutyAppendDraft.nextDestNodeId;
  nextDestSel.addEventListener("change", () => {
    host.dutyAppendDraft.nextDestNodeId = nextDestSel.value;
  });
  nextClassSel.addEventListener("change", () => {
    host.dutyAppendDraft.nextClass = nextClassSel.value as TrainClass;
  });
  dwellInp.addEventListener("input", () => {
    host.dutyAppendDraft.dwellMin = dwellInp.value;
  });

  el.querySelector("#btn-save-duty-code")?.addEventListener("click", () => {
    const code = dutyCodeInp.value.trim();
    const cars = Math.max(1, Math.min(12, Number(dutyCarsInp.value) || selectedDuty.cars));
    const homeNodeId = dutyHomeSel.value || selectedDuty.homeNodeId;
    host.commitDocumentEdit(
      `編成更新（${selectedDuty.trainsetId}）`,
      () => {
        host.timetable = updateTrainsetSpec(host.trackGraph, host.timetable, selectedDuty.trainsetId, {
          dutyNumber: code || selectedDuty.dutyNumber,
          cars,
          homeNodeId,
        });
        host.dutyEditDraftById.delete(selectedDuty.trainsetId);
      },
      {
        banner: {
          message: `編成 ${selectedDuty.trainsetId} を「${code || selectedDuty.dutyNumber}（${cars}両 / ${formatNodeDisplayName(host.trackGraph, homeNodeId)}）」に更新しました。`,
          kind: "ok",
        },
      },
    );
  });

  el.querySelector("#btn-del-trainset")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      `編成削除（${selectedDuty.trainsetId}）`,
      () => {
        host.dutyEditDraftById.delete(selectedDuty.trainsetId);
        host.timetable = deleteTrainset(host.trackGraph, host.timetable, selectedDuty.trainsetId);
        host.selectedTrainsetId = ensureTrainsets(host.trackGraph, host.timetable)[0]?.id ?? null;
      },
      { banner: { message: `編成 ${selectedDuty.trainsetId} を削除しました（担当していた列車スジは未割当として保持）。`, kind: "info" } },
    );
  });

  el.querySelector("#btn-assign-existing-train")?.addEventListener("click", () => {
    const tid = assignSel.value;
    if (!tid) return;
    host.commitDocumentEdit(
      "スジ割当変更",
      () => {
        host.timetable = assignTrainToTrainset(host.trackGraph, host.timetable, tid, selectedDuty.trainsetId);
        host.dutyAppendDraft.assignTrainId = "";
      },
      { banner: { message: `列車スジを「${selectedDuty.dutyNumber}（${selectedDuty.trainsetId}）」へ割り当てました。`, kind: "ok" } },
    );
  });

  el.querySelectorAll<HTMLButtonElement>("[data-duty-move]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.dutyMove) as -1 | 1;
      const trainId = btn.dataset.trainId!;
      host.commitDocumentEdit(
        "運用順序入替",
        () => {
          host.timetable = reorderTrainInDuty(host.timetable, selectedDuty.trainsetId, trainId, delta);
        },
        { banner: { message: `運用 ${selectedDuty.dutyNumber} の列車順序を入れ替えました。`, kind: "ok" } },
      );
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-duty-edit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      host.selectedTrainId = btn.dataset.dutyEdit ?? null;
      host.timetableSubTab = "trains";
      host.refreshSelectedHighlightOnly();
      host.renderTimetablePane();
      host.renderCanvas();
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-duty-unassign]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.dataset.dutyUnassign!;
      host.commitDocumentEdit(
        "スジ割当解除",
        () => {
          host.timetable = assignTrainToTrainset(host.trackGraph, host.timetable, tid, null);
        },
        { banner: { message: "列車スジの編成割当を解除しました（列車ダイヤは保持されています）。", kind: "info" } },
      );
    });
  });

  el.querySelector("#btn-append-duty-trip")?.addEventListener("click", () => {
    const destId = nextDestSel.value;
    const tc = nextClassSel.value as TrainClass;
    const dwellMin = Math.max(1, Number(dwellInp.value) || 4);
    const res = appendDutyTrip(host.trackGraph, host.timetable, selectedDuty.trainsetId, {
      endNodeId: destId,
      trainClass: tc,
      turnbackDwellSec: dwellMin * 60,
    });
    if (!res) {
      host.reachOriginGroupId = getNodeGroupId(host.trackGraph, selectedDuty.endNodeId);
      host.reachTargetGroupId = getNodeGroupId(host.trackGraph, destId);
      host.setBanner("終着位置から選択先へ到達できません。「到達経路図（接続診断）」サブタブで接続・信号方向を確認してください。", "danger");
      return;
    }
    host.commitDocumentEdit(
      `次運用追加（${res.created.number}）`,
      () => {
        host.timetable = res.timetable;
        host.selectedTrainId = res.created.id;
      },
      {
        banner: {
          message: `運用 ${selectedDuty.dutyNumber} に次列車 ${res.created.number}（${trainClassLabel(res.created.trainClass)}・${res.created.direction === "outbound" ? "下り奇数" : "上り偶数"}）を追加しました。`,
          kind: "ok",
        },
      },
    );
  });

  el.querySelector("#btn-return-home-depot")?.addEventListener("click", () => {
    const res = appendDutyTrip(host.trackGraph, host.timetable, selectedDuty.trainsetId, {
      endNodeId: selectedDuty.homeNodeId,
      trainClass: "deadhead",
      turnbackDwellSec: 180,
    });
    if (!res) {
      host.reachOriginGroupId = getNodeGroupId(host.trackGraph, selectedDuty.endNodeId);
      host.reachTargetGroupId = getNodeGroupId(host.trackGraph, selectedDuty.homeNodeId);
      host.setBanner("所属位置・車庫への入庫回送経路が見つかりませんでした。「到達経路図（接続診断）」で確認してください。", "danger");
      return;
    }
    host.commitDocumentEdit(
      `入庫回送追加（${res.created.number}）`,
      () => {
        host.timetable = res.timetable;
        host.selectedTrainId = res.created.id;
      },
      { banner: { message: `入庫回送 ${res.created.number} を運用 ${selectedDuty.dutyNumber} の末尾に追加しました。`, kind: "ok" } },
    );
  });
}

