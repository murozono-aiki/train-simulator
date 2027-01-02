import { TIMETABLE_MAX_SEC, TIMETABLE_MIN_SEC } from "../../core/scheduleModel";
import { getTrainsetDuties } from "../../core/timetable";
import { formatNodeDisplayName } from "../../core/topology";
import type { Timetable, TimetableDiagnostic, TrackGraph } from "../../core/types";
import { escapeHtml, formatHm, trainClassColor } from "../format";

export interface BoxDutyRenderParams {
  graph: TrackGraph;
  timetable: Timetable;
  selectedTrainId: string | null;
  selectedTrainsetId: string | null;
  diagnostics: TimetableDiagnostic[];
}

/**
 * 編成ごとの終日運用を帯グラフ（箱ダイヤ）SVG として描画する。
 */
export function renderBoxDutySvg(params: BoxDutyRenderParams): string {
  const { graph, timetable, selectedTrainId, selectedTrainsetId, diagnostics } = params;
  const duties = getTrainsetDuties(graph, timetable);
  if (duties.length === 0) {
    return `<svg id="box-duty-svg" viewBox="0 0 800 120" xmlns="http://www.w3.org/2000/svg"><text x="20" y="64" fill="#555" font-size="12">車両編成がありません。「車両編成・割当」から編成を作成してください。</text></svg>`;
  }

  const minT = TIMETABLE_MIN_SEC;
  const maxT = TIMETABLE_MAX_SEC;
  const span = maxT - minT;
  const margin = { left: 132, right: 20, top: 28, bottom: 20 };
  const rowH = 38;
  const plotW = 1480;
  const width = margin.left + plotW + margin.right;
  const height = margin.top + duties.length * rowH + margin.bottom;
  const tx = (sec: number) => margin.left + ((Math.max(minT, Math.min(maxT, sec)) - minT) / span) * plotW;

  const warnTrainIds = new Set<string>();
  const errTrainIds = new Set<string>();
  for (const d of diagnostics) {
    if (d.kind === "duty_continuity" || d.kind === "turnback") {
      for (const tid of d.trainIds) {
        if (d.severity === "error") errTrainIds.add(tid);
        else warnTrainIds.add(tid);
      }
    }
  }

  const parts: string[] = [];
  parts.push(
    `<svg id="box-duty-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="min-width:${width}px;display:block" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="車両運用表（箱ダイヤ）">`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);

  // 時間軸（1時間ごと）
  for (let h = 3; h <= 26; h++) {
    const x = tx(h * 3600);
    const isMajor = h % 3 === 0;
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${margin.top - 4}" x2="${x.toFixed(1)}" y2="${height - margin.bottom}" stroke="${isMajor ? "#bdbdb6" : "#e5e5e0"}" stroke-width="${isMajor ? 1.1 : 0.7}"/>`,
    );
    parts.push(
      `<text x="${x.toFixed(1)}" y="${margin.top - 10}" text-anchor="middle" font-size="9.5" fill="#444" font-family="monospace">${String(h).padStart(2, "0")}:00</text>`,
    );
  }

  for (let r = 0; r < duties.length; r++) {
    const duty = duties[r];
    const yTop = margin.top + r * rowH;
    const isSelSet = selectedTrainsetId === duty.trainsetId;
    parts.push(
      `<rect x="0" y="${yTop}" width="${width}" height="${rowH}" fill="${isSelSet ? "#edf3fa" : r % 2 === 1 ? "#f8f8f5" : "#ffffff"}" data-box-trainset-id="${escapeHtml(duty.trainsetId)}"/>`,
    );
    parts.push(
      `<line x1="0" y1="${yTop + rowH}" x2="${width}" y2="${yTop + rowH}" stroke="#d6d6cf" stroke-width="0.8"/>`,
    );

    const statusBadge = duty.hasWarp ? " !" : duty.isBalanced ? "" : " *";
    const statusColor = duty.hasWarp ? "#9b2c2c" : duty.isBalanced ? "#1a1a1a" : "#8a4b08";
    parts.push(
      `<text x="${margin.left - 8}" y="${yTop + 16}" text-anchor="end" font-size="10.5" font-weight="bold" fill="${statusColor}" data-box-trainset-id="${escapeHtml(duty.trainsetId)}" style="cursor:pointer">${escapeHtml(duty.dutyNumber)}${statusBadge}</text>`,
    );
    parts.push(
      `<text x="${margin.left - 8}" y="${yTop + 29}" text-anchor="end" font-size="9" fill="#57606a" font-family="monospace">${escapeHtml(duty.trainsetId)} / ${duty.cars}両</text>`,
    );

    for (let li = 0; li < duty.trains.length; li++) {
      const tr = duty.trains[li];
      if (!tr || tr.stops.length < 2) continue;
      const depSec = tr.stops[0].departureSec;
      const arrSec = tr.stops[tr.stops.length - 1].arrivalSec;
      const x0 = tx(depSec);
      const x1 = Math.max(x0 + 18, tx(arrSec));
      const bw = x1 - x0;
      const by = yTop + 6;
      const bh = rowH - 12;
      const isDh = Boolean(tr.isDeadhead || tr.trainClass === "deadhead");
      const isSelTr = selectedTrainId === tr.id;
      const hasErr = errTrainIds.has(tr.id);
      const hasWarn = warnTrainIds.has(tr.id);
      const fill = isSelTr ? "#1d4ed8" : trainClassColor(tr.trainClass);
      const stroke = hasErr ? "#9b2c2c" : hasWarn ? "#b45309" : isSelTr ? "#f59e0b" : "#ffffff";
      const dash = isDh ? `stroke-dasharray="4,2"` : "";

      const fromNm = formatNodeDisplayName(graph, tr.stops[0].nodeId).replace(/（.*?）/g, "");
      const toNm = formatNodeDisplayName(graph, tr.stops[tr.stops.length - 1].nodeId).replace(/（.*?）/g, "");
      const title = `${tr.number} (${formatHm(depSec)}→${formatHm(arrSec)}) ${fromNm}→${toNm}`;

      parts.push(
        `<g data-box-train-id="${escapeHtml(tr.id)}" data-box-trainset-id="${escapeHtml(duty.trainsetId)}" style="cursor:pointer">`,
      );
      parts.push(`<title>${escapeHtml(title)}</title>`);
      parts.push(
        `<rect x="${x0.toFixed(1)}" y="${by}" width="${bw.toFixed(1)}" height="${bh}" rx="2" fill="${fill}" fill-opacity="${isDh ? 0.65 : 0.9}" stroke="${stroke}" stroke-width="${isSelTr || hasErr ? 2 : 1}" ${dash}/>`,
      );
      if (bw >= 34) {
        parts.push(
          `<text x="${(x0 + 3).toFixed(1)}" y="${by + 16.5}" font-size="9" fill="#ffffff" font-family="monospace">${escapeHtml(tr.number)}</text>`,
        );
      }
      parts.push(`</g>`);
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}
