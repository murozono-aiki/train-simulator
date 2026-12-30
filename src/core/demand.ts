import type { DemandMap, DemandZone, OdPair } from "./types";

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

export function getPresetDemandMaps(): DemandMap[] {
  const lakesideZones: DemandZone[] = [
    {
      id: "z-lake-1",
      name: "北浜台",
      position: { x: 1100, y: 2700 },
      radiusM: 900,
      originWeight: 88,
      destWeight: 26,
      category: "residential",
    },
    {
      id: "z-lake-2",
      name: "青柳団地",
      position: { x: 3100, y: 1900 },
      radiusM: 850,
      originWeight: 72,
      destWeight: 32,
      category: "residential",
    },
    {
      id: "z-lake-3",
      name: "湖央中",
      position: { x: 5400, y: 1450 },
      radiusM: 950,
      originWeight: 54,
      destWeight: 78,
      category: "hub",
    },
    {
      id: "z-lake-4",
      name: "岬観光港",
      position: { x: 7700, y: 2150 },
      radiusM: 900,
      originWeight: 38,
      destWeight: 68,
      category: "tourism",
    },
    {
      id: "z-lake-5",
      name: "東都ビジネス街",
      position: { x: 9600, y: 1550 },
      radiusM: 1000,
      originWeight: 30,
      destWeight: 98,
      category: "office",
    },
  ];

  const commuterZones: DemandZone[] = [
    {
      id: "z-com-1",
      name: "西ヶ丘住宅",
      position: { x: 1000, y: 2200 },
      radiusM: 950,
      originWeight: 95,
      destWeight: 20,
      category: "residential",
    },
    {
      id: "z-com-2",
      name: "桜町",
      position: { x: 2950, y: 2500 },
      radiusM: 800,
      originWeight: 74,
      destWeight: 35,
      category: "residential",
    },
    {
      id: "z-com-3",
      name: "中央乗換",
      position: { x: 5100, y: 1900 },
      radiusM: 950,
      originWeight: 58,
      destWeight: 82,
      category: "hub",
    },
    {
      id: "z-com-4",
      name: "新川学園",
      position: { x: 7300, y: 1350 },
      radiusM: 850,
      originWeight: 48,
      destWeight: 70,
      category: "office",
    },
    {
      id: "z-com-5",
      name: "都心本庁",
      position: { x: 9700, y: 1900 },
      radiusM: 1050,
      originWeight: 24,
      destWeight: 100,
      category: "office",
    },
  ];

  const mountainZones: DemandZone[] = [
    {
      id: "z-mt-1",
      name: "麓温泉口",
      position: { x: 1150, y: 2900 },
      radiusM: 800,
      originWeight: 68,
      destWeight: 42,
      category: "tourism",
    },
    {
      id: "z-mt-2",
      name: "渓谷橋",
      position: { x: 3550, y: 2200 },
      radiusM: 750,
      originWeight: 56,
      destWeight: 38,
      category: "residential",
    },
    {
      id: "z-mt-3",
      name: "峠信号場前",
      position: { x: 5900, y: 1350 },
      radiusM: 800,
      originWeight: 42,
      destWeight: 55,
      category: "hub",
    },
    {
      id: "z-mt-4",
      name: "高原展望",
      position: { x: 8900, y: 1850 },
      radiusM: 900,
      originWeight: 30,
      destWeight: 84,
      category: "tourism",
    },
  ];

  return [
    {
      id: "preset-lakeside",
      name: "湖岸都市連絡線",
      description: "北浜台の住宅地から湖央中・岬観光港を経て東都ビジネス街を結ぶ強風注意の湖岸幹線。",
      widthMeters: 11000,
      heightMeters: 4200,
      zones: lakesideZones,
      odPairs: buildOdPairs(lakesideZones, 56),
      targetTransportRate: 0.75,
      targetTravelTimeRate: 0.75,
    },
    {
      id: "preset-commuter",
      name: "郊外通勤幹線",
      description: "朝ラッシュの西ヶ丘住宅〜都心本庁を結ぶ高密度通勤路線。待避と緩急接続が鍵。",
      widthMeters: 11000,
      heightMeters: 4200,
      zones: commuterZones,
      odPairs: buildOdPairs(commuterZones, 60),
      targetTransportRate: 0.75,
      targetTravelTimeRate: 0.75,
    },
    {
      id: "preset-mountain",
      name: "山間観光線",
      description: "急曲線・勾配を伴う温泉・高原連絡線。曲率半径 R の維持と折返し整理が重要。",
      widthMeters: 10500,
      heightMeters: 4200,
      zones: mountainZones,
      odPairs: buildOdPairs(mountainZones, 48),
      targetTransportRate: 0.7,
      targetTravelTimeRate: 0.7,
    },
  ];
}

export function generateRandomDemandMap(seed = Date.now()): DemandMap {
  const rng = createRng(seed);
  const names = ["朝霧台", "松ヶ丘", "中州", "港町", "城北", "大通"];
  const categories: DemandZone["category"][] = [
    "residential",
    "residential",
    "hub",
    "tourism",
    "office",
  ];
  const count = 5;
  const widthMeters = 11000;
  const heightMeters = 4200;
  const zones: DemandZone[] = [];

  for (let i = 0; i < count; i++) {
    const x = 1000 + (i / (count - 1)) * 8600 + (rng() - 0.5) * 450;
    const y = 1350 + rng() * 1450;
    const cat = categories[i % categories.length];
    zones.push({
      id: `z-rand-${i + 1}`,
      name: names[i % names.length],
      position: { x: Math.round(x), y: Math.round(y) },
      radiusM: 880,
      originWeight: cat === "residential" ? 85 : cat === "hub" ? 55 : 32,
      destWeight: cat === "office" ? 96 : cat === "hub" ? 78 : cat === "tourism" ? 70 : 28,
      category: cat,
    });
  }

  return {
    id: `custom-${seed}`,
    name: `自動生成マップ #${String(seed).slice(-4)}`,
    description: "乱数シードから生成された需要OD分布マップ。",
    widthMeters,
    heightMeters,
    zones,
    odPairs: buildOdPairs(zones, 55),
    targetTransportRate: 0.72,
    targetTravelTimeRate: 0.72,
  };
}
