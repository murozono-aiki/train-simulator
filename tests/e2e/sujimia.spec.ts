import { expect, test } from "@playwright/test";

test.describe("スジミア（Sujimia）v0.3 E2E 検証", () => {
  test("SEO / JSON-LD（sujimia.riyoddoo.com・alternateNameあり・OGPなし）", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/スジミア/);

    const desc = await page.locator('meta[name="description"]').getAttribute("content");
    expect(desc).toBeTruthy();

    await expect(page.locator('meta[property^="og:"]')).toHaveCount(0);
    await expect(page.locator('meta[name^="twitter:"]')).toHaveCount(0);

    const jsonLdRaw = await page.locator('script[type="application/ld+json"]').textContent();
    expect(jsonLdRaw).toBeTruthy();
    const jsonLd = JSON.parse(jsonLdRaw!) as {
      "@graph": Array<{ "@type": string; name: string; alternateName: string[]; url?: string }>;
    };
    const webSite = jsonLd["@graph"].find((g) => g["@type"] === "WebSite");
    const webApp = jsonLd["@graph"].find((g) => g["@type"] === "WebApplication");
    expect(webSite?.name).toBe("スジミア");
    expect(webSite?.alternateName).toContain("Sujimia");
    expect(webSite?.url).toBe("https://sujimia.riyoddoo.com/");
    expect(webApp?.name).toBe("スジミア");
    expect(webApp?.alternateName).toContain("Sujimia");
    expect(webApp?.url).toBe("https://sujimia.riyoddoo.com/");
  });

  test("新規マップ・敷設ツール・駅別発時刻編集・急曲線補正・運行整理完了", async ({ page }) => {
    await page.goto("/");

    // 敷設ツール切替（DeckEleven方式・単線/複線/複々線）
    await page.locator('#sel-build-tracks').selectOption("4");
    await page.getByRole("button", { name: "線路敷設" }).click();
    await expect(page.locator("#canvas-hint")).toContainText("DeckEleven方式");
    await page.getByRole("button", { name: "選択・編集" }).click();

    // 新規ランダム連続マップ生成
    await page.locator("#btn-new-map").click();
    await expect(page.getByTestId("status-banner")).toContainText("新規連続需要マップ");

    // 配線・設備タブで急曲線警告→補正適用
    await page.getByRole("tab", { name: "配線・設備" }).click();
    await page.locator("#btn-test-tight").click();
    await expect(page.locator("#btn-apply-correction")).toBeVisible();
    await page.locator("#btn-apply-correction").click();
    await expect(page.locator("#btn-apply-correction")).toHaveCount(0);

    // 時刻表・運用タブで駅別発時刻を編集できること
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    const depInput = page.locator('input[data-field="dep"]').first();
    await expect(depInput).toBeVisible();
    await depInput.fill("07:02:00");
    await depInput.dispatchEvent("change");
    await expect(page.getByTestId("status-banner")).toContainText("時刻・停車設定を更新");

    // 運行再生で時計が進むこと
    const initialClock = await page.locator("#kpi-clock").textContent();
    await page.locator("#btn-play").click();
    await expect(page.locator("#kpi-clock")).not.toHaveText(initialClock ?? "07:00:00", {
      timeout: 5000,
    });
    await page.locator("#btn-play").click();

    // トラブル発生（非常停止ボタン）-> 安全確認解除 -> 山切り -> 全運休完了
    await page.locator("#sel-incident-type").selectOption("EMERGENCY_STOP");
    await page.locator("#btn-trigger-incident").click();
    await expect(page.getByText("【支障】非常停止ボタン（防護無線）")).toBeVisible();
    await page.getByRole("button", { name: "安全確認・抑止解除" }).click();
    await expect(page.getByText("【復旧】非常停止ボタン")).toBeVisible();

    const shortTurnBtn = page.getByRole("button", { name: "山切り" }).first();
    if ((await shortTurnBtn.count()) > 0) {
      await shortTurnBtn.click();
      await expect(page.getByTestId("status-banner")).toContainText("山切り");
    }

    const cancelButtons = page.getByRole("button", { name: "全運休" });
    while ((await cancelButtons.count()) > 0) {
      await cancelButtons.first().click();
    }
    await expect(page.getByTestId("phase2-complete-banner")).toBeVisible();
  });

  test(".tnet 出力と再読込・破損データ拒否と既存状態保持", async ({ page }) => {
    await page.goto("/");

    const downloadPromise = page.waitForEvent("download");
    await page.locator("#btn-export-tnet").click();
    const download = await downloadPromise;
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    const exportedBuffer = Buffer.concat(chunks);
    expect(exportedBuffer.subarray(0, 4).toString("ascii")).toBe("TNET");

    await page.getByRole("tab", { name: "配線・設備" }).click();
    const initialEdgeCount = await page.locator("#sel-edge option").count();
    await page.locator("#btn-clear-timetable").click();
    await expect(page.getByTestId("phase1-badge")).toContainText("ダイヤ編成中");

    // 破損ファイルは拒否して既存エッジを保持
    await page.locator("#tnet-file-input").setInputFiles({
      name: "broken.tnet",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0x54, 0x4e, 0x45, 0x54, 99, 1, 0x00, 0x01]),
    });
    await expect(page.getByTestId("status-banner")).toContainText("インポート失敗");
    await expect(page.locator("#sel-edge option")).toHaveCount(initialEdgeCount);

    // 正常ファイルを再読込して復元
    await page.locator("#tnet-file-input").setInputFiles({
      name: download.suggestedFilename() || "roundtrip.tnet",
      mimeType: "application/octet-stream",
      buffer: exportedBuffer,
    });
    await expect(page.getByTestId("status-banner")).toContainText(".tnet 読込完了");
  });

  test("モバイル画面（390x844）で運行整理・時刻表タブが横崩れせず操作できる", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "運行整理" }).click();
    await expect(page.locator("#btn-trigger-incident")).toBeVisible();

    await page.getByRole("button", { name: "配線" }).click();
    await expect(page.locator(".desktop-rec-note")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
  });
});
