import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import {
  parseTnet,
  serializeTnetBinary,
  serializeTnetJson,
  TNET_MAGIC,
  TNET_VERSION,
} from "../../src/core/tnet";
import type { TnetDocument } from "../../src/core/types";

describe(".tnet シリアライズ・検証・後方互換", () => {
  const demand = generateProceduralDemandMap(20261230);
  const graph = autoGenerateTrackNetwork(demand);
  const doc: TnetDocument = {
    format: "tnet",
    version: 1,
    savedAt: "2026-12-30T12:00:00.000Z",
    name: "テスト連続需要路線",
    demandMap: demand,
    trackGraph: graph,
    timetable: autoGenerateTimetable(demand, graph),
  };

  it("広域DemandField・物理1線トポロジ・signals・platforms・任意tracks(3線等)のラウンドトリップが成立する", async () => {
    const bin = await serializeTnetBinary(doc);
    expect(bin[0]).toBe(TNET_MAGIC[0]);
    expect(bin[1]).toBe(TNET_MAGIC[1]);
    expect(bin[2]).toBe(TNET_MAGIC[2]);
    expect(bin[3]).toBe(TNET_MAGIC[3]);
    expect(bin[4]).toBe(TNET_VERSION);
    expect(bin.byteLength).toBeLessThan(128 * 1024);

    const parsed = await parseTnet(bin);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.name).toBe("テスト連続需要路線");
      expect(parsed.document.demandMap.demandField?.gridCols).toBe(120);
      expect(parsed.document.demandMap.demandField?.gridRows).toBe(75);
      expect((parsed.document.trackGraph.signals ?? []).length).toBeGreaterThan(0);
      expect((parsed.document.trackGraph.stationGroups ?? []).length).toBeGreaterThan(0);
      expect((parsed.document.trackGraph.platforms ?? []).length).toBeGreaterThan(0);
      expect(parsed.formatDetected).toBe("tnet-gzip");
    }

    // tracks=3（1単位の任意線路数）も許容されること
    const triDoc: TnetDocument = {
      ...doc,
      trackGraph: {
        ...doc.trackGraph,
        edges: doc.trackGraph.edges.map((e, i) => (i === 0 ? { ...e, tracks: 3 } : e)),
      },
    };
    const triRes = await parseTnet(serializeTnetJson(triDoc));
    expect(triRes.ok).toBe(true);
  });

  it("旧 v1 形式（demandFieldなし）も自動補完して読み込める", async () => {
    const legacyDoc: TnetDocument = {
      ...doc,
      demandMap: { ...doc.demandMap, demandField: undefined },
    };
    const json = serializeTnetJson(legacyDoc);
    const parsed = await parseTnet(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.demandMap.demandField).toBeDefined();
    }
  });

  it("破損データ・バージョン不一致・不正線路数を拒否する", async () => {
    const badVersion = new Uint8Array([0x54, 0x4e, 0x45, 0x54, 99, 0, 0x7b, 0x7d]);
    const res1 = await parseTnet(badVersion);
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe("UNSUPPORTED_VERSION");

    const corrupted = new Uint8Array([0x54, 0x4e, 0x45, 0x54, 1, 1, 0xff, 0xaa, 0x00]);
    const res2 = await parseTnet(corrupted);
    expect(res2.ok).toBe(false);

    const invalidRef = {
      ...doc,
      version: 1,
      timetable: {
        ...doc.timetable,
        trains: [
          {
            id: "bad",
            number: "1M",
            name: "x",
            trainClass: "local",
            direction: "outbound",
            cars: 2,
            capacity: 200,
            stops: [{ nodeId: "missing-node", arrivalSec: 0, departureSec: 10, pass: false, platform: 1 }],
          },
        ],
      },
    };
    const res3 = await parseTnet(JSON.stringify(invalidRef));
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.code).toBe("INVALID_STOP_REF");
  });
});
