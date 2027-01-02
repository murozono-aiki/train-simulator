import { ensureClassPresets, ensureTrainsets } from "./timetable";
import { getStationDisplayGroups } from "./topology";
import type { Timetable, TrackGraph, TrainClass, TrainSchedule, TrainStop } from "./types";

function formatOudHm(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}${String(m).padStart(2, "0")}`;
}

function parseOudHm(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d{3,4}$/.test(s)) return null;
  const h = Number(s.slice(0, -2));
  const m = Number(s.slice(-2));
  if (h < 0 || h > 27 || m < 0 || m > 59) return null;
  return h * 3600 + m * 60;
}

function classToOudIdx(tc: TrainClass): number {
  switch (tc) {
    case "local":
      return 0;
    case "rapid":
      return 1;
    case "express":
      return 2;
    case "deadhead":
      return 3;
  }
}

function oudIdxToClass(idx: number): TrainClass {
  if (idx === 1) return "rapid";
  if (idx === 2) return "express";
  if (idx === 3) return "deadhead";
  return "local";
}

/**
 * 現行ダイヤを OuDia 互換テキスト形式（.oud）へエクスポートする。
 */
export function exportOudiaText(graph: TrackGraph, timetable: Timetable): string {
  const stations = getStationDisplayGroups(graph)
    .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const stIndexByGroup = new Map<string, number>();
  stations.forEach((s, i) => stIndexByGroup.set(s.id, i));
  const nodeGroup = new Map<string, string>();
  for (const n of graph.nodes) nodeGroup.set(n.id, n.stationGroupId ?? n.depotGroupId ?? n.id);

  const lines: string[] = [
    "FileType=OuDia.1.02",
    "Rosen.",
    "Rosenmei=スジミア出力ダイヤ",
  ];
  for (const s of stations) {
    lines.push("Eki.", `Ekimei=${s.name}`, "Ekijikokukeisiki=Jikokukeisiki_Hatsuchaku", ".");
  }
  for (const [name, col] of [
    ["普通", "0078522B"],
    ["快速", "00105F9C"],
    ["特急", "002A2AB0"],
    ["回送", "00666666"],
  ] as const) {
    lines.push("Ressyasyubetsu.", `Syubetsumei=${name}`, `JikokuhyouMojiColor=${col}`, ".");
  }

  const writeDirSection = (dir: "outbound" | "inbound", header: string) => {
    lines.push(`${header}.`);
    const orderedStations = dir === "outbound" ? stations : [...stations].reverse();
    const list = timetable.trains.filter((t) => !t.isSpare && t.direction === dir && t.stops.length >= 2);
    for (const tr of list) {
      const stopByGroup = new Map<string, TrainStop>();
      for (const st of tr.stops) {
        stopByGroup.set(nodeGroup.get(st.nodeId) ?? st.nodeId, st);
      }
      const ekijikoku = orderedStations.map((sg) => {
        const st = stopByGroup.get(sg.id);
        if (!st) return "";
        if (st.pass) return st.passTimeSpecified ? `2;${formatOudHm(st.departureSec)}` : "2";
        return `1;${formatOudHm(st.arrivalSec)}/${formatOudHm(st.departureSec)}`;
      });
      lines.push(
        "Ressya.",
        `Houkou=${dir === "outbound" ? "Kudari" : "Nobori"}`,
        `Syubetsu=${classToOudIdx(tr.trainClass)}`,
        `Ressyabangou=${tr.number}`,
        `Ressyamei=${tr.name}`,
        `EkiJikoku=${ekijikoku.join(",")}`,
        ".",
      );
    }
    lines.push(".");
  };

  lines.push("Dia.", "DiaName=基本ダイヤ");
  writeDirSection("outbound", "Kudari");
  writeDirSection("inbound", "Nobori");
  lines.push(".", ".");
  return lines.join("\r\n");
}

/**
 * OuDia / OuDiaSecond テキスト（.oud / .oud2）のダイヤ部分を取り込む。
 * 駅名一致（なければ順序マッピング）で現行路線グラフの駅ノードへ対応づける。
 */
export function parseOudiaText(
  text: string,
  graph: TrackGraph,
  baseTimetable: Timetable,
): { ok: true; timetable: Timetable; importedCount: number; warnings: string[] } | { ok: false; error: string } {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim());
  const stations = getStationDisplayGroups(graph)
    .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  if (stations.length < 2) {
    return { ok: false, error: "現行路線に駅が2つ以上必要です。" };
  }

  interface ParsedOudTrain {
    dir: "outbound" | "inbound";
    clsIdx: number;
    number: string;
    name: string;
    jikoku: string[];
  }
  const oudStations: string[] = [];
  const stack: string[] = [];
  let curTrain: ParsedOudTrain | null = null;
  const parsedTrains: ParsedOudTrain[] = [];

  for (const line of rawLines) {
    if (!line) continue;
    if (line === ".") {
      const top = stack.pop();
      if (top === "Ressya" && curTrain) {
        parsedTrains.push(curTrain);
        curTrain = null;
      }
      continue;
    }
    if (line.endsWith(".") && !line.includes("=")) {
      const sec = line.slice(0, -1);
      stack.push(sec);
      if (sec === "Ressya") {
        curTrain = {
          dir: stack.includes("Nobori") ? "inbound" : "outbound",
          clsIdx: 0,
          number: `${100 + parsedTrains.length * 2 + 1}M`,
          name: "",
          jikoku: [],
        };
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq);
    const v = line.slice(eq + 1);
    const top = stack[stack.length - 1];
    if (top === "Eki" && k === "Ekimei") {
      oudStations.push(v);
    } else if (top === "Ressya" && curTrain) {
      if (k === "Houkou") curTrain.dir = v === "Nobori" ? "inbound" : "outbound";
      else if (k === "Syubetsu") curTrain.clsIdx = Number(v) || 0;
      else if (k === "Ressyabangou") curTrain.number = v || curTrain.number;
      else if (k === "Ressyamei") curTrain.name = v;
      else if (k === "EkiJikoku") curTrain.jikoku = v.split(",");
    }
  }

  if (parsedTrains.length === 0) {
    return { ok: false, error: "OuDia テキスト内に列車（Ressya.）が見つかりませんでした。" };
  }

  const warnings: string[] = [];
  const stationByName = new Map(stations.map((s) => [s.name, s]));
  const imported: TrainSchedule[] = [];
  let uncertainStopCount = 0;
  let seq = 1;

  for (const pt of parsedTrains) {
    const orderedRef = pt.dir === "outbound" ? stations : [...stations].reverse();
    const orderedOudNames = pt.dir === "outbound" ? oudStations : [...oudStations].reverse();
    const stops: TrainStop[] = [];

    for (let i = 0; i < pt.jikoku.length; i++) {
      const token = pt.jikoku[i]?.trim();
      if (!token) continue;
      const oudName = orderedOudNames[i];
      const stGroup = (oudName ? stationByName.get(oudName) : undefined) ?? orderedRef[i];
      if (!stGroup) continue;
      const members = stGroup.nodeIds
        .map((id) => graph.nodes.find((n) => n.id === id))
        .filter((n): n is NonNullable<typeof n> => Boolean(n))
        .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));
      const picked = pt.dir === "outbound" ? members[0] : members[members.length - 1];
      if (!picked) continue;

      const [kindStr, timesStr = ""] = token.split(";");
      const pass = kindStr === "2";
      let arr = -1;
      let dep = -1;
      if (timesStr) {
        if (timesStr.includes("/")) {
          const [aRaw, dRaw] = timesStr.split("/");
          const aSec = aRaw ? parseOudHm(aRaw) : null;
          const dSec = dRaw ? parseOudHm(dRaw) : null;
          if (aSec !== null && dSec !== null) {
            arr = aSec;
            dep = dSec;
          } else if (aSec !== null) {
            arr = aSec;
            dep = pass ? aSec : aSec + 30;
          } else if (dSec !== null) {
            arr = pass ? dSec : Math.max(0, dSec - 30);
            dep = dSec;
          }
        } else {
          // OuDia 仕様: "/" を含まない単一時刻は発時刻（通過時は通過時刻）として扱う
          const singleSec = parseOudHm(timesStr);
          if (singleSec !== null) {
            dep = singleSec;
            arr = pass || stops.length === 0 ? singleSec : Math.max(0, singleSec - 30);
          }
        }
      }
      if (arr < 0 && stops.length > 0) {
        arr = stops[stops.length - 1].departureSec + 180;
        dep = pass ? arr : arr + 20;
      }
      if (arr < 0) continue;
      const isUncertainPlat = members.length > 1;
      if (isUncertainPlat) uncertainStopCount++;
      stops.push({
        nodeId: picked.id,
        arrivalSec: arr,
        departureSec: Math.max(arr, dep),
        pass,
        passTimeSpecified: pass ? Boolean(timesStr) : undefined,
        platform: picked.platformNumber ?? (pt.dir === "outbound" ? 1 : 2),
        platformUncertain: isUncertainPlat ? true : undefined,
      });
    }

    if (stops.length < 2) {
      warnings.push(`列車 ${pt.number} は有効停車駅が2未満のためスキップしました。`);
      continue;
    }

    const tc = oudIdxToClass(pt.clsIdx);
    imported.push({
      id: `tr-oud-${Date.now().toString(36)}-${seq++}`,
      number: pt.number,
      name: pt.name || pt.number,
      trainClass: tc,
      direction: pt.dir,
      cars: 0,
      capacity: 0,
      isDeadhead: tc === "deadhead",
      stops,
    });
  }

  if (imported.length === 0) {
    return { ok: false, error: "取り込み可能な列車が見つかりませんでした。" };
  }
  if (uncertainStopCount > 0) {
    warnings.push(
      `外部OuDiaファイルに番線情報がないため、複数番線駅の ${uncertainStopCount} 停車に「未確定番線」マーカーを付与しました（「未確定番線を自動補完」で一括解消できます）。`,
    );
  }

  const startSec = Math.min(baseTimetable.startSec, ...imported.map((t) => t.stops[0].departureSec - 120));
  const nextTt: Timetable = {
    ...baseTimetable,
    startSec: Math.max(3 * 3600, startSec),
    trains: [...baseTimetable.trains, ...imported],
  };
  return {
    ok: true,
    timetable: {
      ...nextTt,
      trainsets: ensureTrainsets(graph, nextTt),
      classPresets: ensureClassPresets(graph, nextTt),
    },
    importedCount: imported.length,
    warnings,
  };
}
