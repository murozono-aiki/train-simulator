import {
  getTurnbackDestinationCandidates,
  getTurnbackTakeoverCandidates,
  type ParkedConsistDetail,
} from "../../core/simulation";
import type { SimulationState, TrainClass, TurnbackAssignmentOption } from "../../core/types";
import { escapeHtml, formatHm, statusLabel, trainClassLabel, tryParseTimeToSec } from "../format";
import type { ViewHost } from "./viewHost";

export interface ParkedCardBuildResult {
  html: string;
  defaultDepSec: number;
}

/**
 * 列車番号が未割当、または折返し待機・車庫留置中の編成（ParkedTrainset）を選択した際に表示する
 * 運行整理コマンドカード。手動運転起動（入換・出庫・手動走行）および直接の運用割当（引継／新規作成）を提供する。
 */
export function buildDispatchParkedCardHtml(
  host: ViewHost,
  sim: SimulationState,
  detail: ParkedConsistDetail,
  allParked: ParkedConsistDetail[],
): ParkedCardBuildResult {
  const trainOpts = sim.trains
    .map(
      (t) =>
        `<option value="${escapeHtml(t.trainId)}">${escapeHtml(t.number)}${t.dutyNumber ? ` [${escapeHtml(t.dutyNumber)}]` : ""} ${trainClassLabel(t.trainClass)}（${statusLabel(t.status)}）</option>`,
    )
    .join("");
  const parkedOpts = allParked
    .map(
      (p) =>
        `<option value="parked:${escapeHtml(p.trainsetId)}" ${p.trainsetId === detail.trainsetId ? "selected" : ""}>${escapeHtml(p.label)}（${escapeHtml(p.kindLabel)}）</option>`,
    )
    .join("");

  const selectOptsHtml = `
    <optgroup label="待機・留置編成（無番号 / 折返し待機 / 車庫）">${parkedOpts}</optgroup>
    <optgroup label="列車ダイヤ">${trainOpts}</optgroup>
  `;

  const takeoverCandidates = getTurnbackTakeoverCandidates(sim, host.trackGraph, "", detail.nodeId);
  if (
    host.dispatchTurnbackMode === "takeover" &&
    takeoverCandidates.length > 0 &&
    !takeoverCandidates.some((c) => c.trainId === host.dispatchTurnbackTakeoverId)
  ) {
    host.dispatchTurnbackTakeoverId = takeoverCandidates[0].trainId;
  }
  const takeoverOptsHtml = takeoverCandidates.length
    ? takeoverCandidates
        .map((c) => {
          const platNote = c.willChangePlatform ? " → 番線自動変更" : "";
          return `<option value="${escapeHtml(c.trainId)}" ${c.trainId === host.dispatchTurnbackTakeoverId ? "selected" : ""}>${escapeHtml(c.number)} ${trainClassLabel(c.trainClass)} ${formatHm(c.departureSec)}発 → ${escapeHtml(c.destinationName)}${c.originalDutyNumber ? `（元:${escapeHtml(c.originalDutyNumber)}）` : ""}${platNote}</option>`;
        })
        .join("")
    : `<option value="">充当可能な既存列車なし</option>`;

  const destCandidates = getTurnbackDestinationCandidates(host.trackGraph, detail.nodeId);
  if (destCandidates.length > 0 && !destCandidates.some((d) => d.nodeId === host.dispatchTurnbackDestNodeId)) {
    host.dispatchTurnbackDestNodeId = destCandidates[0].nodeId;
  }
  const destOptsHtml = destCandidates.length
    ? destCandidates
        .map(
          (d) =>
            `<option value="${escapeHtml(d.nodeId)}" ${d.nodeId === host.dispatchTurnbackDestNodeId ? "selected" : ""}>${escapeHtml(d.name)} (${d.km.toFixed(1)}k)</option>`,
        )
        .join("")
    : `<option value="">到達可能な行先なし</option>`;

  const defaultDepSec = Math.ceil((sim.timeSec + 60) / 60) * 60;
  const depHmVal = host.dispatchTurnbackDepHm || formatHm(defaultDepSec);
  const assignMode = host.dispatchTurnbackMode === "none" ? "create_new" : host.dispatchTurnbackMode;
  if (host.dispatchTurnbackMode === "none") {
    host.dispatchTurnbackMode = "create_new";
  }

  const relationText = [
    detail.previousTrainNumber ? `前列車: ${detail.previousTrainNumber}` : null,
    detail.nextTrainNumber
      ? `次予定: ${detail.nextTrainNumber}（${detail.nextDepartureSec !== undefined ? formatHm(detail.nextDepartureSec) : ""}発）`
      : "次運用: なし",
  ]
    .filter(Boolean)
    .join(" / ");

  const html = `
    <section id="dispatch-detail-card" class="dispatch-detail-card" aria-label="待機・留置編成の運転整理">
      <div class="dispatch-detail-head">
        <div class="btn-row">
          <strong>対象編成</strong>
          <select id="sel-dispatch-train" aria-label="運転整理対象列車または編成">${selectOptsHtml}</select>
          <span class="status-tag warn">${escapeHtml(detail.kindLabel)}</span>
          <span class="num" style="color:var(--ink-muted)">${escapeHtml(detail.locationLabel)} / ${detail.cars}両 / ${escapeHtml(relationText)}</span>
        </div>
        <div class="btn-row">
          ${
            detail.nextTrainId
              ? `<button type="button" id="btn-parked-jump-next" data-next-train-id="${escapeHtml(detail.nextTrainId)}">次予定列車(${escapeHtml(detail.nextTrainNumber ?? "")})を選択</button>`
              : ""
          }
          <button type="button" id="btn-parked-focus-map">マップ強調</button>
        </div>
      </div>
      <div class="dispatch-detail-grid">
        <div class="dispatch-subbox" data-dispatch-block="parked-manual">
          <div class="dispatch-subbox-title">
            <span>① 手動運転の開始（入換・出庫・手動客扱い）</span>
            <span class="status-tag">${detail.parked.depotGroupId ? "車庫留置線" : "駅ホーム待機"}</span>
          </div>
          <div style="font-size:0.72rem;color:var(--ink-muted)">
            現在の物理位置（${escapeHtml(detail.locationLabel)}）のままワープせずに手動運転モードへ起動します。
            起動後は手動発車・エンド交換（反転）・分岐器操作・駅での客扱い（ドア開閉）・運用割当が可能です。
          </div>
          <div class="btn-row" style="margin-top:2px">
            <button type="button" class="primary" id="btn-parked-start-manual">この編成を手動運転で起動</button>
          </div>
        </div>

        <div class="dispatch-subbox" data-dispatch-block="parked-assign">
          <div class="dispatch-subbox-title">
            <span>② 運用を直接割り当て（既存引継 / 新規臨時・回送）</span>
          </div>
          <div class="btn-row">
            <select id="sel-dispatch-tb-mode" aria-label="運用割当方式">
              <option value="create_new" ${assignMode === "create_new" ? "selected" : ""}>新規列車・回送を作成</option>
              <option value="takeover" ${assignMode === "takeover" ? "selected" : ""}>既存運用を引き継ぐ</option>
            </select>
          </div>
          ${
            assignMode === "takeover"
              ? `<div class="btn-row"><select id="sel-dispatch-tb-takeover" aria-label="引継対象列車" style="flex:1">${takeoverOptsHtml}</select></div>`
              : `<div class="btn-row">
                  <select id="sel-dispatch-tb-dest" aria-label="行先駅" style="flex:1">${destOptsHtml}</select>
                  <input id="inp-dispatch-tb-dep" type="text" value="${escapeHtml(depHmVal)}" placeholder="HH:MM" style="width:62px" aria-label="発車時刻"/>
                  <select id="sel-dispatch-tb-class" aria-label="列車種別">
                    <option value="local" ${host.dispatchTurnbackClass === "local" ? "selected" : ""}>普通</option>
                    <option value="rapid" ${host.dispatchTurnbackClass === "rapid" ? "selected" : ""}>快速</option>
                    <option value="express" ${host.dispatchTurnbackClass === "express" ? "selected" : ""}>特急</option>
                    <option value="deadhead" ${host.dispatchTurnbackClass === "deadhead" ? "selected" : ""}>回送</option>
                  </select>
                </div>`
          }
          <div class="btn-row">
            <button type="button" class="primary" id="btn-parked-assign-duty" ${assignMode === "takeover" ? (takeoverCandidates.length === 0 ? "disabled" : "") : destCandidates.length === 0 ? "disabled" : ""}>この編成へ運用を割当</button>
          </div>
        </div>
      </div>
    </section>
  `;

  return { html, defaultDepSec };
}

