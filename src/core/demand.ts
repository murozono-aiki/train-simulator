import type { DemandField, DemandMap, DemandZone, OdPair, TownLabel } from "./types";

export const DEFAULT_GRID_COLS = 88;
export const DEFAULT_GRID_ROWS = 36;
export const DEFAULT_CELL_SIZE_M = 125;
export const DEFAULT_MAP_WIDTH_M = DEFAULT_GRID_COLS * DEFAULT_CELL_SIZE_M; // 11,000 m
export const DEFAULT_MAP_HEIGHT_M = DEFAULT_GRID_ROWS * DEFAULT_CELL_SIZE_M; // 4,500 m

/**
 * 決定論的疑似乱数生成器（Mulberry32）
 */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2d(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/**
 * 2D 滑らかなバイリニア補間バリューノイズ（0..1）
 */
export function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smoothstep(x - ix);
  const fy = smoothstep(y - iy);

  const a = hash2d(ix, iy, seed);
  const b = hash2d(ix + 1, iy, seed);
  const c = hash2d(ix, iy + 1, seed);
  const d = hash2d(ix + 1, iy + 1, seed);

  const top = a + (b - a) * fx;
  const bot = c + (d - c) * fx;
  return top + (bot - top) * fy;
}

function fbm2D(x: number, y: number, seed: number, octaves = 3): number {
  let sum = 0;
  let amp = 0.55;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(x * freq, y * freq, seed + i * 97);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

function clamp100(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

const TOWN_PREFIXES = [
  "青葉", "白川", "北浜", "桜ヶ丘", "中州", "岬", "緑ヶ丘", "新川", "湊", "山科",
  "朝日", "松原", "東野", "西谷", "高台", "瀬田", "桂", "伏見", "大津", "長岡",
  "小倉", "羽衣", "芦屋", "須磨", "鶴見", "千歳", "泉", "若葉", "明石", "水無瀬",
];
const TOWN_SUFFIXES = ["", "台", "町", "本町", "中央", "港", "園", "野", "川", "口"];

function generateUniqueTownName(rng: () => number, used: Set<string>): string {
  for (let attempt = 0; attempt < 40; attempt++) {
    const pre = TOWN_PREFIXES[Math.floor(rng() * TOWN_PREFIXES.length)];
    const suf = TOWN_SUFFIXES[Math.floor(rng() * TOWN_SUFFIXES.length)];
    const name = `${pre}${suf}`;
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
  }
  const fallback = `地区${used.size + 1}`;
  used.add(fallback);
  return fallback;
}

export function buildOdPairs(zones: DemandZone[], speedHintKmh = 58): OdPair[] {
  const pairs: OdPair[] = [];
  let seq = 1;
  for (const origin of zones) {
    if (origin.originWeight <= 0) continue;
    for (const dest of zones) {
      if (origin.id === dest.id || dest.destWeight <= 0) continue;
      const distM = Math.hypot(
        dest.position.x - origin.position.x,
        dest.position.y - origin.position.y,
      );
      if (distM < 800) continue;
      const flow = Math.round((origin.originWeight * dest.destWeight) / 14);
      if (flow < 60) continue;
      const idealTravelSec = (distM / 1000 / speedHintKmh) * 3600;
      const targetTravelTimeSec = Math.round(idealTravelSec * 1.45 + 150);
      pairs.push({
        id: `od-${seq++}`,
        fromZoneId: origin.id,
        toZoneId: dest.id,
        passengersPerHour: flow,
        targetTravelTimeSec,
      });
    }
  }
  return pairs.sort((a, b) => b.passengersPerHour - a.passengersPerHour).slice(0, 12);
}

/**
 * 任意のワールド座標 (x, y) における連続的な出発・到着需要および標高をバイリニア補間取得する。
 */
export function sampleDemandField(
  field: DemandField,
  x: number,
  y: number,
): { origin: number; dest: number; elevation: number } {
  const gx = Math.max(0, Math.min(field.gridCols - 1.001, x / field.cellSizeM - 0.5));
  const gy = Math.max(0, Math.min(field.gridRows - 1.001, y / field.cellSizeM - 0.5));
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;

  const sampleGrid = (arr: number[]) => {
    const idx00 = iy * field.gridCols + ix;
    const idx10 = idx00 + 1;
    const idx01 = idx00 + field.gridCols;
    const idx11 = idx01 + 1;
    const top = (arr[idx00] ?? 0) + ((arr[idx10] ?? 0) - (arr[idx00] ?? 0)) * fx;
    const bot = (arr[idx01] ?? 0) + ((arr[idx11] ?? 0) - (arr[idx01] ?? 0)) * fx;
    return top + (bot - top) * fy;
  };

  return {
    origin: sampleGrid(field.originGrid),
    dest: sampleGrid(field.destGrid),
    elevation: sampleGrid(field.elevationGrid),
  };
}

/**
 * Simutrans のような面的・連続的ランダム都市需要マップを生成する。
 * プリセット固定候補はなく、駅はユーザーがマップ上の好きな位置に設置できる。
 */
export function generateProceduralDemandMap(seed = 20261230): DemandMap {
  const s = (Math.floor(seed) >>> 0) || 1;
  const rng = createRng(s);
  const gridCols = DEFAULT_GRID_COLS;
  const gridRows = DEFAULT_GRID_ROWS;
  const cellSizeM = DEFAULT_CELL_SIZE_M;
  const widthMeters = gridCols * cellSizeM;
  const heightMeters = gridRows * cellSizeM;

  // 有機的な都市核（CBD・郊外住宅・港湾・観光地）を5〜8個生成
  const nucleusCount = 6 + Math.floor(rng() * 3);
  const usedNames = new Set<string>();
  const towns: TownLabel[] = [];
  const nuclei: Array<{
    x: number;
    y: number;
    sigmaO: number;
    sigmaD: number;
    ampO: number;
    ampD: number;
    kind: TownLabel["kind"];
    name: string;
  }> = [];

  // マップ全体に偏りすぎないよう、東西方向へ緩やかに散らしつつランダムに配置
  const riverPhase = rng() * Math.PI * 2;
  const riverXBase = widthMeters * (0.35 + rng() * 0.3);
  const riverAmp = 450 + rng() * 450;

  for (let i = 0; i < nucleusCount; i++) {
    const slotFrac = (i + 0.5) / nucleusCount;
    const x = Math.max(700, Math.min(widthMeters - 700, widthMeters * (slotFrac * 0.88 + 0.06) + (rng() - 0.5) * 900));
    const y = Math.max(600, Math.min(heightMeters - 600, 750 + rng() * (heightMeters - 1500)));

    let kind: TownLabel["kind"];
    if (i === Math.floor(nucleusCount * 0.65) || (i === nucleusCount - 1 && !nuclei.some((n) => n.kind === "cbd"))) {
      kind = "cbd";
    } else if (i === 0 || i === 1) {
      kind = "suburb";
    } else if (i === 2) {
      kind = "city";
    } else {
      kind = rng() > 0.55 ? "suburb" : rng() > 0.5 ? "resort" : "port";
    }

    const name = generateUniqueTownName(rng, usedNames);
    const ampO =
      kind === "suburb"
        ? 82 + rng() * 18
        : kind === "city"
          ? 64 + rng() * 18
          : kind === "cbd"
            ? 38 + rng() * 16
            : 45 + rng() * 20;
    const ampD =
      kind === "cbd"
        ? 90 + rng() * 10
        : kind === "city"
          ? 68 + rng() * 16
          : kind === "port" || kind === "resort"
            ? 62 + rng() * 18
            : 26 + rng() * 16;
    const sigmaO = kind === "suburb" ? 1300 + rng() * 350 : 950 + rng() * 300;
    const sigmaD = kind === "cbd" ? 1150 + rng() * 300 : 880 + rng() * 280;

    nuclei.push({ x, y, sigmaO, sigmaD, ampO, ampD, kind, name });
    towns.push({
      id: `town-${i + 1}`,
      name,
      position: { x: Math.round(x), y: Math.round(y) },
      kind,
      population: Math.round((ampO + ampD) * 180 + rng() * 4500),
    });
  }

  const originGrid: number[] = new Array(gridCols * gridRows);
  const destGrid: number[] = new Array(gridCols * gridRows);
  const elevationGrid: number[] = new Array(gridCols * gridRows);

  for (let gy = 0; gy < gridRows; gy++) {
    for (let gx = 0; gx < gridCols; gx++) {
      const wx = (gx + 0.5) * cellSizeM;
      const wy = (gy + 0.5) * cellSizeM;
      const idx = gy * gridCols + gx;

      // 緩やかな丘陵 + 蛇行する低地（川筋）
      const terrain = fbm2D(wx / 2400, wy / 2400, s + 31, 3);
      const riverCenterX = riverXBase + Math.sin((wy / heightMeters) * Math.PI * 1.4 + riverPhase) * riverAmp;
      const riverDist = Math.abs(wx - riverCenterX);
      const riverCarve = Math.exp(-(riverDist * riverDist) / (2 * 230 * 230)) * 38;
      // 端の方に穏やかな丘陵
      const edgeHill =
        Math.pow(Math.max(0, Math.abs(wy / heightMeters - 0.5) - 0.25) / 0.25, 1.8) * 32;
      const elev = clamp100(terrain * 62 + 22 + edgeHill - riverCarve);
      elevationGrid[idx] = elev;

      // 低地・川面自体は需要をやや抑えつつ、全体で滑らかに連続変化
      const waterMask = elev < 14 ? 0.15 : elev > 72 ? 0.45 : 1.0;
      const micro = fbm2D(wx / 1100, wy / 1100, s + 701, 2);

      let oVal = 4 + micro * 10;
      let dVal = 3 + micro * 8;

      for (const n of nuclei) {
        const dx = wx - n.x;
        const dy = wy - n.y;
        const d2 = dx * dx + dy * dy;
        oVal += n.ampO * Math.exp(-d2 / (2 * n.sigmaO * n.sigmaO));
        dVal += n.ampD * Math.exp(-d2 / (2 * n.sigmaD * n.sigmaD));
      }

      originGrid[idx] = clamp100(oVal * waterMask);
      destGrid[idx] = clamp100(dVal * waterMask);
    }
  }

  const demandField: DemandField = {
    seed: s,
    gridCols,
    gridRows,
    cellSizeM,
    originGrid,
    destGrid,
    elevationGrid,
    towns,
  };

  // 互換用サマリ zones / odPairs（.tnet v1 互換・概要集計用）
  const zones: DemandZone[] = nuclei.slice(0, 6).map((n, i) => ({
    id: `z-proc-${i + 1}`,
    name: n.name,
    position: { x: Math.round(n.x), y: Math.round(n.y) },
    radiusM: 900,
    originWeight: Math.round(n.ampO),
    destWeight: Math.round(n.ampD),
    category:
      n.kind === "cbd"
        ? "office"
        : n.kind === "city"
          ? "hub"
          : n.kind === "resort" || n.kind === "port"
            ? "tourism"
            : "residential",
  }));

  return {
    id: `map-${s}`,
    name: `生成地域 #${String(s).slice(-5)}`,
    description: "乱数シードから生成された連続的2D需要・地形マップ（駅位置は自由に配置可能）。",
    widthMeters,
    heightMeters,
    zones,
    odPairs: buildOdPairs(zones, 56),
    targetTransportRate: 0.72,
    targetTravelTimeRate: 0.72,
    seed: s,
    demandField,
  };
}

/**
 * 旧バージョン .tnet 互換用：zones のみ持つマップから連続 DemandField を合成する。
 */
export function synthesizeDemandFieldFromZones(map: DemandMap): DemandField {
  const gridCols = DEFAULT_GRID_COLS;
  const gridRows = DEFAULT_GRID_ROWS;
  const cellSizeM = map.widthMeters / gridCols;
  const originGrid: number[] = new Array(gridCols * gridRows);
  const destGrid: number[] = new Array(gridCols * gridRows);
  const elevationGrid: number[] = new Array(gridCols * gridRows);

  for (let gy = 0; gy < gridRows; gy++) {
    for (let gx = 0; gx < gridCols; gx++) {
      const wx = (gx + 0.5) * cellSizeM;
      const wy = (gy + 0.5) * cellSizeM;
      const idx = gy * gridCols + gx;
      elevationGrid[idx] = clamp100(35 + fbm2D(wx / 2200, wy / 2200, 123, 2) * 35);

      let o = 4;
      let d = 3;
      for (const z of map.zones) {
        const dx = wx - z.position.x;
        const dy = wy - z.position.y;
        const sigma = Math.max(700, z.radiusM * 1.15);
        const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        o += z.originWeight * w;
        d += z.destWeight * w;
      }
      originGrid[idx] = clamp100(o);
      destGrid[idx] = clamp100(d);
    }
  }

  return {
    seed: map.seed ?? 1,
    gridCols,
    gridRows,
    cellSizeM,
    originGrid,
    destGrid,
    elevationGrid,
    towns: map.zones.map((z, i) => ({
      id: `town-syn-${i + 1}`,
      name: z.name,
      position: { ...z.position },
      kind: z.category === "office" ? "cbd" : z.category === "hub" ? "city" : z.category === "tourism" ? "resort" : "suburb",
      population: Math.round((z.originWeight + z.destWeight) * 180),
    })),
  };
}

export function generateRandomDemandMap(seed = Date.now()): DemandMap {
  return generateProceduralDemandMap(seed);
}

/**
 * 既存単体・結合テスト互換用：決定論的シードで生成された連続需要マップ配列を返す。
 */
export function getPresetDemandMaps(): DemandMap[] {
  return [
    generateProceduralDemandMap(20261230),
    generateProceduralDemandMap(104729),
    generateProceduralDemandMap(558901),
  ];
}
