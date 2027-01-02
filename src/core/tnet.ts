import { rebuildDemandFieldGrids, synthesizeDemandFieldFromZones } from "./demand";
import type { TnetDocument, TnetSummary } from "./types";

export const TNET_MAGIC = new Uint8Array([0x54, 0x4e, 0x45, 0x54]); // "TNET"
export const TNET_VERSION = 1;
export const TNET_FLAG_RAW_JSON = 0;
export const TNET_FLAG_GZIP_JSON = 1;
export const TNET_MAX_BYTES = 4 * 1024 * 1024; // 4 MB（非圧縮JSON上限）
export const TNET_MAX_COMPRESSED_BYTES = 512 * 1024; // 512 KB（gzip後上限）

export type TnetParseResult =
  | { ok: true; document: TnetDocument; formatDetected: "tnet-gzip" | "tnet-raw" | "json" }
  | { ok: false; error: string; code: string };

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isPoint2D(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return isFiniteNumber(p.x) && isFiniteNumber(p.y);
}

export function summarizeTnet(doc: TnetDocument): TnetSummary {
  const uniqueStations = new Set(
    doc.trackGraph.nodes
      .filter((n) => n.kind === "station")
      .map((n) => n.stationGroupId ?? n.id),
  );
  const totalLengthM = doc.trackGraph.edges.reduce((acc, e) => acc + (Number.isFinite(e.lengthM) ? e.lengthM : 0), 0);
  return {
    stationCount: uniqueStations.size,
    edgeCount: doc.trackGraph.edges.length,
    crossoverCount:
      doc.trackGraph.crossovers.length +
      doc.trackGraph.edges.filter((e) => e.edgeRole === "crossover").length,
    trainCount: doc.timetable.trains.filter((t) => !t.isSpare).length,
    totalLengthKm: Number((totalLengthM / 1000).toFixed(2)),
    scenarioName: doc.demandMap.name,
  };
}

