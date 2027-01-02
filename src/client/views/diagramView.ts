import {
  applyConnectionProposal,
  applyOvertakeProposal,
  computeTrainLegMargins,
  detectOvertakeAndConnectionCandidates,
  shiftTrainsBatch,
  updateTrainStopTimes,
} from "../../core/timetable";
import type { TrainStop } from "../../core/types";
import {
  extractDiagramLines,
  renderDiagramDragGhostHtml,
  renderDiagramDynamicLayerHtml,
  renderDiagramStickyAxisSvg,
  renderDiagramSvg,
  type DiagramRenderParams,
} from "../canvas/diagramSvg";

function buildDiagramStickyMarkup(params: DiagramRenderParams): string {
  const axisSvg = renderDiagramStickyAxisSvg(params);
  const mainSvg = renderDiagramSvg(params);
  if (!axisSvg) return mainSvg;
  return `<div class="diagram-canvas-inner">${axisSvg}${mainSvg}</div>`;
}
import { escapeHtml, formatHm, trainClassLabel } from "../format";
import type { DiagramSnapMode, DiagramTimePreset, ViewHost } from "./viewHost";

export function getDiagramViewRange(preset: DiagramTimePreset): { minT: number; maxT: number } {
  switch (preset) {
    case "early":
      return { minT: 4 * 3600, maxT: 7 * 3600 };
    case "am":
      return { minT: 6.5 * 3600, maxT: 9.5 * 3600 };
    case "day":
      return { minT: 10 * 3600, maxT: 16 * 3600 };
    case "pm":
      return { minT: 17 * 3600, maxT: 20.5 * 3600 };
    case "late":
      return { minT: 22 * 3600, maxT: 26 * 3600 };
    default:
      return { minT: 3 * 3600, maxT: 26 * 3600 };
  }
}

/**
 * スジ図内の赤色現在時刻カーソル線のみを更新する。
 * ポップアウト（別ウィンドウ分離）中でも動作するよう getPanelEl("diagram") 配下から参照する。
 */
