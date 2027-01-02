import { buildStationTimetable, exportStationTimetableCsv } from "../../core/timetable";
import { analyzeStationReachability, getStationDisplayGroups } from "../../core/topology";
import { renderReachabilitySvg } from "../canvas/reachabilitySvg";
import { escapeHtml, formatHm, trainClassColor, trainClassLabel } from "../format";
import { bindTimetableSubTabButtons } from "./timetableCompareBar";
import { triggerFileDownload, type ViewHost } from "./viewHost";

export function renderStationTimetableSubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const stations = getStationDisplayGroups(host.trackGraph).filter((g) => g.kind === "station");
  if (!host.stationTtGroupId || !stations.some((g) => g.id === host.stationTtGroupId)) {
    host.stationTtGroupId = stations[0]?.id ?? null;
  }
  const stationOpts = stations
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${s.trackCount}線)</option>`)
    .join("");

  if (!host.stationTtGroupId) {
    el.innerHTML = `${subtabHtml}<div class="info-box">駅がありません。路線上に駅を配置してください。</div>`;
    bindTimetableSubTabButtons(host, el);
    return;
  }

  const view = buildStationTimetable(host.trackGraph, host.timetable, host.stationTtGroupId, {
    includeDeadhead: host.stationTtIncludeDh,
  });
  const nowSec = host.simState?.timeSec ?? host.timetable.startSec;
  const nextDeps = view.allEntries
    .filter((e) => e.departureSec >= nowSec && (host.stationTtDir === "both" || e.direction === host.stationTtDir))
    .slice(0, 4);

  const buildHourTable = (title: string, bucket: Record<number, typeof view.allEntries>) => {
    const hours = Array.from({ length: 23 }, (_, i) => i + 3);
    const rows = hours
      .filter((h) => (bucket[h]?.length ?? 0) > 0)
      .map((h) => {
        const cells = (bucket[h] ?? [])
          .map(
            (e) =>
              `<button type="button" class="stt-chip" data-stt-train="${escapeHtml(e.trainId)}" style="border-color:${trainClassColor(e.trainClass)};color:${trainClassColor(e.trainClass)}" title="${escapeHtml(e.number)} ${trainClassLabel(e.trainClass)} ${escapeHtml(e.destinationName)}行 ${e.platform}番線">${String(e.minute).padStart(2, "0")}</button>`,
          )
          .join(" ");
        return `<tr><th class="num" style="width:42px;text-align:center">${String(h).padStart(2, "0")}</th><td>${cells}</td></tr>`;
      })
      .join("");
    return `
      <div class="panel-section">
        <h3>${escapeHtml(title)}</h3>
        <table class="ledger-table stt-table">
          <thead><tr><th>時</th><th>発車分（色: 種別 / クリックで列車選択）</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="2">発車列車なし</td></tr>`}</tbody>
        </table>
      </div>
    `;
  };

  const boardHtml =
    nextDeps.length > 0
      ? `<div class="dep-board">
           ${nextDeps
             .map(
               (e) =>
                 `<div class="dep-board-item" data-stt-train="${escapeHtml(e.trainId)}" style="cursor:pointer">
                    <span class="num">${formatHm(e.departureSec)}</span>
                    <span style="color:${trainClassColor(e.trainClass)};font-weight:700">${trainClassLabel(e.trainClass)}</span>
                    <span>${escapeHtml(e.destinationName)}行</span>
                    <span class="num">${e.platform}番</span>
                  </div>`,
             )
             .join("")}
         </div>`
      : `<div class="info-box">現在時刻（${formatHm(nowSec)}）以降の発車予定はありません。</div>`;

  el.innerHTML = `
    ${subtabHtml}
    <div class="btn-row no-print" style="margin-bottom:6px;justify-content:space-between">
      <div class="btn-row">
        <label class="tool-label">駅 <select id="sel-stt-station">${stationOpts}</select></label>
        <select id="sel-stt-dir" aria-label="方面フィルタ">
          <option value="both" ${host.stationTtDir === "both" ? "selected" : ""}>両方面</option>
          <option value="outbound" ${host.stationTtDir === "outbound" ? "selected" : ""}>下り</option>
          <option value="inbound" ${host.stationTtDir === "inbound" ? "selected" : ""}>上り</option>
        </select>
        <label class="tool-label"><input type="checkbox" id="chk-stt-dh" ${host.stationTtIncludeDh ? "checked" : ""}/>回送を含む</label>
      </div>
      <div class="btn-row">
        <button type="button" id="btn-stt-csv">CSV出力</button>
        <button type="button" id="btn-stt-print">印刷 / PDF</button>
      </div>
    </div>
    <div class="printable-station-tt" data-scroll-key="station-tt-wrap">
      <h3 style="margin:0 0 4px;font-size:0.9rem">${escapeHtml(view.stationName)} 発車時刻表（${view.allEntries.length}本）</h3>
      <div style="margin-bottom:6px">${boardHtml}</div>
      <div class="inner-split" style="grid-template-columns:${host.stationTtDir === "both" ? "1fr 1fr" : "1fr"}">
        ${host.stationTtDir === "both" || host.stationTtDir === "outbound" ? buildHourTable("下り方面", view.outboundByHour) : ""}
        ${host.stationTtDir === "both" || host.stationTtDir === "inbound" ? buildHourTable("上り方面", view.inboundByHour) : ""}
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);
  const stSel = el.querySelector("#sel-stt-station") as HTMLSelectElement;
  stSel.value = host.stationTtGroupId;
  stSel.addEventListener("change", () => {
    host.stationTtGroupId = stSel.value;
    host.renderTimetablePane();
  });
  el.querySelector("#sel-stt-dir")?.addEventListener("change", (e) => {
    host.stationTtDir = (e.target as HTMLSelectElement).value as typeof host.stationTtDir;
    host.renderTimetablePane();
  });
  el.querySelector("#chk-stt-dh")?.addEventListener("change", (e) => {
    host.stationTtIncludeDh = (e.target as HTMLInputElement).checked;
    host.renderTimetablePane();
  });
  el.querySelector("#btn-stt-csv")?.addEventListener("click", () => {
    if (!host.stationTtGroupId) return;
    const csv = exportStationTimetableCsv(host.trackGraph, host.timetable, host.stationTtGroupId, {
      includeDeadhead: host.stationTtIncludeDh,
    });
    triggerFileDownload(new Blob([csv], { type: "text/csv;charset=utf-8;" }), `${view.stationName}_時刻表.csv`);
    host.setBanner(`「${view.stationName}」の駅時刻表 CSV を出力しました。`, "ok");
  });
  el.querySelector("#btn-stt-print")?.addEventListener("click", () => {
    window.print();
  });
  el.querySelectorAll<HTMLElement>("[data-stt-train]").forEach((node) => {
    node.addEventListener("click", () => {
      host.selectedTrainId = node.dataset.sttTrain ?? null;
      host.refreshSelectedHighlightOnly();
      host.renderCanvas();
      if (host.isViewVisible("diagram")) host.refreshDiagramSvgOnly();
    });
  });
}


export function renderReachabilitySubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const groups = getStationDisplayGroups(host.trackGraph);
  if (!host.reachOriginGroupId || !groups.some((g) => g.id === host.reachOriginGroupId)) {
    host.reachOriginGroupId = groups.find((g) => g.kind === "station")?.id ?? groups[0]?.id ?? null;
    host.reachOriginNodeId = "";
  }
  const originGroup = groups.find((g) => g.id === host.reachOriginGroupId) ?? null;
  if (host.reachOriginNodeId && (!originGroup || !originGroup.nodeIds.includes(host.reachOriginNodeId))) {
    host.reachOriginNodeId = "";
  }

  const report = analyzeStationReachability(
    host.trackGraph,
    host.reachOriginNodeId ? { originNodeId: host.reachOriginNodeId } : undefined,
  );

  const originOptions = groups
    .map(
      (g) =>
        `<option value="${escapeHtml(g.id)}" ${g.id === host.reachOriginGroupId ? "selected" : ""}>${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
    )
    .join("");

  const platOptions = originGroup
    ? `<option value="" ${host.reachOriginNodeId === "" ? "selected" : ""}>全番線（自動最適）</option>` +
      originGroup.nodeIds
        .map((nid, i) => {
          const nd = host.trackGraph.nodes.find((n) => n.id === nid);
          const pLbl = nd?.platformNumber ? `${nd.platformNumber}番線` : nd?.stablingSlot ? `${nd.stablingSlot}番線` : `ホーム${i + 1}`;
          return `<option value="${escapeHtml(nid)}" ${nid === host.reachOriginNodeId ? "selected" : ""}>${escapeHtml(pLbl)}</option>`;
        })
        .join("")
    : `<option value="">-</option>`;

  const originRow = host.reachOriginGroupId ? report.matrix[host.reachOriginGroupId] : undefined;
  const destRows = groups
    .filter((g) => g.id !== host.reachOriginGroupId)
    .map((g) => {
      const entry = originRow?.[g.id];
      const status = entry?.status ?? "disconnected";
      const tagCls = status === "reachable" ? "ok" : status === "disconnected" ? "danger" : "warn";
      const tagLbl =
        status === "reachable"
          ? "到達可"
          : status === "blocked_by_unprotected_turnout"
            ? "分岐信号なし"
            : status === "blocked_by_signal"
              ? "信号逆向"
              : status === "blocked_by_turnout"
                ? "分岐逆向"
                : "未接続";
      const distTxt =
        entry?.distanceM !== null && entry?.distanceM !== undefined
          ? `${(entry.distanceM / 1000).toFixed(1)}km`
          : "-";
      const platTxt =
        entry?.bestFromPlatform && entry?.bestToPlatform
          ? ` (発${entry.bestFromPlatform}→着${entry.bestToPlatform})`
          : "";
      return `<tr class="${g.id === host.reachTargetGroupId ? "row-selected" : ""}">
        <td><strong>${escapeHtml(g.name)}</strong>${g.kind === "depot" ? " [車庫]" : ""}</td>
        <td><span class="status-tag ${tagCls}">${tagLbl}</span></td>
        <td class="num">${distTxt}${escapeHtml(platTxt)}</td>
        <td style="font-size:0.71rem;color:var(--ink-muted)">${escapeHtml(entry?.reasonText ?? "")}</td>
        <td class="action-cell">
          ${
            status === "reachable" && entry?.bestFromNodeId && entry?.bestToNodeId
              ? `<button type="button" data-reach-set-train="${escapeHtml(g.id)}" data-from-node="${escapeHtml(entry.bestFromNodeId)}" data-to-node="${escapeHtml(entry.bestToNodeId)}">列車追加へ</button>`
              : ""
          }
          <button type="button" data-reach-focus="${escapeHtml(g.id)}">地図</button>
        </td>
      </tr>`;
    })
    .join("");

  const matrixHtml = host.reachShowMatrix
    ? `<div class="reach-matrix-wrap" data-scroll-key="reach-matrix-wrap">
         <table class="reach-matrix" aria-label="全駅・車庫 到達可否マトリクス">
           <thead>
             <tr>
               <th>発＼着</th>
               ${groups.map((g) => `<th title="${escapeHtml(g.name)}">${escapeHtml(g.name.length > 4 ? g.name.slice(0, 4) : g.name)}</th>`).join("")}
             </tr>
           </thead>
           <tbody>
             ${groups
               .map((fg) => {
                 const cells = groups
                   .map((tg) => {
                     const e = report.matrix[fg.id]?.[tg.id];
                     const st = e?.status ?? "disconnected";
                     const isActive = fg.id === host.reachOriginGroupId && tg.id === host.reachTargetGroupId;
                     const cls =
                       st === "self"
                         ? "reach-cell-self"
                         : st === "reachable"
                           ? "reach-cell-ok"
                           : st === "disconnected"
                             ? "reach-cell-ng"
                             : "reach-cell-warn";
                     const sym =
                       st === "self"
                         ? "－"
                         : st === "reachable"
                           ? "○"
                           : st === "blocked_by_unprotected_turnout"
                             ? "無"
                             : st === "blocked_by_signal"
                               ? "信"
                               : st === "blocked_by_turnout"
                                 ? "岐"
                                 : "×";
                     return `<td class="${cls}${isActive ? " reach-cell-active" : ""}">
                       <button type="button" data-matrix-from="${escapeHtml(fg.id)}" data-matrix-to="${escapeHtml(tg.id)}" title="${escapeHtml(`${fg.name} → ${tg.name}: ${e?.reasonText ?? ""}`)}">${sym}</button>
                     </td>`;
                   })
                   .join("");
                 return `<tr><th style="text-align:left">${escapeHtml(fg.name)}</th>${cells}</tr>`;
               })
               .join("")}
           </tbody>
         </table>
       </div>`
    : "";

  el.innerHTML = `
    ${subtabHtml}
    <div class="diagram-toolbar">
      <div class="btn-row">
        <label class="tool-label">出発駅・車庫 <select id="sel-reach-origin">${originOptions}</select></label>
        <label class="tool-label">出発番線 <select id="sel-reach-platform">${platOptions}</select></label>
      </div>
      <div class="btn-row">
        <label class="tool-label"><input type="checkbox" id="chk-reach-matrix" ${host.reachShowMatrix ? "checked" : ""}/>全駅マトリクス表示</label>
        ${host.reachTargetGroupId ? `<button type="button" id="btn-reach-clear-target">目的強調解除</button>` : ""}
      </div>
    </div>
    <div class="reach-layout">
      <div class="reach-svg-wrap" data-scroll-key="reach-svg-wrap">
        ${renderReachabilitySvg({
          report,
          originGroupId: host.reachOriginGroupId,
          highlightTargetGroupId: host.reachTargetGroupId,
        })}
      </div>
      <div class="panel-section" style="padding:6px">
        <h3>${originGroup ? `${escapeHtml(originGroup.name)} からの到達診断` : "到達診断"}</h3>
        <div data-scroll-key="reach-dest-list" style="max-height:245px;overflow:auto">
          <table class="ledger-table">
            <thead><tr><th>目的地</th><th>状態</th><th>距離・番線</th><th>理由</th><th>操作</th></tr></thead>
            <tbody>${destRows || `<tr><td colspan="5">他の駅・車庫がありません</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    </div>
    ${matrixHtml}
  `;

  bindTimetableSubTabButtons(host, el);

  const refreshReach = () => {
    host.refreshSelectedHighlightOnly();
    host.renderTimetablePane();
    host.renderCanvas();
  };

  el.querySelector("#sel-reach-origin")?.addEventListener("change", (e) => {
    host.reachOriginGroupId = (e.target as HTMLSelectElement).value || null;
    host.reachOriginNodeId = "";
    refreshReach();
  });
  el.querySelector("#sel-reach-platform")?.addEventListener("change", (e) => {
    host.reachOriginNodeId = (e.target as HTMLSelectElement).value || "";
    refreshReach();
  });
  el.querySelector("#chk-reach-matrix")?.addEventListener("change", (e) => {
    host.reachShowMatrix = (e.target as HTMLInputElement).checked;
    host.renderTimetablePane();
  });
  el.querySelector("#btn-reach-clear-target")?.addEventListener("click", () => {
    host.reachTargetGroupId = null;
    refreshReach();
  });

  el.querySelectorAll<SVGElement>("[data-reach-group]").forEach((node) => {
    const activate = () => {
      const gid = node.dataset.reachGroup ?? null;
      if (!gid) return;
      host.reachOriginGroupId = gid;
      host.reachOriginNodeId = "";
      refreshReach();
    };
    node.addEventListener("click", activate);
    node.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-matrix-from]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fg = btn.dataset.matrixFrom!;
      const tg = btn.dataset.matrixTo!;
      host.reachOriginGroupId = fg;
      host.reachOriginNodeId = "";
      host.reachTargetGroupId = fg === tg ? null : tg;
      refreshReach();
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-reach-focus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const g = groups.find((x) => x.id === btn.dataset.reachFocus);
      if (g) host.canvasRenderer?.focusWorldPoint(g.position, 0.25);
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-reach-set-train]").forEach((btn) => {
    btn.addEventListener("click", () => {
      host.customTrainDraft.startNodeId = btn.dataset.fromNode!;
      host.customTrainDraft.endNodeId = btn.dataset.toNode!;
      host.timetableSubTab = "trains";
      refreshReach();
      host.setBanner("選択した区間を「列車追加」フォームへセットしました。", "ok");
    });
  });
}