export function validateTnetDocument(raw: unknown): TnetParseResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, code: "INVALID_OBJECT", error: "データ本体がJSONオブジェクトではありません。" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "tnet") {
    return { ok: false, code: "INVALID_FORMAT", error: "形式識別子 format が 'tnet' ではありません。" };
  }
  if (obj.version !== TNET_VERSION) {
    return {
      ok: false,
      code: "UNSUPPORTED_VERSION",
      error: `未対応の .tnet バージョンです（読込: ${String(obj.version)}, 対応: v${TNET_VERSION}）。`,
    };
  }
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    return { ok: false, code: "MISSING_NAME", error: "路線名（name）が不足しています。" };
  }

  const dm = obj.demandMap as Record<string, unknown> | undefined;
  const tg = obj.trackGraph as Record<string, unknown> | undefined;
  const tt = obj.timetable as Record<string, unknown> | undefined;

  if (!dm || !Array.isArray(dm.zones) || !Array.isArray(dm.odPairs)) {
    return { ok: false, code: "INVALID_DEMAND_MAP", error: "需要マップ（demandMap）のスキーマが不正です。" };
  }
  if (!tg || !Array.isArray(tg.nodes) || !Array.isArray(tg.edges) || !Array.isArray(tg.crossovers)) {
    return { ok: false, code: "INVALID_TRACK_GRAPH", error: "路線グラフ（trackGraph）のスキーマが不正です。" };
  }
  if (!tt || !Array.isArray(tt.trains) || !isFiniteNumber(tt.startSec) || !isFiniteNumber(tt.endSec)) {
    return { ok: false, code: "INVALID_TIMETABLE", error: "ダイヤ情報（timetable）のスキーマが不正です。" };
  }

  const nodeIds = new Set<string>();
  for (const n of tg.nodes) {
    if (!n || typeof n !== "object") {
      return { ok: false, code: "INVALID_NODE", error: "ノード定義が不正です。" };
    }
    const nr = n as Record<string, unknown>;
    if (typeof nr.id !== "string" || !isPoint2D(nr.position)) {
      return { ok: false, code: "INVALID_NODE", error: `ノード ${String(nr.id)} の座標またはIDが不正です。` };
    }
    nodeIds.add(nr.id);
  }

  for (const e of tg.edges) {
    if (!e || typeof e !== "object") {
      return { ok: false, code: "INVALID_EDGE", error: "エッジ定義が不正です。" };
    }
    const er = e as Record<string, unknown>;
    if (
      typeof er.id !== "string" ||
      typeof er.fromNodeId !== "string" ||
      typeof er.toNodeId !== "string" ||
      !nodeIds.has(er.fromNodeId) ||
      !nodeIds.has(er.toNodeId) ||
      !isPoint2D(er.p0) ||
      !isPoint2D(er.p1) ||
      !isPoint2D(er.p2) ||
      !isPoint2D(er.p3)
    ) {
      return {
        ok: false,
        code: "INVALID_EDGE",
        error: `エッジ ${String(er.id)} の参照ノードまたはベジェ制御点が不正です。`,
      };
    }
    if (
      er.tracks !== undefined &&
      (typeof er.tracks !== "number" || !Number.isInteger(er.tracks) || er.tracks < 1 || er.tracks > 12)
    ) {
      return {
        ok: false,
        code: "INVALID_TRACK_COUNT",
        error: `エッジ ${er.id} の線路数が不正です（1〜12の整数のみ対応）。`,
      };
    }
  }

  const edgeIds = new Set(tg.edges.map((e) => (e as Record<string, unknown>).id as string));
  if (tg.signals !== undefined) {
    if (!Array.isArray(tg.signals)) {
      return { ok: false, code: "INVALID_SIGNALS", error: "信号機定義（signals）が配列ではありません。" };
    }
    for (const s of tg.signals) {
      const sr = s as Record<string, unknown>;
      if (
        !sr ||
        typeof sr.id !== "string" ||
        typeof sr.edgeId !== "string" ||
        !edgeIds.has(sr.edgeId) ||
        !isFiniteNumber(sr.t) ||
        (sr.direction !== "forward" && sr.direction !== "backward")
      ) {
        return {
          ok: false,
          code: "INVALID_SIGNAL",
          error: `信号機 ${String(sr?.id)} の参照エッジまたはパラメータが不正です。`,
        };
      }
    }
  }

  for (const tr of tt.trains) {
    if (!tr || typeof tr !== "object") {
      return { ok: false, code: "INVALID_TRAIN", error: "列車定義が不正です。" };
    }
    const tObj = tr as Record<string, unknown>;
    if (typeof tObj.id !== "string" || !Array.isArray(tObj.stops)) {
      return { ok: false, code: "INVALID_TRAIN", error: `列車 ${String(tObj.id)} の定義が不正です。` };
    }
    for (const s of tObj.stops) {
      const sr = s as Record<string, unknown>;
      if (typeof sr?.nodeId !== "string" || !nodeIds.has(sr.nodeId)) {
        return {
          ok: false,
          code: "INVALID_STOP_REF",
          error: `列車 ${tObj.id} の停車駅参照 ${String(sr?.nodeId)} が存在しません。`,
        };
      }
    }
  }

  // 旧 v1 互換: demandField が無ければ zones から補完 / parametricOnly なら nuclei から再構築
  const doc = raw as TnetDocument;
  if (!doc.demandMap.demandField) {
    doc.demandMap = {
      ...doc.demandMap,
      demandField: synthesizeDemandFieldFromZones(doc.demandMap),
    };
  } else if (
    doc.demandMap.demandField.parametricOnly ||
    (doc.demandMap.demandField.nuclei &&
      doc.demandMap.demandField.originGrid.length === 0)
  ) {
    doc.demandMap = {
      ...doc.demandMap,
      demandField: rebuildDemandFieldGrids(doc.demandMap.demandField),
    };
  }

  return {
    ok: true,
    document: doc,
    formatDetected: "json",
  };
}

export function serializeTnetJson(doc: TnetDocument): string {
  // パラメトリック情報（nuclei）がある場合は巨大な 3 配列を省略して軽量保存する
  const field = doc.demandMap.demandField;
  const compactDoc: TnetDocument =
    field && field.nuclei
      ? {
          ...doc,
          demandMap: {
            ...doc.demandMap,
            demandField: {
              ...field,
              originGrid: [],
              destGrid: [],
              elevationGrid: [],
              parametricOnly: true,
            },
          },
        }
      : doc;
  return JSON.stringify(compactDoc, (_key, value) => {
    // JSON で表現できない Infinity（直線区間の曲率半径）を安全に正規化
    if (typeof value === "number" && !Number.isFinite(value)) {
      return 999999;
    }
    return value;
  });
}

