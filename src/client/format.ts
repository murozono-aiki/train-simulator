import type { ControlSystem, IncidentType, TrainClass, TrainRuntimeStatus } from "../core/types";

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function formatHm(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseHmToSec(hm: string, fallbackSec: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return fallbackSec;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackSec;
  return h * 3600 + min * 60;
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
  }
}

export function trainClassColor(tc: TrainClass): string {
  switch (tc) {
    case "local":
      return "#2E4A62";
    case "rapid":
      return "#9C6E21";
    case "express":
      return "#8F2D27";
  }
}

export function statusLabel(status: TrainRuntimeStatus): string {
  switch (status) {
    case "scheduled":
      return "発車前";
    case "running":
      return "走行中";
    case "stopped":
      return "停車中";
    case "held":
      return "抑止中";
    case "faulted":
      return "故障";
    case "turning":
      return "折返し";
    case "cancelled":
      return "運休";
    case "returned":
      return "入庫済";
  }
}

export function controlLabel(cs: ControlSystem): string {
  switch (cs) {
    case "ATS":
      return "ATS";
    case "ATC":
      return "ATC";
    case "CBTC":
      return "CBTC";
  }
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
