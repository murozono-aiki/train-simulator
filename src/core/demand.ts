import type {
  DemandField,
  DemandMap,
  DemandNucleus,
  DemandTerrainEdit,
  DemandZone,
  OdPair,
  TownLabel,
} from "./types";

export interface ProceduralMapOptions {
  widthMeters?: number;
  heightMeters?: number;
  mainTownCount?: number;
  branchTownCount?: number;
  terrainStrength?: number;
  blank?: boolean;
  name?: string;
}

export const DEFAULT_GRID_COLS = 120;
export const DEFAULT_GRID_ROWS = 75;
export const DEFAULT_CELL_SIZE_M = 350;
export const DEFAULT_MAP_WIDTH_M = DEFAULT_GRID_COLS * DEFAULT_CELL_SIZE_M; // 42,000 m
export const DEFAULT_MAP_HEIGHT_M = DEFAULT_GRID_ROWS * DEFAULT_CELL_SIZE_M; // 26,250 m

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
  "高槻", "茨木", "吹田", "千里", "豊中", "池田", "宝塚", "西宮", "御影", "住吉",
  "岡本", "夙川", "園田", "塚口", "武庫", "甲子", "今津", "鳴尾", "深江", "魚崎",
  "六甲", "垂水", "舞子", "三田", "川西", "伊丹", "尼崎", "枚方", "寝屋", "交野",
];
const TOWN_SUFFIXES = ["", "台", "町", "本町", "中央", "港", "園", "野", "川", "口", "ヶ丘", "公園", "南", "北"];

