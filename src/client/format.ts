import type {
  ControlSystem,
  IncidentType,
  RouteWaypointKind,
  SignalAspectCode,
  StationLayout,
  TrackCount,
  TrainClass,
  TrainRuntimeStatus,
} from "../core/types";

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function formatHm(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatHmsInput(sec: number): string {
  return formatClock(sec);
}

/**
 * "7:5" / "07:05" / "24:30:00" / "26:00" / 全角 "０７：１５" / テンキー "0730" / "073015" を秒へ変換する（鉄道26時間表記対応）。
 * 不正時は null。
 */
export function tryParseTimeToSec(val: string): number | null {
  const normalized = val
    .trim()
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/：/g, ":");
  const full = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(normalized);
  if (full) {
    const h = Number(full[1]);
    const m = Number(full[2]);
    const s = Number(full[3]);
    if (h >= 0 && h <= 26 && m >= 0 && m <= 59 && s >= 0 && s <= 59) {
      if (h === 26 && (m > 0 || s > 0)) return null;
      return h * 3600 + m * 60 + s;
    }
    return null;
  }
  const hm = /^(\d{1,2}):(\d{1,2})$/.exec(normalized);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h >= 0 && h <= 26 && m >= 0 && m <= 59) {
      if (h === 26 && m > 0) return null;
      return h * 3600 + m * 60;
    }
    return null;
  }
  // テンキー連続入力: 6桁 HHMMSS
  const d6 = /^(\d{2})(\d{2})(\d{2})$/.exec(normalized);
  if (d6) {
    const h = Number(d6[1]);
    const m = Number(d6[2]);
    const s = Number(d6[3]);
    if (h >= 0 && h <= 26 && m >= 0 && m <= 59 && s >= 0 && s <= 59) {
      if (h === 26 && (m > 0 || s > 0)) return null;
      return h * 3600 + m * 60 + s;
    }
    return null;
  }
  // テンキー連続入力: 4桁 HHMM
  const d4 = /^(\d{2})(\d{2})$/.exec(normalized);
  if (d4) {
    const h = Number(d4[1]);
    const m = Number(d4[2]);
    if (h >= 0 && h <= 26 && m >= 0 && m <= 59) {
      if (h === 26 && m > 0) return null;
      return h * 3600 + m * 60;
    }
    return null;
  }
  return null;
}

export function parseTimeToSec(val: string, fallbackSec: number): number {
  return tryParseTimeToSec(val) ?? fallbackSec;
}

export function parseHmToSec(hm: string, fallbackSec: number): number {
  return parseTimeToSec(hm, fallbackSec);
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function trainClassLabel(tc: TrainClass): string {
  switch (tc) {
    case "local":
      return "普通";
    case "rapid":
      return "快速";
    case "express":
      return "特急";
    case "deadhead":
      return "回送";
  }
}

export function trainClassColor(tc: TrainClass): string {
  switch (tc) {
    case "local":
      return "#2b5278";
    case "rapid":
      return "#9c5f10";
    case "express":
      return "#9b2c2c";
    case "deadhead":
      return "#5a6068";
  }
}

export function trackCountLabel(tracks: TrackCount): string {
  if (tracks === 1) return "単線";
  if (tracks === 2) return "複線";
  if (tracks === 4) return "複々線";
  return `${tracks}線`;
}

export function signalAspectLabel(code: SignalAspectCode): string {
  switch (code) {
    case "R":
      return "停止";
    case "YY":
      return "警戒";
    case "Y":
      return "注意";
    case "YG":
      return "減速";
    case "G":
      return "進行";
  }
}

export function signalAspectShortLabel(code: SignalAspectCode): string {
  switch (code) {
    case "R":
      return "停";
    case "YY":
      return "警";
    case "Y":
      return "注";
    case "YG":
      return "減";
    case "G":
      return "進";
  }
}

export function signalAspectColor(code: SignalAspectCode): string {
  switch (code) {
    case "R":
      return "#dc2626";
    case "YY":
      return "#ea580c";
    case "Y":
      return "#d97706";
    case "YG":
      return "#2563eb";
    case "G":
      return "#16a34a";
  }
}

export function waypointKindLabel(kind: RouteWaypointKind): string {
  switch (kind) {
    case "station":
      return "駅";
    case "signal":
      return "信号";
    case "node":
      return "地点";
    case "edge":
      return "線路";
  }
}

export function stationLayoutLabel(layout: StationLayout): string {
  switch (layout) {
    case "1p1t":
      return "1面1線";
    case "2p2t":
      return "2面2線";
    case "1p2t":
      return "1面2線";
    case "2p4t":
      return "2面4線";
    case "3p6t":
      return "3面6線";
  }
}

export function statusLabel(status: TrainRuntimeStatus): string {
  switch (status) {
    case "scheduled":
      return "待機";
    case "running":
      return "走行";
    case "stopped":
      return "停車";
    case "held":
      return "抑止";
    case "faulted":
      return "故障";
    case "turning":
      return "折返";
    case "cancelled":
      return "運休";
    case "returned":
      return "入庫";
  }
}

export function controlLabel(cs: ControlSystem): string {
  return cs;
}

export function incidentTypeLabel(type: IncidentType): string {
  switch (type) {
    case "PASSENGER_SURGE":
      return "旅客集中（乗降遅延）";
    case "VEHICLE_FAULT":
      return "車両故障（抑止）";
    case "EMERGENCY_STOP":
      return "非常停止ボタン（防護無線）";
    case "SIGNAL_POINT_FAULT":
      return "信号故障・ポイント不転換";
    case "LINE_SUSPENSION":
      return "線区不通（強風規制）";
  }
}