async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const [buf] = await Promise.all([
    new Response(cs.readable).arrayBuffer(),
    (async () => {
      await writer.write(bytes as BufferSource);
      await writer.close();
    })(),
  ]);
  return new Uint8Array(buf);
}

async function gzipDecompress(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const [buf] = await Promise.all([
    new Response(ds.readable).arrayBuffer(),
    (async () => {
      await writer.write(bytes as BufferSource);
      await writer.close();
    })(),
  ]);
  return new Uint8Array(buf);
}

/**
 * `.tnet` バイナリ形式:
 * [0..3]  マジックヘッダ "TNET" (0x54 0x4E 0x45 0x54)
 * [4]     バージョン番号 (uint8 = 1)
 * [5]     圧縮フラグ (0 = UTF-8 JSON, 1 = gzip 圧縮 UTF-8 JSON)
 * [6..]   ペイロード本体
 */
export async function serializeTnetBinary(doc: TnetDocument): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(serializeTnetJson(doc));
  const payload =
    typeof CompressionStream !== "undefined" ? await gzipCompress(jsonBytes) : jsonBytes;
  const flag =
    typeof CompressionStream !== "undefined" ? TNET_FLAG_GZIP_JSON : TNET_FLAG_RAW_JSON;

  const out = new Uint8Array(6 + payload.byteLength);
  out.set(TNET_MAGIC, 0);
  out[4] = TNET_VERSION;
  out[5] = flag;
  out.set(payload, 6);
  return out;
}

export async function parseTnet(input: Uint8Array | string): Promise<TnetParseResult> {
  try {
    if (typeof input === "string") {
      if (input.length > TNET_MAX_BYTES * 2) {
        return { ok: false, code: "PAYLOAD_TOO_LARGE", error: "ファイルサイズが上限（非圧縮4MB / テキスト8MB）を超えています。" };
      }
      const parsed = JSON.parse(input);
      const res = validateTnetDocument(parsed);
      return res.ok ? { ...res, formatDetected: "json" } : res;
    }

    if (input.byteLength === 0) {
      return { ok: false, code: "EMPTY_FILE", error: "ファイルが空です。" };
    }
    if (input.byteLength > TNET_MAX_BYTES * 2) {
      return { ok: false, code: "PAYLOAD_TOO_LARGE", error: "ファイルサイズが上限（非圧縮4MB / バイナリ8MB）を超えています。" };
    }

    const hasMagic =
      input.byteLength >= 6 &&
      input[0] === TNET_MAGIC[0] &&
      input[1] === TNET_MAGIC[1] &&
      input[2] === TNET_MAGIC[2] &&
      input[3] === TNET_MAGIC[3];

    if (hasMagic) {
      const version = input[4];
      const flag = input[5];
      if (version !== TNET_VERSION) {
        return {
          ok: false,
          code: "UNSUPPORTED_VERSION",
          error: `未対応の .tnet バイナリバージョンです（v${version}）。対応バージョンは v${TNET_VERSION} です。`,
        };
      }
      const body = input.subarray(6);
      let jsonBytes: Uint8Array;
      let fmt: "tnet-gzip" | "tnet-raw" = "tnet-raw";
      if (flag === TNET_FLAG_GZIP_JSON) {
        jsonBytes = await gzipDecompress(body);
        fmt = "tnet-gzip";
      } else if (flag === TNET_FLAG_RAW_JSON) {
        jsonBytes = body;
      } else {
        return {
          ok: false,
          code: "INVALID_FLAG",
          error: `未知の .tnet 圧縮フラグです（${flag}）。`,
        };
      }
      const text = new TextDecoder().decode(jsonBytes);
      const parsed = JSON.parse(text);
      const res = validateTnetDocument(parsed);
      return res.ok ? { ...res, formatDetected: fmt } : res;
    }

    // プレーン UTF-8 JSON としてフォールバック検証
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    const parsed = JSON.parse(text);
    const res = validateTnetDocument(parsed);
    return res.ok ? { ...res, formatDetected: "json" } : res;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "PARSE_ERROR",
      error: `.tnet ファイルが破損しているか解析できませんでした（${detail}）。`,
    };
  }
}
