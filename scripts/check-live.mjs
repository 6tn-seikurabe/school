#!/usr/bin/env node
// 本番のコードが main と一致するかを確かめる（#26、docs/branching.md のデプロイ手順）。読むだけで、本番を変えない。
// 使い方: node scripts/check-live.mjs [--commit <コミットかタグ>]
//  - 本番がどのコミットのはずかは、/api/health の版（なければ最新の deploy-* タグ）から決める
//  - そのコミットが origin/main に入っていること、
//    そのコミットを wrangler でまとめたものが本番のコードと1文字も違わないことを確かめる
//  - 一致しなければ終了コード 1。デプロイせずに、差分の出どころを突き止める
// 認証は環境変数 CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID（wrangler と同じ）。
import { git } from "./cf.mjs";
import { checkLive, liveCrons, tomlCrons } from "./live.mjs";

const i = process.argv.indexOf("--commit");
try { git(["fetch", "--quiet", "origin", "main"]); } catch { console.error("origin/main を取りに行けませんでした。手元の origin/main と比べます。"); }
const r = await checkLive({ commit: i >= 0 ? process.argv[i + 1] : null });
if (!r.ok) {
  console.error(`不一致: ${r.reason}`);
  process.exit(1);
}
console.log(`一致: 本番のコードは、コミット ${r.commit.slice(0, 12)}（${r.source}）をまとめたものと同じです（${r.bytes} 文字）。`);
if (!r.exact) console.log("（改行の入れ方と書き出し名だけが違います。デプロイしたときと、いまの wrangler の版が違うためです。コードは同じです）");
const [live, toml] = [await liveCrons(), tomlCrons()];
console.log(`本番の Cron: ${live.join(" / ") || "なし"}`);
if (JSON.stringify(live) !== JSON.stringify(toml)) console.log(`（今の wrangler.toml の Cron は ${toml.join(" / ")}。次のデプロイで登録されます）`);
