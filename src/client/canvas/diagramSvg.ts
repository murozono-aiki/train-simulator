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
 * クラシック台帳調の SVG スジ図（横軸: 時刻、縦軸: 駅キロ程）を生成する。
 */
export function renderDiagramSvg(params: DiagramRenderParams): string {
  const { graph, timetable, sim, conflicts, selectedTrainId } = params;
  const stations = graph.nodes
    .filter((n) => n.kind === "station")
    .sort((a, b) => a.km - b.km);

  if (stations.length < 2) {
    return `<svg id="diagram-svg" viewBox="0 0 800 180" xmlns="http://www.w3.org/2000/svg"><text x="20" y="90" fill="#4B5056" font-size="14">駅を2駅以上配置するとスジ図（ダイヤグラム）が表示されます。</text></svg>`;
  }

  const width = 920;
  const height = 270;
  const margin = { left: 108, right: 24, top: 24, bottom: 28 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const minT = timetable.startSec;
  const maxT = Math.max(minT + 1800, timetable.endSec);
  const minKm = stations[0].km;
  const maxKm = Math.max(minKm + 0.5, stations[stations.length - 1].km);

  const tx = (t: number) => margin.left + ((t - minT) / (maxT - minT)) * plotW;
  const ky = (km: number) => margin.top + ((km - minKm) / (maxKm - minKm)) * plotH;

  const kmById = new Map<string, number>();
  for (const s of stations) kmById.set(s.id, s.km);

  const conflictTrainIds = new Set<string>();
  const conflictEdgeIds = new Set<string>();
  for (const c of conflicts) {
    if (c.severity === "fatal") {
      for (const tid of c.trainIds) conflictTrainIds.add(tid);
      for (const eid of c.edgeIds) conflictEdgeIds.add(eid);
    }
  }

  const parts: string[] = [];
  parts.push(`<svg id="diagram-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="列車運行図表（スジ図）">`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#FFFDF8"/>`);

  // 縦罫線（10分刻み / 30分太線）
  for (let t = Math.ceil(minT / 600) * 600; t <= maxT; t += 600) {
    const x = tx(t);
    const isMajor = t % 1800 === 0;
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${margin.top}" x2="${x.toFixed(1)}" y2="${height - margin.bottom}" stroke="${isMajor ? "#B2A88E" : "#E6E0D0"}" stroke-width="${isMajor ? 1.2 : 0.8}"/>`,
    );
    if (isMajor) {
      parts.push(
        `<text x="${x.toFixed(1)}" y="${margin.top - 7}" text-anchor="middle" font-size="10.5" fill="#4B5056" font-family="monospace">${formatHm(t)}</text>`,
      );
      parts.push(
        `<text x="${x.toFixed(1)}" y="${height - 10}" text-anchor="middle" font-size="10.5" fill="#4B5056" font-family="monospace">${formatHm(t)}</text>`,
      );
    }
  }

  // 横罫線（駅ライン）
  for (const s of stations) {
    const y = ky(s.km);
    parts.push(
      `<line x1="${margin.left}" y1="${y.toFixed(1)}" x2="${width - margin.right}" y2="${y.toFixed(1)}" stroke="${s.hasPassingSiding ? "#8A692B" : "#C7BFA9"}" stroke-width="${s.hasPassingSiding ? 1.4 : 1}"/>`,
    );
    parts.push(
      `<text x="${margin.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#1C232B" font-family="serif">${escapeHtml(s.name)}</text>`,
    );
    parts.push(
      `<text x="6" y="${(y + 4).toFixed(1)}" font-size="9.5" fill="#6D6A62" font-family="monospace">${s.km.toFixed(1)}k</text>`,
    );
  }

  // 計画スジ & 実績スジ
  for (const train of timetable.trains) {
    if (train.isSpare || train.stops.length < 2) continue;
    const rt = sim?.trains.find((t) => t.trainId === train.id);
    const isCancelled = rt?.cancelled ?? false;
    const isSelected = selectedTrainId === train.id;
    const isConflict = conflictTrainIds.has(train.id);
    const baseColor = isConflict
      ? "#C0241A"
      : isCancelled
        ? "#9E9B95"
        : trainClassColor(train.trainClass);

    const effectiveStops = rt?.effectiveStops ?? train.stops;
    const pts: string[] = [];
    for (const st of effectiveStops) {
      const km = kmById.get(st.nodeId);
      if (km === undefined) continue;
      pts.push(`${tx(st.arrivalSec).toFixed(1)},${ky(km).toFixed(1)}`);
      if (!st.pass && st.departureSec > st.arrivalSec) {
        pts.push(`${tx(st.departureSec).toFixed(1)},${ky(km).toFixed(1)}`);
      }
    }

    if (pts.length >= 2) {
      parts.push(
        `<polyline points="${pts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="${isSelected ? 3.2 : isConflict ? 2.6 : 1.7}" stroke-dasharray="${isCancelled ? "4,4" : rt && rt.delaySec > 30 ? "5,3" : "none"}" opacity="${isCancelled ? 0.55 : 0.92}" data-train-id="${escapeHtml(train.id)}" style="cursor:pointer"/>`,
      );
      const [sx, sy] = pts[0].split(",");
      parts.push(
        `<text x="${Number(sx) + 2}" y="${Number(sy) - 3}" font-size="8.5" fill="${baseColor}" font-family="monospace" data-train-id="${escapeHtml(train.id)}" style="cursor:pointer">${escapeHtml(train.number)}</text>`,
      );
    }

    // 山切りマーカー
    if (rt?.shortTurnNodeId) {
      const stKm = kmById.get(rt.shortTurnNodeId);
      const lastStop = effectiveStops[effectiveStops.length - 1];
      if (stKm !== undefined && lastStop) {
        parts.push(
          `<circle cx="${tx(lastStop.arrivalSec).toFixed(1)}" cy="${ky(stKm).toFixed(1)}" r="4.5" fill="#8C5316" stroke="#FFFDF8" stroke-width="1.2"/>`,
        );
      }
    }

    // 実績トレイル
    if (rt && rt.actualTrail.length >= 2) {
      const trailPts = rt.actualTrail.map((p) => `${tx(p.timeSec).toFixed(1)},${ky(p.km).toFixed(1)}`);
      trailPts.push(`${tx(sim!.timeSec).toFixed(1)},${ky(rt.km).toFixed(1)}`);
      parts.push(
        `<polyline points="${trailPts.join(" ")}" fill="none" stroke="${baseColor}" stroke-width="2.6" opacity="0.95"/>`,
      );
    }
  }

  // 現在時刻カーソル線
  if (sim) {
    const cx = tx(sim.timeSec);
    if (cx >= margin.left && cx <= width - margin.right) {
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${margin.top}" x2="${cx.toFixed(1)}" y2="${height - margin.bottom}" stroke="#8F2D27" stroke-width="1.6" stroke-dasharray="3,2"/>`,
      );
    }
  }

  // 競合警告ラベル
  if (conflictEdgeIds.size > 0) {
    parts.push(
      `<text x="${margin.left + 8}" y="${margin.top + 14}" font-size="11" font-weight="bold" fill="#8F2D27">⚠ 競合・行き違い不能箇所が検出されています（赤色スジ）</text>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}
