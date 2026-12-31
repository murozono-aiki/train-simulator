import type { NetworkReachabilityReport } from "../../core/topology";
import { escapeHtml } from "../format";

export interface RenderReachabilitySvgParams {
  report: NetworkReachabilityReport;
  originGroupId: string | null;
  highlightTargetGroupId?: string | null;
  width?: number;
  height?: number;
}

interface LayoutNode {
  x: number;
  y: number;
}

const NODE_W = 92;
const NODE_H = 38;

/**
 * 駅・車庫の到達可否および直接接続リンク（双方向・片道・信号逆向ブロック）を
 * CAD 調のインタラクティブ SVG グラフとして描画する。
 */
export function renderReachabilitySvg(params: RenderReachabilitySvgParams): string {
  const { report, originGroupId, highlightTargetGroupId } = params;
  const width = params.width ?? 760;
  const height = params.height ?? 310;
  const padX = 68;
  const padTop = 44;
  const padBottom = 52;
  const innerW = Math.max(200, width - padX * 2);
  const innerH = Math.max(120, height - padTop - padBottom);

  const groups = report.groups;
  if (groups.length === 0) {
    return `<svg id="reachability-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#fafaf7"/>
      <text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-size="13" fill="#4d4d48">駅・車庫がありません</text>
    </svg>`;
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const g of groups) {
    if (g.position.x < minX) minX = g.position.x;
    if (g.position.x > maxX) maxX = g.position.x;
    if (g.position.y < minY) minY = g.position.y;
    if (g.position.y > maxY) maxY = g.position.y;
  }
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);

  const pos = new Map<string, LayoutNode>();
  for (const g of groups) {
    const nx = groups.length === 1 || maxX === minX ? width / 2 : padX + ((g.position.x - minX) / spanX) * innerW;
    const ny = groups.length === 1 || maxY === minY ? padTop + innerH / 2 : padTop + ((g.position.y - minY) / spanY) * innerH;
    pos.set(g.id, { x: nx, y: ny });
  }

  // ラベル重なり防止の簡易ボックス反発（25回）
  const minDx = 108;
  const minDy = 48;
  for (let iter = 0; iter < 25; iter++) {
    for (let i = 0; i < groups.length; i++) {
      const a = pos.get(groups[i].id)!;
      for (let j = i + 1; j < groups.length; j++) {
        const b = pos.get(groups[j].id)!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const overlapX = minDx - Math.abs(dx);
        const overlapY = minDy - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          if (overlapX < overlapY) {
            const push = (dx >= 0 ? 1 : -1) * overlapX * 0.28;
            a.x -= push;
            b.x += push;
          } else {
            const push = (dy >= 0 ? 1 : -1) * overlapY * 0.28;
            a.y -= push;
            b.y += push;
          }
        }
      }
    }
    for (const g of groups) {
      const p = pos.get(g.id)!;
      p.x = Math.max(NODE_W / 2 + 8, Math.min(width - NODE_W / 2 - 8, p.x));
      p.y = Math.max(NODE_H / 2 + 12, Math.min(height - padBottom - NODE_H / 2 + 8, p.y));
    }
  }

  const clipEndpoints = (a: LayoutNode, b: LayoutNode, margin = 40) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    const trimA = Math.min(len * 0.4, Math.hypot(ux * (NODE_W * 0.52), uy * (NODE_H * 0.58)) > 0 ? margin : margin);
    const sx = a.x + ux * Math.min(len * 0.35, trimA);
    const sy = a.y + uy * Math.min(len * 0.35, trimA * 0.72);
    const ex = b.x - ux * Math.min(len * 0.35, trimA);
    const ey = b.y - uy * Math.min(len * 0.35, trimA * 0.72);
    return { sx, sy, ex, ey, ux, uy, len };
  };

  const parts: string[] = [];
  parts.push(`<svg id="reachability-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="駅・車庫の到達経路図">`);
  parts.push(`<defs>
    <marker id="reach-arrow-bi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#475569"/>
    </marker>
    <marker id="reach-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#1d5c3a"/>
    </marker>
    <marker id="reach-arrow-oneway" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#b45309"/>
    </marker>
    <marker id="reach-arrow-blocked" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#dc2626"/>
    </marker>
  </defs>`);
  parts.push(`<rect width="${width}" height="${height}" fill="#fafaf7"/>`);

  // 1) 信号逆向でブロックされている直接接続（破線赤）
  for (const blk of report.blockedDirectLinks) {
    const a = pos.get(blk.fromGroupId);
    const b = pos.get(blk.toGroupId);
    if (!a || !b) continue;
    const { sx, sy, ex, ey, ux, uy } = clipEndpoints(a, b, 38);
    const nx = -uy * 16;
    const ny = ux * 16;
    const mx = (sx + ex) / 2 + nx;
    const my = (sy + ey) / 2 + ny;
    const active = blk.fromGroupId === originGroupId || blk.toGroupId === highlightTargetGroupId;
    parts.push(`<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="#dc2626" stroke-width="${active ? 1.8 : 1.1}" stroke-dasharray="4 3" stroke-opacity="${active ? 0.95 : 0.45}" marker-end="url(#reach-arrow-blocked)"/>`);
    if (active) {
      const lbl = blk.blockedReason === "unprotected_turnout" ? "分岐無" : "信号逆";
      parts.push(`<rect x="${(mx - 18).toFixed(1)}" y="${(my - 7).toFixed(1)}" width="36" height="14" rx="2" fill="#fbeaea" stroke="#dc2626" stroke-width="0.7"/>`);
      parts.push(`<text x="${mx.toFixed(1)}" y="${(my + 3.5).toFixed(1)}" text-anchor="middle" font-size="8.5" fill="#9b2c2c" font-weight="700">${lbl}</text>`);
    }
  }

  // 2) 到達可能な直接接続（双方向=実線・片道=橙曲線矢印）
  const originRow = originGroupId ? report.matrix[originGroupId] : undefined;
  const drawnBi = new Set<string>();
  for (const link of report.directLinks) {
    const a = pos.get(link.fromGroupId);
    const b = pos.get(link.toGroupId);
    if (!a || !b) continue;

    if (link.bidirectional) {
      const key = link.fromGroupId < link.toGroupId ? `${link.fromGroupId}|${link.toGroupId}` : `${link.toGroupId}|${link.fromGroupId}`;
      if (drawnBi.has(key)) continue;
      drawnBi.add(key);
      const { sx, sy, ex, ey } = clipEndpoints(a, b, 38);
      const fromReach = originRow?.[link.fromGroupId]?.status === "reachable" || originRow?.[link.fromGroupId]?.status === "self";
      const toReach = originRow?.[link.toGroupId]?.status === "reachable" || originRow?.[link.toGroupId]?.status === "self";
      const hi = Boolean(originGroupId && fromReach && toReach);
      const stroke = hi ? "#1d5c3a" : "#64748b";
      const marker = hi ? "url(#reach-arrow-ok)" : "url(#reach-arrow-bi)";
      parts.push(`<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${stroke}" stroke-width="${hi ? 2 : 1.3}" stroke-opacity="${hi ? 0.85 : 0.6}" marker-start="${marker}" marker-end="${marker}"/>`);
    } else {
      const { sx, sy, ex, ey, ux, uy } = clipEndpoints(a, b, 38);
      const nx = -uy * 13;
      const ny = ux * 13;
      const mx = (sx + ex) / 2 + nx;
      const my = (sy + ey) / 2 + ny;
      parts.push(`<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="#b45309" stroke-width="1.6" marker-end="url(#reach-arrow-oneway)"/>`);
      parts.push(`<text x="${mx.toFixed(1)}" y="${(my - 3).toFixed(1)}" text-anchor="middle" font-size="8" fill="#8a4b08" font-weight="700">片道</text>`);
    }
  }

  // 3) 駅・車庫ノード
  for (const g of groups) {
    const p = pos.get(g.id)!;
    const entry = originRow?.[g.id];
    const status = entry?.status ?? (g.id === originGroupId ? "self" : "reachable");
    const isTarget = g.id === highlightTargetGroupId;

    let fill = "#ffffff";
    let stroke = "#64748b";
    let textColor = "#1a1a1a";
    let subColor = "#4d4d48";
    let dash = "";
    let subLabel = g.kind === "depot" ? `留置${g.stablingCapacity ?? g.trackCount}線` : `${g.trackCount}線`;

    if (status === "self") {
      fill = "#26466d";
      stroke = "#162d47";
      textColor = "#ffffff";
      subColor = "#dbeafe";
      subLabel = g.kind === "depot" ? "出発車庫" : "出発駅";
    } else if (status === "reachable") {
      fill = "#e8f3ec";
      stroke = "#1d5c3a";
      subColor = "#1d5c3a";
      if (entry?.distanceM !== null && entry?.distanceM !== undefined) {
        const kmTxt = `${(entry.distanceM / 1000).toFixed(1)}km`;
        if (entry.bestFromPlatform && entry.bestToPlatform) {
          subLabel = `${kmTxt} 発${entry.bestFromPlatform}→着${entry.bestToPlatform}`;
        } else {
          subLabel = kmTxt;
        }
      }
    } else if (status === "blocked_by_signal") {
      fill = "#fbf2e4";
      stroke = "#b45309";
      subColor = "#8a4b08";
      dash = `stroke-dasharray="4 2"`;
      subLabel = "信号逆向";
    } else if (status === "blocked_by_turnout") {
      fill = "#fbf2e4";
      stroke = "#9a3412";
      subColor = "#9a3412";
      dash = `stroke-dasharray="4 2"`;
      subLabel = "分岐逆向";
    } else if (status === "disconnected") {
      fill = "#fbeaea";
      stroke = "#9b2c2c";
      subColor = "#9b2c2c";
      dash = `stroke-dasharray="3 2"`;
      subLabel = "未接続";
    }

    const x = p.x - NODE_W / 2;
    const y = p.y - NODE_H / 2;
    const titleText = g.kind === "depot" ? `[車庫]${g.name}` : g.name;
    const shortTitle = titleText.length > 8 ? `${titleText.slice(0, 7)}…` : titleText;

    parts.push(`<g class="reach-node" data-reach-group="${escapeHtml(g.id)}" role="button" tabindex="0" aria-label="${escapeHtml(titleText)} ${escapeHtml(subLabel)}">`);
    if (isTarget) {
      const ringColor = status === "reachable" || status === "self" ? "#1d5c3a" : "#9b2c2c";
      parts.push(`<rect x="${(x - 4).toFixed(1)}" y="${(y - 4).toFixed(1)}" width="${NODE_W + 8}" height="${NODE_H + 8}" rx="5" fill="none" stroke="${ringColor}" stroke-width="2" stroke-dasharray="4 2"/>`);
      parts.push(`<rect x="${(p.x + NODE_W / 2 - 22).toFixed(1)}" y="${(y - 12).toFixed(1)}" width="26" height="12" rx="2" fill="${ringColor}"/>`);
      parts.push(`<text x="${(p.x + NODE_W / 2 - 9).toFixed(1)}" y="${(y - 3).toFixed(1)}" text-anchor="middle" font-size="8" fill="#ffffff" font-weight="700">目的</text>`);
    }
    parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${NODE_W}" height="${NODE_H}" rx="${g.kind === "depot" ? 2 : 4}" fill="${fill}" stroke="${stroke}" stroke-width="${status === "self" ? 2 : 1.3}" ${dash}/>`);
    if (g.kind === "depot") {
      parts.push(`<rect x="${(x + 2.5).toFixed(1)}" y="${(y + 2.5).toFixed(1)}" width="${NODE_W - 5}" height="${NODE_H - 5}" rx="1" fill="none" stroke="${stroke}" stroke-width="0.6" stroke-opacity="0.5"/>`);
    }
    parts.push(`<text x="${p.x.toFixed(1)}" y="${(p.y - 2).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${textColor}">${escapeHtml(shortTitle)}</text>`);
    parts.push(`<text x="${p.x.toFixed(1)}" y="${(p.y + 12).toFixed(1)}" text-anchor="middle" font-size="8.2" fill="${subColor}" class="num">${escapeHtml(subLabel)}</text>`);
    parts.push(`</g>`);
  }

  // 4) 凡例ストリップ
  const ly = height - 24;
  parts.push(`<line x1="12" y1="${height - 36}" x2="${width - 12}" y2="${height - 36}" stroke="#d4d4cc" stroke-width="1"/>`);
  const legendItems = [
    { x: 18, color: "#26466d", stroke: "#162d47", label: "出発" },
    { x: 68, color: "#e8f3ec", stroke: "#1d5c3a", label: "到達可" },
    { x: 128, color: "#fbf2e4", stroke: "#b45309", label: "信号逆向" },
    { x: 198, color: "#fbf2e4", stroke: "#9a3412", label: "分岐逆向" },
    { x: 268, color: "#fbeaea", stroke: "#9b2c2c", label: "未接続" },
  ];
  for (const it of legendItems) {
    parts.push(`<rect x="${it.x}" y="${ly}" width="12" height="10" rx="2" fill="${it.color}" stroke="${it.stroke}" stroke-width="1.2"/>`);
    parts.push(`<text x="${it.x + 16}" y="${ly + 8.5}" font-size="9.5" fill="#333">${it.label}</text>`);
  }
  parts.push(`<text x="342" y="${ly + 8.5}" font-size="9.5" fill="#1d5c3a">↔ 双方向接続</text>`);
  parts.push(`<text x="424" y="${ly + 8.5}" font-size="9.5" fill="#b45309">→ 片方向のみ</text>`);
  parts.push(`<text x="506" y="${ly + 8.5}" font-size="9.5" fill="#dc2626">⇢ 信号逆向ブロック</text>`);
  parts.push(`<text x="${width - 14}" y="${ly + 8.5}" text-anchor="end" font-size="9" fill="#57606a">駅クリックで出発地を切替</text>`);
  parts.push(`</svg>`);
  return parts.join("");
}
