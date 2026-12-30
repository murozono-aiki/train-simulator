import { getNodeGroupId, getStationDisplayGroups } from "../../core/topology";
import type { NetworkConflict, SimulationState, Timetable, TrackGraph } from "../../core/types";
import { escapeHtml, formatHm, trainClassColor } from "../format";

export interface DiagramRenderParams {
  graph: TrackGraph;
  timetable: Timetable;
  sim: SimulationState | null;
  conflicts: NetworkConflict[];
  selectedTrainId: string | null;
}

/**
 * 簡潔な OuDia 風 SVG スジ図（横軸: 時刻、縦軸: 駅・車庫グループ キロ程）。
 * 複数番線駅を 1 行に集約し、回送（破線）、途中駅始発/終着、支線、山切り、競合ハイライト、実績線を描画する。
 */
export function renderDiagramSvg(params: DiagramRenderParams): string {
  const { graph, timetable, sim, conflicts, selectedTrainId } = params;
  const rows = getStationDisplayGroups(graph);

  if (rows.length < 2) {
    return `<svg id="diagram-svg" viewBox="0 0 800 160" xmlns="http://www.w3.org/2000/svg"><text x="20" y="80" fill="#555" font-size="13">駅を2つ以上配置するとスジ図が表示されます。</text></svg>`;
  }

  const width = 960;
  const height = Math.max(250, rows.length * 34 + 54);
  const margin = { left: 132, right: 20, top: 22, bottom: 24 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const minT = Math.min(timetable.startSec - 600, timetable.startSec);
  const maxT = Math.max(minT + 1800, timetable.endSec);
  const minKm = rows[0].km;
  const maxKm = Math.max(minKm + 0.5, rows[rows.length - 1].km);

  const tx = (t: number) => margin.left + ((t - minT) / (maxT - minT)) * plotW;
  const ky = (km: number) => margin.top + ((km - minKm) / (maxKm - minKm)) * plotH;

  const kmByGroupId = new Map<string, number>();
  for (const r of rows) kmByGroupId.set(r.id, r.km);
  const nodeKm = (nodeId: string): number | undefined => {
    const gId = getNodeGroupId(graph, nodeId);
    return kmByGroupId.get(gId);
  };

  const conflictTrainIds = new Set<string>();
  const conflictEdgeIds = new Set<string>();
  for (const c of conflicts) {
    if (c.severity === "fatal") {
      for (const tid of c.trainIds) conflictTrainIds.add(tid);
      for (const eid of c.edgeIds) conflictEdgeIds.add(eid);
    }
  }

  const parts: string[] = [];
  parts.push(
    `<svg id="diagram-svg" viewBox="0 0 ${width} ${height}" data-min-t="${minT}" data-max-t="${maxT}" data-plot-left="${margin.left}" data-plot-w="${plotW}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="列車運行図表（スジ図）">`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);

  // 縦罫線（10分細線 / 30分太線）
  for (let t = Math.ceil(minT / 600) * 600; t <= maxT; t += 600) {
    const x = tx(t);
    const isMajor = t % 1800 === 0;
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${margin.top}" x2="${x.toFixed(1)}" y2="${height - margin.bottom}" stroke="${isMajor ? "#bdbdb6" : "#e5e5e0"}" stroke-width="${isMajor ? 1.1 : 0.7}"/>`,
    );
    if (isMajor) {
      parts.push(
        `<text x="${x.toFixed(1)}" y="${margin.top - 6}" text-anchor="middle" font-size="10" fill="#444" font-family="monospace">${formatHm(t)}</text>`,
      );
      parts.push(
        `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="10" fill="#444" font-family="monospace">${formatHm(t)}</text>`,
      );
    }
  }

  // 横罫線（駅・車庫グループ）
  for (const r of rows) {
    const y = ky(r.km);
    const isDepot = r.kind === "depot";
    const stroke = isDepot ? "#b0b0a8" : r.hasPassingSiding ? "#5a5a54" : "#c8c8c2";
    const dash = isDepot ? `stroke-dasharray="3,2"` : "";
    parts.push(
      `<line x1="${margin.left}" y1="${y.toFixed(1)}" x2="${width - margin.right}" y2="${y.toFixed(1)}" stroke="${stroke}" stroke-width="${r.hasPassingSiding ? 1.2 : 0.8}" ${dash}/>`,
    );
    const tag = isDepot ? ` [庫${r.stablingCapacity ?? r.trackCount}]` : ` (${r.trackCount}線)`;
    parts.push(
      `<text x="${margin.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="${isDepot ? "#555" : "#1a1a1a"}">${escapeHtml(r.name)}${escapeHtml(tag)}</text>`,
    );
    parts.push(
      `<text x="6" y="${(y + 3.5).toFixed(1)}" font-size="9" fill="#666" font-family="monospace">${r.km.toFixed(1)}k</text>`,
    );
  }

  // 計画スジ & 実績スジ
  for (const train of timetable.trains) {
    if (train.isSpare || train.stops.length < 2) continue;
    const rt = sim?.trains.find((t) => t.trainId === train.id);
    const isCancelled = rt?.cancelled ?? false;
    const isSelected = selectedTrainId === train.id;
    const isConflict = conflictTrainIds.has(train.id);
    const isDeadhead = Boolean(train.isDeadhead || train.trainClass === "deadhead");
    const baseColor = isConflict
      ? "#b91c1c"
      : isCancelled
        ? "#999999"
        : trainClassColor(train.trainClass);

    const effectiveStops = rt?.effectiveStops ?? train.stops;
    const pts: string[] = [];
    for (const st of effectiveStops) {
      const km = nodeKm(st.nodeId);
      if (km === undefined) continue;
      pts.push(`${tx(st.arrivalSec).toFixed(1)},${ky(km).toFixed(1)}`);
      if (!st.pass && st.departureSec > st.arrivalSec) {
        pts.push(`${tx(st.departureSec).toFixed(1)},${ky(km).toFixed(1)}`);
      }
    }

    if (pts.length >= 2) {
      const dash = isCancelled
        ? "3,3"
        : isDeadhead
          ? "6,3"
          : rt && rt.delaySec > 30
            ? "4,2"
            : "none";
      parts.push(
        `<polyline points="${pts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="${isSelected ? 2.8 : isConflict ? 2.4 : isDeadhead ? 1.3 : 1.6}" stroke-dasharray="${dash}" opacity="${isCancelled ? 0.45 : 0.92}" data-train-id="${escapeHtml(train.id)}" style="cursor:pointer"/>`,
      );
      const [sx, sy] = pts[0].split(",");
      parts.push(
        `<text x="${Number(sx) + 2}" y="${Number(sy) - 2}" font-size="8.5" fill="${baseColor}" font-family="monospace" data-train-id="${escapeHtml(train.id)}" style="cursor:pointer">${escapeHtml(train.number)}</text>`,
      );
    }

    if (rt?.shortTurnNodeId) {
      const stKm = nodeKm(rt.shortTurnNodeId);
      const lastStop = effectiveStops[effectiveStops.length - 1];
      if (stKm !== undefined && lastStop) {
        parts.push(
          `<circle cx="${tx(lastStop.arrivalSec).toFixed(1)}" cy="${ky(stKm).toFixed(1)}" r="4" fill="#9c5f10" stroke="#fff" stroke-width="1"/>`,
        );
      }
    }

    if (rt && rt.actualTrail.length >= 2) {
      const trailPts = rt.actualTrail.map((p) => `${tx(p.timeSec).toFixed(1)},${ky(p.km).toFixed(1)}`);
      trailPts.push(`${tx(sim!.timeSec).toFixed(1)},${ky(rt.km).toFixed(1)}`);
      parts.push(
        `<polyline points="${trailPts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="2.4" opacity="0.95"/>`,
      );
    }
  }

  // 現在時刻カーソル線
  if (sim) {
    const cx = tx(sim.timeSec);
    if (cx >= margin.left && cx <= width - margin.right) {
      parts.push(
        `<line id="diagram-now-line" x1="${cx.toFixed(1)}" y1="${margin.top}" x2="${cx.toFixed(1)}" y2="${height - margin.bottom}" stroke="#9b2c2c" stroke-width="1.4" stroke-dasharray="3,2"/>`,
      );
    }
  }

  if (conflictEdgeIds.size > 0) {
    parts.push(
      `<text x="${margin.left + 8}" y="${margin.top + 13}" font-size="10.5" font-weight="bold" fill="#9b2c2c">競合・行き違い不能箇所あり（赤線）</text>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}