export function updateDiagramCursorLineInPanel(host: ViewHost) {
  const sim = host.simState;
  if (!sim || !host.isViewVisible("diagram")) return;
  const panel = host.getPanelEl("diagram");
  const svg = panel?.querySelector<SVGSVGElement>("#diagram-svg");
  const line = panel?.querySelector<SVGLineElement>("#diagram-now-line");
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

export function refreshDiagramDynamicView(host: ViewHost) {
  const el = host.getPanelEl("diagram");
  if (!el) return;
  const dynLayer = el.querySelector<SVGGElement>("#diagram-dynamic-layer");
  if (!dynLayer) {
    refreshDiagramSvgView(host);
    return;
  }
  const evalRes = host.getEval();
  const nextHtml = renderDiagramDynamicLayerHtml({
    graph: host.trackGraph,
    timetable: host.simState?.timetable ?? host.timetable,
    sim: host.simState,
    conflicts: evalRes.conflicts,
    selectedTrainId: host.selectedTrainId,
    lineMode: host.diagramLineMode,
    viewRange: getDiagramViewRange(host.diagramTimePreset),
  });
  if (dynLayer.dataset.lastDynHtml !== nextHtml) {
    dynLayer.innerHTML = nextHtml;
    dynLayer.dataset.lastDynHtml = nextHtml;
  }
  updateDiagramCursorLineInPanel(host);
}

export function refreshDiagramSvgView(host: ViewHost) {
  const el = host.getPanelEl("diagram");
  if (!el) return;
  const wrap = el.querySelector<HTMLElement>(".diagram-wrap");
  if (!wrap) {
    renderDiagramView(host);
    return;
  }
  const panelTop = el.scrollTop;
  const panelLeft = el.scrollLeft;
  const wrapTop = wrap.scrollTop;
  const wrapLeft = wrap.scrollLeft;
  const evalRes = host.getEval();
  const activeTt = host.simState?.timetable ?? host.timetable;
  const viewRange = getDiagramViewRange(host.diagramTimePreset);
  const overtakeCandidates = host.diagramShowOvertakes
    ? detectOvertakeAndConnectionCandidates(host.trackGraph, activeTt, viewRange)
    : [];
  host.lastOvertakeCandidates = overtakeCandidates;
  wrap.innerHTML = buildDiagramStickyMarkup({
    graph: host.trackGraph,
    timetable: activeTt,
    sim: host.simState,
    conflicts: evalRes.conflicts,
    selectedTrainId: host.selectedTrainId,
    lineMode: host.diagramLineMode,
    viewRange,
    previewTrains: host.patternPreviewTrains,
    showMarginAlerts: host.diagramShowMarginAlerts,
    overtakeCandidates,
    selectedOvertakeCandidateId: host.selectedOvertakeCandId,
  });
  bindDiagramInteractions(host, wrap);
  wrap.scrollTop = wrapTop;
  wrap.scrollLeft = wrapLeft;
  el.scrollTop = panelTop;
  el.scrollLeft = panelLeft;
}

export function renderDiagramView(host: ViewHost) {
  const el = host.getPanelEl("diagram");
  if (!el) return;
  host.preservePanelScrollAndFocus(el, () => {
    const evalRes = host.getEval();
    const plan = extractDiagramLines(host.trackGraph);
    const validModes = new Set(["all", "mainline", ...plan.branches.map((b) => b.id)]);
    if (!validModes.has(host.diagramLineMode)) {
      host.diagramLineMode = "all";
    }

    const activeTt = host.simState?.timetable ?? host.timetable;
    const viewRange = getDiagramViewRange(host.diagramTimePreset);
    const overtakeCandidates = host.diagramShowOvertakes
      ? detectOvertakeAndConnectionCandidates(host.trackGraph, activeTt, viewRange)
      : [];
    host.lastOvertakeCandidates = overtakeCandidates;
    const selectedCand =
      overtakeCandidates.find((c) => c.id === host.selectedOvertakeCandId) ?? null;
    if (!selectedCand && host.selectedOvertakeCandId) {
      host.selectedOvertakeCandId = null;
    }

    const modeButtons = [
      { id: "all", label: "全線（分岐対応）" },
      { id: "mainline", label: plan.mainline.name },
      ...plan.branches.map((b) => ({ id: b.id, label: b.name })),
    ]
      .map(
        (m) =>
          `<button type="button" data-diagram-line="${escapeHtml(m.id)}" class="${host.diagramLineMode === m.id ? "active" : ""}">${escapeHtml(m.label)}</button>`,
      )
      .join("");

    const timeButtons = [
      { id: "all", label: "3-26時" },
      { id: "early", label: "早朝" },
      { id: "am", label: "朝ラッシュ" },
      { id: "day", label: "日中" },
      { id: "pm", label: "夕ラッシュ" },
      { id: "late", label: "深夜" },
    ]
      .map(
        (tp) =>
          `<button type="button" data-diagram-time="${tp.id}" class="${host.diagramTimePreset === tp.id ? "active" : ""}">${tp.label}</button>`,
      )
      .join("");

    const proposalBarHtml = selectedCand
      ? `<div id="diagram-overtake-proposal-bar" class="diagram-proposal-bar">
           <span>
             <strong>${selectedCand.kind === "overtake" ? "待避候補" : "緩急接続候補"}</strong>:
             ${escapeHtml(selectedCand.slowNumber)}（${trainClassLabel(selectedCand.slowClass)}） ×
             ${escapeHtml(selectedCand.fastNumber)}（${trainClassLabel(selectedCand.fastClass)}）
             ／ 区間: ${escapeHtml(selectedCand.precedeStationName)} → ${escapeHtml(selectedCand.nextStationName)}
           </span>
           <div class="btn-row">
             ${
               selectedCand.canOvertakeAtPrecede
                 ? `<button type="button" id="btn-apply-overtake-prop" class="primary">直前駅（${escapeHtml(selectedCand.precedeStationName)}）で待避</button>`
                 : ""
             }
             ${
               selectedCand.canConnectAtNext
                 ? `<button type="button" id="btn-apply-connect-prop">次駅（${escapeHtml(selectedCand.nextStationName)}）で接続</button>`
                 : ""
             }
             <button type="button" id="btn-close-overtake-prop">閉じる</button>
           </div>
         </div>`
      : "";

    el.innerHTML = `
      <div class="diagram-toolbar">
        <div class="btn-row">
          <span style="font-size:0.72rem;color:var(--ink-muted)">表示系統:</span>
          ${modeButtons}
        </div>
        <div class="btn-row">
          <span style="font-size:0.72rem;color:var(--ink-muted)">時間帯:</span>
          ${timeButtons}
        </div>
        <div class="btn-row">
          <label class="tool-label">スナップ
            <select id="sel-diagram-snap" aria-label="スジ図ドラッグスナップ" style="min-height:22px;padding:1px 4px;font-size:0.72rem">
              <option value="30s" ${host.diagramSnapMode === "30s" ? "selected" : ""}>30秒</option>
              <option value="60s" ${host.diagramSnapMode === "60s" ? "selected" : ""}>60秒</option>
              <option value="physics" ${host.diagramSnapMode === "physics" ? "selected" : ""}>物理基準＋余裕</option>
            </select>
          </label>
          <label class="tool-label"><input type="checkbox" id="chk-diagram-overtakes" ${host.diagramShowOvertakes ? "checked" : ""}/>待避・接続候補(${overtakeCandidates.length})</label>
          <label class="tool-label"><input type="checkbox" id="chk-diagram-margin-alerts" ${host.diagramShowMarginAlerts ? "checked" : ""}/>勾配/余裕警告</label>
        </div>
      </div>
      ${proposalBarHtml}
      <div class="diagram-wrap" data-scroll-key="diagram-wrap">${buildDiagramStickyMarkup({
        graph: host.trackGraph,
        timetable: activeTt,
        sim: host.simState,
        conflicts: evalRes.conflicts,
        selectedTrainId: host.selectedTrainId,
        lineMode: host.diagramLineMode,
        viewRange,
        previewTrains: host.patternPreviewTrains,
        showMarginAlerts: host.diagramShowMarginAlerts,
        overtakeCandidates,
        selectedOvertakeCandidateId: host.selectedOvertakeCandId,
      })}</div>
    `;

    el.querySelectorAll<HTMLButtonElement>("[data-diagram-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        host.diagramLineMode = btn.dataset.diagramLine ?? "all";
        renderDiagramView(host);
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-diagram-time]").forEach((btn) => {
      btn.addEventListener("click", () => {
        host.diagramTimePreset = (btn.dataset.diagramTime ?? "all") as DiagramTimePreset;
        renderDiagramView(host);
      });
    });

    el.querySelector("#sel-diagram-snap")?.addEventListener("change", (e) => {
      host.diagramSnapMode = (e.target as HTMLSelectElement).value as DiagramSnapMode;
    });
    el.querySelector("#chk-diagram-overtakes")?.addEventListener("change", (e) => {
      host.diagramShowOvertakes = (e.target as HTMLInputElement).checked;
      if (!host.diagramShowOvertakes) host.selectedOvertakeCandId = null;
      renderDiagramView(host);
    });
    el.querySelector("#chk-diagram-margin-alerts")?.addEventListener("change", (e) => {
      host.diagramShowMarginAlerts = (e.target as HTMLInputElement).checked;
      renderDiagramView(host);
    });

    el.querySelector("#btn-apply-overtake-prop")?.addEventListener("click", () => {
      if (!selectedCand) return;
      const res = applyOvertakeProposal(host.trackGraph, host.timetable, selectedCand);
      if (!res.applied) {
        host.setBanner(res.message, "warn");
        return;
      }
      host.commitDocumentEdit(
        `待避設定（${selectedCand.slowNumber}）`,
        () => {
          host.timetable = res.timetable;
          host.selectedOvertakeCandId = null;
        },
        { banner: { message: res.message, kind: "ok" } },
      );
    });

    el.querySelector("#btn-apply-connect-prop")?.addEventListener("click", () => {
      if (!selectedCand) return;
      const res = applyConnectionProposal(host.trackGraph, host.timetable, selectedCand);
      if (!res.applied) {
        host.setBanner(res.message, "warn");
        return;
      }
      host.commitDocumentEdit(
        `緩急接続設定（${selectedCand.slowNumber}）`,
        () => {
          host.timetable = res.timetable;
          host.selectedOvertakeCandId = null;
        },
        { banner: { message: res.message, kind: "ok" } },
      );
    });

    el.querySelector("#btn-close-overtake-prop")?.addEventListener("click", () => {
      host.selectedOvertakeCandId = null;
      renderDiagramView(host);
    });

    bindDiagramInteractions(host, el);
  });
}