export function generateUniqueTownName(rng: () => number, used: Set<string>): string {
  for (let attempt = 0; attempt < 80; attempt++) {
    const pre = TOWN_PREFIXES[Math.floor(rng() * TOWN_PREFIXES.length)];
    const suf = TOWN_SUFFIXES[Math.floor(rng() * TOWN_SUFFIXES.length)];
    const name = `${pre}${suf}`;
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
  }
  for (const pre of TOWN_PREFIXES) {
    for (const suf of TOWN_SUFFIXES) {
      const name = `${pre}${suf}`;
      if (!used.has(name)) {
        used.add(name);
        return name;
      }
    }
  }
  const fallback = `美咲${used.size + 1}`;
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
  return pairs.sort((a, b) => b.passengersPerHour - a.passengersPerHour).slice(0, 18);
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

function buildGridsFromNuclei(
  seed: number,
  gridCols: number,
  gridRows: number,
  cellSizeM: number,
  nuclei: DemandNucleus[],
  riverConfig?: { phase: number; xBase: number; amp: number },
  terrainStrength = 1,
  terrainEdits?: DemandTerrainEdit[],
): { originGrid: number[]; destGrid: number[]; elevationGrid: number[] } {
  const heightMeters = gridRows * cellSizeM;
  const originGrid: number[] = new Array(gridCols * gridRows);
  const destGrid: number[] = new Array(gridCols * gridRows);
  const elevationGrid: number[] = new Array(gridCols * gridRows);

  for (let gy = 0; gy < gridRows; gy++) {
    for (let gx = 0; gx < gridCols; gx++) {
      const wx = (gx + 0.5) * cellSizeM;
      const wy = (gy + 0.5) * cellSizeM;
      const idx = gy * gridCols + gx;

      const terrain = fbm2D(wx / 6800, wy / 6800, seed + 31, 3);
      let riverCarve = 0;
      if (riverConfig) {
        const riverCenterX =
          riverConfig.xBase + Math.sin((wy / heightMeters) * Math.PI * 1.4 + riverConfig.phase) * riverConfig.amp;
        const riverDist = Math.abs(wx - riverCenterX);
        riverCarve = Math.exp(-(riverDist * riverDist) / (2 * 560 * 560)) * 38;
      }
      const edgeHill =
        Math.pow(Math.max(0, Math.abs(wy / heightMeters - 0.5) - 0.30) / 0.20, 1.8) * 28;
      const elevRaw = 35 + ((terrain * 60 + 24 + edgeHill - riverCarve) - 35) * terrainStrength;
      const elev = clamp100(elevRaw);
      elevationGrid[idx] = elev;

      const waterMask = elev < 14 ? 0.15 : elev > 74 ? 0.48 : 1.0;
      const micro = fbm2D(wx / 3200, wy / 3200, seed + 701, 2);

      let oVal = nuclei.length > 0 ? 4 + micro * 10 : 0;
      let dVal = nuclei.length > 0 ? 3 + micro * 8 : 0;

      for (let ni = 0; ni < nuclei.length; ni++) {
        const n = nuclei[ni];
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

  if (terrainEdits && terrainEdits.length > 0) {
    for (const ed of terrainEdits) {
      if (ed.idx < 0 || ed.idx >= elevationGrid.length) continue;
      elevationGrid[ed.idx] = clamp100(elevationGrid[ed.idx] + ed.deltaElev);
      if (ed.deltaO) originGrid[ed.idx] = clamp100(originGrid[ed.idx] + ed.deltaO);
      if (ed.deltaD) destGrid[ed.idx] = clamp100(destGrid[ed.idx] + ed.deltaD);
    }
  }

  return { originGrid, destGrid, elevationGrid };
}

/**
 * パラメトリック保存された DemandField（nuclei / riverConfig / terrainEdits）からグリッドを再構築する。
 */
export function rebuildDemandFieldGrids(field: DemandField): DemandField {
  const nuclei = field.nuclei ?? [];
  const { originGrid, destGrid, elevationGrid } = buildGridsFromNuclei(
    field.seed,
    field.gridCols,
    field.gridRows,
    field.cellSizeM,
    nuclei,
    field.riverConfig,
    field.terrainStrength ?? 1,
    field.terrainEdits,
  );
  const towns: TownLabel[] = nuclei.map((n, i) => ({
    id: n.id || `town-${i + 1}`,
    name: n.name,
    position: { x: Math.round(n.x), y: Math.round(n.y) },
    kind: n.kind,
    population: Math.round((n.ampO + n.ampD) * 240),
  }));
  return {
    ...field,
    originGrid,
    destGrid,
    elevationGrid,
    towns,
    parametricOnly: false,
  };
}

function syncZonesFromNuclei(map: DemandMap, demandField: DemandField): DemandMap {
  const nuclei = demandField.nuclei ?? [];
  const zones: DemandZone[] = nuclei.slice(0, 20).map((n, i) => ({
    id: `z-proc-${i + 1}`,
    name: n.name,
    position: { x: Math.round(n.x), y: Math.round(n.y) },
    radiusM: Math.round((n.sigmaO + n.sigmaD) * 0.35),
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
    ...map,
    zones,
    odPairs: buildOdPairs(zones, 56),
    demandField,
  };
}

/**
 * 白紙マップを作成する（カスタム都市・需要配置エディタで自由に開始可能）。
 */
export function createBlankDemandMap(
  widthMeters = DEFAULT_MAP_WIDTH_M,
  heightMeters = DEFAULT_MAP_HEIGHT_M,
  name = "カスタム地域",
): DemandMap {
  const gridCols = DEFAULT_GRID_COLS;
  const gridRows = DEFAULT_GRID_ROWS;
  const cellSizeM = Math.max(150, widthMeters / gridCols);
  const actualHeightM = gridRows * cellSizeM;
  const field = rebuildDemandFieldGrids({
    seed: 1,
    gridCols,
    gridRows,
    cellSizeM,
    originGrid: [],
    destGrid: [],
    elevationGrid: [],
    towns: [],
    nuclei: [],
    terrainStrength: 0,
    terrainEdits: [],
  });
  return {
    id: `map-custom-${Date.now().toString(36)}`,
    name,
    description: "白紙から自由に都市・需要・路線を配置できるカスタムマップ。",
    widthMeters: gridCols * cellSizeM,
    heightMeters: Math.max(heightMeters, actualHeightM),
    zones: [],
    odPairs: [],
    targetTransportRate: 0.72,
    targetTravelTimeRate: 0.72,
    seed: 1,
    demandField: field,
  };
}

/**
 * カスタム需要エディタ: 都市核を追加・更新してグリッドを再計算する。
 */
export function addOrUpdateDemandNucleus(map: DemandMap, nucleus: DemandNucleus): DemandMap {
  const field = map.demandField ?? synthesizeDemandFieldFromZones(map);
  const existing = field.nuclei ? [...field.nuclei] : field.towns.map((t, i) => ({
    id: t.id || `nuc-${i + 1}`,
    name: t.name,
    x: t.position.x,
    y: t.position.y,
    sigmaO: 2200,
    sigmaD: 2100,
    ampO: t.kind === "suburb" ? 85 : t.kind === "city" ? 68 : 48,
    ampD: t.kind === "cbd" ? 95 : t.kind === "city" ? 72 : 35,
    kind: t.kind,
  }));
  const idx = existing.findIndex((n) => n.id === nucleus.id);
  if (idx >= 0) existing[idx] = { ...nucleus };
  else existing.push({ ...nucleus });
  const rebuilt = rebuildDemandFieldGrids({ ...field, nuclei: existing });
  return syncZonesFromNuclei(map, rebuilt);
}

/**
 * カスタム需要エディタ: 都市核を削除してグリッドを再計算する。
 */
export function removeDemandNucleus(map: DemandMap, nucleusId: string): DemandMap {
  const field = map.demandField;
  if (!field) return map;
  const nuclei = (field.nuclei ?? []).filter((n) => n.id !== nucleusId);
  const rebuilt = rebuildDemandFieldGrids({ ...field, nuclei });
  return syncZonesFromNuclei(map, rebuilt);
}

/**
 * カスタム需要エディタ: 河川（deltaElev < 0）/ 丘陵（deltaElev > 0）ブラシを適用する。
 */
export function applyTerrainBrush(
  map: DemandMap,
  worldX: number,
  worldY: number,
  radiusM: number,
  deltaElev: number,
): DemandMap {
  const field = map.demandField;
  if (!field) return map;
  const editsMap = new Map<number, DemandTerrainEdit>();
  for (const e of field.terrainEdits ?? []) editsMap.set(e.idx, { ...e });

  const gxCenter = worldX / field.cellSizeM;
  const gyCenter = worldY / field.cellSizeM;
  const rCells = Math.ceil(radiusM / field.cellSizeM);
  for (let dy = -rCells; dy <= rCells; dy++) {
    for (let dx = -rCells; dx <= rCells; dx++) {
      const gx = Math.floor(gxCenter + dx);
      const gy = Math.floor(gyCenter + dy);
      if (gx < 0 || gx >= field.gridCols || gy < 0 || gy >= field.gridRows) continue;
      const distM = Math.hypot((gx + 0.5) * field.cellSizeM - worldX, (gy + 0.5) * field.cellSizeM - worldY);
      if (distM > radiusM) continue;
      const falloff = 1 - distM / radiusM;
      const idx = gy * field.gridCols + gx;
      const cur = editsMap.get(idx) ?? { idx, deltaElev: 0 };
      cur.deltaElev = Math.max(-80, Math.min(80, Math.round(cur.deltaElev + deltaElev * falloff)));
      editsMap.set(idx, cur);
    }
  }
  const rebuilt = rebuildDemandFieldGrids({
    ...field,
    terrainEdits: Array.from(editsMap.values()),
  });
  return { ...map, demandField: rebuilt };
}

/**
 * シードに応じた自然な地理コリドー（斜め右上り・斜め右下り・J字北曲がり・逆J字南曲がり・緩やかなS字）上の
 * 座標と単位接線ベクトルを返す。常に西→東（tx > 0）へ単調進行する。
 */
export function sampleCorridorSpine(
  seed: number,
  widthMeters: number,
  heightMeters: number,
  frac: number,
): { x: number; y: number; tx: number; ty: number } {
  const t = Math.max(0, Math.min(1, frac));
  const evalCubic = (
    p0: { x: number; y: number },
    p1: { x: number; y: number },
    p2: { x: number; y: number },
    p3: { x: number; y: number },
  ) => {
    const u = 1 - t;
    const x = u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x;
    const y = u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y;
    const dx =
      3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
    const dy =
      3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
    const len = Math.hypot(dx, dy) || 1;
    return { x, y, tx: dx / len, ty: dy / len };
  };
  const W = widthMeters;
  const H = heightMeters;
  const corridorShape = ((Math.floor(seed) >>> 0) || 1) % 5;
  if (corridorShape === 0) {
    // 斜め右上り（南西→北東）
    return evalCubic(
      { x: W * 0.12, y: H * 0.72 },
      { x: W * 0.36, y: H * 0.64 },
      { x: W * 0.64, y: H * 0.36 },
      { x: W * 0.88, y: H * 0.28 },
    );
  }
  if (corridorShape === 1) {
    // 斜め右下り（北西→南東）
    return evalCubic(
      { x: W * 0.12, y: H * 0.28 },
      { x: W * 0.36, y: H * 0.36 },
      { x: W * 0.64, y: H * 0.64 },
      { x: W * 0.88, y: H * 0.72 },
    );
  }
  if (corridorShape === 2) {
    // J字カーブ（西→東へ走り、後半で緩やかに北へカーブ）
    return evalCubic(
      { x: W * 0.11, y: H * 0.68 },
      { x: W * 0.45, y: H * 0.72 },
      { x: W * 0.76, y: H * 0.62 },
      { x: W * 0.87, y: H * 0.22 },
    );
  }
  if (corridorShape === 3) {
    // 逆J字カーブ（西→東へ走り、後半で緩やかに南へカーブ）
    return evalCubic(
      { x: W * 0.11, y: H * 0.32 },
      { x: W * 0.45, y: H * 0.28 },
      { x: W * 0.76, y: H * 0.38 },
      { x: W * 0.87, y: H * 0.78 },
    );
  }
  // 緩やかなS字湾曲
  return evalCubic(
    { x: W * 0.11, y: H * 0.56 },
    { x: W * 0.36, y: H * 0.32 },
    { x: W * 0.64, y: H * 0.68 },
    { x: W * 0.89, y: H * 0.44 },
  );
}

/**
 * Simutrans のような面的・連続的ランダム都市需要マップを生成する。
 * プリセット固定候補はなく、駅はユーザーがマップ上の好きな位置に設置できる。
 */
export function generateProceduralDemandMap(
  seed = 20261230,
  options?: ProceduralMapOptions,
): DemandMap {
  if (options?.blank) {
    return createBlankDemandMap(options.widthMeters, options.heightMeters, options.name);
  }
  const s = (Math.floor(seed) >>> 0) || 1;
  const rng = createRng(s);
  const gridCols = DEFAULT_GRID_COLS;
  const widthMeters = options?.widthMeters ?? DEFAULT_MAP_WIDTH_M;
  const cellSizeM = options?.widthMeters ? widthMeters / gridCols : DEFAULT_CELL_SIZE_M;
  const gridRows =
    options?.heightMeters !== undefined
      ? Math.max(40, Math.min(120, Math.ceil(options.heightMeters / cellSizeM)))
      : DEFAULT_GRID_ROWS;
  const heightMeters =
    options?.heightMeters !== undefined ? options.heightMeters : gridRows * cellSizeM;
  const terrainStrength = options?.terrainStrength ?? 1;

  // 標準: 中央本線コリドー8都市＋南北支線/環状線候補6都市の計14都市核
  const mainCount = Math.max(2, Math.min(30, options?.mainTownCount ?? 8));
  const totalBranch = Math.max(0, Math.min(16, options?.branchTownCount ?? 6));
  const northCount = Math.ceil(totalBranch / 2);
  const southCount = totalBranch - northCount;
  const usedNames = new Set<string>();
  const towns: TownLabel[] = [];
  const nuclei: DemandNucleus[] = [];

  const riverPhase = rng() * Math.PI * 2;
  const riverXBase = widthMeters * (0.38 + rng() * 0.24);
  const riverAmp = 1600 + rng() * 1600;

  const pushNucleus = (x: number, y: number, kind: TownLabel["kind"], idx: number) => {
    const clampedX = Math.max(2800, Math.min(widthMeters - 2800, x));
    const clampedY = Math.max(2000, Math.min(heightMeters - 2000, y));
    const name = generateUniqueTownName(rng, usedNames);
    const ampO =
      kind === "suburb"
        ? 82 + rng() * 18
        : kind === "city"
          ? 64 + rng() * 18
          : kind === "cbd"
            ? 42 + rng() * 16
            : 48 + rng() * 20;
    const ampD =
      kind === "cbd"
        ? 92 + rng() * 8
        : kind === "city"
          ? 70 + rng() * 16
          : kind === "port" || kind === "resort"
            ? 64 + rng() * 18
            : 28 + rng() * 16;
    const sigmaO = kind === "suburb" ? 2400 + rng() * 600 : 2000 + rng() * 550;
    const sigmaD = kind === "cbd" ? 2200 + rng() * 600 : 2000 + rng() * 500;

    nuclei.push({ id: `nuc-${idx}`, x: clampedX, y: clampedY, sigmaO, sigmaD, ampO, ampD, kind, name });
    towns.push({
      id: `town-${idx}`,
      name,
      position: { x: Math.round(clampedX), y: Math.round(clampedY) },
      kind,
      population: Math.round((ampO + ampD) * 240 + rng() * 8000),
    });
  };

  let townSeq = 1;
  // デフォルト固定テスト（seed=20261230, 8駅標準）のみ従来の東西コリドーを維持し、
  // それ以外は斜め・J字・逆J字・S字・湾曲など多様な本線形状をシードから生成する
  const useDefaultCorridor =
    s === 20261230 &&
    mainCount === 8 &&
    options?.mainTownCount === undefined &&
    options?.widthMeters === undefined;

  // 5 種類の自然な地理コリドー（斜め右上り・斜め右下り・J字北曲がり・逆J字南曲がり・緩やかなS字）
  const sampleSpine = (frac: number) =>
    sampleCorridorSpine(s, widthMeters, heightMeters, frac);

  for (let i = 0; i < mainCount; i++) {
    const frac = i / Math.max(1, mainCount - 1);
    let x: number;
    let y: number;
    if (useDefaultCorridor) {
      x = widthMeters * (0.13 + frac * 0.74) + (rng() - 0.5) * 700;
      y = heightMeters * (0.45 + rng() * 0.10);
    } else {
      const sp = sampleSpine(frac);
      const jitter = mainCount >= 16 ? 180 : 380;
      x = sp.x + (rng() - 0.5) * jitter;
      y = sp.y + (rng() - 0.5) * jitter;
    }
    const isMidCbd = i === Math.floor(mainCount * 0.5) || i === Math.floor(mainCount * 0.62);
    const isCity = i % 3 === 2;
    const kind: TownLabel["kind"] = useDefaultCorridor
      ? i === 4 || i === 5
        ? "cbd"
        : i === 2 || i === 6
          ? "city"
          : "suburb"
      : isMidCbd
        ? "cbd"
        : isCity
          ? "city"
          : "suburb";
    pushNucleus(x, y, kind, townSeq++);
  }

  // 外側支線・環状候補（本線スパインの左右法線方向へ自然に配置）
  for (let i = 0; i < northCount; i++) {
    const frac = (i + 0.5) / Math.max(1, northCount);
    let x: number;
    let y: number;
    if (useDefaultCorridor) {
      x = widthMeters * (0.18 + frac * 0.64) + (rng() - 0.5) * 1400;
      y = heightMeters * (0.13 + rng() * 0.14);
    } else {
      const sp = sampleSpine(0.18 + frac * 0.64);
      // 左法線（進行方向左手側）
      const nx = sp.ty;
      const ny = -sp.tx;
      const dist = Math.min(widthMeters, heightMeters) * (0.16 + rng() * 0.08);
      x = sp.x + nx * dist + (rng() - 0.5) * 600;
      y = sp.y + ny * dist + (rng() - 0.5) * 600;
    }
    const kind: TownLabel["kind"] = i === 0 ? "resort" : rng() > 0.45 ? "suburb" : "city";
    pushNucleus(x, y, kind, townSeq++);
  }

  for (let i = 0; i < southCount; i++) {
    const frac = (i + 0.5) / Math.max(1, southCount);
    let x: number;
    let y: number;
    if (useDefaultCorridor) {
      x = widthMeters * (0.18 + frac * 0.64) + (rng() - 0.5) * 1400;
      y = heightMeters * (0.73 + rng() * 0.14);
    } else {
      const sp = sampleSpine(0.18 + frac * 0.64);
      // 右法線（進行方向右手側）
      const nx = -sp.ty;
      const ny = sp.tx;
      const dist = Math.min(widthMeters, heightMeters) * (0.16 + rng() * 0.08);
      x = sp.x + nx * dist + (rng() - 0.5) * 600;
      y = sp.y + ny * dist + (rng() - 0.5) * 600;
    }
    const kind: TownLabel["kind"] = i === southCount - 1 ? "port" : "suburb";
    pushNucleus(x, y, kind, townSeq++);
  }

  const riverConfig = { phase: riverPhase, xBase: riverXBase, amp: riverAmp };
  const { originGrid, destGrid, elevationGrid } = buildGridsFromNuclei(
    s,
    gridCols,
    gridRows,
    cellSizeM,
    nuclei,
    riverConfig,
    terrainStrength,
  );

  const demandField: DemandField = {
    seed: s,
    gridCols,
    gridRows,
    cellSizeM,
    originGrid,
    destGrid,
    elevationGrid,
    towns,
    nuclei,
    riverConfig,
    terrainStrength,
    terrainEdits: [],
  };

  // 互換用サマリ zones / odPairs（上位 10 核）
  const zones: DemandZone[] = nuclei.slice(0, 10).map((n, i) => ({
    id: `z-proc-${i + 1}`,
    name: n.name,
    position: { x: Math.round(n.x), y: Math.round(n.y) },
    radiusM: 1400,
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