export function bindDispatchParkedCardEvents(
  host: ViewHost,
  el: HTMLElement,
  detail: ParkedConsistDetail,
  defaultDepSec: number,
) {
  el.querySelector("#sel-dispatch-train")?.addEventListener("change", (e) => {
    const val = (e.target as HTMLSelectElement).value;
    if (!val) return;
    if (val.startsWith("parked:")) {
      host.selectedParkedTrainsetId = val.slice("parked:".length);
      host.selectedTrainId = null;
    } else {
      host.selectedParkedTrainsetId = null;
      host.selectedTrainId = val;
    }
    host.dispatchHoldStopIdx = null;
    host.dispatchStopModIdx = null;
    host.dispatchTurnbackStopIdx = null;
    host.dispatchTurnbackDepHm = "";
    host.dispatchNonBlockConfirmTrainId = null;
    host.refreshSelectedHighlightOnly();
    if (host.isViewVisible("map")) host.renderCanvas();
    host.renderDispatchPane();
  });

  el.querySelector("#btn-parked-jump-next")?.addEventListener("click", (e) => {
    const nextTid = (e.currentTarget as HTMLElement).dataset.nextTrainId;
    if (!nextTid) return;
    host.selectedParkedTrainsetId = null;
    host.selectedTrainId = nextTid;
    host.refreshSelectedHighlightOnly();
    if (host.isViewVisible("map")) host.renderCanvas();
    host.renderDispatchPane();
  });

  el.querySelector("#btn-parked-focus-map")?.addEventListener("click", () => {
    const nd = host.trackGraph.nodes.find((n) => n.id === detail.nodeId);
    if (nd && host.canvasRenderer) {
      host.canvasRenderer.focusWorldPoint(nd.position, 0.25);
    }
    if (host.isViewVisible("map")) host.renderCanvas();
  });

  el.querySelector("#sel-dispatch-tb-mode")?.addEventListener("change", (e) => {
    host.dispatchTurnbackMode = (e.target as HTMLSelectElement).value as "none" | "takeover" | "create_new";
    host.renderDispatchPane();
  });
  el.querySelector("#sel-dispatch-tb-takeover")?.addEventListener("change", (e) => {
    host.dispatchTurnbackTakeoverId = (e.target as HTMLSelectElement).value;
  });
  el.querySelector("#sel-dispatch-tb-dest")?.addEventListener("change", (e) => {
    host.dispatchTurnbackDestNodeId = (e.target as HTMLSelectElement).value;
  });
  el.querySelector("#inp-dispatch-tb-dep")?.addEventListener("input", (e) => {
    host.dispatchTurnbackDepHm = (e.target as HTMLInputElement).value;
  });
  el.querySelector("#sel-dispatch-tb-class")?.addEventListener("change", (e) => {
    host.dispatchTurnbackClass = (e.target as HTMLSelectElement).value as TrainClass;
  });

  el.querySelector("#btn-parked-start-manual")?.addEventListener("click", () => {
    const beforeIds = new Set(host.simState?.trains.map((t) => t.trainId) ?? []);
    host.applyAction({ type: "START_MANUAL_FOR_PARKED_TRAINSET", trainsetId: detail.trainsetId });
    const created = host.simState?.trains.find((t) => !beforeIds.has(t.trainId));
    if (created) {
      host.selectedParkedTrainsetId = null;
      host.selectedTrainId = created.trainId;
      host.refreshSelectedHighlightOnly();
      if (host.isViewVisible("map")) host.renderCanvas();
      host.renderDispatchPane();
    }
  });

  el.querySelector("#btn-parked-assign-duty")?.addEventListener("click", () => {
    let assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }> | null = null;
    if (host.dispatchTurnbackMode === "takeover") {
      const takeId =
        (el.querySelector("#sel-dispatch-tb-takeover") as HTMLSelectElement | null)?.value ||
        host.dispatchTurnbackTakeoverId;
      if (takeId) {
        assignment = { mode: "takeover", targetTrainId: takeId, overrideDeparturePlatform: true };
      }
    } else {
      const destId =
        (el.querySelector("#sel-dispatch-tb-dest") as HTMLSelectElement | null)?.value ||
        host.dispatchTurnbackDestNodeId;
      const depRaw =
        (el.querySelector("#inp-dispatch-tb-dep") as HTMLInputElement | null)?.value ||
        host.dispatchTurnbackDepHm;
      const parsedDep = tryParseTimeToSec(depRaw);
      const cls = ((el.querySelector("#sel-dispatch-tb-class") as HTMLSelectElement | null)?.value ||
        host.dispatchTurnbackClass) as TrainClass;
      if (destId) {
        assignment = {
          mode: "create_new",
          destinationNodeId: destId,
          departureSec: parsedDep ?? defaultDepSec,
          trainClass: cls,
        };
      }
    }
    if (!assignment) {
      host.setBanner("割当先の列車または行先駅を選択してください。", "warn");
      return;
    }
    const beforeIds = new Set(host.simState?.trains.map((t) => t.trainId) ?? []);
    host.applyAction({
      type: "ASSIGN_PARKED_TRAINSET_DUTY",
      trainsetId: detail.trainsetId,
      assignment,
    });
    const assignedId =
      assignment.mode === "takeover"
        ? assignment.targetTrainId
        : host.simState?.trains.find((t) => !beforeIds.has(t.trainId))?.trainId;
    if (assignedId) {
      host.selectedParkedTrainsetId = null;
      host.selectedTrainId = assignedId;
      host.refreshSelectedHighlightOnly();
      if (host.isViewVisible("map")) host.renderCanvas();
      host.renderDispatchPane();
    }
  });
}
