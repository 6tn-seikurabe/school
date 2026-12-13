#!/usr/bin/env node
// UI の動作確認：ページを表示してスクリーンショットを撮り、壊れた画像・コンソールエラー・失敗したリクエストを報告する。
// 使い方:
//   npx wrangler dev --local --port 8787   # 別のターミナルで起動しておく
//   node scripts/screenshot.mjs [URL=http://localhost:8787/] [出力先=screenshots/]
// 幅 1280（PC）と 390（スマートフォン）で、先頭・全体・画像ごとの3種類を撮る。
// 問題が見つかったら終了コード 1。撮った画像は必ず目で見て確かめること（docs/branching.md）。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  // グローバルに入っている playwright（NODE_PATH 経由）も使えるようにする
  try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch {}
}
if (!chromium) {
  console.error("playwright が見つかりません。`npm i -D playwright && npx playwright install chromium` で入れてください。");
  process.exit(2);
}

const url = process.argv[2] ?? "http://localhost:8787/";
const outDir = process.argv[3] ?? "screenshots";
mkdirSync(outDir, { recursive: true });

const viewports = [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 844 }]];
const browser = await chromium.launch();
let problems = 0;
for (const [name, viewport] of viewports) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e}`));
  page.on("requestfailed", (r) => errors.push(`request failed: ${r.url()}`));
  page.on("response", (r) => r.status() >= 400 && errors.push(`HTTP ${r.status()}: ${r.url()}`));
  await page.goto(url, { waitUntil: "networkidle" });
  const broken = await page.$$eval("img", (imgs) =>
    imgs.filter((i) => !(i.complete && i.naturalWidth > 0)).map((i) => i.getAttribute("src")));
  await page.screenshot({ path: join(outDir, `${name}-top.png`) });
  await page.screenshot({ path: join(outDir, `${name}-full.png`), fullPage: true });
  const imgs = await page.$$("img");
  for (let i = 0; i < imgs.length; i++) {
    if (!(await imgs[i].isVisible())) continue; // 閉じたメニューの中など、表示されていない画像は撮らない
    await imgs[i].scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400); // 表示アニメーションを待つ
    await imgs[i].screenshot({ path: join(outDir, `${name}-img${i + 1}.png`), timeout: 5000 }).catch(() => {});
  }
  for (const b of broken) errors.push(`壊れた画像: ${b}`);
  console.log(`[${name} ${viewport.width}x${viewport.height}] 画像 ${imgs.length} 枚、問題 ${errors.length} 件`);
  for (const e of errors) console.log("  - " + e);
  problems += errors.length;
  await page.close();
}
await browser.close();
console.log(`スクリーンショット: ${outDir}/`);
process.exit(problems ? 1 : 0);