export function bindDiagramInteractions(host: ViewHost, container: HTMLElement) {
  const wrap = container.classList.contains("diagram-wrap")
    ? container
    : container.querySelector<HTMLElement>(".diagram-wrap") ?? container;
  if (wrap.dataset.diagramBound === "1") return;
  wrap.dataset.diagramBound = "1";

  wrap.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const elTarget = e.target as Element | null;
    if (elTarget?.closest("[data-overtake-cand-id]")) return;
    const stopHandle = elTarget?.closest<SVGElement>("[data-drag-stop-idx]");
    const lineHandle = elTarget?.closest<SVGElement>("[data-drag-train-id]");
    const handle = stopHandle ?? lineHandle;
    if (!handle) return;

    const trainId = handle.dataset.dragTrainId;
    if (!trainId) return;
    const train = host.timetable.trains.find((t) => t.id === trainId);
    if (!train || train.stops.length < 2) return;

    const svg = wrap.querySelector<SVGSVGElement>("#diagram-svg");
    const previewLayer = wrap.querySelector<SVGGElement>("#diagram-preview-layer");
    if (!svg || !previewLayer) return;

    const minT = Number(svg.dataset.minT);
    const maxT = Number(svg.dataset.maxT);
    const plotW = Number(svg.dataset.plotW);
    if (!Number.isFinite(minT) || !Number.isFinite(maxT) || !Number.isFinite(plotW) || plotW <= 0) return;

    const svgRect = svg.getBoundingClientRect();
    const svgWidth = Number(svg.getAttribute("width")) || svgRect.width || 1;
    const stopIdx = stopHandle ? Number(stopHandle.dataset.dragStopIdx) : null;
    const startClientX = e.clientX;
    const origPreviewHtml = previewLayer.innerHTML;
    const legMargins = stopIdx !== null && stopIdx > 0 ? computeTrainLegMargins(host.trackGraph, train) : [];
    const physTargetArrSec =
      stopIdx !== null && stopIdx > 0 && legMargins[stopIdx - 1]
        ? train.stops[stopIdx - 1].departureSec + Math.round(legMargins[stopIdx - 1].basePhysicsSec * 1.1)
        : null;

    let dragged = false;
    let lastDeltaSec = 0;
    let snappedByPhysics = false;
    const ownerWin = wrap.ownerDocument.defaultView ?? window;

    const onMove = (me: PointerEvent) => {
      const dxPx = me.clientX - startClientX;
      if (!dragged && Math.abs(dxPx) < 5) return;
      dragged = true;

      const dxSvg = dxPx * (svgWidth / Math.max(1, svgRect.width));
      const rawDelta = (dxSvg / plotW) * (maxT - minT);

      let deltaSec = 0;
      snappedByPhysics = false;
      if (host.diagramSnapMode === "30s") {
        deltaSec = Math.round(rawDelta / 30) * 30;
      } else if (host.diagramSnapMode === "60s") {
        deltaSec = Math.round(rawDelta / 60) * 60;
      } else if (stopIdx !== null && physTargetArrSec !== null) {
        const origArr = train.stops[stopIdx].arrivalSec;
        const candArr = origArr + rawDelta;
        if (Math.abs(candArr - physTargetArrSec) <= 90) {
          deltaSec = Math.round(physTargetArrSec - origArr);
          snappedByPhysics = true;
        } else {
          deltaSec = Math.round(rawDelta / 30) * 30;
        }
      } else {
        deltaSec = Math.round(rawDelta / 30) * 30;
      }

      if (deltaSec === lastDeltaSec) return;
      lastDeltaSec = deltaSec;

      const ghostStops: TrainStop[] = train.stops.map((s, idx) => {
        const applyHere =
          stopIdx === null || idx === stopIdx || (host.cascadeTimeEdit && idx > stopIdx);
        if (!applyHere) return s;
        return {
          ...s,
          arrivalSec: Math.max(3 * 3600, Math.min(26 * 3600, s.arrivalSec + deltaSec)),
          departureSec: Math.max(3 * 3600, Math.min(26 * 3600, s.departureSec + deltaSec)),
        };
      });
      const sign = deltaSec >= 0 ? "+" : "";
      const anchorStop = ghostStops[stopIdx ?? 0];
      const snapNote = snappedByPhysics ? " [物理+10%]" : "";
      const labelText = `${train.number} ${formatHm(anchorStop.departureSec)} (${sign}${deltaSec}s${snapNote})`;
      previewLayer.innerHTML = renderDiagramDragGhostHtml({
        graph: host.trackGraph,
        timetable: host.timetable,
        ghostStops,
        lineMode: host.diagramLineMode,
        viewRange: getDiagramViewRange(host.diagramTimePreset),
        labelText,
      });
    };

    const onUp = () => {
      ownerWin.removeEventListener("pointermove", onMove);
      ownerWin.removeEventListener("pointerup", onUp);
      ownerWin.removeEventListener("pointercancel", onUp);
      if (dragged && lastDeltaSec !== 0) {
        host.suppressNextDiagramClick = true;
        const sign = lastDeltaSec >= 0 ? "+" : "";
        const snapLbl =
          host.diagramSnapMode === "30s"
            ? "30秒"
            : host.diagramSnapMode === "60s"
              ? "60秒"
              : snappedByPhysics
                ? "物理基準＋余裕"
                : "物理(30秒)";
        host.commitDocumentEdit(
          `スジ図ドラッグ調整（${train.number}）`,
          () => {
            if (stopIdx === null) {
              host.timetable = shiftTrainsBatch(host.timetable, [train.id], lastDeltaSec);
            } else {
              const orig = train.stops[stopIdx];
              const nextArr = Math.max(3 * 3600, Math.min(26 * 3600, orig.arrivalSec + lastDeltaSec));
              const nextDep = Math.max(3 * 3600, Math.min(26 * 3600, orig.departureSec + lastDeltaSec));
              const patch = orig.pass
                ? { pass: true, passTimeSpecified: true, arrivalSec: nextArr, departureSec: nextArr }
                : { arrivalSec: nextArr, departureSec: nextDep };
              host.timetable = updateTrainStopTimes(host.timetable, train.id, stopIdx, patch, host.cascadeTimeEdit);
            }
            host.selectedTrainId = train.id;
          },
          {
            banner: {
              message: `スジ図ドラッグで ${train.number} を ${sign}${lastDeltaSec}秒 調整しました（スナップ: ${snapLbl}）。`,
              kind: "ok",
            },
          },
        );
      } else if (dragged) {
        previewLayer.innerHTML = origPreviewHtml;
      }
    };

    ownerWin.addEventListener("pointermove", onMove);
    ownerWin.addEventListener("pointerup", onUp);
    ownerWin.addEventListener("pointercancel", onUp);
  });

  wrap.addEventListener("click", (e) => {
    if (host.suppressNextDiagramClick) {
      host.suppressNextDiagramClick = false;
      return;
    }
    const candTarget = (e.target as Element | null)?.closest<SVGElement>("[data-overtake-cand-id]");
    if (candTarget) {
      const cid = candTarget.dataset.overtakeCandId ?? null;
      host.selectedOvertakeCandId = host.selectedOvertakeCandId === cid ? null : cid;
      const found = host.lastOvertakeCandidates.find((c) => c.id === cid);
      if (found) host.selectedTrainId = found.slowTrainId;
      host.refreshSelectedHighlightOnly();
      renderDiagramView(host);
      if (host.isViewVisible("map")) host.renderCanvas();
      return;
    }
    const target = (e.target as Element | null)?.closest<SVGElement>("[data-train-id]");
    if (!target) return;
    host.selectedTrainId = target.dataset.trainId ?? null;
    host.refreshSelectedHighlightOnly();
    refreshDiagramSvgView(host);
    if (host.isViewVisible("map")) host.renderCanvas();
    if (host.isViewVisible("timetable")) {
      host.renderTimetablePane();
      host.clearPanelDirty("timetable");
    }
    if (host.isViewVisible("dispatch")) {
      host.renderDispatchPane();
      host.clearPanelDirty("dispatch");
    }
  });
}
