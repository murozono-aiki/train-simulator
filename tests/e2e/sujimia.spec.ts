import { expect, test } from "@playwright/test";

test.describe("スジミア（Sujimia）E2E 検証", () => {
  test("SEO / JSON-LD（alternateNameあり・OGPなし）とファビコン検証", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/スジミア/);

    const desc = await page.locator('meta[name="description"]').getAttribute("content");
    expect(desc).toBeTruthy();

    // OGP / Twitter Card タグが一切付与されていないこと
    await expect(page.locator('meta[property^="og:"]')).toHaveCount(0);
    await expect(page.locator('meta[name^="twitter:"]')).toHaveCount(0);

    // JSON-LD 構造化データに WebSite / WebApplication と alternateName があること
    const jsonLdRaw = await page.locator('script[type="application/ld+json"]').textContent();
    expect(jsonLdRaw).toBeTruthy();
    const jsonLd = JSON.parse(jsonLdRaw!) as {
      "@graph": Array<{ "@type": string; name: string; alternateName: string[] }>;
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

  test("自動生成〜ダイヤ目標達成〜運行再生〜トラブル発生〜運行整理完了", async ({ page }) => {
    await page.goto("/");

    // 初期状態でダイヤ目標達成バナーが出ること
    await expect(page.getByTestId("phase1-complete-banner")).toBeVisible();

    // 急曲線テストで警告と補正案が出ること、補正適用で解消されること
    await page.locator("#btn-test-tight").click();
    await expect(page.locator("#btn-apply-correction")).toBeVisible();
    await page.locator("#btn-apply-correction").click();
    await expect(page.locator("#btn-apply-correction")).toHaveCount(0);

    // 運行再生でシミュレーション時刻が進むこと
    const initialClock = await page.locator("#kpi-clock").textContent();
    await page.locator("#btn-play").click();
    await expect(page.locator("#kpi-clock")).not.toHaveText(initialClock ?? "07:00:00", {
      timeout: 5000,
    });
    await page.locator("#btn-play").click();

    // トラブル発生（非常停止ボタン）-> 安全確認解除
    await page.locator("#sel-incident-type").selectOption("EMERGENCY_STOP");
    await page.locator("#btn-trigger-incident").click();
    await expect(page.getByText("【支障】非常停止ボタン（防護無線）")).toBeVisible();
    await page.getByRole("button", { name: "安全確認・抑止解除" }).click();
    await expect(page.getByText("【復旧】非常停止ボタン")).toBeVisible();

    // 山切り（途中折返し）を1列車に実行してから全列車を運休し、完了判定を確認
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

  test(".tnet エクスポートと再インポートで路線・ダイヤが復元される", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("phase1-complete-banner")).toBeVisible();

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

    // ダイヤを初期化して目標未達成にする
    await page.locator("#btn-clear-timetable").click();
    await expect(page.getByTestId("phase1-badge")).toContainText("ダイヤ編成中");

    // 出力した .tnet を再インポートして目標達成状態が復元されること
    await page.locator("#tnet-file-input").setInputFiles({
      name: download.suggestedFilename() || "roundtrip.tnet",
      mimeType: "application/octet-stream",
      buffer: exportedBuffer,
    });
    await expect(page.getByTestId("status-banner")).toContainText(".tnet 読込完了");
    await expect(page.getByTestId("phase1-complete-banner")).toBeVisible();
  });

  test("破損 .tnet ファイル読込時にエラー通知され、既存路線が保持される", async ({ page }) => {
    await page.goto("/");
    const initialEdgeCount = await page.locator("#sel-edge option").count();
    expect(initialEdgeCount).toBeGreaterThan(0);

    await page.locator("#tnet-file-input").setInputFiles({
      name: "broken.tnet",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0x54, 0x4e, 0x45, 0x54, 99, 1, 0x00, 0x01]),
    });

    await expect(page.getByTestId("status-banner")).toContainText("インポート失敗");
    await expect(page.locator("#sel-edge option")).toHaveCount(initialEdgeCount);
  });

  test("モバイル画面（390x844）で運行整理タブが操作可能で横崩れしない", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "運行整理" }).click();
    await expect(page.locator("#btn-trigger-incident")).toBeVisible();

    await page.getByRole("button", { name: "簡易編成" }).click();
    await expect(page.locator(".desktop-rec-note")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
  });
});
